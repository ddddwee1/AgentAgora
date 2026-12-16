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
  ManualClock,
  PolicyForbiddenError,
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

describe('Phase 3 Dynamic Org, Idle Worker Hibernation/Wakeup', () => {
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
    const wave = orch.store.createWave({ waveId: 'wv-dyn', goal: 'Hibernate wakeup' });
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

});
