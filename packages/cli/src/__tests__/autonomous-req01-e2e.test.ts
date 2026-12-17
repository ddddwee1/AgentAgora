import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import {
  HEADLESS_EXIT_CODES,
  parseAgoraConfig,
  type AgentPrincipal,
  type WaveRunSummary,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../index.js';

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

/**
 * Full autonomous CLI-driven REQ-01 Walking Skeleton E2E test (Rev 2.3 §9.1 / §9.2):
 *  - Static 2-project config (`p1` & `p2`), `workerLimit = 1`, initial Wave with `task-t1`.
 *  - Every role (`p1/w1`, `p1/pm`, `p2/pm`, `p2/w2`) operates ONLY through `RoleScopedMcpRouter`
 *    with signed `AGORA_AGENT_TOKEN` credentials.
 *  - The Daemon autonomously drives W1 -> PM1 -> PM2 -> W2 -> PM2(offer v1) -> [Daemon restart]
 *    -> PM1(reject v1) -> PM2(offer v2) -> [late adopt(1) injected before/after/post-restart]
 *    -> PM1(adopt v2) -> W1(resume ONCE with auth-v2@rev2) -> PM1(reject art v1) -> W1(rework)
 *    -> PM1(accept art v2) -> CLI `agora run` exits 0!
 */
describe('Phase 2 Autonomous Daemon-Driven REQ-01 E2E via CLI & MCP Tools', () => {
  let tempDir = '';
  let dbPath = '';
  let socketPath = '';
  let proj1Dir = '';


  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-auto-req01-'));
    dbPath = join(tempDir, 'state.sqlite');
    socketPath = join(tempDir, 'daemon.sock');
    proj1Dir = join(tempDir, 'p1');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('delivers human answer into resumed Worker artifact under tight resident cap (maxResidentProcesses=2) with zero direct store reads', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const tokenAuth = new AgentTokenAuthority('phase2-human-ans-secret');
    let activeRouter!: RoleScopedMcpRouter;
    let tokens!: Record<string, string>;
    let w1Runs = 0;

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        const agentId = ctx.hostSessionId.split(':')[1]!;
        const tok = tokens[agentId]!;
        if (agentId === 'p1/w1') {
          w1Runs++;
          if (w1Runs === 1) {
            ctx.emit({
              type: 'user_input.requested',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              ref: {
                connectionInstanceId: ctx.connectionInstanceId,
                connectionGeneration: ctx.connectionGeneration,
                turnId: ctx.turnId,
                nativeRequestId: 'q-region',
              },
              isBlocking: true,
              questions: [{ id: 'region', question: 'Target region?' }],
              timestamp: clock.now(),
            });
            return;
          }
          const match = /"region":\["([^"]+)"\]/.exec(ctx.prompt);
          const chosenRegion = match?.[1] ?? 'MISSING';
          activeRouter.callTool(tok, 'agora_handoff', {
            action: 'submit_artifact',
            commandId: 'cmd-w1-region-art',
            kind: 'report',
            versionRef: `deploy-${chosenRegion}`,
            checksPassed: chosenRegion === 'eu-central-1',
          });
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: `Deployed to ${chosenRegion}`,
            timestamp: clock.now(),
          });
          return;
        }
        if (agentId === 'p1/pm' && ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]')) {
          const artId = /artifactId=(\S+)/.exec(ctx.prompt)![1]!;
          const ok = ctx.prompt.includes('versionRef=deploy-eu-central-1') && ctx.prompt.includes('checksPassed=true');
          activeRouter.callTool(tok, 'agora_handoff', {
            action: 'review_artifact',
            commandId: `cmd-pm-rev-${artId}`,
            artifactId: artId,
            verdict: ok ? 'accepted' : 'rejected',
          });
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'PM reviewed',
          timestamp: clock.now(),
        });
      },
    });

    const config = parseAgoraConfig({
      runtime: {
        concurrency: { interaction: 2, execution: 2 },
        maxResidentProcesses: 2,
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-human',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const pm1 = makePrincipal('ws-human', 'p1/pm', 'pm', 'p1', proj1Dir);
    const w1 = makePrincipal('ws-human', 'p1/w1', 'worker', 'p1', proj1Dir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });
    tokens = { 'p1/pm': tokenAuth.issue(pm1), 'p1/w1': tokenAuth.issue(w1) };
    activeRouter = new RoleScopedMcpRouter(orch, tokenAuth);

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    try {
      orch.store.createWave({ waveId: 'wave-human', goal: 'Human answer delivery' });
      orch.store.createTask({
        taskId: 't-human',
        waveId: 'wave-human',
        projectId: 'p1',
        title: 'Deploy region',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'Must match user region answer',
        targetDir: proj1Dir,
      });

      let out1 = '';
      const code1 = await runCli(['auto', '--wave', 'wave-human', '--socket', socketPath, '--workspace', 'ws-human'], {
        stdout: (t) => {
          out1 += t;
        },
        stderr: () => {},
      });
      expect(code1).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
      const sum1 = JSON.parse(out1) as WaveRunSummary;
      expect(sum1.pendingHumanInputs).toHaveLength(1);

      // Human answers via orchestrator/daemon API, then CLI `agora run` resumes and finishes with exit 0!
      await orch.answerUserInput('user:operator', 'cmd-ans-eu', {
        inputId: sum1.pendingHumanInputs[0]!,
        answers: { region: ['eu-central-1'] },
      });

      let out2 = '';
      const code2 = await runCli(['auto', '--wave', 'wave-human', '--socket', socketPath, '--workspace', 'ws-human'], {
        stdout: (t) => {
          out2 += t;
        },
        stderr: () => {},
      });
      expect(code2).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);
      const sum2 = JSON.parse(out2) as WaveRunSummary;
      expect(sum2.status).toBe('succeeded');
      expect(orch.store.listArtifacts('t-human')[0]?.versionRef).toBe('deploy-eu-central-1');
    } finally {
      await daemon.stop();
      await orch.shutdown();
    }
  });
});
