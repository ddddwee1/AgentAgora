import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { acceptedDependencyResults, AgoraOrchestrator, ManualClock, PolicyForbiddenError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { expect, it, vi } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

it.each(['pass', 'revise', 'unchanged'])('uses one task for author and assigned read-only reviewer (%s)', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'agora-peer-'));
  const workspaceId = 'peer-test';
  const clock = new ManualClock(1_760_000_000_000);
  const auth = new AgentTokenAuthority('local-peer-review-test');
  const turns: string[] = [];
  const prompts: string[] = [];
  let router!: RoleScopedMcpRouter;
  let taskId = '';
  let artifactId = '';
  let receipt = '';
  let denied = 0;
  let reviews = 0;
  const errors: unknown[] = [];
  const mock = new ScriptedMockAdapter({ onTurn: async ctx => {
    try {
      const id = ctx.hostSessionId.split(':').at(-1)!;
      const token = auth.issue(orch.store.getPrincipal(id)!);
      turns.push(id);
      prompts.push(ctx.prompt);
      if (id === 'p/author') {
        const versionRef = mode === 'unchanged' ? 'v1' : 'v' + (reviews + 1);
        const sub = router.callTool(token, 'agora_handoff', {
          action: 'submit_artifact', versionRef, checksPassed: true, evidence: 'test evidence',
        }) as { artifact: { artifactId: string } };
        artifactId = sub.artifact.artifactId;
        receipt = JSON.stringify(sub);
      } else if (id === 'p/reviewer') {
        expect(router.listToolsForToken(token).map(t => t.name)).toEqual(['agora_handoff']);
        for (const blocked of [{ action: 'submit_artifact' }, { action: 'review_artifact', artifactId: 'other', verdict: 'accepted' }]) {
          expect(() => router.callTool(token, 'agora_handoff', blocked)).toThrow(PolicyForbiddenError);
          denied++;
        }
        reviews++;
        const reject = mode === 'unchanged' || (mode === 'revise' && reviews === 1);
        router.callTool(token, 'agora_handoff', {
          action: 'review_artifact', artifactId, verdict: reject ? 'rejected' : 'accepted', note: reject ? 'fix case A' : 'ok',
        });
      }
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: clock.now() });
    } catch (err) {
      errors.push(err);
      throw err;
    }
  } });
  const open = vi.spyOn(mock, 'openSession');
  const orch = new AgoraOrchestrator({ workspaceId, dbPath: ':memory:', clock, providers: { 'scripted-mock': mock } });
  try {
    const chief: AgentPrincipal = { workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'], fileScope: { projectRoots: [root], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    const pm = orch.topologyManager.createProject(chief, 'create', {
      projectId: 'p', name: 'Project', rootDir: root, engineKind: 'scripted-mock',
    }).pmPrincipal;
    for (const id of ['author', 'reviewer']) {
      orch.topologyManager.createWorker(pm, id, { agentId: 'p/' + id, engineKind: 'scripted-mock' });
    }
    const { waveId } = orch.store.createWave({ goal: 'deliver', budget: orch.config.runtime.waveBudget });
    router = new RoleScopedMcpRouter(orch, auth);
    const delegate = (reviewerWorkerId: string) => router.callTool(auth.issue(pm), 'agora_handoff', {
      action: 'delegate', assignee: 'p/author', reviewerWorkerId, waveId, title: 'deliver', acceptanceCriteria: 'deliver',
    }) as { task: { taskId: string } };
    expect(() => delegate('author')).toThrow(PolicyForbiddenError);
    expect(() => delegate('other/reviewer')).toThrow(PolicyForbiddenError);
    taskId = delegate('reviewer').task.taskId;
    await expect(orch.dispatchCoordinationTurn('p/reviewer', {
      prompt: '[COORD:REVIEW_ARTIFACT] artifactId=not-authorized', waveId,
    })).rejects.toThrow(PolicyForbiddenError);
    const summary = await orch.runWave(waveId, { maxTicks: 9 });
    expect(errors).toEqual([]);
    expect(orch.store.listTasks({ waveId })).toHaveLength(1);
    expect(turns).toEqual(mode === 'pass' ? ['p/author', 'p/reviewer'] : ['p/author', 'p/reviewer', 'p/author', 'p/reviewer']);
    expect(denied).toBe(reviews * 2);
    expect(receipt).not.toContain('test evidence');
    expect(prompts[1]).toContain('test evidence');
    expect(prompts[0]?.match(/deliver/g)).toHaveLength(1);
    if (mode !== 'pass') {
      expect(prompts[2]).toContain('fix case A');
      expect(prompts[3]).toContain('fix case A');
    }
    const opens = open.mock.calls.filter(([input]) => input.principal.agentId === 'p/reviewer');
    expect(opens).toHaveLength(reviews);
    for (const [input] of opens) {
      expect(input.permissionMode).toBe('plan');
      expect(input.principal.fileScope.writableRoots).toEqual([]);
    }
    expect(orch.store.getTask(taskId)?.status).toBe(mode === 'unchanged' ? 'paused' : 'succeeded');
    expect(summary.status).toBe(mode === 'unchanged' ? 'paused' : 'succeeded');
    expect(orch.activePeerArtifact('p/reviewer')).toBeUndefined();
    if (mode === 'unchanged') {
      expect(orch.buildWorkspaceSnapshot().tasks[0]?.reviewHold).toContain('同一版本');
      orch.waitGroupEngine.unpauseTask('user:op', 'resume', taskId);
      expect(orch.buildWorkspaceSnapshot().tasks[0]?.reviewHold).toBeUndefined();
      expect(orch.store.getTask(taskId)?.status).toBe('ready');
    }
  } finally {
    await orch.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

it('sends current results once and lets the requesting task retrieve only its adopted history', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agora-resume-'));
  const workspaceId = 'resume-history';
  const clock = new ManualClock(1_760_000_000_000);
  const auth = new AgentTokenAuthority('local-resume-history-test');
  let router!: RoleScopedMcpRouter;
  let token = '', oldRef = '', seen = '', old = '';
  let denied = false;
  const mock = new ScriptedMockAdapter({ onTurn: async ctx => {
    seen = ctx.prompt;
    const read = (evidenceRef: string) => router.callTool(token, 'agora_context', { evidenceRef }) as { evidence: string };
    old = read(oldRef).evidence;
    try { read('unrelated'); } catch (err) { denied = err instanceof PolicyForbiddenError; }
    ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: clock.now() });
  } });
  const orch = new AgoraOrchestrator({ workspaceId, dbPath: ':memory:', clock, providers: { 'scripted-mock': mock } });
  try {
    const chief: AgentPrincipal = { workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'], fileScope: { projectRoots: [root], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    const pm = orch.topologyManager.createProject(chief, 'project', {
      projectId: 'p', name: 'Project', rootDir: root, engineKind: 'scripted-mock',
    }).pmPrincipal;
    const worker = orch.topologyManager.createWorker(pm, 'worker', { agentId: 'p/w', engineKind: 'scripted-mock' }).worker;
    const store = orch.store;
    router = new RoleScopedMcpRouter(orch, auth);
    token = auth.issue(pm);
    const { waveId } = store.createWave({ goal: 'resume', budget: orch.config.runtime.waveBudget });
    const { taskId } = store.createTask({ waveId, projectId: 'p', assignee: pm.agentId,
      title: 'resume', acceptor: 'chief', acceptanceCriteria: 'ok' });
    for (const id of ['old', 'new', 'unrelated']) {
      const child = store.createTask({ taskId: id, waveId, projectId: 'p', assignee: worker.agentId,
        title: id, acceptor: pm.agentId, status: 'succeeded', acceptanceCriteria: 'ok' });
      const att = store.createAttempt({ taskId: id, taskRevision: child.revision, executorAgentId: worker.agentId, turnId: id });
      store.updateAttemptStatus(att.attemptId, 'succeeded');
      const art = store.createArtifact({ artifactId: id, taskId: id, attemptId: att.attemptId, kind: 'report',
        versionRef: 'version-' + id, evidence: ('result-' + id).repeat(600), checksPassed: true });
      store.recordArtifactVerdict(art.artifactId, 'accepted', 'agent:p/pm');
      if (id === 'unrelated') continue;
      const { waitGroupId } = store.createWaitGroup({ taskId, taskRevision: 1, originTurnId: 'origin-' + id,
        originTurnEnded: true, quorum: { mode: 'all', threshold: 1 }, deadlineAt: null });
      store.updateWaitGroup(waitGroupId, { status: 'satisfied' });
      for (let i = 0; i < 2; i++) {
        const dep = store.createDependency({ waitGroupId, requesterTaskId: taskId, targetTaskId: id,
          requesterAgentId: pm.agentId, handlerAgentId: pm.agentId, deadlineAt: null });
        store.updateDependency(dep.requestId, { stage: 'adopted' });
      }
      if (id === 'old') oldRef = art.artifactId;
      else store.insertUniqueResumeIntent({ taskId, taskRevision: 1, waitGroupId });
    }
    await orch.runWave(waveId, { maxTicks: 1 });
    const batch = acceptedDependencyResults(store, store.getTask(taskId)!,
      new Set(store.listWaitGroups({taskId}).map(group => group.waitGroupId)));
    expect(batch).toHaveLength(2);
    expect(batch.filter(row => 'evidenceRef' in row)).toHaveLength(1);
    expect(JSON.stringify(batch).length).toBeLessThan(8500);
    expect(seen).toContain('"evidenceRef":"old"');
    expect(seen).not.toContain('result-old');
    expect(seen.match(/result-new/g)).toHaveLength(600);
    expect(old).toBe('result-old'.repeat(600));
    expect(denied).toBe(true);
    expect(() => router.callTool(token, 'agora_context', { evidenceRef: oldRef })).toThrow(PolicyForbiddenError);
  } finally {
    await orch.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
