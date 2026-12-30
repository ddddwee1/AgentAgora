import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { openWorkspace } from '../packages/core/dist/index.js';
import { AgoraDaemonClient, AgoraDaemonServer } from '../packages/daemon/dist/index.js';
import { RemoteSession, remoteArgs } from '../packages/cli/dist/tui/remote.js';

test('the shared task panel confirms only the reviewed interruption and never resumes the task', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ag-stop-'));
  const workspaceId = 'project', socketPath = join(root,'s');
  const turns = vi.fn();
  const org = openWorkspace({workspaceId,rootDir:root,dbPath:join(root,'state.sqlite'),
    providers:{'codex-app-server':new ScriptedMockAdapter({onTurn:turns})}});
  const {store} = org;
  const server = new AgoraDaemonServer({socketPath,enableRoleMcp:false});
  server.registerWorkspace(org);
  const client = new AgoraDaemonClient(socketPath);
  t.onTestFinished(async () => {
    client.close();
    await server.stop();
    await org.shutdown();
    rmSync(root,{recursive:true,force:true});
  });
  const {waveId} = store.createWave({goal:'check'});
  const {taskId,revision} = store.createTask({projectId:'main',waveId,title:'check',assignee:'chief',
    acceptanceCriteria:'ok',targetDir:root,status:'running'});
  const {attemptId} = store.createAttempt({taskId,taskRevision:revision,executorAgentId:'chief',turnId:'first'});
  const intentId = 'intent-1';
  const {writeGeneration} = org.lockManager.acquire({taskId,attemptId,intentId,targetDir:root,holderAgentId:'chief'});
  store.createExecutionIntent({taskId,attemptId,intentId,targetDir:root,writeGeneration});
  store.updateExecutionIntent(intentId,{status:'dispatched'});
  org.reconciliationManager.markNeedsReconciliation(intentId,'unknown');
  await server.start();

  // Neither a typed command nor an unattached client can confirm or inspect local details.
  assert.throws(()=>remoteArgs(['confirm-stopped',taskId]));
  const args={workspaceId,taskId,operatorId:'remote:phone',commandId:'cmd-1',revision,intentIds:[intentId]};
  client.expectedGeneration=org.buildWorkspaceSnapshot().generationId;
  await assert.rejects(client.request('task.web_confirm_stopped',args),/分享/);
  const {snapshot}=await client.attach({workspaceId,subscribe:true,view:'tui'});
  client.expectedGeneration=snapshot.generationId;
  for(const patch of [{operatorId:'cli'},{actorKey:'user:cli'},{taskId:'archive-old'},{hold:false},
    {workspaceId:'other'},{intentIds:[]}])
    await assert.rejects(client.request('task.web_confirm_stopped',{...args,...patch}));
  await assert.rejects(client.request('task.confirm_stopped',{workspaceId,taskId,operatorId:'remote:phone'}),/本机/);
  await assert.rejects(client.request('task.web_confirm_stopped',{...args,revision:revision+1}),/变化/);
  await assert.rejects(client.request('task.web_confirm_stopped',{...args,intentIds:['previous']}),/变化/);

  const session=new RemoteSession({getViewState:()=>({workspaceId,tasks:[{taskId}]})},client,
    async()=>assert.fail('not a command'));
  const replies=[];
  session.share='shared';
  session.socket={readyState:1,send:s=>replies.push(JSON.parse(s).body)};
  session.viewers.set('page',{});
  session.devices.set('page','phone');
  let n=0;
  async function send(body,type='action') {
    const id=String(++n);
    await session.handle('page',type,{id,...body});
    assert.equal(replies.at(-1).id,id);
    return replies.at(-1);
  }
  const read=async()=>(await send({panel:{taskId}},'history')).panel;
  const panel=await read();
  assert.ok(panel.stopTicket);
  assert.equal(panel.private,undefined);
  assert(!JSON.stringify(panel).includes(root));
  const stale={taskId,ticket:panel.stopTicket};
  session.viewers.set('page',{});
  assert.equal((await send({confirmStopped:stale})).ok,false);
  const confirmStopped={taskId,ticket:(await read()).stopTicket};
  assert.equal((await send({confirmStopped,args:['resume',taskId]})).ok,false);
  assert.equal((await send({confirmStopped},'history')).ok,false);
  assert.equal((await send({confirmStopped:{...confirmStopped,taskId:'other'}})).ok,false);
  const running=vi.spyOn(org.jobs,'stillRunning').mockReturnValueOnce(true);
  const blocked=await send({confirmStopped});
  assert.equal(blocked.ok,false);
  assert.match(blocked.message,/仍在运行/);
  assert.equal(org.lockManager.inspect(root).status,'reconciliation_protected');
  assert.equal(store.getTask(taskId).status,'needs_reconciliation');
  running.mockRestore();

  const fresh={taskId,ticket:(await read()).stopTicket};
  const result=await send({confirmStopped:fresh});
  assert.equal(result.ok,true);
  assert.match(result.message,/保持暂停/);
  assert.equal((await send({confirmStopped:fresh})).ok,false);
  assert.equal(store.getTask(taskId).status,'paused');
  assert.equal(org.lockManager.inspect(root),null);
  assert.equal(turns.mock.calls.length,0);
  const after=await read();
  assert.equal(after.stopTicket,undefined);
  assert.deepEqual(after.interrupted,[]);
  assert.ok(after.timeline.some(e=>e.label==='已确认停止，任务保持暂停'));
  const settled=store.listEventsAfter(0).filter(e=>e.eventType==='reconciliation.completed');
  assert.deepEqual(settled.map(e=>e.payload.actorKey),['user:remote:phone']);
});
