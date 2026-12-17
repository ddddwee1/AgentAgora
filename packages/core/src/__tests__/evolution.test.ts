import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace } from '../workspace.js';
import { readLibrary } from '../library.js';
import { ManualClock } from '../clock.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'org-test-'));
  const configFile = join(root, 'agora.config.yaml');
  mkdirSync(join(root, 'lib'));
  writeFileSync(configFile, '# personal setting\nprojects:\n  core:\n    rootDir: .\n    focusPaths: [lib]\n    workers: {editor: {adapter: codex-app-server}}\n');
  const turns = vi.fn<ScriptedTurnHandler>(async ctx => ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId,
    turnId: ctx.turnId, finalText: 'Handover notes', timestamp: 100 }));
  const mock = new ScriptedMockAdapter({ onTurn: turns });
  const launch = () => openWorkspace({ workspaceId: 'org', rootDir: root, dbPath: join(root, 'state.sqlite'),
    configFile, clock: new ManualClock(), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  let org = launch();
  onTestFinished(async () => { await org.shutdown(); rmSync(root, { recursive: true, force: true }); });
  const principal = (id: string) => org.store.getPrincipal(id)!;
  return { configFile, root, get org() { return org; }, turns, mock,
    async restart() { await org.shutdown(); org = launch(); return org; },
    chief: principal('chief'), pm: principal('core/pm'), editor: principal('core/editor') };
}
const split = { kind: 'split', sources: ['core'], targets: [
  { projectId: 'core', rootDir: '.', focusPaths: ['lib'], workers: { editor: { adapter: 'codex-app-server' } } },
  { projectId: 'docs', rootDir: '.', focusPaths: ['docs'] },
] };
const briefs = { onboardingBriefs: { core: 'Own the code', docs: 'Own the docs' } };

it('splits with the same ID, a new PM generation and pinned handovers, including after restart', async () => {
  const f = fixture();
  const { org, pm, editor } = f;
  const {store,evolution} = org;
  const notes = join(f.root,'.agora','knowledge');
  mkdirSync(notes,{recursive:true});
  writeFileSync(join(notes,'guide.md'),'verified text');
  store.upsertBoardItem({ scopeId: 'project:core', itemId: 'topic', content: { ok: true }, updatedBy: 'agent:core/pm' });
  store.appendChannelMessage({ scopeId: 'project:core', body: 'old message', fromActor: 'agent:core/pm' });
  const contract = { contractId: 'public', publisherProjectId: 'core', publishedByAgentId: 'core/pm', schemaPayload: '{}' };
  store.publishContract(contract);
  const id = evolution.preview(split).reorgId!;
  expect(() => evolution.inspect(id)).toThrow();
  await evolution.start(id, 'user:test');
  expect(evolution.summary()).toMatchObject({ phase: 'coordinating', offboarded: 1 });
  expect(f.turns).toHaveBeenCalledTimes(1);
  const view = evolution.inspect(id);
  expect(JSON.stringify(view)).not.toMatch(/not exported|old message/);
  expect(view.reports.core).toMatchObject({ status: 'completed' });
  expect(() => evolution.allocate(id, briefs)).toThrow(/契约/);
  const allocation = { ...briefs, contractTransfers: [{ contractId: 'public', targetProjectId: 'docs' }],
    boardCarryovers: [{ sourceProjectId: 'core', itemId: 'topic', targetProjectId: 'docs', revision: 1 }],
  };
  evolution.allocate(id, allocation);
  expect((await evolution.commit(id))?.phase).toBe('committed');
  expect(store.getProject('core')).toMatchObject({ epoch: 2, status: 'active', focusPaths: ['lib'] });
  expect(store.getPrincipal('core/pm')?.generation).toBe(pm.generation + 1);
  expect(store.getPrincipal('core/editor')?.generation).toBe(editor.generation + 1);
  expect(() => org.policyGate.assertPrincipalActive(pm)).toThrow();
  expect(store.getSessionCheckpoint('org:core/pm')).toBeNull();
  expect(store.listInboxDeliveries({recipientAgentId:'docs/pm', status:'queued'})).toMatchObject([
    {body:expect.stringContaining('Own the docs'), scope:'project:docs', generation:store.getPrincipal('docs/pm')!.generation},
  ]);
  expect(store.getBoardItem('project:core', 'topic')).toBeNull();
  expect(store.getBoardItem('project:docs', 'topic')?.content).toEqual({ ok: true });
  expect(store.listChannelMessages('project:core', 5, org.policyGate.channelStart('project:core')).map(m => m.body))
    .toEqual([expect.stringContaining('epoch=2')]);
  expect(() => store.publishContract(contract)).toThrow(/契约/);
  expect(store.publishContract({ ...contract, publisherProjectId: 'docs', publishedByAgentId: 'docs/pm' }).revision).toBe(2);
  expect(store.getContract('public', 1)?.publisherProjectId).toBe('core');
  expect(readFileSync(f.configFile, 'utf8')).toContain('personal setting');
  const again = await f.restart();
  expect(again.store.getProject('core')?.epoch).toBe(2);
  expect(again.store.getPrincipal('docs/pm')?.active).toBe(true);
  expect(readFileSync(join(notes,'guide.md'),'utf8')).toBe('verified text');
  expect(again.evolution.summary()).toBeUndefined();
});

it('drains prior work, rejects new assignments, restores a paused source on cancel and detects config changes', async () => {
  const f = fixture();
  const { org } = f, { store, evolution } = org;
  const waveId = store.createWave({ goal: 'g' }).waveId;
  const spec = { waveId, title: 'read', acceptor: 'chief', projectId: 'core', assignee: 'core/pm', acceptanceCriteria: 'ok' };
  store.createTask(spec);
  store.updateProjectStatus('core', 'paused');
  const id = evolution.preview(split).reorgId!;
  await evolution.start(id, 'user:test');
  expect(evolution.summary()?.blockers).toHaveLength(1);
  expect(() => store.createTask(spec)).toThrow(/重组/);
  expect(() => evolution.preview(split)).toThrow();
  expect((await f.restart()).evolution.summary()?.phase).toBe('draining');
  f.org.evolution.cancel(id);
  expect(f.org.store.getProject('core')?.status).toBe('paused');
  const next = f.org.evolution.preview(split).reorgId!;
  writeFileSync(f.configFile, 'projects: {}');
  await expect(f.org.evolution.start(next, 'user:test')).rejects.toThrow(/配置/);
  expect(() => f.org.evolution.preview({ ...split, targets: [{ projectId: 'core', rootDir: '..' }, split.targets[1]] })).toThrow();
});

it('rolls back YAML without changing files when a cutover fails inside its database transaction', async () => {
  const f = fixture();
  const { org } = f;
  const before = readFileSync(f.configFile, 'utf8');
  writeFileSync(join(f.root,'reference.md'),'mine');
  const id = org.evolution.preview({ ...split, offboarding: 'skip' }).reorgId!;
  await org.evolution.start(id, 'user:test');
  org.evolution.allocate(id, briefs);
  const fail = vi.spyOn(org, 'registerAgent').mockImplementationOnce(() => { throw new Error('fault injection'); });
  await expect(org.evolution.commit(id)).rejects.toThrow('fault injection');
  fail.mockRestore();
  expect(org.evolution.status(id)?.phase).toBe('failed');
  expect(readFileSync(f.configFile, 'utf8')).toBe(before);
  expect(org.store.getProject('core')).toMatchObject({ status: 'active', epoch: 1 });
  expect(org.store.getProject('docs')).toBeNull();
  expect(readFileSync(join(f.root,'reference.md'),'utf8')).toBe('mine');
  expect(org.policyGate.assertPrincipalActive(f.pm).generation).toBe(1);
});

it('recovers a persisted committing journal at boot without replaying the original requests', async () => {
  const f = fixture(), { store, evolution } = f.org;
  const id = evolution.preview({ ...split, offboarding: 'skip' }).reorgId!;
  await evolution.start(id, 'user:test');
  const record = store.reorgRecord<{reorgId:string;phase:string;createdAt:number}>(id)!;
  const previous = readFileSync(f.configFile, 'utf8'), output = 'projects: {}\n';
  store.saveReorg({ ...record, phase: 'committing', journal: {
    file: f.configFile, previous, output } });
  writeFileSync(f.configFile, output);
  const again = await f.restart();
  expect(again.evolution.status(id)?.phase).toBe('failed');
  expect(again.store.getProject('core')?.status).toBe('active');
  expect(readFileSync(f.configFile, 'utf8')).toBe(previous);
});

it('merges projects and retires obsolete PM, preserving local files but separating DM history', async () => {
  const f = fixture(), { evolution, store } = f.org;
  const first = evolution.preview({ ...split, offboarding: 'skip' }).reorgId!;
  await evolution.start(first, 'user:test');
  evolution.allocate(first, briefs);
  await evolution.commit(first);
  const pm = store.getPrincipal('docs/pm')!;
  writeFileSync(join(f.root,'guide.md'),'shared decision');
  store.appendChannelMessage({ scopeId: 'pm-dm:core__docs', body: 'previous', fromActor: 'agent:docs/pm' });
  const combined = evolution.preview({ kind: 'merge', sources: ['core','docs'], offboarding: 'skip',
    targets: [{ projectId: 'core', rootDir: '.', focusPaths: ['lib','docs'] }] }).reorgId!;
  await evolution.start(combined, 'user:test');
  evolution.allocate(combined, { onboardingBriefs: { core: 'new' } });
  await evolution.commit(combined);
  expect(store.getProject('core')?.epoch).toBe(3);
  expect(store.getProject('docs')?.status).toBe('archived');
  expect(store.getPrincipal('docs/pm')?.active).toBe(false);
  expect(readFileSync(join(f.root,'guide.md'),'utf8')).toBe('shared decision');
  expect(() => f.org.policyGate.assertCanSendMessage(store.getPrincipal('core/pm')!, 'pm-dm:core__docs')).toThrow();
  expect(store.listChannelMessages('pm-dm:core__docs', 30, f.org.policyGate.channelStart('pm-dm:core__docs'))).toHaveLength(0);
});

it('continues past an unavailable offboarding model and reopens a resident session when generation changes', async () => {
  const f = fixture();
  const open = vi.spyOn(f.mock, 'openSession');
  const close = vi.spyOn(f.mock, 'closeSession');
  await f.org.dispatchCoordinationTurn(f.pm.agentId, { prompt: 'ping' });
  f.org.store.bumpPrincipalGeneration(f.pm.agentId);
  await f.org.dispatchCoordinationTurn(f.pm.agentId, { prompt: 'ping again' });
  expect(open).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalled();
  expect(open.mock.calls[1]?.[0].principal.generation).toBe(2);
  vi.spyOn(f.org, 'dispatchCoordinationTurn').mockRejectedValueOnce(new Error('model unavailable'));
  const id = f.org.evolution.preview(split).reorgId!;
  await f.org.evolution.start(id, 'user:test');
  expect(f.org.evolution.inspect(id).reports.core?.status).toBe('degraded');
  f.org.evolution.cancel(id);
  expect(f.org.store.getProject('core')?.status).toBe('active');
});

it('checks persistent membership and task retirement after reconciliation and on restart', async () => {
  const f = fixture(), { org } = f;
  const wave = org.store.createWave({ goal: 'temporary' });
  org.ensureRequestedWorkers(wave.waveId, f.pm, ['core/helper']);
  org.store.updateWave(wave.waveId, { status: 'cancelled', cancelledByUser: true });
  const again = await f.restart();
  expect(again.store.getPrincipal('core/helper')).toMatchObject({ active: false, tenure: 'ephemeral', generation: 2 });
  expect(again.store.getPrincipal('core/editor')).toMatchObject({ active: true, tenure: 'persistent', generation: 1 });
});

it('reads project and local files without executing them or traversing symlinks', async () => {
  const f = fixture();
  const dir = join(f.root,'.agora'), shared = join(f.root,'shared');
  vi.stubEnv('AGORA_COMMONS_DIR', shared);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const section of ['tools', 'skills/lint', 'knowledge']) mkdirSync(join(dir,section),{recursive:true});
  mkdirSync(join(shared, 'knowledge'),{recursive:true});
  writeFileSync(join(shared,'knowledge','note.md'),'shared');
  writeFileSync(join(dir,'knowledge','note.md'),'local');
  writeFileSync(join(dir,'tools','run.sh'),'touch unwanted');
  writeFileSync(join(dir,'skills','lint','SKILL.md'),'lint');
  symlinkSync(shared,join(dir,'skills','escape'));
  symlinkSync(f.configFile,join(dir,'knowledge','config'));
  const read = (path:string) => readLibrary(f.org,{path},f.pm);
  expect(await readLibrary(f.org,{},f.pm)).toMatchObject({files:['knowledge/note.md','skills/lint/SKILL.md','tools/run.sh']});
  expect(await readLibrary(f.org,{query:'LINT'},f.pm)).toMatchObject({total:1});
  expect(await read('knowledge/note.md')).toMatchObject({content:'local'});
  expect(await read('tools/run.sh')).toMatchObject({content:'touch unwanted'});
  expect(await readLibrary(f.org,{scope:'local',path:'knowledge/note.md'},f.pm)).toMatchObject({content:'shared'});
  writeFileSync(join(dir,'knowledge','big'),Buffer.alloc(128 * 1024 + 1, 65));
  writeFileSync(join(dir,'knowledge','binary'),'a\0b');
  for (const p of ['skills/escape/knowledge/note.md','knowledge/config','knowledge/big','knowledge/binary',
    'knowledge/../../agora.config.yaml','tools/.env','/etc/hosts','skills/lint']) await expect(read(p)).rejects.toThrow();
  await expect(readLibrary(f.org,{projectId:'other'},f.pm)).rejects.toThrow(/\u81ea\u5df1\u7684\u9879\u76ee/);
});

it('uses only the assigned worktree for drafts and rejects cleanup during a read', async () => {
  const {org, root, editor} = fixture();
  const {store} = org;
  const waveId = store.createWave({goal:'Review a draft'}).waveId;
  const worktreePath = join(root,'copy');
  const agentId = editor.agentId, projectId = 'core';
  const {taskId} = store.createTask({waveId,title:'Review',assignee:agentId,projectId,acceptor:'core/pm',
    acceptanceCriteria:'review',targetDir:join(worktreePath,'lib')});
  const {worktreeId} = store.createWorktreeRecord({taskId,agentId,projectId,worktreePath,repoRoot:root,
    branchName:'draft',baseCommitSha:'a'.repeat(40)});
  const active = vi.spyOn(org,'getActiveExecutionContextForAgent').mockReturnValue({
    taskId, waveId, attemptId:'attempt',turnId:'turn',
  });
  const write = (base:string, body:string) => {
    const notes = join(base,'.agora','knowledge');
    mkdirSync(notes,{recursive:true});
    writeFileSync(join(notes,'note.md'),body);
  };
  write(root,'主目录');
  write(join(worktreePath,'lib'),'限定子目录');
  const query = () => readLibrary(org,{scope:'project',action:'search',query:'目录'},editor);
  expect(await query()).toMatchObject({checkout:'worktree',available:false,hits:[]});
  write(worktreePath,'任务目录');
  expect(await query()).toMatchObject({checkout:'worktree',hits:[{excerpt:'任务目录'}]});
  const reading = query();
  store.updateWorktreeRecord(worktreeId,{status:'removed'});
  await expect(reading).rejects.toThrow(/工作副本/);
  await expect(query()).rejects.toThrow(/工作副本/);
  active.mockRestore();
  expect(await query()).toMatchObject({hits:[{excerpt:'主目录'}]});
});
