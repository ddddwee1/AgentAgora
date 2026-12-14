import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraCoreError, AgoraOrchestrator, ManualClock } from '@agora/core';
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
  let proj2Dir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-auto-req01-'));
    dbPath = join(tempDir, 'state.sqlite');
    socketPath = join(tempDir, 'daemon.sock');
    proj1Dir = join(tempDir, 'p1');
    proj2Dir = join(tempDir, 'p2');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([6, 2])(
    'autonomously executes full REQ-01 across Daemon restart via `agora run` with workerLimit=1, maxResidentProcesses=%d, late v1 rejection at all 3 points, and single W1 resume',
    async (maxResidentProcesses) => {
    const clock = new ManualClock(1_700_000_000_000);
    const tokenAuth = new AgentTokenAuthority('phase2-auto-req01-secret');
    const trace: string[] = [];
    const w1Prompts: string[] = [];
    let w1ResumeCount = 0;
    let w1ArtifactStep = 0;
    let stopAfterV1Offer = true;

    let activeOrch!: AgoraOrchestrator;
    let activeRouter!: RoleScopedMcpRouter;
    let tokens!: Record<string, string>;
    let lateAdoptBeforeV2Error: unknown = null;
    let lateAdoptAfterV2Error: unknown = null;

    const createEnv = (crashAfterOfferV1: boolean) => {
      const mock = new ScriptedMockAdapter({
        onTurn: async (ctx) => {
          const agentId = ctx.hostSessionId.split(':')[1]!;
          const tok = tokens[agentId]!;

          if (agentId === 'p1/w1') {
            w1Prompts.push(ctx.prompt);
            if (ctx.prompt.includes('mode=initial') && ctx.prompt.includes('rev=1')) {
              trace.push('W1:initial_request_dep');
              activeRouter.callTool(tok, 'agora_dependency', {
                action: 'request',
                commandId: 'cmd-w1-req-auth',
                taskId: 'task-t1',
                originTurnId: ctx.turnId,
                handlerAgentId: 'p1/pm',
                contractId: 'auth-v2',
                versionConstraint: '>=1',
                summary: 'Need /v2/auth schema',
              });
              ctx.emit({
                type: 'turn.completed',
                hostSessionId: ctx.hostSessionId,
                turnId: ctx.turnId,
                finalText: 'Waiting for auth-v2 contract',
                timestamp: clock.now(),
              });
              return;
            }

            if (ctx.prompt.includes('mode=resume')) {
              w1ResumeCount++;
              w1ArtifactStep++;
              trace.push(`W1:resume_submit_art_v${w1ArtifactStep}`);
              // Read execution context strictly via prompt / host-bound MCP tool (ZERO direct store reads!)
              const attemptIdFromPrompt = /attemptId=([^ \]]+)/.exec(ctx.prompt)?.[1];
              const mcpCtx = activeRouter.callTool(tok, 'agora_context', {}) as {
                activeExecution: { taskId: string; attemptId: string } | null;
              };
              expect(mcpCtx.activeExecution?.attemptId).toBe(attemptIdFromPrompt);
              activeRouter.callTool(tok, 'agora_handoff', {
                action: 'submit_artifact',
                commandId: `cmd-w1-art-${w1ArtifactStep}`,
                taskId: mcpCtx.activeExecution!.taskId,
                attemptId: attemptIdFromPrompt,
                kind: 'git_commit',
                versionRef: `sha-v${w1ArtifactStep}`,
                checksPassed: w1ArtifactStep >= 2,
              });
              ctx.emit({
                type: 'message.final',
                hostSessionId: ctx.hostSessionId,
                turnId: ctx.turnId,
                text: `Submitted sha-v${w1ArtifactStep}`,
                timestamp: clock.now(),
              });
              ctx.emit({
                type: 'turn.completed',
                hostSessionId: ctx.hostSessionId,
                turnId: ctx.turnId,
                finalText: `Submitted sha-v${w1ArtifactStep}`,
                timestamp: clock.now(),
              });
              return;
            }

            // Rework after artifact v1 rejection (rev=2, mode=initial) — omit attemptId to verify host-bound auto-resolution!
            w1ArtifactStep++;
            trace.push(`W1:rework_submit_art_v${w1ArtifactStep}`);
            activeRouter.callTool(tok, 'agora_handoff', {
              action: 'submit_artifact',
              commandId: `cmd-w1-art-${w1ArtifactStep}`,
              kind: 'git_commit',
              versionRef: `sha-v${w1ArtifactStep}`,
              checksPassed: true,
            });
            ctx.emit({
              type: 'message.final',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              text: `Submitted sha-v${w1ArtifactStep}`,
              timestamp: clock.now(),
            });
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: `Submitted sha-v${w1ArtifactStep}`,
              timestamp: clock.now(),
            });
            return;
          }

          if (agentId === 'p1/pm') {
            if (ctx.prompt.includes('[COORD:INTERNAL_DEP]')) {
              const reqId = /requestId=(\S+)/.exec(ctx.prompt)![1]!;
              const contractsRes = activeRouter.callTool(tok, 'agora_board', {
                action: 'list_contracts',
                contractId: 'auth-v2',
              }) as { contracts: unknown[] };
              expect(contractsRes.contracts).toHaveLength(0);
              trace.push('PM1:derive_ext');
              activeRouter.callTool(tok, 'agora_dependency', {
                action: 'request_external',
                commandId: 'cmd-pm1-ext-1',
                internalRequestId: reqId,
                toProjectId: 'p2',
                toPmId: 'p2/pm',
                contractId: 'auth-v2',
                versionConstraint: '>=2',
                summary: 'Need /v2/auth schema revision >= 2',
              });
            } else if (ctx.prompt.includes('[COORD:EXTERNAL_OFFER]')) {
              const extId = /externalRequestId=(\S+)/.exec(ctx.prompt)![1]!;
              const intId = /internalRequestId=(\S+)/.exec(ctx.prompt)![1]!;
              const offeredRev = Number(/offeredRevision=(\d+)/.exec(ctx.prompt)![1]!);
              if (offeredRev < 2) {
                trace.push(`PM1:reject_offer_v${offeredRev}`);
                activeRouter.callTool(tok, 'agora_dependency', {
                  action: 'reject_offer',
                  commandId: `cmd-pm1-rej-v${offeredRev}`,
                  externalRequestId: extId,
                  reason: 'Version constraint requires revision >= 2',
                });
              } else {
                // Fault injection #1: late adopt(1) BEFORE adopting v2 MUST fail 409 with zero side effects!
                try {
                  activeRouter.callTool(tok, 'agora_dependency', {
                    action: 'adopt',
                    commandId: 'cmd-pm1-late-adopt-v1-before',
                    externalRequestId: extId,
                    internalRequestId: intId,
                    contractId: 'auth-v2',
                    adoptedRevision: 1,
                  });
                } catch (err) {
                  lateAdoptBeforeV2Error = err;
                }
                expect(activeOrch.store.getTaskContractAdoption('task-t1', 'auth-v2')?.adoptedContractRevision ?? null).toBeNull();
                expect(activeOrch.store.listResumeIntents('queued')).toHaveLength(0);

                trace.push(`PM1:adopt_v${offeredRev}`);
                activeRouter.callTool(tok, 'agora_dependency', {
                  action: 'adopt',
                  commandId: `cmd-pm1-adopt-v${offeredRev}`,
                  externalRequestId: extId,
                  internalRequestId: intId,
                  contractId: 'auth-v2',
                  adoptedRevision: offeredRev,
                });

                // Fault injection #2: late adopt(1) AFTER adopting v2 MUST fail 409 without overwriting!
                try {
                  activeRouter.callTool(tok, 'agora_dependency', {
                    action: 'adopt',
                    commandId: 'cmd-pm1-late-adopt-v1-after',
                    externalRequestId: extId,
                    internalRequestId: intId,
                    contractId: 'auth-v2',
                    adoptedRevision: 1,
                  });
                } catch (err) {
                  lateAdoptAfterV2Error = err;
                }
              }
            } else if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]')) {
              const artId = /artifactId=(\S+)/.exec(ctx.prompt)![1]!;
              const passed = ctx.prompt.includes('checksPassed=true');
              trace.push(`PM1:review_${passed ? 'accept' : 'reject'}`);
              activeRouter.callTool(tok, 'agora_handoff', {
                action: 'review_artifact',
                commandId: `cmd-pm1-rev-${artId}`,
                artifactId: artId,
                verdict: passed ? 'accepted' : 'rejected',
                note: passed ? 'LGTM' : 'Fix failing checks',
              });
            }
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'PM1 handled',
              timestamp: clock.now(),
            });
            return;
          }

          if (agentId === 'p2/pm') {
            if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]')) {
              const artId = /artifactId=(\S+)/.exec(ctx.prompt)![1]!;
              trace.push('PM2:accept_w2_artifact');
              activeRouter.callTool(tok, 'agora_handoff', {
                action: 'review_artifact',
                commandId: `cmd-pm2-rev-${artId}`,
                artifactId: artId,
                verdict: 'accepted',
              });
            } else if (ctx.prompt.includes('[COORD:EXTERNAL_DEP_INBOUND]')) {
              const extId = /externalRequestId=(\S+)/.exec(ctx.prompt)![1]!;
              const waveId = /waveId=(\S+)/.exec(ctx.prompt)![1]!;
              // PM2 inspects its own project's tasks strictly through MCP `agora_context` (ZERO direct store reads!)
              const pm2Ctx = activeRouter.callTool(tok, 'agora_context', {}) as {
                tasks: Array<{ taskId: string; status: string }>;
              };
              const p2Tasks = pm2Ctx.tasks;
              if (p2Tasks.length === 0) {
                trace.push('PM2:delegate_t2_to_w2');
                activeRouter.callTool(tok, 'agora_handoff', {
                  action: 'delegate',
                  commandId: 'cmd-pm2-del-t2',
                  waveId,
                  projectId: 'p2',
                  title: 'Extract /v2/auth schema',
                  assignee: 'p2/w2',
                  acceptor: 'p2/pm',
                  acceptanceCriteria: 'OpenAPI validated',
                  targetDir: proj2Dir,
                });
              } else if (p2Tasks[0]!.status === 'succeeded') {
                const existingContracts = (
                  activeRouter.callTool(tok, 'agora_board', {
                    action: 'list_contracts',
                    contractId: 'auth-v2',
                  }) as { contracts: Array<{ revision: number }> }
                ).contracts;
                const nextRev = existingContracts.length + 1;
                trace.push(`PM2:publish_and_offer_v${nextRev}`);
                const pub = activeRouter.callTool(tok, 'agora_board', {
                  action: 'publish_contract',
                  commandId: `cmd-pm2-pub-v${nextRev}`,
                  contractId: 'auth-v2',
                  schemaPayload: JSON.stringify({ version: nextRev, path: '/v2/auth' }),
                }) as { contract: { revision: number } };
                activeRouter.callTool(tok, 'agora_dependency', {
                  action: 'offer',
                  commandId: `cmd-pm2-offer-v${pub.contract.revision}`,
                  externalRequestId: extId,
                  contractId: 'auth-v2',
                  offeredRevision: pub.contract.revision,
                });
                if (crashAfterOfferV1 && stopAfterV1Offer && pub.contract.revision === 1) {
                  stopAfterV1Offer = false;
                  // Pause wave cleanly to simulate Daemon restart right after PM2 offers v1!
                  activeOrch.waitGroupEngine.pauseTask('user:fault-injector', 'cmd-pause-for-restart', 'task-t1');
                }
              }
            }
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'PM2 handled',
              timestamp: clock.now(),
            });
            return;
          }

          if (agentId === 'p2/w2') {
            trace.push('W2:extract_and_submit');
            // W2 submits strictly via host-bound MCP `agora_handoff(submit_artifact)` (ZERO direct store reads!)
            activeRouter.callTool(tok, 'agora_handoff', {
              action: 'submit_artifact',
              commandId: 'cmd-w2-art-1',
              kind: 'contract',
              versionRef: 'auth-schema-extracted',
              checksPassed: true,
            });
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'Schema extracted',
              timestamp: clock.now(),
            });
          }
        },
      });

      const config = parseAgoraConfig({
        runtime: {
          concurrency: { chief: 1, pm: 2, worker: 1 },
          maxResidentProcesses,
          waveBudget: { maxTotalTurns: 50, maxDurationMin: 30, maxParallelBranches: 4 },
        },
      });
      const orch = new AgoraOrchestrator({
        workspaceId: 'ws-auto',
        dbPath,
        config,
        clock,
        providers: { 'scripted-mock': mock },
      });

      const pm1 = makePrincipal('ws-auto', 'p1/pm', 'pm', 'p1', proj1Dir);
      const w1 = makePrincipal('ws-auto', 'p1/w1', 'worker', 'p1', proj1Dir);
      const pm2 = makePrincipal('ws-auto', 'p2/pm', 'pm', 'p2', proj2Dir);
      const w2 = makePrincipal('ws-auto', 'p2/w2', 'worker', 'p2', proj2Dir);
      for (const p of [pm1, w1, pm2, w2]) {
        orch.registerAgent(p, { engineKind: 'scripted-mock' });
      }
      tokens = {
        'p1/pm': tokenAuth.issue(pm1),
        'p1/w1': tokenAuth.issue(w1),
        'p2/pm': tokenAuth.issue(pm2),
        'p2/w2': tokenAuth.issue(w2),
      };
      activeOrch = orch;
      activeRouter = new RoleScopedMcpRouter(orch, tokenAuth);
      return { orch, router: activeRouter };
    };

    const runCliCapture = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
      });
      return { code, stdout, stderr };
    };

    // ---- Epoch 1: Start Daemon 1, seed static Wave + initial T1, launch `agora run` ----
    const env1 = createEnv(true);
    const daemon1 = new AgoraDaemonServer({ socketPath });
    daemon1.registerWorkspace(env1.orch);
    await daemon1.start();

    env1.orch.store.createWave({
      waveId: 'wave-auto-req01',
      goal: 'Autonomous REQ-01 via CLI',
      budget: env1.orch.config.runtime.waveBudget,
    });
    env1.orch.store.createTask({
      taskId: 'task-t1',
      waveId: 'wave-auto-req01',
      projectId: 'p1',
      title: 'Integrate /v2/auth',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'Uses auth-v2@rev2 with passing checks',
      targetDir: proj1Dir,
    });

    // CLI invokes `agora run` -> Daemon 1 autonomously runs W1 -> PM1 -> PM2 -> W2 -> PM2(offer v1) -> paused for restart!
    const run1 = await runCliCapture(['run', '--wave', 'wave-auto-req01', '--socket', socketPath, '--workspace', 'ws-auto']);
    expect(run1.code).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN); // paused
    expect(env1.orch.store.listResumeIntents()).toHaveLength(0);
    await daemon1.stop();
    await env1.orch.shutdown();

    // ---- Epoch 2: Full Daemon restart on SAME state.sqlite! ----
    const env2 = createEnv(false);
    const daemon2 = new AgoraDaemonServer({ socketPath });
    daemon2.registerWorkspace(env2.orch);
    await daemon2.start();

    try {
      // Unpause T1 after restart -> STILL 0 resume_intents because PM1 hasn't adopted anything yet!
      env2.orch.waitGroupEngine.unpauseTask('user:fault-injector', 'cmd-unpause-after-restart', 'task-t1');
      expect(env2.orch.store.listResumeIntents()).toHaveLength(0);
      expect(env2.orch.store.getTask('task-t1')?.status).toBe('waiting_dependency');

      // CLI invokes `agora run` -> Daemon 2 autonomously finishes PM1(reject v1) -> PM2(offer v2) -> PM1(adopt v2) -> W1(resume) -> rework -> accept!
      const run2 = await runCliCapture(['run', '--wave', 'wave-auto-req01', '--socket', socketPath, '--workspace', 'ws-auto']);
      expect(run2.code).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);
      const summary = JSON.parse(run2.stdout) as WaveRunSummary;
      expect(summary.status).toBe('succeeded');
      expect(summary.reason).toBe('completed');

      // Fault injection #3: late adopt(1) AFTER restart & completion STILL rejected 409!
      const ext = env2.orch.store.listExternalDependencies()[0]!;
      const intDep = env2.orch.store.listDependencies({ requesterTaskId: 'task-t1' })[0]!;
      expect(() =>
        activeRouter.callTool(tokens['p1/pm']!, 'agora_dependency', {
          action: 'adopt',
          commandId: 'cmd-pm1-late-adopt-v1-post-complete',
          externalRequestId: ext.externalRequestId,
          internalRequestId: intDep.requestId,
          contractId: 'auth-v2',
          adoptedRevision: 1,
        }),
      ).toThrow(AgoraCoreError);

      // Verify late adopt(1) errors before & after v2 adoption were 409!
      expect((lateAdoptBeforeV2Error as AgoraCoreError)?.statusCode).toBe(409);
      expect((lateAdoptAfterV2Error as AgoraCoreError)?.statusCode).toBe(409);

      // Verify exact business state: board, adoptedContractRevision, W1 prompt, single resume, and immutable artifacts!
      expect(w1ResumeCount).toBe(1);
      expect(w1Prompts.some((p) => p.includes('mode=resume') && p.includes('adopted: auth-v2@rev2'))).toBe(true);
      expect(env2.orch.store.getTaskContractAdoption('task-t1', 'auth-v2')?.adoptedContractRevision).toBe(2);
      const p1Board = env2.orch.store.listBoardItems('project:p1');
      expect(p1Board.find((b) => b.itemId === 'contract:auth-v2')?.content.adoptedRevision).toBe(2);

      const t1Artifacts = env2.orch.store.listArtifacts('task-t1');
      expect(t1Artifacts).toHaveLength(2);
      expect(t1Artifacts[0]?.verdict).toBe('rejected');
      expect(t1Artifacts[1]?.verdict).toBe('accepted');

      // Verify exact autonomous execution order!
      expect(trace).toEqual([
        'W1:initial_request_dep',
        'PM1:derive_ext',
        'PM2:delegate_t2_to_w2',
        'W2:extract_and_submit',
        'PM2:accept_w2_artifact',
        'PM2:publish_and_offer_v1',
        'PM1:reject_offer_v1',
        'PM2:publish_and_offer_v2',
        'PM1:adopt_v2',
        'W1:resume_submit_art_v1',
        'PM1:review_reject',
        'W1:rework_submit_art_v2',
        'PM1:review_accept',
      ]);
    } finally {
      await daemon2.stop();
      await env2.orch.shutdown();
    }
  },
  );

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
        concurrency: { chief: 1, pm: 1, worker: 2 },
        maxResidentProcesses: 2,
        waveBudget: { maxTotalTurns: 10, maxDurationMin: 10, maxParallelBranches: 2 },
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
      orch.store.createWave({ waveId: 'wave-human', goal: 'Human answer delivery', budget: config.runtime.waveBudget });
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
      const code1 = await runCli(['run', '--wave', 'wave-human', '--socket', socketPath, '--workspace', 'ws-human'], {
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
      const code2 = await runCli(['run', '--wave', 'wave-human', '--socket', socketPath, '--workspace', 'ws-human'], {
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
