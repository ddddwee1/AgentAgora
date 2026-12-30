import { expect, it, onTestFinished } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace, reopenWorkspace } from '../workspace.js';
import { prepareSession, sessionVersion } from '../session.js';
import { addWorker } from './reliability-fixtures.js';

async function fixture(version?:string){
  const dir=mkdtempSync(join(tmpdir(),'agora-version-')), rootDir=join(dir,'project');
  mkdirSync(rootDir);
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const options={rootDir,workspaceId:'sample',dbPath:join(dir,'state.sqlite'),
    providers:{'codex-app-server':new ScriptedMockAdapter({onTurn:async()=>{throw Error("unexpected dispatch")}})}};
  const old=openWorkspace(options), {store}=old;
  addWorker(old,'worker');
  store.createWave({waveId:'w',goal:'old goal'});
  store.createTask({waveId:'w',taskId:'t',title:'pending',assignee:'worker',projectId:'main',acceptanceCriteria:'never replay'});
  old.sendChannelMessage({fromActor:'user:cli',toAgentId:'worker',scopeId:'project:main',body:'old'});
  store.setSetting('resource:t',{name:'lab',access:'exclusive'});
  const a=store.createAttempt({taskId:'t',taskRevision:1,turnId:'old',executorAgentId:'worker'});
  const e=store.createExecutionIntent({taskId:'t',attemptId:a.attemptId,intentId:'old',targetDir:rootDir,writeGeneration:1,hostSessionId:'old'});
  store.updateExecutionIntent(e.intentId,{status:'dispatched'});
  store.setSetting('upgrade.resume',{id:'pending',waves:['w']});
  store.setSetting('session.version',version);
  await old.shutdown();
  return {dir,options,archives:join(dir,'archives')};
}

it.each([undefined,'0.45.0'])('archives %s before recovery, then reopens only the new session',async version=>{
  const {options,archives}=await fixture(version);
  // Crash between the durable switch and first model initialization.
  if(version)prepareSession(options.dbPath,options.workspaceId);
  const org=reopenWorkspace(options);
  const {store}=org;
  expect(store.listTasks()).toEqual([]);
  expect(store.listDirectoryLocks()).toEqual([]);
  expect(store.listExecutionIntents()).toEqual([]);
  expect(store.heldResources()).toEqual([]);
  expect(org.lockManager.pendingDirectory(options.rootDir)).toBe(true);
  expect(org.lockManager.pendingDirectory(archives)).toBe(false);
  expect(store.resourceConflict({name:'lab',access:'exclusive'},'other')?.uncertain).toBe(true);
  expect(org.scheduler.getStatusSnapshot(store).execution.active).toBe(0);
  expect(store.listWaves()).toEqual([]);
  expect(store.getSetting('upgrade.resume')).toBeUndefined();
  expect(store.listPrincipals().map(p=>p.agentId)).toEqual(['chief']);
  expect(store.listInboxDeliveries({})).toEqual([]);
  const [id]=readdirSync(archives);
  const old=new DatabaseSync(join(archives,id!,'snapshot.sqlite'),{readOnly:true});
  expect(old.prepare('SELECT task_id FROM tasks').get()?.task_id).toBe('t');
  old.close();
  const session=store.getSetting('session.id');
  store.appendChannelMessage({scopeId:'root',fromActor:'user:cli',body:'new'});
  await org.shutdown();
  const again=openWorkspace(options);
  expect(again.store.getSetting('session.version')).toBe(sessionVersion);
  expect(again.store.getSetting('session.id')).toBe(session);
  expect(again.store.listChannelMessages('root').map(m=>m.body)).toEqual(['new']);
  expect(readdirSync(archives)).toEqual([id]);
  await again.shutdown();
});

it('leaves the old database intact if archival cannot complete',async()=>{
  const {options,archives}=await fixture();
  writeFileSync(archives,'occupied');
  expect(()=>openWorkspace(options)).toThrow();
  const db=new DatabaseSync(options.dbPath,{readOnly:true});
  expect(db.prepare('SELECT task_id FROM tasks').get()?.task_id).toBe('t');
  db.close();
  expect(readFileSync(archives,'utf8')).toBe('occupied');
});
