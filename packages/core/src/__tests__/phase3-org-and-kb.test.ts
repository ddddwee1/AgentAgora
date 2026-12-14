import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  formatUserActorKey,
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraOrchestrator,
  CommonsCoordinator,
  ManualClock,
  PolicyForbiddenError,
  serializeKnowledgeMarkdown,
  SimulatedCommonsCrashError,
} from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  mkdirSync(rootDir, { recursive: true });
  const allowedScopes =
    role === 'chief'
      ? ['root', 'council']
      : role === 'pm'
        ? ['council', `project:${projectId}`]
        : [`project:${projectId}`];
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes,
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

describe('Phase 3 Dynamic Org, Idle Worker Hibernation/Wakeup & L1/L2 Knowledge Commons', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p3-core-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('supports Chief dynamic project creation, PM own-project worker spawning/retirement, ACL isolation, and idle worker hibernation + contract-adoption wakeup', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const closedSessions: string[] = [];
    const resumedPrompts: string[] = [];

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.hostSessionId.endsWith(':dyn/w1')) {
          if (ctx.prompt.includes('mode=initial')) {
            orch.waitGroupEngine.requestInternalDependencies(worker1, 'cmd-dyn-dep', {
              taskId: 't-dyn',
              originTurnId: ctx.turnId,
              quorum: { mode: 'all', threshold: 1 },
              items: [{ handlerAgentId: 'dyn/pm', contractId: 'api-v1', summary: 'Need api-v1' }],
            });
          } else {
            resumedPrompts.push(ctx.prompt);
            const active = orch.getActiveExecutionContextForAgent('dyn/w1')!;
            orch.submitArtifact(worker1, 'cmd-dyn-art', {
              taskId: active.taskId,
              attemptId: active.attemptId,
              kind: 'report',
              versionRef: 'dyn-final',
              checksPassed: true,
            });
          }
        } else if (ctx.hostSessionId.endsWith(':dyn/pm') && ctx.prompt.includes('REVIEW_ARTIFACT')) {
          const artId = /artifactId=(\S+)/.exec(ctx.prompt)![1]!;
          orch.reviewArtifact(pmDyn, 'cmd-dyn-rev', { artifactId: artId, verdict: 'accepted' });
        }
      },
    });
    const origClose = mock.closeSession.bind(mock);
    mock.closeSession = async (sid) => {
      closedSessions.push(sid);
      await origClose(sid);
    };

    const config = parseAgoraConfig({
      runtime: {
        idleHibernateSec: 60,
        concurrency: { chief: 1, pm: 2, worker: 2 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-org',
      dbPath: join(tempDir, 'org.sqlite'),
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-org', 'chief', 'chief', null, tempDir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();

    // 1. Chief dynamically creates Project `dyn` with PM `dyn/pm`
    const dynRoot = join(tempDir, 'dyn-proj');
    const createdProj = orch.topologyManager.createProject(chief, 'cmd-create-proj', {
      projectId: 'dyn',
      name: 'Dynamic Project',
      rootDir: dynRoot,
      pmAgentId: 'dyn/pm',
      engineKind: 'scripted-mock',
    });
    const pmDyn = createdProj.pmPrincipal;
    expect(orch.store.listProjects()).toHaveLength(1);

    // 2. PM spawns `dyn/w1` inside project root, but is FORBIDDEN from granting writableRoots outside project root!
    expect(() =>
      orch.topologyManager.createWorker(pmDyn, 'cmd-bad-w', {
        agentId: 'dyn/w-escape',
        engineKind: 'scripted-mock',
        writableRoots: [join(tempDir, 'outside')],
      }),
    ).toThrow(PolicyForbiddenError);

    const createdWorker = orch.topologyManager.createWorker(pmDyn, 'cmd-create-w1', {
      agentId: 'dyn/w1',
      engineKind: 'scripted-mock',
    });
    const worker1 = createdWorker.worker;

    // Worker cannot create projects or workers!
    expect(() =>
      orch.topologyManager.createProject(worker1, 'cmd-w-proj', {
        projectId: 'evil',
        name: 'Evil',
        rootDir: join(tempDir, 'evil'),
      }),
    ).toThrow(PolicyForbiddenError);

    // 3. Dispatch initial task -> worker requests dependency & goes idle; PM also runs a warm turn
    const wave = orch.store.createWave({ waveId: 'wv-dyn', goal: 'Hibernate wakeup', budget: config.runtime.waveBudget });
    orch.store.createTask({
      taskId: 't-dyn',
      waveId: wave.waveId,
      projectId: 'dyn',
      title: 'Implement with api-v1',
      assignee: 'dyn/w1',
      acceptor: 'dyn/pm',
      acceptanceCriteria: 'ok',
      targetDir: dynRoot,
    });
    await orch.dispatchCoordinationTurn('dyn/pm', { waveId: wave.waveId, prompt: 'warm pm' });
    await orch.dispatchTaskAttempt('t-dyn', {
      prompt: (ctx) => `[TASK:t-dyn attemptId=${ctx.attemptId} turnId=${ctx.turnId} mode=initial] start`,
    });
    expect(orch.store.getTask('t-dyn')?.status).toBe('waiting_dependency');
    expect(orch.scheduler.listResidentSessions().map((s) => s.agentId)).toContain('dyn/w1');

    // 4. Advance clock past idleHibernateSec (60s) -> hibernateIdleWorkers closes Worker ONLY, keeping PM warm!
    clock.advance(65_000);
    const hibernated = await orch.hibernateIdleWorkers();
    expect(hibernated).toEqual(['ws-org:dyn/w1']);
    expect(closedSessions).toContain('ws-org:dyn/w1');
    expect(closedSessions).not.toContain('ws-org:dyn/pm');
    expect(orch.scheduler.listResidentSessions().map((s) => s.agentId)).toEqual(['dyn/pm']);

    // 5. Dependency resolves while Worker is hibernated -> runWave wakes Worker transparently from persisted state!
    const dep = orch.store.listDependencies()[0]!;
    orch.store.publishContract({
      contractId: 'api-v1',
      publisherProjectId: 'dyn',
      publishedByAgentId: 'dyn/pm',
      schemaPayload: '{"ok":true}',
    });
    orch.waitGroupEngine.resolveInternalDependency(formatUserActorKey('op'), 'cmd-res-dep', {
      requestId: dep.requestId,
      stage: 'adopted',
      adoptedRevision: 1,
    });

    const summary = await orch.runWave(wave.waveId);
    expect(summary.exitCode).toBe(0);
    expect(summary.status).toBe('succeeded');
    expect(resumedPrompts).toHaveLength(1);
    expect(resumedPrompts[0]).toContain('api-v1@rev1');

    // 6. Retire worker -> bumps generation & revokes old principal!
    const retired = orch.topologyManager.setWorkerActive(pmDyn, 'cmd-retire-w1', {
      agentId: 'dyn/w1',
      active: false,
    });
    expect(retired.active).toBe(false);
    expect(retired.generation).toBe(2);
    expect(() => orch.policyGate.assertPrincipalActive(worker1)).toThrow();

    // 7. Chief archives project -> deactivates PM too!
    const archived = orch.topologyManager.setProjectStatus(chief, 'cmd-arch', {
      projectId: 'dyn',
      status: 'archived',
    });
    expect(archived.project.status).toBe('archived');
    expect(() => orch.policyGate.assertPrincipalActive(pmDyn)).toThrow();

    await orch.shutdown();
  });

  it('enforces L1/L2 Knowledge Base ACLs, chief-review & require-approval policies, concurrent multi-workspace promotion, intent-then-rename crash recovery, and cross-machine diverged detection/resolution', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const commonsDir = join(tempDir, 'commons');
    const stateDbPath = join(tempDir, 'commons-state.sqlite');
    const commons1 = new CommonsCoordinator({ commonsDir, stateDbPath, clock });

    const makeWs = (wsId: string, kbPromotionPolicy: 'chief-review' | 'require-approval' = 'chief-review') => {
      const orch = new AgoraOrchestrator({
        workspaceId: wsId,
        dbPath: join(tempDir, `${wsId}.sqlite`),
        vaultBaseDir: join(tempDir, `vault-${wsId}`),
        commonsCoordinator: commons1,
        config: parseAgoraConfig({ commons: { dir: commonsDir, kbPromotionPolicy } }),
        clock,
        providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
      });
      const chief = makePrincipal(wsId, 'chief', 'chief', null, join(tempDir, wsId));
      const pm1 = makePrincipal(wsId, 'p1/pm', 'pm', 'p1', join(tempDir, wsId, 'p1'));
      const w1 = makePrincipal(wsId, 'p1/w1', 'worker', 'p1', join(tempDir, wsId, 'p1'));
      const w2 = makePrincipal(wsId, 'p2/w2', 'worker', 'p2', join(tempDir, wsId, 'p2'));
      for (const p of [chief, pm1, w1, w2]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
      orch.boot();
      return { orch, chief, pm1, w1, w2 };
    };

    const wsA = makeWs('ws-a', 'chief-review');
    const wsB = makeWs('ws-b', 'require-approval');

    // 1. Verify .gitignore excludes derived _index.md & index.sqlite
    const gitignore = readFileSync(join(commonsDir, '.gitignore'), 'utf8');
    expect(gitignore).toContain('_index.md');
    expect(gitignore).toContain('index.sqlite');

    // 2. Worker proposes L1 draft -> Chief & other-project Worker CANNOT read project:p1 L1 (403)!
    const draft = wsA.orch.knowledgeService.proposeL1(wsA.w1, 'cmd-l1-1', {
      id: 'sqlite-wal-pattern',
      title: 'SQLite WAL Transaction Pattern',
      kind: 'pattern',
      body: 'Always use BEGIN IMMEDIATE with busy_timeout=5000 for multi-connection reliability.',
      tags: ['sqlite', 'wal', 'concurrency'],
      evidence: ['req01-test'],
    });
    expect(draft.entry.entry.status).toBe('draft');
    expect(() => wsA.orch.knowledgeService.search(wsA.chief, { scope: 'project:p1' })).toThrow(PolicyForbiddenError);
    expect(() => wsA.orch.knowledgeService.search(wsA.w2, { scope: 'project:p1' })).toThrow(PolicyForbiddenError);
    expect(() => wsA.orch.knowledgeService.nominateL2(wsA.pm1, 'cmd-nom-unverified', { entryId: 'sqlite-wal-pattern' })).toThrow(
      /must be verified/i,
    );

    // 3. PM verifies L1 -> nominates pinned L2 snapshot -> Chief promotes under `chief-review`!
    wsA.orch.knowledgeService.reviewL1(wsA.pm1, 'cmd-rev-l1', { entryId: 'sqlite-wal-pattern', verdict: 'verified' });
    const nomA = wsA.orch.knowledgeService.nominateL2(wsA.pm1, 'cmd-nom-a', { entryId: 'sqlite-wal-pattern' });

    // Concurrently prepare wsB entry under `require-approval`
    wsB.orch.knowledgeService.proposeL1(wsB.pm1, 'cmd-l1-b', {
      id: 'acp-cancel-rule',
      title: 'ACP Cancel Permission Hygiene',
      kind: 'playbook',
      body: 'Reply cancelled to all pending ACP permissions before awaiting prompt end. See [[sqlite-wal-pattern]].',
      tags: ['acp', 'cancellation'],
    });
    const nomB = wsB.orch.knowledgeService.nominateL2(wsB.pm1, 'cmd-nom-b', { entryId: 'acp-cancel-rule' });

    // Concurrent multi-workspace promotion!
    const [promA, promB] = await Promise.all([
      wsA.orch.knowledgeService.reviewL2Promotion(wsA.chief, 'cmd-prom-a', {
        proposalId: nomA.proposal.proposalId,
        verdict: 'approve',
      }),
      wsB.orch.knowledgeService.reviewL2Promotion(wsB.chief, 'cmd-prom-b', {
        proposalId: nomB.proposal.proposalId,
        verdict: 'approve',
      }),
    ]);

    expect(promA.proposal.status).toBe('published');
    expect(promB.proposal.status).toBe('pending_human');
    expect(promB.approvalId).toBeTruthy();
    // Before human approval, wsB's entry is NOT in L2 Commons!
    expect(commons1.readKnowledge('acp-cancel-rule')).toBeNull();

    // Human approves wsB's asset_promotion -> exact pinned snapshot publishes to L2!
    await wsB.orch.decideApproval(formatUserActorKey('operator'), 'cmd-human-apr-kb', {
      approvalId: promB.approvalId!,
      decision: 'allow_once',
    });
    expect(wsB.orch.store.getKbPromotionProposal(nomB.proposal.proposalId)?.status).toBe('published');

    // Project 2 Worker in wsA searches L2 via FTS5 BM25 and sees backlinks on sqlite-wal-pattern!
    const hits = wsA.orch.knowledgeService.search(wsA.w2, { query: 'BEGIN IMMEDIATE WAL' });
    expect(hits.some((h) => h.id === 'sqlite-wal-pattern')).toBe(true);
    const readWal = wsA.orch.knowledgeService.read(wsA.w2, { entryId: 'sqlite-wal-pattern' })!;
    expect(readWal.backlinks).toContain('acp-cancel-rule');
    expect(existsSync(join(commonsDir, '_index.md'))).toBe(true);
    expect(existsSync(join(commonsDir, 'index.sqlite'))).toBe(true);

    // 4. Crash recovery: crash right after atomic rename BEFORE marking published!
    wsA.orch.knowledgeService.proposeL1(wsA.pm1, 'cmd-l1-crash', {
      id: 'crash-safe-note',
      title: 'Intent Then Rename Recovery',
      kind: 'decision',
      body: 'Persist publish_intents before atomic rename.',
      tags: ['recovery'],
    });
    const nomCrash = wsA.orch.knowledgeService.nominateL2(wsA.pm1, 'cmd-nom-crash', { entryId: 'crash-safe-note' });
    await expect(
      wsA.orch.knowledgeService.reviewL2Promotion(wsA.chief, 'cmd-prom-crash', {
        proposalId: nomCrash.proposal.proposalId,
        verdict: 'approve',
        crashPoint: 'after_rename_before_commit',
      }),
    ).rejects.toThrow(SimulatedCommonsCrashError);
    expect(commons1.listPublishIntents('publishing')).toHaveLength(1);
    commons1.close();

    // Restart new CommonsCoordinator on SAME directory -> auto-recovers by verifying SHA-256!
    const commons2 = new CommonsCoordinator({ commonsDir, stateDbPath, clock });
    wsA.orch.attachCommonsCoordinator(commons2);
    expect(commons2.listPublishIntents('publishing')).toHaveLength(0);
    expect(commons2.readKnowledge('crash-safe-note')?.effectiveStatus).toBe('verified');

    // 5. Cross-machine `diverged` detection & resolution:
    // Simulate Machine A & Machine B concurrently committing two entries that both supersede `sqlite-wal-pattern`!
    const machineAMd = serializeKnowledgeMarkdown(
      {
        id: 'sqlite-wal-v2-machine-a',
        title: 'SQLite WAL Pattern (Machine A)',
        kind: 'pattern',
        scope: 'global',
        status: 'verified',
        supersedes: ['sqlite-wal-pattern'],
        tags: ['sqlite'],
        links: [],
        evidence: [],
        author: 'machine-a/chief',
        reviewedBy: 'machine-a/chief',
        updatedAt: new Date(clock.now()).toISOString(),
      },
      'Machine A sets busy_timeout=10000.',
    );
    const machineBMd = serializeKnowledgeMarkdown(
      {
        id: 'sqlite-wal-v2-machine-b',
        title: 'SQLite WAL Pattern (Machine B)',
        kind: 'pattern',
        scope: 'global',
        status: 'verified',
        supersedes: ['sqlite-wal-pattern'],
        tags: ['sqlite'],
        links: [],
        evidence: [],
        author: 'machine-b/chief',
        reviewedBy: 'machine-b/chief',
        updatedAt: new Date(clock.now()).toISOString(),
      },
      'Machine B sets busy_timeout=3000 and synchronous=NORMAL.',
    );
    writeFileSync(join(commonsDir, 'knowledge', 'sqlite-wal-v2-machine-a.md'), machineAMd, 'utf8');
    writeFileSync(join(commonsDir, 'knowledge', 'sqlite-wal-v2-machine-b.md'), machineBMd, 'utf8');

    const rebuilt = commons2.rebuildDerivedIndex();
    expect(rebuilt.divergences).toHaveLength(1);
    expect(rebuilt.divergences[0]!.supersededId).toBe('sqlite-wal-pattern');
    expect(rebuilt.divergences[0]!.competingIds).toEqual(['sqlite-wal-v2-machine-a', 'sqlite-wal-v2-machine-b']);
    expect(commons2.readKnowledge('sqlite-wal-pattern')?.effectiveStatus).toBe('superseded');
    expect(commons2.readKnowledge('sqlite-wal-v2-machine-a')?.effectiveStatus).toBe('diverged');
    expect(commons2.readKnowledge('sqlite-wal-v2-machine-b')?.effectiveStatus).toBe('diverged');
    expect(readFileSync(join(commonsDir, '_index.md'), 'utf8')).toContain('Open Divergences');

    // Chief resolves the divergence with a single unified superseding entry (also testing hyphenated & CJK search)!
    const resolved = await wsA.orch.knowledgeService.resolveDivergence(wsA.chief, 'cmd-resolve-div', {
      id: 'sqlite-wal-v3-unified',
      title: 'SQLite WAL Pattern (Unified 中文统一规范)',
      kind: 'pattern',
      body: 'Unified policy: busy_timeout=5000 + WAL + BEGIN IMMEDIATE (auth-v2 跨机兼容).',
      competingIds: ['sqlite-wal-v2-machine-a', 'sqlite-wal-v2-machine-b'],
      tags: ['sqlite', 'wal', 'auth-v2'],
    });
    expect(resolved.remainingDivergences).toHaveLength(0);
    expect(commons2.readKnowledge('sqlite-wal-v2-machine-a')?.effectiveStatus).toBe('superseded');
    expect(commons2.readKnowledge('sqlite-wal-v2-machine-b')?.effectiveStatus).toBe('superseded');
    expect(commons2.readKnowledge('sqlite-wal-v3-unified')?.effectiveStatus).toBe('verified');
    expect(commons2.searchKnowledge('auth-v2').map((h) => h.id)).toContain('sqlite-wal-v3-unified');
    expect(commons2.searchKnowledge('中文统一规范').map((h) => h.id)).toContain('sqlite-wal-v3-unified');

    commons2.close();
    await wsA.orch.shutdown();
    await wsB.orch.shutdown();
  });
});
