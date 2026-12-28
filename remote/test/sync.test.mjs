import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';
import { RemoteBatch, RemoteView, stateFrames } from '../../packages/cli/dist/tui/remote-state.js';
import { TuiStreamStore } from '../../packages/cli/dist/tui/stream-store.js';
import { AgoraOrchestrator, TurnScheduler, WorkspaceStateStore } from '../../packages/core/dist/index.js';
import { chooseSession, stateReceiver } from '../public/sync.js';
import { createOutbox } from '../public/outbox.js';

test('a quiet workspace streams shared execution load without new workspace events', async t => {
  const limits = { concurrency: { interaction: 2, execution: 4 }, maxResidentProcesses: 8 };
  const daemon = new TurnScheduler(limits);
  const other = new TurnScheduler({ ...limits, workspaceId: 'busy' });
  const quiet = new AgoraOrchestrator({ workspaceId: 'quiet', dbPath: ':memory:', providers: {} });
  t.onTestFinished(() => quiet.shutdown());
  quiet.scheduler.attachGlobalScheduler(daemon);
  other.attachGlobalScheduler(daemon);
  const store = new TuiStreamStore(quiet.buildWorkspaceSnapshot('tui'));
  let now = 0, reads = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  t.onTestFinished(() => vi.restoreAllMocks());
  const refresh = () => {
    reads++;
    store.applySchedulerStatus(quiet.scheduler.getStatusSnapshot(quiet.store));
  };
  const host = new RemoteSession(store, { connected: true }, async () => {}, undefined, undefined,
    undefined, undefined, undefined, refresh);
  const receive = stateReceiver(), frames = [];
  host.socket = { readyState: 1, bufferedAmount: 0, send: raw => frames.push(JSON.parse(raw).body) };
  host.publish();
  assert.equal(reads, 0);
  host.viewers.set('page', new RemoteView('chief', true, true));
  host.publish();
  const first = receive(frames.shift());
  assert.equal(first.scheduler.daemon.execution.active, 0);
  const tick = () => { now += 200; host.publish(); };
  const second = () => { for (let i = 0; i < 5; i++) tick(); };
  assert.ok(other.tryAcquireSlot({ pool: 'execution', leaseId: 'job' }));
  second();
  assert.equal(frames.length, 1);
  assert.deepEqual(Object.keys(frames[0].changes), ['scheduler']);
  const busy = receive(frames.shift());
  assert.equal(busy.lastSeq, first.lastSeq);
  assert.equal(busy.scheduler.execution.active, 0);
  assert.equal(busy.scheduler.daemon.execution.active, 1);
  const cached = store.getViewState();
  second();
  assert.equal(store.getViewState(), cached);
  assert.equal(frames.length, 0);
  other.releaseSlot('execution', 'job');
  second();
  assert.equal(receive(frames.shift()).scheduler.daemon.execution.active, 0);
  assert.ok(reads <= 4);
  const previous = reads;
  host.viewers.clear();
  second();
  assert.equal(reads, previous);
});

test('a removed share cannot pin the selector to a missing ID, even after an empty list or reload', () => {
  const first = { id: 'first', workspace: 'other', since: 1 };
  const fresh = { id: 'fresh', workspace: 'project', since: 2 };
  const next = { id: 'next', workspace: 'third', since: 3 };
  const resume = { host: 'gone', workspace: 'project', agent: 'main/old', draft: 'for the old share' };
  assert.equal(chooseSession([], resume, 'gone'), undefined);
  assert.equal(chooseSession([first], resume, 'gone'), 'first');
  assert.equal(chooseSession([first, fresh, next], resume, 'gone'), 'fresh');
  // A pre-fix tab saved only the ID.
  assert.equal(chooseSession([first, fresh], {host: 'gone'}, 'gone'), 'fresh');
  assert.equal(chooseSession([first, fresh], undefined, undefined), 'first');
  assert.equal(chooseSession([first, fresh], undefined, 'fresh'), 'fresh');
  const box = createOutbox();
  box.add({ id: 'late', host: 'gone', workspace: 'project', body: {id:'late'} });
  const selected = chooseSession([first, fresh], resume, 'gone');
  assert.deepEqual(box.due(selected), []);
  assert.equal(box.held(selected, 'project')[0].id, 'late');
});

test('real reconnects and controlled restarts prefer the original share over a newer namesake', () => {
  const original = {id:'original', workspace:'project', since:1, restarting:true};
  const newer = {id:'newer', workspace:'project', since:2};
  const resume = {host:'original', workspace:'project'};
  assert.equal(chooseSession([newer, original], resume, 'newer'), original.id);
  assert.equal(chooseSession([newer, {...original,restarting:false}], resume), original.id);
  assert.equal(chooseSession([original, newer], {host:'expired'}), newer.id);
  assert.equal(chooseSession([original], {host:'expired'}), original.id);
});

test('an old failed writer is urgent before paging and a pinned dependency appears only once', () => {
  const tasks=Array.from({length:325},(_,i)=>({taskId:String(i),status:'succeeded'}));
  tasks[0]={taskId:'0',status:'failed',attention:{execution:1},deliveryState:'delivered'};
  const view=new RemoteView('chief',true,true),receive=stateReceiver();
  const read=n=>receive(JSON.parse(view.next('a',{lastSeq:n,agent:'chief'},tasks,n)).body);
  assert.equal(read(1).tasks.at(-1).taskId,'0');
  view.focusTask('1');
  assert.ok(read(2).tasks.some(t=>t.taskId==='1'));
  view.focusTask('0');
  const rows=read(3).tasks;
  assert.equal(rows.length,200);
  assert.equal(rows.filter(t=>t.taskId==='0').length,1);
});

test('old active tasks stay visible, updates have a base and paging is snapshot-bound', () => {
  const tasks = Array.from({length: 325}, (_, i) => ({ taskId: String(i), status: i ? 'succeeded' : 'running' }));
  const view = new RemoteView('chief', true), receive = stateReceiver();
  const body = n => JSON.parse(view.next('a', {lastSeq: n, agent: 'chief'}, tasks, n)).body;
  const first = receive(body(3));
  assert.equal(first.tasks.length, 200);
  assert.equal(first.tasks.at(-1).taskId, '0');
  const patch = body(4);
  assert.deepEqual(patch.changes, { lastSeq: 4 });
  assert.equal(receive(patch).lastSeq, 4);
  assert.throws(() => receive(patch));
  assert.equal(view.expand(1, 200), false);
  assert.equal(view.expand(3, 200), true);
  assert.equal(receive(body(5)).tasks.length, 325);
  assert.equal(view.next('a', {lastSeq: 5, agent: 'chief'}, tasks, 5), undefined);
});

test('a page that takes single rows gets only the tasks that changed, and puts the list together in order', () => {
  const make = (i, status = 'succeeded') => ({ taskId: 't' + i, status, title: 'task ' + i + ' ' + 'x'.repeat(2000) });
  let tasks = Array.from({ length: 250 }, (_, i) => make(i));
  const rows = new RemoteView('chief', true, true), whole = new RemoteView('chief', true), receive = stateReceiver();
  const frame = (view, n) => view.next('a', { lastSeq: n, agent: 'chief' }, tasks, n);
  const first = receive(JSON.parse(frame(rows, 1)).body);
  assert.equal(first.tasks.length, 200);
  frame(whole, 1);
  const ids = () => tasks.filter(t => t.status === 'succeeded').slice(-200).map(t => t.taskId);

  // One task changes: a few kilobytes instead of the whole page.
  tasks = tasks.map((t, i) => i === 240 ? { ...t, title: 'renamed' } : t);
  const small = frame(rows, 2), large = frame(whole, 2);
  assert.ok(Buffer.byteLength(small) < 8000, String(Buffer.byteLength(small)));
  assert.ok(Buffer.byteLength(large) > 400000);
  const patch = JSON.parse(small).body.changes;
  assert.deepEqual(Object.keys(patch.taskRows.set), ['t240']);
  assert.deepEqual(patch.taskRows.remove, []);
  let state = receive(JSON.parse(small).body);
  assert.deepEqual(state.tasks.map(t => t.taskId), ids());
  assert.equal(state.tasks.find(t => t.taskId === 't240').title, 'renamed');

  // A task starts running and moves to the end, an old one leaves the page.
  tasks = [...tasks.slice(0, 249), make(249, 'running'), make(250)];
  state = receive(JSON.parse(frame(rows, 3)).body);
  assert.deepEqual(state.tasks.map(t => t.taskId), [...ids().slice(-199), 't249']);
  assert.equal(state.tasks.at(-1).statusLabel !== undefined, true);
  // Nothing changed: nothing sent.
  assert.equal(frame(rows, 3), undefined);
  // More rows on request.
  assert.equal(rows.expand(3, 200), true);
  state = receive(JSON.parse(frame(rows, 4)).body);
  assert.equal(state.tasks.length, 251);
  // A row the page does not know means the page starts over.
  const broken = { base: state.revision, revision: state.revision + 1, changes: { taskRows: { set: {}, remove: [], order: ['nowhere'] } } };
  assert.throws(() => receive(broken), /重新同步/);
});

test('oversize snapshots are split by bytes and reassembled exactly, never partially', () => {
  const input = { lines: ['A' + '换行\n✨'.repeat(220000)], pendingApprovals: [{id:'keep'}] };
  const frames = [...stateFrames('viewer',input)];
  assert(frames.length > 2);
  const next = stateReceiver();
  for (const [i, f] of frames.entries()) {
    assert(Buffer.byteLength(f) < 990000);
    const data = next(JSON.parse(f).body);
    if (i + 1 === frames.length) assert.deepEqual(data, input);
    else assert.equal(data, undefined);
  }
  assert.throws(() => stateReceiver()(JSON.parse(frames[1]).body));
});

test('write receipts survive restart and cannot be reused with a different payload or finished by another owner', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agora-receipts-'));
  const open = () => new WorkspaceStateStore({ workspaceId: 'test', dbPath: join(dir, 'state.sqlite') });
  let store = open();
  t.onTestFinished(() => {store.close(); rmSync(dir, {recursive:true,force:true});});
  const claim = { requestId: 'req', owner: randomUUID(), digest: 'a'.repeat(64) };
  const outcome = { ok: true, message: 'done' };
  const call = patch => store.remoteReceipt('user:remote', {...claim, ...patch});
  assert.equal(call().claimed, true);
  assert.equal(call({owner: randomUUID()}).claimed, false);
  assert.throws(() => call({owner: randomUUID(),outcome}));
  call({outcome});
  store.close();
  store = open();
  assert.deepEqual(call({owner:randomUUID()}), {claimed:false,outcome});
  assert.throws(() => call({digest:'b'.repeat(64)}));
});

test('shares encoded fields within a publish but keeps viewer state private and small frames complete', () => {
  let rosterEncodes = 0, taskEncodes = 0;
  const shared = {toJSON: () => { rosterEncodes++; return ['a','b']; }};
  const tasks = [{status:'running', toJSON: () => {taskEncodes++; return {title:'demo'};}}];
  const viewers = Array.from({length:32}, (_,i) => new RemoteView('user-'+i, true));
  const batch = new RemoteBatch();
  for (const view of viewers) {
    const id = view.agent + '"';
    const frame = JSON.parse(view.next(id, {orgNodes:shared, lines:[id]}, tasks, 1, batch));
    assert.equal(frame.viewer, id);
    assert.deepEqual(frame.body.lines,[id]);
    assert.deepEqual(frame.body.tasks,[{title:'demo'}]);
    assert.equal(view.pending, false);
  }
  assert.equal(rosterEncodes, 1);
  assert.equal(taskEncodes, 1);
  const view = viewers[0];
  assert.deepEqual(JSON.parse(view.next('a', {orgNodes:shared, lines:['edited']},tasks,2)).body.changes, {lines:['edited']});
  assert.equal(rosterEncodes, 2);
});
