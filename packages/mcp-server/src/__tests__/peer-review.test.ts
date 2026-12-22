import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { acceptedDependencyResults, AgoraOrchestrator, ManualClock, PolicyForbiddenError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

it('keeps automatic results scoped to adoption and makes valid peer reports available on demand', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agora-resume-'));
  const workspaceId = 'resume-history';
  const clock = new ManualClock(1_760_000_000_000);
  const auth = new AgentTokenAuthority('local-resume-history-test');
  let router!: RoleScopedMcpRouter;
  let token = '', oldRef = '', seen = '', old = '';
  let index: unknown, recent:unknown, page: unknown, sibling = '', own = '', shared = '';
  const denied: string[] = [];
  const mock = new ScriptedMockAdapter({ onTurn: async ctx => {
    seen = ctx.prompt;
    const read = (evidenceRef: string) => router.callTool(token, 'agora_context', { evidenceRef }) as { evidence: string };
    old = read(oldRef).evidence;
    recent=router.callTool(token,'agora_context',{});
    index = router.callTool(token, 'agora_context', {view:'results'});
    sibling = read('unrelated').evidence;
    page = router.callTool(token,'agora_context',{evidenceRef:'unrelated',offset:123,limit:300});
    own = read('own').evidence;
    shared = read('shared').evidence;
    for (const ref of ['private','other-wave','other-project','stale','superseded','missing']) {
      try { read(ref); } catch (err) { if (err instanceof PolicyForbiddenError) denied.push(ref); }
    }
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
    const { waveId } = store.createWave({ goal: 'resume' });
    const { taskId } = store.createTask({ waveId, projectId: 'p', assignee: pm.agentId,
      title: 'resume', acceptanceCriteria: 'ok' });
    const previous = store.createWave({goal:'earlier'}).waveId;
    const other = orch.topologyManager.createProject(chief, 'project2', {
      projectId:'q',name:'Second',rootDir:root,engineKind:'scripted-mock',
    }).pmPrincipal;
    for (const id of ['old','new','unrelated','private','other-wave','other-project','shared','own','stale','superseded','a4','a3','a2','a1']) {
      const assignee = id === 'own' ? pm.agentId : ['shared','other-project'].includes(id) ? other.agentId : worker.agentId;
      const child = store.createTask({taskId:id, waveId:['own','other-wave'].includes(id) ? previous : waveId,
        projectId:assignee === other.agentId ? 'q' : 'p',assignee,
        helper:id === 'shared' ? {parent:taskId,parentRevision:1,action:'review'} : undefined,
        title: id, status: 'succeeded', acceptanceCriteria: 'ok' });
      const att = store.createAttempt({ taskId: id, taskRevision: child.revision, executorAgentId: assignee, turnId: id });
      store.updateAttemptStatus(att.attemptId, 'succeeded');
      const art = store.createArtifact({ artifactId: id, taskId: id, attemptId: att.attemptId, kind: 'report',
        versionRef: 'version-' + id, evidence: ('result-' + id).repeat(600), checksPassed: true });
      store.markArtifactDelivered(art.artifactId);
      if (id === 'private') store.setSetting('consult:' + id,{summarize:true});
      if (id === 'stale') store.updateTask(id,{bumpRevision:true});
      if (id === 'superseded') store.createArtifact({taskId:id,attemptId:att.attemptId,kind:'report',versionRef:'replacement',evidence:'pending',checksPassed:null});
      if (!['old','new','shared'].includes(id)) continue;
      const { waitGroupId } = store.createWaitGroup({ taskId, taskRevision: 1, originTurnId: 'origin-' + id,
        originTurnEnded: true, quorum: { mode: 'all', threshold: 1 }, });
      store.updateWaitGroup(waitGroupId, { status: 'satisfied' });
      for (let i = 0; i < 2; i++) {
        const dep = store.createDependency({ waitGroupId, requesterTaskId: taskId, targetTaskId: id,
          requesterAgentId: pm.agentId, handlerAgentId: pm.agentId, });
        store.updateDependency(dep.requestId, { stage: 'adopted' });
      }
      if (id === 'old') oldRef = art.artifactId;
      else if (id === 'new') store.insertUniqueResumeIntent({ taskId, taskRevision: 1, waitGroupId });
    }
    const before = store.listDependencies({requesterTaskId:taskId});
    await orch.runWave(waveId, { maxTicks: 1 });
    expect(store.listDependencies({requesterTaskId:taskId})).toEqual(before);
    const batch = acceptedDependencyResults(store, store.getTask(taskId)!,
      new Set(store.listWaitGroups({taskId}).map(group => group.waitGroupId)));
    expect(batch).toHaveLength(3);
    expect(batch.filter(row => 'evidenceRef' in row)).toHaveLength(3);
    expect(JSON.stringify(batch).length).toBeLessThan(1800);
    expect(seen).toContain('"evidenceRef":"old"');
    expect(seen).not.toContain('result-old');
    expect(seen).toContain('"evidenceRef":"new"');
    expect(seen).toContain('result-new');
    expect(seen.length).toBeLessThan(3000);
    expect(old).toBe('result-old'.repeat(600));
    expect(sibling).toBe('result-unrelated'.repeat(600));
    expect(page).toMatchObject({offset:123,total:sibling.length,evidence:sibling.slice(123,423)});
    expect(own).toBe('result-own'.repeat(600));
    expect(shared).toBe('result-shared'.repeat(600));
    expect(seen).not.toContain('unrelated');
    // Insertion order decides recency, including equal timestamps and non-monotonic task IDs.
    const order=['old','new','unrelated','shared','own','a4','a3','a2','a1'];
    expect(recent).toMatchObject({moreResults:'view=results',totalResults:order.length,
      results:order.slice(-8).map(evidenceRef=>({evidenceRef}))});
    expect(index).toEqual({results:order.map(evidenceRef =>
      expect.objectContaining({evidenceRef,adopted:['old','new','shared'].includes(evidenceRef)}))});
    expect(JSON.stringify(index)).not.toContain('result-');
    expect(denied).toEqual(['private','other-wave','other-project','stale','superseded','missing']);
    expect(() => router.callTool(token, 'agora_context', { evidenceRef: oldRef })).toThrow(PolicyForbiddenError);
  } finally {
    await orch.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
