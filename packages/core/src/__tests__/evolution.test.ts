import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace } from '../workspace.js';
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
  const { store, evolution, knowledgeService: kb } = org;
  const doc = kb.proposeL1(pm, 'verified', { title: 'Vault note', kind: 'finding', body: 'verified text' }).entry;
  kb.proposeL1(editor, 'draft', { title: 'draft', kind: 'finding', body: 'not exported' });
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
    knowledgeOps: [{ sourceProjectId: 'core', entryId: doc.entry.id, snapshotHash: doc.snapshotHash, action: 'promote_l1_5' }] };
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
  expect(kb.search(f.chief, { scope: 'workspace' })).toEqual([expect.objectContaining({ layer: 'L1.5' })]);
  expect(org.l1Vault.listEntries('core')).toHaveLength(0);
  expect(readFileSync(f.configFile, 'utf8')).toContain('personal setting');
  const again = await f.restart();
  expect(again.store.getProject('core')?.epoch).toBe(2);
  expect(again.store.getPrincipal('docs/pm')?.active).toBe(true);
  expect(again.knowledgeService.read(f.chief, { entryId: doc.entry.id })?.body).toContain('verified text');
  expect(again.evolution.summary()).toBeUndefined();
});

it('drains prior work, rejects new assignments, restores a paused source on cancel and detects config changes', async () => {
  const f = fixture();
  const { org } = f, { store, evolution } = org;
  const waveId = store.createWave({ goal: 'g', budget: org.config.runtime.waveBudget }).waveId;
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

it('rolls back renamed vaults and YAML when a cutover fails inside its database transaction', async () => {
  const f = fixture();
  const { org } = f;
  const before = readFileSync(f.configFile, 'utf8');
  const doc = org.knowledgeService.proposeL1(f.pm, 'kb', { title: 'Keep', kind: 'finding', body: 'mine' }).entry;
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
  expect(org.l1Vault.readEntry('core', doc.entry.id)?.snapshotHash).toBe(doc.snapshotHash);
  expect(org.policyGate.assertPrincipalActive(f.pm).generation).toBe(1);
});

it('recovers a persisted committing journal at boot without replaying the original requests', async () => {
  const f = fixture(), { store, evolution } = f.org;
  const id = evolution.preview({ ...split, offboarding: 'skip' }).reorgId!;
  await evolution.start(id, 'user:test');
  const record = store.reorgRecord<{reorgId:string;phase:string;createdAt:number}>(id)!;
  const previous = readFileSync(f.configFile, 'utf8'), output = 'projects: {}\n';
  const from = join(f.root, 'projects/core/vault'), to = join(f.root, 'projects/core/archive/epoch-1');
  mkdirSync(from, { recursive: true });
  mkdirSync(dirname(to), { recursive: true });
  store.saveReorg({ ...record, phase: 'committing', journal: { stage: join(f.root, '.stage'), moves: [[from, to]],
    file: f.configFile, previous, output } });
  renameSync(from, to);
  writeFileSync(f.configFile, output);
  const again = await f.restart();
  expect(again.evolution.status(id)?.phase).toBe('failed');
  expect(again.store.getProject('core')?.status).toBe('active');
  expect(existsSync(from)).toBe(true);
  expect(readFileSync(f.configFile, 'utf8')).toBe(previous);
});

it('scopes knowledge nominations and prevents workspace proposals being published as global assets', async () => {
  const f = fixture(), { library, knowledgeService: kb } = f.org;
  const note = { id: 'rule', kind: 'decision' as const, title: 'Rules', body: 'review' };
  kb.proposeL1(f.pm, 'write', note);
  await expect(library.manage(f.editor, 'bad', 'knowledge', { action: 'write_workspace', ...note })).rejects.toThrow();
  await library.manage(f.pm, 'nom', 'knowledge', { action: 'nominate_workspace', entryId: note.id });
  const p = f.org.store.listKbPromotionProposals()[0]!;
  expect(p.targetScope).toBe('workspace');
  await expect(kb.reviewL2Promotion(f.chief, 'wrong', { proposalId: p.proposalId, verdict: 'approve' })).rejects.toThrow();
  await library.manage(f.chief, 'approve', 'knowledge', { action: 'review_workspace_promotion', proposalId: p.proposalId, verdict: 'approve' });
  expect(kb.search(f.editor, { scope: 'all' }).map(d => d.layer)).toEqual(['L1','L1.5']);
  expect(kb.read(f.chief, { entryId: note.id })?.scope).toBe('workspace');
  await library.manage(f.chief, 'nom2', 'knowledge', { action: 'nominate_l2', entryId: note.id });
  expect(f.org.store.listKbPromotionProposals().find(row => row.targetScope === 'global')).toMatchObject({ sourceScope: 'workspace', targetScope: 'global' });
});

it('executes a shared tool only after pinned self-test and stops on revocation', async () => {
  const f = fixture(), { library, toolService: tools } = f.org;
  const spec = { name: 'test-tool', version: '1.0.0' };
  await tools.registerL1(f.pm, 'reg', { manifest: { ...spec, summary: 'test', runtime: 'node', entry: 'run.mjs', testEntry: 'test.mjs',
    permissions: { filesystem: 'none', network: false }, inputSchema: { type: 'object' }, timeoutSec: 5 },
    files: { 'run.mjs': `import {readFileSync} from 'node:fs';
      let isolated = false;
      try { readFileSync(${JSON.stringify(f.configFile)}); } catch { isolated = true; }
      console.log(JSON.stringify({isolated}));`, 'test.mjs': 'console.log(1)' } });
  tools.reviewL1(f.pm, 'verify', { ...spec, verdict: 'verified' });
  await library.manage(f.pm, 'nom', 'tool', { action: 'nominate_workspace', ...spec });
  const proposalId = f.org.store.listToolPromotionProposals()[0]!.proposalId;
  const approve = library.manage(f.chief, 'approve', 'tool', { action: 'review_workspace_promotion', proposalId, verdict: 'approve' });
  if (process.platform !== 'darwin' && !existsSync('/usr/bin/bwrap')) {
    await expect(approve).rejects.toThrow(/隔离/);
    return;
  }
  await approve;
  expect(tools.inspect(f.chief, spec)?.layer).toBe('L1.5');
  expect((await tools.run(f.chief, { ...spec, input: {} })).output).toEqual({ isolated: true });
  expect(tools.inspect(f.pm, spec)?.layer).toBe('L1');
  await library.manage(f.chief, 'revoke', 'tool', { action: 'revoke_workspace', ...spec });
  await expect(tools.run(f.chief, spec)).rejects.toThrow(/已撤回/);
});

it('merges projects and retires obsolete PM, preserving selected knowledge but separating DM history', async () => {
  const f = fixture(), { evolution, store } = f.org;
  const first = evolution.preview({ ...split, offboarding: 'skip' }).reorgId!;
  await evolution.start(first, 'user:test');
  evolution.allocate(first, briefs);
  await evolution.commit(first);
  const pm = store.getPrincipal('docs/pm')!;
  const note = f.org.knowledgeService.proposeL1(pm, 'guide', { title: 'Manual', kind: 'playbook', body: 'shared decision' }).entry;
  store.appendChannelMessage({ scopeId: 'pm-dm:core__docs', body: 'previous', fromActor: 'agent:docs/pm' });
  const combined = evolution.preview({ kind: 'merge', sources: ['core','docs'], offboarding: 'skip',
    targets: [{ projectId: 'core', rootDir: '.', focusPaths: ['lib','docs'] }] }).reorgId!;
  await evolution.start(combined, 'user:test');
  const move = { sourceProjectId: 'docs', targetProjectId: 'core', action: 'copy', entryId: note.entry.id };
  expect(() => evolution.allocate(combined, { onboardingBriefs: { core: 'new' }, knowledgeOps: [{ ...move, snapshotHash: 'bad' }] })).toThrow();
  evolution.allocate(combined, { onboardingBriefs: { core: 'new' }, knowledgeOps: [{ ...move, snapshotHash: note.snapshotHash }] });
  await evolution.commit(combined);
  expect(store.getProject('core')?.epoch).toBe(3);
  expect(store.getProject('docs')?.status).toBe('archived');
  expect(store.getPrincipal('docs/pm')?.active).toBe(false);
  expect(f.org.l1Vault.readEntry('core', note.entry.id)?.body).toContain('shared decision');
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
  const wave = org.store.createWave({ goal: 'temporary', budget: org.config.runtime.waveBudget });
  org.ensureRequestedWorkers(wave.waveId, f.pm, ['core/helper']);
  org.store.updateWave(wave.waveId, { status: 'cancelled', cancelledByUser: true });
  const again = await f.restart();
  expect(again.store.getPrincipal('core/helper')).toMatchObject({ active: false, tenure: 'ephemeral', generation: 2 });
  expect(again.store.getPrincipal('core/editor')).toMatchObject({ active: true, tenure: 'persistent', generation: 1 });
});
