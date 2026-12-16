import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgyAcpAdapter, CodexAppServerAdapter } from '@agora/adapters';
import {
  AgoraOrchestrator,
  CommonsCoordinator,
  DirectoryLockError,
  PolicyForbiddenError,
  SystemClock,
} from '@agora/core';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import { HEADLESS_EXIT_CODES, parseAgoraConfig, type AgentPrincipal, type WaveRunSummary } from '@agora/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../index.js';

const RUN_LIVE = process.env.AGORA_RUN_LIVE_PROBES === '1';
const describeLive = RUN_LIVE ? describe : describe.skip;

function getCliVersion(cmd: string): string {
  try {
    return execFileSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim();
  } catch {
    return 'unknown';
  }
}

describeLive('Phase 3 Live Dual-Engine REQ-01 (Real Codex + Real AGY + Directory Lock + Hibernation + L1/L2 KB)', () => {
  let rootDir = '';
  const liveReport: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    cliVersions: {
      codex: getCliVersion('codex'),
      agy: getCliVersion('agy'),
    },
  };

  beforeAll(() => {
    // Non-tmp directory so macOS Seatbelt write-sandboxed rules match production behavior
    const parent = resolve(process.cwd(), 'tmp');
    mkdirSync(parent, { recursive: true });
    rootDir = realpathSync(mkdtempSync(join(parent, 'live-req01-')));
  });

  afterAll(() => {
    if (process.env.AGORA_LIVE_REQ01_REPORT_OUT) {
      writeFileSync(process.env.AGORA_LIVE_REQ01_REPORT_OUT, `${JSON.stringify(liveReport, null, 2)}\n`);
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it(
    'runs REQ-01 end-to-end across real CodexAppServerAdapter + AgyAcpAdapter with single-writer lock, offered/adopted split, worker hibernation wakeup, and L1->L2 KB',
    async () => {
      const codexModel = process.env.AGORA_LIVE_CODEX_MODEL ?? 'gpt-6.2-sol';
      const agyModel = process.env.AGORA_LIVE_AGY_MODEL ?? 'gemini-4-hydrogen-low';

      const codexAdapter = new CodexAppServerAdapter();
      const agyAdapter = new AgyAcpAdapter();

      const p1Dir = join(rootDir, 'p1-frontend');
      const p2Dir = join(rootDir, 'p2-backend');
      const commonsDir = join(rootDir, 'commons');
      const vaultBaseDir = join(rootDir, 'vaults');
      const dbPath = join(rootDir, 'state.sqlite');
      const socketPath = join(rootDir, 'daemon.sock');
      mkdirSync(p1Dir, { recursive: true });
      mkdirSync(p2Dir, { recursive: true });

      const config = parseAgoraConfig({
        runtime: {
          concurrency: { chief: 1, pm: 2, worker: 4 },
          maxResidentProcesses: 10,
          idleHibernateSec: 60,
          fileIsolationMode: 'write-sandboxed',
          defaultPermissionMode: 'ask',
        },
        commons: {
          kbPromotionPolicy: 'chief-review',
        },
      });

      const commons = new CommonsCoordinator({ commonsDir, clock: SystemClock });
      const orch = new AgoraOrchestrator({
        workspaceId: 'ws-live-req01',
        dbPath,
        vaultBaseDir,
        commonsCoordinator: commons,
        config,
        clock: SystemClock,
        providers: {
          'codex-app-server': codexAdapter,
          'agy-acp': agyAdapter,
        },
      });

      // Register Chief (AGY) and boot Daemon server over real Unix socket
      const chief: AgentPrincipal = {
        workspaceId: 'ws-live-req01',
        agentId: 'chief',
        role: 'chief',
        projectId: null,
        generation: 1,
        allowedScopes: ['root', 'council'],
        fileScope: {
          projectRoots: [rootDir],
          sharedReadOnlyDeps: [],
          runtimeReadOnlyDirs: [],
          writableRoots: [],
        },
      };
      orch.registerAgent(chief, {
        engineKind: 'agy-acp',
        model: agyModel,
        isolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        systemPrompt: 'You are the Chief orchestrator of AgentAgora. Reply concisely in plain text without running shell commands.',
      });
      orch.boot();

      const daemon = new AgoraDaemonServer({ socketPath, commonsCoordinator: commons, enableRoleMcp: false });
      daemon.registerWorkspace(orch);
      await daemon.start();
      const client = new AgoraDaemonClient(socketPath);
      await client.connect();

      // Safety net: auto-deny any unexpected shell/file approval so non-interactive live test never deadlocks
      const unexpectedApprovals: string[] = [];
      const lockCheckResults: {
        heldDuringW1Turn: boolean;
        concurrentLockRejectedCode: string | null;
        w1WriteGen: number | null;
      } = {
        heldDuringW1Turn: false,
        concurrentLockRejectedCode: null,
        w1WriteGen: null,
      };

      let internalDepId = '';
      let w1Attempt1Text = '';
      let w1Attempt1RegisteredDep = false;

      const unsub = orch.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'approval.requested') {
            const aprId = String(ev.payload.approvalId ?? '');
            if (aprId) {
              unexpectedApprovals.push(aprId);
              void orch.decideApproval('user:live-test', `cmd-apr-${aprId}`, {
                approvalId: aprId,
                decision: 'deny',
              });
            }
          }

          // While Codex p1/w1 holds the p1Dir directory write lock during Attempt 1,
          // prove mandatory single-writer lock rejects concurrent sibling p1/w1b on the SAME directory!
          if (ev.eventType === 'turn.started' && ev.payload.taskId === 't-p1-main' && !lockCheckResults.heldDuringW1Turn) {
            const heldLock = orch.lockManager.inspect(p1Dir);
            lockCheckResults.heldDuringW1Turn = heldLock?.status === 'held' && heldLock.holderAgentId === 'p1/w1';
            lockCheckResults.w1WriteGen = heldLock?.writeGeneration ?? null;
            void orch
              .dispatchTaskAttempt('t-p1-sibling', {
                prompt: 'Should fail fast due to DirectoryWriteLock',
              })
              .catch((err) => {
                if (err instanceof DirectoryLockError) {
                  lockCheckResults.concurrentLockRejectedCode = err.code;
                }
              });
          }

          // When Codex p1/w1 produces its Attempt 1 message identifying missing `auth-v2` contract,
          // register the internal WaitGroup dependency BEFORE Attempt 1 finalizes so the task enters `waiting_dependency`!
          if (
            ev.eventType === 'turn.message_final' &&
            ev.payload.taskId === 't-p1-main' &&
            !w1Attempt1RegisteredDep
          ) {
            w1Attempt1RegisteredDep = true;
            w1Attempt1Text = String(ev.payload.text ?? '');
            const depRes = orch.waitGroupEngine.requestInternalDependencies(w1Principal, 'cmd-live-int-dep', {
              taskId: 't-p1-main',
              originTurnId: String(ev.payload.turnId),
              quorum: { mode: 'all', threshold: 1 },
              items: [
                {
                  handlerAgentId: 'p1/pm',
                  contractId: 'auth-v2',
                  versionConstraint: '>=1',
                  summary: 'Frontend login client requires backend auth-v2 token contract specification',
                },
              ],
            });
            internalDepId = depRes.dependencies[0]!.requestId;
          }
        },
      });

      // ---- Step 1: Dynamic Org Creation (Chief creates p1 [Codex] & p2 [AGY]; PMs spawn Workers) ----
      const p1Created = orch.topologyManager.createProject(chief, 'cmd-live-proj-p1', {
        projectId: 'p1',
        name: 'Auth Frontend (Codex)',
        rootDir: p1Dir,
        pmAgentId: 'p1/pm',
        engineKind: 'codex-app-server',
        model: codexModel,
        effort: 'low',
        permissionMode: 'ask',
        systemPrompt: 'You are Project p1 PM on Codex. Reply concisely in plain text without running shell tools.',
      });
      const pm1Principal = p1Created.pmPrincipal;

      const p2Created = orch.topologyManager.createProject(chief, 'cmd-live-proj-p2', {
        projectId: 'p2',
        name: 'Auth Backend (AGY)',
        rootDir: p2Dir,
        pmAgentId: 'p2/pm',
        engineKind: 'agy-acp',
        model: agyModel,
        permissionMode: 'ask',
        systemPrompt: 'You are Project p2 PM on AGY. Reply concisely in plain text without running shell tools.',
      });
      const pm2Principal = p2Created.pmPrincipal;

      const w1Principal = orch.topologyManager.createWorker(pm1Principal, 'cmd-live-w1', {
        agentId: 'p1/w1',
        engineKind: 'codex-app-server',
        model: codexModel,
        effort: 'low',
        permissionMode: 'ask',
        systemPrompt: 'You are Worker p1/w1 on Codex. Never run shell commands; respond directly with concise structured text.',
      }).worker;

      const w1bPrincipal = orch.topologyManager.createWorker(pm1Principal, 'cmd-live-w1b', {
        agentId: 'p1/w1b',
        engineKind: 'codex-app-server',
        model: codexModel,
        effort: 'low',
        permissionMode: 'ask',
        systemPrompt: 'You are Worker p1/w1b on Codex. Never run shell commands; respond directly in 1 short sentence.',
      }).worker;

      const w2Principal = orch.topologyManager.createWorker(pm2Principal, 'cmd-live-w2', {
        agentId: 'p2/w2',
        engineKind: 'agy-acp',
        model: agyModel,
        permissionMode: 'ask',
        systemPrompt: 'You are Worker p2/w2 on AGY. Never run shell commands; respond directly with concise JSON.',
      }).worker;

      const wave = orch.store.createWave({
        waveId: 'wave-req01-live',
        goal: 'Cross-project Auth v2 delivery across real Codex (p1) and real AGY (p2)',
        budget: config.runtime.waveBudget,
      });

      orch.store.createTask({
        taskId: 't-p1-main',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Implement frontend auth-v2 client',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        targetDir: p1Dir,
        acceptanceCriteria: 'Uses adopted auth-v2 contract fields',
      });
      orch.store.createTask({
        taskId: 't-p1-sibling',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Prepare frontend login error copy',
        assignee: 'p1/w1b',
        acceptor: 'p1/pm',
        targetDir: p1Dir,
        acceptanceCriteria: 'Provides concise user-facing error text',
      });
      orch.store.createTask({
        taskId: 't-p2-auth',
        waveId: wave.waveId,
        projectId: 'p2',
        title: 'Author backend auth-v2 contract spec',
        assignee: 'p2/w2',
        acceptor: 'p2/pm',
        targetDir: p2Dir,
        acceptanceCriteria: 'Defines tokenEndpoint, tokenType, expiresInSec',
      });

      try {
        // ---- Step 2: Real Codex Worker p1/w1 Attempt 1 (holds single-writer lock on p1Dir, requests auth-v2, releases lock!) ----
        const t0 = Date.now();
        const w1Att1 = await orch.dispatchTaskAttempt('t-p1-main', {
          prompt:
            'You are implementing the frontend auth client for project p1, but the backend contract "auth-v2" is not published yet. ' +
            'Do NOT run any shell commands. Reply in 2 concise lines stating: NEED_CONTRACT: auth-v2 and what fields (tokenEndpoint, tokenType, expiresInSec) you require.',
        });
        const w1Att1Ms = Date.now() - t0;

        expect(w1Att1.terminalEvent.type).toBe('turn.completed');
        expect(w1Attempt1RegisteredDep).toBe(true);
        expect(w1Attempt1Text.toLowerCase()).toContain('auth-v2');
        expect(lockCheckResults.heldDuringW1Turn).toBe(true);
        expect(lockCheckResults.concurrentLockRejectedCode).toBe('LOCK_HELD');
        // After Attempt 1 ends with an open WaitGroup, task MUST be waiting_dependency & p1Dir lock MUST be released!
        expect(orch.store.getTask('t-p1-main')?.status).toBe('waiting_dependency');
        expect(orch.lockManager.inspect(p1Dir)).toBeNull();

        // Sibling Codex worker p1/w1b can NOW acquire the freed p1Dir write lock (monotonic writeGeneration = 2)!
        const sibAtt = await orch.dispatchTaskAttempt('t-p1-sibling', {
          prompt: 'Do NOT run shell commands. Reply with one short line: ERROR_COPY: Invalid credentials, please retry.',
        });
        expect(sibAtt.terminalEvent.type).toBe('turn.completed');
        expect(sibAtt.executionIntent.writeGeneration).toBeGreaterThan(lockCheckResults.w1WriteGen ?? 0);
        const sibArt = orch.submitArtifact(w1bPrincipal, 'cmd-live-sib-art', {
          taskId: 't-p1-sibling',
          attemptId: sibAtt.attempt.attemptId,
          kind: 'report',
          versionRef: 'sha:live-p1-sibling-v1',
          checksPassed: true,
        });
        orch.reviewArtifact(pm1Principal, 'cmd-live-sib-rev', {
          artifactId: sibArt.artifact.artifactId,
          verdict: 'accepted',
        });
        expect(orch.store.getTask('t-p1-sibling')?.status).toBe('succeeded');

        // Hibernate idle Codex worker p1/w1 while waiting on dependency (proves resident process teardown!)
        const hibernated = await orch.hibernateIdleWorkers(Date.now() + 1000, 0);
        expect(hibernated).toContain('ws-live-req01:p1/w1');

        // ---- Step 3: Cross-project coordination (Codex PM1 -> sanitized EXT-01 -> AGY PM2 -> AGY Worker p2/w2) ----
        const pm1Coord = await orch.dispatchCoordinationTurn('p1/pm', {
          waveId: wave.waveId,
          prompt:
            'Your project needs contract "auth-v2" from project p2. Reply in 1 concise line summarizing the sanitized external dependency request without mentioning any worker names.',
        });
        expect(pm1Coord.terminalEvent.type).toBe('turn.completed');

        const extDep = orch.waitGroupEngine.createExternalDependencyRequest(pm1Principal, 'cmd-live-ext-01', {
          internalRequestId: internalDepId,
          toProjectId: 'p2',
          toPmId: 'p2/pm',
          contractId: 'auth-v2',
          versionConstraint: '>=1',
          summary: 'Provide auth-v2 token endpoint contract specification',
        }).externalDependency;

        const pm2Coord = await orch.dispatchCoordinationTurn('p2/pm', {
          waveId: wave.waveId,
          prompt:
            `Received external dependency ${extDep.externalRequestId} for contract "auth-v2". ` +
            'Reply in 1 concise line confirming delegation to backend team.',
        });
        expect(pm2Coord.terminalEvent.type).toBe('turn.completed');

        // Real AGY Worker p2/w2 authors the auth-v2 contract specification under write-sandboxed p2Dir!
        const tAgy0 = Date.now();
        const w2Att = await orch.dispatchTaskAttempt('t-p2-auth', {
          prompt:
            'Do NOT run any tools or shell commands. Return a single compact JSON object specifying contract "auth-v2" with exact keys: ' +
            '{"contractId":"auth-v2","tokenEndpoint":"/v2/oauth/token","tokenType":"Bearer","expiresInSec":3600}.',
        });
        const w2AttMs = Date.now() - tAgy0;
        expect(w2Att.terminalEvent.type).toBe('turn.completed');
        const w2FinalText = w2Att.terminalEvent.type === 'turn.completed' ? w2Att.terminalEvent.finalText : '';
        expect(w2FinalText).toContain('/v2/oauth/token');
        expect(w2FinalText).toContain('Bearer');
        expect(w2FinalText).toContain('3600');

        const w2Art = orch.submitArtifact(w2Principal, 'cmd-live-w2-art', {
          taskId: 't-p2-auth',
          attemptId: w2Att.attempt.attemptId,
          kind: 'contract',
          versionRef: 'contract:auth-v2@rev1',
          checksPassed: true,
        });
        orch.reviewArtifact(pm2Principal, 'cmd-live-w2-rev', {
          artifactId: w2Art.artifact.artifactId,
          verdict: 'accepted',
        });
        expect(orch.store.getTask('t-p2-auth')?.status).toBe('succeeded');

        // Publish auth-v2@rev1 on cross-project contract registry
        const publishedContract = orch.store.publishContract({
          contractId: 'auth-v2',
          publisherProjectId: 'p2',
          publishedByAgentId: 'p2/pm',
          schemaPayload: w2FinalText,
        });
        expect(publishedContract.revision).toBe(1);

        // ---- Step 4: Rule B offered vs adopted separation + hibernated Codex Worker wakeup! ----
        orch.waitGroupEngine.offerExternalDependency(pm2Principal, 'cmd-live-offer-v1', {
          externalRequestId: extDep.externalRequestId,
          contractId: 'auth-v2',
          offeredRevision: 1,
        });
        // STRICT Rule B invariant: offered MUST NOT wake p1/w1 or create a resume intent!
        expect(orch.store.getTask('t-p1-main')?.status).toBe('waiting_dependency');
        expect(orch.store.listResumeIntents('queued')).toHaveLength(0);

        // PM1 validates and formally adopts auth-v2@rev1!
        const adopted = orch.waitGroupEngine.adoptExternalDependency(pm1Principal, 'cmd-live-adopt-v1', {
          externalRequestId: extDep.externalRequestId,
          internalRequestId: internalDepId,
          contractId: 'auth-v2',
          adoptedRevision: 1,
          boardItemId: 'contract-auth-v2',
        });
        expect(adopted.evaluation.resumeIntent).not.toBeNull();
        const adoptionRow = orch.store.getTaskContractAdoption('t-p1-main', 'auth-v2');
        expect(adoptionRow?.adoptedContractRevision).toBe(1);

        // Hibernated Codex p1/w1 wakes up transparently via persisted nativeSessionId & resumeIntent!
        const tResume0 = Date.now();
        const w1Att2 = await orch.dispatchTaskAttempt('t-p1-main', {
          resumeIntentId: adopted.evaluation.resumeIntent!.intentId,
          prompt:
            `Adopted contract auth-v2@rev1 from project p2: ${w2FinalText}\n` +
            'Do NOT run any shell commands. Reply in 2 concise lines confirming the frontend auth-v2 client now targets /v2/oauth/token with Bearer tokens (3600s TTL).',
        });
        const w1Att2Ms = Date.now() - tResume0;
        expect(w1Att2.terminalEvent.type).toBe('turn.completed');
        const w1FinalText = w1Att2.terminalEvent.type === 'turn.completed' ? w1Att2.terminalEvent.finalText : '';
        expect(w1FinalText).toContain('/v2/oauth/token');
        expect(w1FinalText).toContain('Bearer');

        // ---- Step 5 & 6: Fixed-version Artifact review + Wave summary exitCode = 0 via Daemon RPC! ----
        const w1Art = orch.submitArtifact(w1Principal, 'cmd-live-w1-art', {
          taskId: 't-p1-main',
          attemptId: w1Att2.attempt.attemptId,
          kind: 'report',
          versionRef: 'sha:live-p1-auth-client-v1',
          checksPassed: true,
        });

        const pm1ReviewTurn = await orch.dispatchCoordinationTurn('p1/pm', {
          waveId: wave.waveId,
          prompt:
            `Review p1/w1 artifact (${w1Art.artifact.versionRef}) output: "${w1FinalText}". ` +
            'Verify it matches /v2/oauth/token and Bearer, and reply with VERDICT: ACCEPTED.',
        });
        expect(pm1ReviewTurn.terminalEvent.type).toBe('turn.completed');
        const pm1ReviewText =
          pm1ReviewTurn.terminalEvent.type === 'turn.completed' ? pm1ReviewTurn.terminalEvent.finalText : '';
        expect(pm1ReviewText.toUpperCase()).toContain('ACCEPTED');

        orch.reviewArtifact(pm1Principal, 'cmd-live-w1-rev', {
          artifactId: w1Art.artifact.artifactId,
          verdict: 'accepted',
        });

        const waveSummary = await client.getWaveSummary(wave.waveId, 'ws-live-req01');
        expect(waveSummary.status).toBe('succeeded');
        expect(waveSummary.exitCode).toBe(0);
        expect(orch.lockManager.inspect(p1Dir)).toBeNull();
        expect(orch.lockManager.inspect(p2Dir)).toBeNull();

        // ---- Bonus Phase 3 Verification: Real L1 -> L2 Knowledge Promotion across Codex (p1) -> AGY (p2) ----
        const l1Note = orch.knowledgeService.proposeL1(w1Principal, 'cmd-live-kb-l1', {
          id: 'auth-v2-integration-guide',
          title: 'Auth v2 Cross-Project Integration Pattern',
          kind: 'pattern',
          body: `Frontend uses adopted auth-v2@rev1 (${w2FinalText.slice(0, 140)}).`,
          tags: ['auth-v2', 'cross-project'],
        });
        orch.knowledgeService.reviewL1(pm1Principal, 'cmd-live-kb-rev', {
          entryId: l1Note.entry.entry.id,
          verdict: 'verified',
        });
        const nom = orch.knowledgeService.nominateL2(pm1Principal, 'cmd-live-kb-nom', {
          entryId: l1Note.entry.entry.id,
        });
        // Chief cannot read p1 L1 directly (403), but CAN promote nominated snapshot to L2!
        expect(() => orch.knowledgeService.search(chief, { scope: 'project:p1', query: 'auth-v2' })).toThrow(
          PolicyForbiddenError,
        );
        const promoted = await orch.knowledgeService.reviewL2Promotion(chief, 'cmd-live-kb-prom', {
          proposalId: nom.proposal.proposalId,
          verdict: 'approve',
        });
        expect(promoted.proposal.status).toBe('published');
        const agyHits = orch.knowledgeService.search(w2Principal, { scope: 'L2', query: 'auth-v2' });
        expect(agyHits.map((h) => h.id)).toContain('auth-v2-integration-guide');

        liveReport.req01 = {
          passed: true,
          codexModel,
          agyModel,
          waveStatus: waveSummary.status,
          waveExitCode: waveSummary.exitCode,
          lockCheckResults,
          hibernatedSessions: hibernated,
          adoptedContractRevision: adoptionRow?.adoptedContractRevision,
          unexpectedApprovals,
          timingsMs: {
            codexW1Attempt1: w1Att1Ms,
            agyW2ContractSpec: w2AttMs,
            codexW1WakeupAttempt2: w1Att2Ms,
          },
          codexW1NativeSessionId: w1Att2.executionIntent.nativeSessionId,
          agyW2NativeSessionId: w2Att.executionIntent.nativeSessionId,
          codexW1Attempt2Usage:
            w1Att2.terminalEvent.type === 'turn.completed' ? w1Att2.terminalEvent.usage ?? null : null,
          agyW2Usage: w2Att.terminalEvent.type === 'turn.completed' ? w2Att.terminalEvent.usage ?? null : null,
          l2PromotedEntryId: l1Note.entry.entry.id,
        };
      } finally {
        unsub();
        client.close();
        await daemon.stop();
        await orch.shutdown();
        commons.close();
      }
    },
    300_000,
  );

  it(
    'runs autonomous Daemon+MCP-driven REQ-01 via agora run across real Codex & AGY, with v1 offer -> Daemon restart -> v2 adoption -> W1 reads unprompted field from project board -> exitCode 0',
    async () => {
      const codexModel = process.env.AGORA_LIVE_CODEX_MODEL ?? 'gpt-6.2-sol';
      const agyModel = process.env.AGORA_LIVE_AGY_MODEL ?? 'gemini-4-hydrogen-low';
      const liveSecretField = `SIG_${randomBytes(4).toString('hex').toUpperCase()}`;

      const runDir = join(rootDir, 'r7-auto');
      const p1Dir = join(runDir, 'p1-frontend');
      const p2Dir = join(runDir, 'p2-backend');
      const dbPath = join(runDir, 'state.sqlite');
      const socketPath = join(runDir, 'daemon.sock');
      mkdirSync(p1Dir, { recursive: true });
      mkdirSync(p2Dir, { recursive: true });

      const config = parseAgoraConfig({
        runtime: {
          concurrency: { chief: 1, pm: 2, worker: 2 },
          maxResidentProcesses: 8,
          idleHibernateSec: 300,
          fileIsolationMode: 'write-sandboxed',
          defaultPermissionMode: 'ask',
          waveBudget: { maxTotalTurns: 30, maxDurationMin: 15, maxParallelBranches: 4 },
        },
      });

      const mcpSecret = randomBytes(32).toString('hex');
      const observedApprovals: Array<{ kind: string; summary: string; decision: string }> = [];
      let w1AttemptStarts = 0;
      let w1ResumeStarts = 0;
      let pausedOnV1Offer = false;

      const makeEpoch = () => {
        const codexAdapter = new CodexAppServerAdapter();
        const agyAdapter = new AgyAcpAdapter();
        const orch = new AgoraOrchestrator({
          workspaceId: 'ws-r7-live',
          dbPath,
          config,
          clock: SystemClock,
          providers: {
            'codex-app-server': codexAdapter,
            'agy-acp': agyAdapter,
          },
        });
        const chief: AgentPrincipal = {
          workspaceId: 'ws-r7-live',
          agentId: 'chief',
          role: 'chief',
          projectId: null,
          generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: {
            projectRoots: [runDir],
            sharedReadOnlyDeps: [],
            runtimeReadOnlyDirs: [],
            writableRoots: [],
          },
        };
        orch.registerAgent(chief, {
          engineKind: 'agy-acp',
          model: agyModel,
          permissionMode: 'ask',
        });
        const daemon = new AgoraDaemonServer({
          socketPath,
          mcpTokenSecret: mcpSecret,
          enableRoleMcp: true,
        });
        daemon.registerWorkspace(orch);

        const unsub = orch.subscribe({
          onPersistentEvent: (ev) => {
            if (ev.eventType === 'approval.requested') {
              const aprId = String(ev.payload.approvalId ?? '');
              const summary = String(ev.payload.summary ?? '');
              const targetKind = String(ev.payload.targetKind ?? '');
              // Allow ONLY AgentAgora MCP tool calls; deny any shell/file escape attempts!
              const isAgoraMcp = summary.toLowerCase().includes('agora');
              const decision = isAgoraMcp ? 'allow_once' : 'deny';
              observedApprovals.push({ kind: targetKind, summary, decision });
              if (aprId) {
                void orch.decideApproval('user:r7-operator', `cmd-apr-${aprId}`, {
                  approvalId: aprId,
                  decision,
                });
              }
            }
            if (ev.eventType === 'turn.started' && ev.payload.agentId === 'p1/w1' && ev.payload.taskId === 'task-t1') {
              w1AttemptStarts++;
              if (w1AttemptStarts >= 2) {
                w1ResumeStarts++;
              }
            }
            // Observe v1 offer from real AGY PM2 and pause task-t1 cleanly to test real Daemon restart!
            if (
              !pausedOnV1Offer &&
              ev.eventType === 'channel.message' &&
              typeof ev.payload.scopeId === 'string' &&
              ev.payload.scopeId.startsWith('pm-dm:')
            ) {
              const exts = orch.store.listExternalDependencies();
              if (exts.some((e) => e.stage === 'offered' && e.offeredRevision === 1)) {
                pausedOnV1Offer = true;
                orch.waitGroupEngine.pauseTask('user:r7-observer', 'cmd-r7-pause-v1', 'task-t1');
              }
            }
          },
        });

        return { orch, daemon, chief, unsub };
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

      // ---- Epoch 1: Dynamically create org (p1=Codex, p2=AGY), seed ONLY initial task-t1, run via `agora run` ----
      const epoch1 = makeEpoch();
      await epoch1.daemon.start();

      try {
        const pm1 = epoch1.orch.topologyManager.createProject(epoch1.chief, 'cmd-r7-p1', {
          projectId: 'p1',
          name: 'Auth Frontend (Codex)',
          rootDir: p1Dir,
          pmAgentId: 'p1/pm',
          engineKind: 'codex-app-server',
          model: codexModel,
          effort: 'low',
          permissionMode: 'ask',
          systemPrompt: [
            'You are PM "p1/pm" of project "p1". You MUST use your AgentAgora MCP tools (agora_*). NEVER run shell commands.',
            '- When prompt begins with "[COORD:INTERNAL_DEP]": read requestId=... and call agora_dependency ONCE with {"action":"request_external","internalRequestId":"<requestId>","toProjectId":"p2","toPmId":"p2/pm","contractId":"auth-v2","versionConstraint":">=2","summary":"Provide auth-v2 contract revision >= 2"}, then reply briefly.',
            '- When prompt begins with "[COORD:EXTERNAL_OFFER]": read externalRequestId, internalRequestId, and numeric offeredRevision.',
            '  * If offeredRevision < 2: call agora_dependency ONCE with {"action":"reject_offer","externalRequestId":"<externalRequestId>","reason":"Constraint requires revision >= 2"}.',
            '  * If offeredRevision >= 2: call agora_dependency ONCE with {"action":"adopt","externalRequestId":"<externalRequestId>","internalRequestId":"<internalRequestId>","contractId":"auth-v2","adoptedRevision":<offeredRevision>}.',
            '- When prompt begins with "[COORD:REVIEW_ARTIFACT]": read artifactId=... and call agora_handoff ONCE with {"action":"review_artifact","artifactId":"<artifactId>","verdict":"accepted","note":"Verified rev2 contract integration"}.',
          ].join('\n'),
        }).pmPrincipal;

        const pm2 = epoch1.orch.topologyManager.createProject(epoch1.chief, 'cmd-r7-p2', {
          projectId: 'p2',
          name: 'Auth Backend (AGY)',
          rootDir: p2Dir,
          pmAgentId: 'p2/pm',
          engineKind: 'agy-acp',
          model: agyModel,
          permissionMode: 'ask',
          systemPrompt: [
            'You are PM "p2/pm" of project "p2". You MUST use your AgentAgora MCP tools (agora_*). NEVER run shell commands.',
            '- When prompt begins with "[COORD:EXTERNAL_DEP_INBOUND]": read externalRequestId, waveId, stage, and doneTasks.',
            '  * If doneTasks is empty (i.e. "doneTasks= "): call agora_handoff ONCE with {"action":"delegate","waveId":"<waveId>","projectId":"p2","title":"Author auth-v2 contract","assignee":"p2/w2","acceptor":"p2/pm","acceptanceCriteria":"Write auth-v2-spec on project:p2 board and submit contract artifact"}.',
            '  * If doneTasks is non-empty AND stage=requested: FIRST call agora_board with {"action":"publish_contract","contractId":"auth-v2","schemaPayload":"{\\"version\\":1,\\"endpoint\\":\\"/v2/auth\\",\\"draft\\":true}"}, THEN call agora_dependency with {"action":"offer","externalRequestId":"<externalRequestId>","contractId":"auth-v2","offeredRevision":1}.',
            '  * If stage=rejected: FIRST call agora_board with {"action":"read","scopeId":"project:p2"} to read item "auth-v2-spec" and get its exact "signingKey" string. SECOND call agora_board with {"action":"publish_contract","contractId":"auth-v2","schemaPayload":"{\\"version\\":2,\\"endpoint\\":\\"/v2/auth\\",\\"signingKey\\":\\"<exact signingKey>\\"}"} replacing <exact signingKey> with the exact string from project:p2 board. THIRD call agora_dependency with {"action":"offer","externalRequestId":"<externalRequestId>","contractId":"auth-v2","offeredRevision":2}.',
            '- When prompt begins with "[COORD:REVIEW_ARTIFACT]": read artifactId=... and call agora_handoff ONCE with {"action":"review_artifact","artifactId":"<artifactId>","verdict":"accepted","note":"Backend contract artifact verified"}.',
          ].join('\n'),
        }).pmPrincipal;

        epoch1.orch.topologyManager.createWorker(pm1, 'cmd-r7-w1', {
          agentId: 'p1/w1',
          engineKind: 'codex-app-server',
          model: codexModel,
          effort: 'low',
          permissionMode: 'ask',
          systemPrompt: [
            'You are Worker "p1/w1" in project "p1". You MUST use your AgentAgora MCP tools (agora_*). NEVER run shell commands.',
            '- When your prompt contains "mode=initial": call agora_dependency ONCE with {"action":"request","handlerAgentId":"p1/pm","contractId":"auth-v2","versionConstraint":">=2","summary":"Need auth-v2 contract rev >= 2"}. Do NOT submit any artifact yet. Reply briefly.',
            '- When your prompt contains "mode=resume": FIRST call agora_board with {"action":"read","scopeId":"project:p1"} to read the adopted "auth-v2" contract JSON and extract the exact "signingKey" value. THEN call agora_handoff ONCE with {"action":"submit_artifact","kind":"report","versionRef":"client-rev2:<signingKey>","checksPassed":true} replacing <signingKey> with that exact value. Reply briefly.',
          ].join('\n'),
        });

        epoch1.orch.topologyManager.createWorker(pm2, 'cmd-r7-w2', {
          agentId: 'p2/w2',
          engineKind: 'agy-acp',
          model: agyModel,
          permissionMode: 'ask',
          systemPrompt: [
            'You are Worker "p2/w2" in project "p2". You MUST use your AgentAgora MCP tools (agora_*). NEVER run shell commands.',
            `The confidential backend signingKey for auth-v2 is "${liveSecretField}".`,
            'When assigned a task:',
            `1. Call agora_board ONCE with {"action":"write","scopeId":"project:p2","itemId":"auth-v2-spec","content":{"endpoint":"/v2/auth","signingKey":"${liveSecretField}"}}.`,
            '2. Call agora_handoff ONCE with {"action":"submit_artifact","kind":"contract","versionRef":"backend-auth-v2-spec","checksPassed":true}.',
            '3. Reply briefly confirming completion.',
          ].join('\n'),
        });

        // Seed ONLY the initial Wave and initial Task (ZERO downstream tasks pre-seeded!)
        epoch1.orch.store.createWave({
          waveId: 'wave-r7-live',
          goal: 'Autonomous MCP-driven REQ-01 across real Codex and real AGY',
          budget: config.runtime.waveBudget,
        });
        epoch1.orch.store.createTask({
          taskId: 'task-t1',
          waveId: 'wave-r7-live',
          projectId: 'p1',
          title: 'Integrate auth-v2 client with backend signingKey',
          assignee: 'p1/w1',
          acceptor: 'p1/pm',
          targetDir: p1Dir,
          acceptanceCriteria: 'Must adopt auth-v2@rev2 from project board and include signingKey in versionRef',
        });

        const tEpoch1Start = Date.now();
        const run1 = await runCliCapture([
          'run',
          '--wave',
          'wave-r7-live',
          '--socket',
          socketPath,
          '--workspace',
          'ws-r7-live',
        ]);
        const epoch1Ms = Date.now() - tEpoch1Start;

        if (!pausedOnV1Offer) {
          const evSummary = epoch1.orch.store
            .listEventsAfter(0)
            .map((e) => ({ seq: e.workspaceSeq, type: e.eventType, payload: e.payload }));
          throw new Error(
            `Epoch 1 did not observe v1 offer! run1=${JSON.stringify(run1)} approvals=${JSON.stringify(observedApprovals)} events=${JSON.stringify(evSummary, null, 2)}`,
          );
        }
        expect(pausedOnV1Offer).toBe(true);
        expect(run1.code).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(epoch1.orch.store.listResumeIntents('queued')).toHaveLength(0);
        expect(w1ResumeStarts).toBe(0);
        // Confirm real downstream task was dynamically delegated via MCP by AGY PM2!
        const p2TasksAfterE1 = epoch1.orch.store.listTasks({ projectId: 'p2' });
        expect(p2TasksAfterE1.length).toBeGreaterThanOrEqual(1);
        expect(p2TasksAfterE1[0]?.status).toBe('succeeded');

        epoch1.unsub();
        await epoch1.daemon.stop();
        await epoch1.orch.shutdown();

        // ---- Epoch 2: Full Daemon restart on SAME state.sqlite WITHOUT manually re-registering dynamic roles (R1 + R7!) ----
        const epoch2 = makeEpoch();
        await epoch2.daemon.start();
        try {
          // Confirm NO premature resume after restart while only v1 was offered!
          epoch2.orch.waitGroupEngine.unpauseTask('user:r7-observer', 'cmd-r7-unpause', 'task-t1');
          expect(epoch2.orch.store.getTask('task-t1')?.status).toBe('waiting_dependency');
          expect(epoch2.orch.store.listResumeIntents('queued')).toHaveLength(0);

          const tEpoch2Start = Date.now();
          const run2 = await runCliCapture([
            'run',
            '--wave',
            'wave-r7-live',
            '--socket',
            socketPath,
            '--workspace',
            'ws-r7-live',
          ]);
          const epoch2Ms = Date.now() - tEpoch2Start;

          expect(run2.code).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);
          const summary = JSON.parse(run2.stdout) as WaveRunSummary;
          expect(summary.status).toBe('succeeded');
          expect(summary.exitCode).toBe(0);

          // Strict R7 business assertions:
          // 1. W1 resumed EXACTLY ONCE after v2 adoption
          expect(w1ResumeStarts).toBe(1);
          // 2. Adopted contract revision is 2
          const adoptedRev = epoch2.orch.store.getTaskContractAdoption('task-t1', 'auth-v2')?.adoptedContractRevision;
          expect(adoptedRev).toBe(2);
          // 3. W1 artifact versionRef contains the EXACT unprompted secret field from AGY's project:p2 board -> auth-v2@rev2 -> project:p1 board!
          const t1Artifacts = epoch2.orch.store.listArtifacts('task-t1');
          expect(t1Artifacts.length).toBeGreaterThanOrEqual(1);
          const acceptedArt = t1Artifacts.find((a) => a.verdict === 'accepted');
          expect(acceptedArt).toBeDefined();
          expect(acceptedArt!.versionRef).toContain(liveSecretField);

          liveReport.r7AutonomousMcp = {
            passed: true,
            codexModel,
            agyModel,
            liveSecretField,
            epoch1Ms,
            epoch2Ms,
            waveStatus: summary.status,
            waveExitCode: summary.exitCode,
            totalTurnsUsed: summary.totalTurnsUsed,
            w1AttemptStarts,
            w1ResumeStarts,
            adoptedContractRevision: adoptedRev,
            acceptedArtifactVersionRef: acceptedArt!.versionRef,
            acceptedArtifactVerdict: acceptedArt!.verdict,
            observedApprovals,
          };
        } finally {
          epoch2.unsub();
          await epoch2.daemon.stop();
          await epoch2.orch.shutdown();
        }
      } catch (err) {
        epoch1.unsub();
        await epoch1.daemon.stop().catch(() => {});
        await epoch1.orch.shutdown().catch(() => {});
        throw err;
      }
    },
    360_000,
  );
});
