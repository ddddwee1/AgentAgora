import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RemoteBatch, RemoteView, stateFrames } from '../../packages/cli/dist/tui/remote-state.js';
import { WorkspaceStateStore } from '../../packages/core/dist/index.js';
import { stateReceiver } from '../public/sync.js';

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
  t.after(() => {store.close(); rmSync(dir, {recursive:true,force:true});});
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
