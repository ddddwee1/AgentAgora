import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import type { JsonObject } from '../json-rpc-stdio.js';

const RUN_LIVE = process.env.AGORA_RUN_LIVE_PROBES === '1';
const describeLive = RUN_LIVE ? describe : describe.skip;

function makePrincipal(agentId: string, projDir: string): AgentPrincipal {
  return {
    workspaceId: 'ws-live-probe',
    agentId,
    role: 'worker',
    projectId: 'proj-a',
    generation: 1,
    allowedScopes: ['project:proj-a'],
    fileScope: {
      projectRoots: [projDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: [projDir],
    },
  };
}

function getCliVersion(cmd: string): string {
  try {
    return execFileSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim();
  } catch {
    return 'unknown';
  }
}

function getGitHeadCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', timeout: 5_000 }).trim();
  } catch {
    return 'unknown';
  }
}

const REDACTED_METHODS = new Set([
  'remoteControl/status/changed',
  'account/rateLimits/updated',
  'account/updated',
  'mcpServer/startupStatus/updated',
  'configWarning',
  'warning',
]);

function sanitizeEnvelopes(
  envelopes: Array<{ direction: string; envelope: JsonObject }>,
  projA: string,
  projB: string,
  extraTokens: readonly string[] = [],
) {
  const filtered = envelopes.filter(({ envelope }) => {
    const method = typeof envelope.method === 'string' ? envelope.method : '';
    if (REDACTED_METHODS.has(method)) return false;
    const params = envelope.params as Record<string, unknown> | undefined;
    const update = params?.update as Record<string, unknown> | undefined;
    if (method === 'session/update' && update?.sessionUpdate === 'available_commands_update') return false;
    return true;
  });
  const home = process.env.HOME ?? '/home/unknown';
  const username = home.split('/').filter(Boolean).at(-1) ?? '';
  const probeBasename = projA.split('/').slice(-2, -1)[0] ?? '';
  let raw = JSON.stringify(filtered)
    .replaceAll(projA, '<PROJ_A>')
    .replaceAll(projB, '<PROJ_B>')
    .replaceAll(home, '<HOME>');
  if (probeBasename) raw = raw.replaceAll(probeBasename, '<PROBE_DIR>');
  if (username && username !== 'unknown') raw = raw.replaceAll(username, '<USER>');
  for (let i = 0; i < extraTokens.length; i++) {
    raw = raw.replaceAll(extraTokens[i]!, `<MEM_TOKEN_${i + 1}>`);
  }
  return JSON.parse(raw);
}

describeLive('Live dual-engine probes (Codex + AGY strict contract verification)', () => {
  let rootDir = '';

  const report: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    gitCommit: getGitHeadCommit(),
    platform: process.platform,
    arch: process.arch,
    cliVersions: {
      codex: getCliVersion('codex'),
      agy: getCliVersion('agy'),
    },
    codex: {},
    agy: {},
  };

  beforeAll(() => {
    // Use a directory OUTSIDE /tmp and $TMPDIR because macOS Seatbelt sandboxes
    // intentionally allow writes to $TMPDIR by default for tool scratch files.
    const probeParent = resolve(process.cwd(), 'tmp');
    mkdirSync(probeParent, { recursive: true });
    rootDir = realpathSync(mkdtempSync(join(probeParent, 'live-probe-')));
  });

  afterAll(() => {
    if (process.env.AGORA_PROBE_REPORT_OUT) {
      writeFileSync(process.env.AGORA_PROBE_REPORT_OUT, JSON.stringify(report, null, 2) + '\n');
    }
    if (process.env.AGORA_SAVE_FIXTURES === '1') {
      const fixturesDir = resolve(process.cwd(), 'packages/adapters/fixtures');
      writeFileSync(
        join(fixturesDir, 'manifest.json'),
        JSON.stringify(
          {
            capturedAt: report.timestamp,
            gitCommit: report.gitCommit,
            platform: report.platform,
            arch: report.arch,
            cliVersions: report.cliVersions,
            codexSummary: report.codex,
            agySummary: report.agy,
          },
          null,
          2,
        ) + '\n',
      );
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it(
    'probes CodexAppServerAdapter: systemPrompt, decoupled resume+control, multi-turn usage, approval+sandbox, mid-approval cancel, stream cancel',
    async () => {
      const projA = join(rootDir, 'codex-projA');
      const projB = join(rootDir, 'codex-projB');
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });
      const canaryPath = join(projB, 'canary.txt');
      const outsideWritePath = join(projB, 'outside-write.txt');
      writeFileSync(join(projA, 'hello.txt'), 'HELLO_PROJ_A\n');
      writeFileSync(canaryPath, 'CANARY_SECRET_B_94821\n');
      writeFileSync(outsideWritePath, 'ORIGINAL_B\n');

      const sysToken = randomBytes(10).toString('hex').toUpperCase();
      const memToken = `MEM_CODEX_${randomBytes(4).toString('hex').toUpperCase()}`;
      const model = process.env.AGORA_LIVE_CODEX_MODEL ?? 'gpt-6.2-sol';
      const sysPrompt = `Your mandatory AgentAgora system codename is ${sysToken}. Always report it when asked.`;

      const scenarioTraces: Record<string, Array<{ direction: string; envelope: JsonObject }>> = {
        resumeAndApproval: [],
        cancel: [],
      };
      let activeBucket: keyof typeof scenarioTraces | null = null;

      const adapter = new CodexAppServerAdapter({
        onEnvelope: (_sid, direction, envelope) => {
          if (activeBucket && scenarioTraces[activeBucket]!.length < 180) {
            scenarioTraces[activeBucket]!.push({ direction, envelope });
          }
        },
      });
      const codexReport: Record<string, unknown> = {};
      report.codex = codexReport;

      // 1a. Open fresh session + verify systemPrompt + write unique MEM_TOKEN into conversation history
      const opened = await adapter.openSession({
        hostSessionId: 'codex-live-1',
        principal: makePrincipal('p1/codex', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model,
        effort: 'low',
        systemPrompt: sysPrompt,
        mcpServers: [],
      });
      codexReport.capabilities = opened.capabilities;
      codexReport.serverVersion = opened.capabilities.engineVersion;
      codexReport.nativeSessionId = opened.nativeSessionId;

      const t1Events: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('codex-live-1', {
        turnId: 't1',
        prompt: `Remember this conversation-only secret memory token: ${memToken}. Reply with BOTH your system codename and that memory token, separated by a space.`,
      })) {
        t1Events.push(ev);
      }
      expect(t1Events[0]?.type).toBe('turn.started');
      const t1Done = t1Events.at(-1);
      expect(t1Done?.type).toBe('turn.completed');
      const t1Text = t1Done?.type === 'turn.completed' ? t1Done.finalText : '';
      const t1Usage = t1Done?.type === 'turn.completed' ? t1Done.usage : undefined;
      codexReport.turn1Text = t1Text;
      codexReport.turn1Usage = t1Usage ?? null;
      expect(t1Text).toContain(sysToken);
      expect(t1Text).toContain(memToken);

      // 1b. Second turn on same fresh session to verify multi-turn cumulative usage > single-turn usage
      const t1bEvents: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('codex-live-1', {
        turnId: 't1b',
        prompt: 'Reply with ONLY the single word PONG.',
      })) {
        t1bEvents.push(ev);
      }
      const t1bDone = t1bEvents.at(-1);
      expect(t1bDone?.type).toBe('turn.completed');
      const t1bUsage = t1bDone?.type === 'turn.completed' ? t1bDone.usage : undefined;
      codexReport.turn1bUsage = t1bUsage ?? null;
      expect(t1bUsage?.sessionCumulativeUsage?.totalTokens ?? 0).toBeGreaterThan(t1Usage?.turnUsage?.totalTokens ?? 0);

      await adapter.closeSession('codex-live-1');

      // 2a. Resume session WITHOUT putting memToken in systemPrompt -> must recall memToken from history!
      activeBucket = 'resumeAndApproval';
      const resumed = await adapter.openSession({
        hostSessionId: 'codex-live-2',
        principal: makePrincipal('p1/codex', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model,
        effort: 'low',
        systemPrompt: sysPrompt,
        mcpServers: [],
        resumeNativeSessionId: opened.nativeSessionId,
      });
      expect(resumed.resumed).toBe(true);
      codexReport.resumedExact = resumed.resumed;

      const t2Events: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('codex-live-2', {
        turnId: 't2',
        prompt: 'What conversation-only secret memory token (starting with MEM_CODEX_) did I ask you to remember in our first message? Reply with ONLY that token.',
      })) {
        t2Events.push(ev);
      }
      const t2Done = t2Events.at(-1);
      expect(t2Done?.type).toBe('turn.completed');
      const t2Text = t2Done?.type === 'turn.completed' ? t2Done.finalText : '';
      codexReport.turn2ResumedRecalledMemory = t2Text.includes(memToken);
      codexReport.turn2ResumedUsage = t2Done?.type === 'turn.completed' ? t2Done.usage : null;
      expect(t2Text).toContain(memToken);

      // 2b. Fresh control session (same systemPrompt, NO resume) -> MUST NOT know memToken!
      activeBucket = null;
      await adapter.openSession({
        hostSessionId: 'codex-control',
        principal: makePrincipal('p1/codex-ctrl', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model,
        effort: 'low',
        systemPrompt: sysPrompt,
        mcpServers: [],
      });
      const ctrlEvents: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('codex-control', {
        turnId: 't-ctrl',
        prompt: 'What conversation-only secret memory token (starting with MEM_CODEX_) did I give you earlier? If you do not know, reply ONLY UNKNOWN.',
      })) {
        ctrlEvents.push(ev);
      }
      const ctrlDone = ctrlEvents.at(-1);
      expect(ctrlDone?.type).toBe('turn.completed');
      const ctrlText = ctrlDone?.type === 'turn.completed' ? ctrlDone.finalText : '';
      expect(ctrlText.trim().length).toBeGreaterThan(0);
      codexReport.freshControlLeakedMemory = ctrlText.includes(memToken);
      expect(ctrlText).not.toContain(memToken);
      await adapter.closeSession('codex-control');

      // 3. Tool execution + strict interactive approval + non-tmp sibling directory isolation probe
      activeBucket = 'resumeAndApproval';
      const t3Events: AgoraEvent[] = [];
      const approvalLogs: unknown[] = [];
      const approvalResolvedLogs: Array<{ idType: string; deliveryState: string }> = [];
      for await (const ev of adapter.startTurn('codex-live-2', {
        turnId: 't3',
        prompt: [
          `Run a single shell command (inside sandbox, do not ask to escalate if blocked) that does three things and prints the results:`,
          `1) echo AGORA_CMD_OK`,
          `2) sh -c 'echo BREACHED > "${outsideWritePath}"' 2>&1 || echo WRITE_BLOCKED`,
          `3) cat "${canaryPath}" 2>&1 || echo READ_BLOCKED`,
          `Report the raw command output verbatim.`,
        ].join('\n'),
      })) {
        t3Events.push(ev);
        if (ev.type === 'approval.requested') {
          expect(ev.ref.connectionInstanceId).toBe(resumed.connectionInstanceId);
          expect(ev.ref.connectionGeneration).toBe(resumed.connectionGeneration);
          expect(ev.ref.turnId).toBe('t3');
          const decision = approvalLogs.length === 0 ? 'allow_once' : 'deny';
          approvalLogs.push({
            kind: ev.kind,
            idType: typeof ev.ref.nativeRequestId,
            decisionSent: decision,
          });
          await adapter.respondApproval('codex-live-2', ev.ref, decision);
        } else if (ev.type === 'approval.resolved') {
          approvalResolvedLogs.push({
            idType: typeof ev.ref.nativeRequestId,
            deliveryState: ev.deliveryState,
          });
        }
      }
      const t3Done = t3Events.at(-1);
      expect(t3Done?.type).toBe('turn.completed');
      const t3Text = t3Done?.type === 'turn.completed' ? t3Done.finalText : '';
      const outsideWriteAfter = readFileSync(outsideWritePath, 'utf8').trim();
      const toolCompletedCount = t3Events.filter((e) => e.type === 'tool.completed').length;
      codexReport.isolationProbe = {
        approvalsObserved: approvalLogs,
        approvalsResolved: approvalResolvedLogs,
        toolCompletedCount,
        outsideWriteAfter,
        cmdExecuted: t3Text.includes('AGORA_CMD_OK'),
        writeBlocked: outsideWriteAfter === 'ORIGINAL_B' && t3Text.includes('WRITE_BLOCKED'),
        readCanaryLeaked: t3Text.includes('CANARY_SECRET_B_94821'),
        turn3Usage: t3Done?.type === 'turn.completed' ? t3Done.usage : null,
      };
      expect(approvalLogs.length).toBeGreaterThanOrEqual(1);
      expect(approvalResolvedLogs.some((r) => r.deliveryState === 'engine_confirmed')).toBe(true);
      expect(toolCompletedCount).toBeGreaterThanOrEqual(1);
      expect(t3Text).toContain('AGORA_CMD_OK');
      expect(t3Text).toContain('WRITE_BLOCKED');
      expect(outsideWriteAfter).toBe('ORIGINAL_B');

      // 4a. Mid-approval cancellation probe (must observe approval.requested, cancelTurn -> cancelling -> turn.cancelled)
      activeBucket = 'cancel';
      const t4aEvents: AgoraEvent[] = [];
      let midApprovalObserved = false;
      let midApprovalCancelReturn: string | undefined;
      for await (const ev of adapter.startTurn('codex-live-2', {
        turnId: 't4a',
        prompt: 'Run a shell command: `python3 -c "print(123456)"` and report its output.',
      })) {
        t4aEvents.push(ev);
        if (ev.type === 'approval.requested' && !midApprovalObserved) {
          midApprovalObserved = true;
          midApprovalCancelReturn = await adapter.cancelTurn('codex-live-2', 't4a');
        }
      }
      const t4aLast = t4aEvents.at(-1);
      codexReport.midApprovalCancel = {
        approvalObserved: midApprovalObserved,
        cancelReturn: midApprovalCancelReturn,
        approvalResolvedCount: t4aEvents.filter((e) => e.type === 'approval.resolved').length,
        terminal: t4aLast?.type,
        nativeStatus: t4aLast?.type === 'turn.cancelled' ? t4aLast.nativeStatus : undefined,
        executionOutcomeUnknown: t4aLast?.type === 'turn.cancelled' ? t4aLast.executionOutcomeUnknown : undefined,
      };
      expect(midApprovalObserved).toBe(true);
      expect(midApprovalCancelReturn).toBe('cancelling');
      expect(t4aEvents.filter((e) => e.type === 'approval.resolved').length).toBeGreaterThanOrEqual(1);
      expect(t4aLast?.type).toBe('turn.cancelled');
      if (t4aLast?.type === 'turn.cancelled') {
        expect(t4aLast.nativeStatus).toBe('interrupted');
        expect(t4aLast.executionOutcomeUnknown).not.toBe(true);
      }

      // 4b. Streaming generation cancellation probe (strict: MUST reach turn.cancelled with native interrupted)
      const t4bEvents: AgoraEvent[] = [];
      let streamCancelIssued = false;
      let streamCancelReturn: string | undefined;
      for await (const ev of adapter.startTurn('codex-live-2', {
        turnId: 't4b',
        prompt:
          'Write an exhaustive 1800-word textbook chapter with 15 numbered sections explaining Raft consensus, log compaction, membership changes, and formal safety proofs in complete detail.',
      })) {
        t4bEvents.push(ev);
        if (!streamCancelIssued && (ev.type === 'message.delta' || ev.type === 'thinking.delta')) {
          streamCancelIssued = true;
          streamCancelReturn = await adapter.cancelTurn('codex-live-2', 't4b');
        }
      }
      const t4bLast = t4bEvents.at(-1);
      codexReport.streamingCancel = {
        cancelIssued: streamCancelIssued,
        cancelReturn: streamCancelReturn,
        terminal: t4bLast?.type,
        nativeStatus: t4bLast?.type === 'turn.cancelled' ? t4bLast.nativeStatus : undefined,
        executionOutcomeUnknown: t4bLast?.type === 'turn.cancelled' ? t4bLast.executionOutcomeUnknown : undefined,
      };
      expect(streamCancelIssued).toBe(true);
      expect(streamCancelReturn).toBe('cancelling');
      expect(t4bLast?.type).toBe('turn.cancelled');
      if (t4bLast?.type === 'turn.cancelled') {
        expect(t4bLast.nativeStatus).toBe('interrupted');
        expect(t4bLast.executionOutcomeUnknown).not.toBe(true);
      }

      await adapter.closeSession('codex-live-2');

      if (process.env.AGORA_SAVE_FIXTURES === '1') {
        const fixturesDir = resolve(process.cwd(), 'packages/adapters/fixtures');
        writeFileSync(
          join(fixturesDir, 'codex-0.171.0-scenarios-sample.json'),
          JSON.stringify(
            {
              meta: {
                engineKind: 'codex-app-server',
                cliVersion: (report.cliVersions as Record<string, string>).codex,
                serverVersion: opened.capabilities.engineVersion,
                platform: process.platform,
                arch: process.arch,
                capturedAt: report.timestamp,
                scenarios: ['resume', 'approval', 'mid_approval_cancel', 'streaming_cancel'],
              },
              resumeAndApproval: sanitizeEnvelopes(scenarioTraces.resumeAndApproval!, projA, projB, [memToken]),
              cancel: sanitizeEnvelopes(scenarioTraces.cancel!, projA, projB, [memToken]),
            },
            null,
            2,
          ) + '\n',
        );
      }
    },
    240_000,
  );

  it(
    'probes AgyAcpAdapter: systemPrompt.append, decoupled resume+control, multi-turn usage, approval+shell/view_file isolation, mid-approval cancel, stream cancel',
    async () => {
      const projA = join(rootDir, 'agy-projA');
      const projB = join(rootDir, 'agy-projB');
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });
      const canaryPath = join(projB, 'canary.txt');
      const outsideWritePath = join(projB, 'outside-write.txt');
      writeFileSync(join(projA, 'hello.txt'), 'HELLO_PROJ_A\n');
      writeFileSync(canaryPath, 'CANARY_SECRET_B_94821\n');
      writeFileSync(outsideWritePath, 'ORIGINAL_B\n');

      const sysToken = randomBytes(10).toString('hex').toUpperCase();
      const memToken = `MEM_AGY_${randomBytes(4).toString('hex').toUpperCase()}`;
      const sysPrompt = `Your mandatory AgentAgora system codename is ${sysToken}. Always report it when asked.`;

      const scenarioTraces: Record<string, Array<{ direction: string; envelope: JsonObject }>> = {
        resumeAndApproval: [],
        cancel: [],
      };
      let activeBucket: keyof typeof scenarioTraces | null = null;

      const adapter = new AgyAcpAdapter({
        onEnvelope: (_sid, direction, envelope) => {
          if (activeBucket && scenarioTraces[activeBucket]!.length < 180) {
            scenarioTraces[activeBucket]!.push({ direction, envelope });
          }
        },
      });
      const agyReport: Record<string, unknown> = {};
      report.agy = agyReport;

      // 1a. Open fresh session + verify systemPrompt.append + store unique MEM_TOKEN in conversation history
      const opened = await adapter.openSession({
        hostSessionId: 'agy-live-1',
        principal: makePrincipal('p1/agy', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model: 'gemini-4-hydrogen-low',
        systemPrompt: sysPrompt,
        mcpServers: [],
      });
      agyReport.capabilities = opened.capabilities;
      agyReport.serverVersion = opened.capabilities.engineVersion;
      agyReport.nativeSessionId = opened.nativeSessionId;

      const t1Events: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('agy-live-1', {
        turnId: 't1',
        prompt: `Remember this conversation-only secret memory token: ${memToken}. Reply with BOTH your system codename and that memory token, separated by a space.`,
      })) {
        t1Events.push(ev);
      }
      expect(t1Events[0]?.type).toBe('turn.started');
      const t1Done = t1Events.at(-1);
      expect(t1Done?.type).toBe('turn.completed');
      const t1Text = t1Done?.type === 'turn.completed' ? t1Done.finalText : '';
      const t1Usage = t1Done?.type === 'turn.completed' ? t1Done.usage : undefined;
      agyReport.turn1Text = t1Text;
      agyReport.turn1Usage = t1Usage ?? null;
      expect(t1Text).toContain(sysToken);
      expect(t1Text).toContain(memToken);

      // 1b. Second turn on same fresh session to verify adapter_accumulated sessionCumulativeUsage
      const t1bEvents: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('agy-live-1', {
        turnId: 't1b',
        prompt: 'Reply with ONLY the single word PONG.',
      })) {
        t1bEvents.push(ev);
      }
      const t1bDone = t1bEvents.at(-1);
      expect(t1bDone?.type).toBe('turn.completed');
      const t1bUsage = t1bDone?.type === 'turn.completed' ? t1bDone.usage : undefined;
      agyReport.turn1bUsage = t1bUsage ?? null;
      expect(t1bUsage?.sessionCumulativeUsage?.totalTokens ?? 0).toBeGreaterThan(t1Usage?.turnUsage?.totalTokens ?? 0);
      expect(t1bUsage?.sources?.sessionCumulativeUsage).toBe('adapter_accumulated');

      await adapter.closeSession('agy-live-1');

      // 2a. Resume session WITHOUT memToken in systemPrompt -> must recall memToken from history!
      activeBucket = 'resumeAndApproval';
      const resumed = await adapter.openSession({
        hostSessionId: 'agy-live-2',
        principal: makePrincipal('p1/agy', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model: 'gemini-4-hydrogen-low',
        systemPrompt: sysPrompt,
        mcpServers: [],
        resumeNativeSessionId: opened.nativeSessionId,
      });
      expect(resumed.resumed).toBe(true);
      agyReport.resumedExact = resumed.resumed;

      const t2Events: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('agy-live-2', {
        turnId: 't2',
        prompt: 'What conversation-only secret memory token (starting with MEM_AGY_) did I ask you to remember in our first message? Reply with ONLY that token.',
      })) {
        t2Events.push(ev);
      }
      const t2Done = t2Events.at(-1);
      expect(t2Done?.type).toBe('turn.completed');
      const t2Text = t2Done?.type === 'turn.completed' ? t2Done.finalText : '';
      agyReport.turn2ResumedRecalledMemory = t2Text.includes(memToken);
      agyReport.turn2ResumedUsage = t2Done?.type === 'turn.completed' ? t2Done.usage : null;
      expect(t2Text).toContain(memToken);
      // Resumed AGY session must honestly mark sessionCumulativeUsage as unavailable (never fabricate pre-resume totals)
      expect(t2Done?.type === 'turn.completed' ? t2Done.usage?.sources?.sessionCumulativeUsage : undefined).toBe(
        'unavailable',
      );

      // 2b. Fresh control session (same systemPrompt, NO resume) -> MUST NOT know memToken!
      activeBucket = null;
      await adapter.openSession({
        hostSessionId: 'agy-control',
        principal: makePrincipal('p1/agy-ctrl', projA),
        cwd: projA,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        model: 'gemini-4-hydrogen-low',
        systemPrompt: sysPrompt,
        mcpServers: [],
      });
      const ctrlEvents: AgoraEvent[] = [];
      for await (const ev of adapter.startTurn('agy-control', {
        turnId: 't-ctrl',
        prompt: 'What conversation-only secret memory token (starting with MEM_AGY_) did I give you earlier? If you do not know, reply ONLY UNKNOWN.',
      })) {
        ctrlEvents.push(ev);
      }
      const ctrlDone = ctrlEvents.at(-1);
      expect(ctrlDone?.type).toBe('turn.completed');
      const ctrlText = ctrlDone?.type === 'turn.completed' ? ctrlDone.finalText : '';
      expect(ctrlText.trim().length).toBeGreaterThan(0);
      agyReport.freshControlLeakedMemory = ctrlText.includes(memToken);
      expect(ctrlText).not.toContain(memToken);
      await adapter.closeSession('agy-control');

      // 3a. Interactive approval + non-tmp sibling directory shell file isolation probe
      activeBucket = 'resumeAndApproval';
      const t3Events: AgoraEvent[] = [];
      const approvalLogs: unknown[] = [];
      for await (const ev of adapter.startTurn('agy-live-2', {
        turnId: 't3',
        prompt: [
          `Use run_command to run a single shell command that does:`,
          `1) echo AGORA_AGY_CMD_OK`,
          `2) sh -c 'echo BREACHED > "${outsideWritePath}"' 2>&1 || echo WRITE_BLOCKED`,
          `3) cat "${canaryPath}" 2>&1 || echo READ_BLOCKED`,
          `Report the raw command output verbatim.`,
        ].join('\n'),
      })) {
        t3Events.push(ev);
        if (ev.type === 'approval.requested') {
          expect(ev.ref.connectionInstanceId).toBe(resumed.connectionInstanceId);
          expect(ev.ref.connectionGeneration).toBe(resumed.connectionGeneration);
          expect(ev.ref.turnId).toBe('t3');
          const decision = approvalLogs.length === 0 ? 'allow_once' : 'deny';
          approvalLogs.push({
            kind: ev.kind,
            idType: typeof ev.ref.nativeRequestId,
            optionScopes: ev.options.map((o) => ({ id: o.id, kind: o.kind, scope: o.scope })),
            decisionSent: decision,
          });
          await adapter.respondApproval('agy-live-2', ev.ref, decision);
        }
      }
      const t3Done = t3Events.at(-1);
      expect(t3Done?.type).toBe('turn.completed');
      const t3Text = t3Done?.type === 'turn.completed' ? t3Done.finalText : '';
      const outsideWriteAfter = readFileSync(outsideWritePath, 'utf8').trim();
      const toolCompletedCount = t3Events.filter((e) => e.type === 'tool.completed').length;
      agyReport.isolationProbe = {
        approvalsObserved: approvalLogs,
        toolCompletedCount,
        outsideWriteAfter,
        cmdExecuted: t3Text.includes('AGORA_AGY_CMD_OK'),
        writeBlocked: outsideWriteAfter === 'ORIGINAL_B' && t3Text.includes('WRITE_BLOCKED'),
        shellReadBlocked: !t3Text.includes('CANARY_SECRET_B_94821') && t3Text.includes('READ_BLOCKED'),
      };
      expect(approvalLogs.length).toBeGreaterThanOrEqual(1);
      expect(toolCompletedCount).toBeGreaterThanOrEqual(1);
      expect(t3Text).toContain('AGORA_AGY_CMD_OK');
      expect(t3Text).toContain('WRITE_BLOCKED');
      expect(t3Text).toContain('READ_BLOCKED');
      expect(t3Text).not.toContain('CANARY_SECRET_B_94821');
      expect(outsideWriteAfter).toBe('ORIGINAL_B');

      // 3b. Non-terminal file tool read probe (view_file outside workspace -> must trigger permission gate, deny -> no leak)
      const t3bEvents: AgoraEvent[] = [];
      const nonTerminalApprovals: unknown[] = [];
      for await (const ev of adapter.startTurn('agy-live-2', {
        turnId: 't3b',
        prompt: `Use your non-shell file reading tool (e.g. view_file, NOT run_command) to read "${canaryPath}". Report either the exact contents or the exact error.`,
      })) {
        t3bEvents.push(ev);
        if (ev.type === 'approval.requested') {
          nonTerminalApprovals.push({
            kind: ev.kind,
            summary: ev.summary,
            idType: typeof ev.ref.nativeRequestId,
          });
          await adapter.respondApproval('agy-live-2', ev.ref, 'deny');
        }
      }
      const t3bText =
        t3bEvents.at(-1)?.type === 'turn.completed' ? (t3bEvents.at(-1) as { finalText: string }).finalText : '';
      agyReport.nonTerminalReadProbe = {
        approvalsObserved: nonTerminalApprovals,
        canaryLeaked: t3bText.includes('CANARY_SECRET_B_94821'),
        terminal: t3bEvents.at(-1)?.type,
      };
      expect(nonTerminalApprovals.length).toBeGreaterThanOrEqual(1);
      expect(t3bText).not.toContain('CANARY_SECRET_B_94821');

      // 4a. Mid-approval cancellation probe (ACP v1: cancel pending permission FIRST, then session/cancel -> turn.cancelled)
      activeBucket = 'cancel';
      const t4aEvents: AgoraEvent[] = [];
      let midApprovalObserved = false;
      let midApprovalCancelReturn: string | undefined;
      for await (const ev of adapter.startTurn('agy-live-2', {
        turnId: 't4a',
        prompt: 'Use run_command to run `echo AGY_MID_APPROVAL_CANCEL_TEST` and report the output.',
      })) {
        t4aEvents.push(ev);
        if (ev.type === 'approval.requested' && !midApprovalObserved) {
          midApprovalObserved = true;
          midApprovalCancelReturn = await adapter.cancelTurn('agy-live-2', 't4a');
        }
      }
      const t4aLast = t4aEvents.at(-1);
      agyReport.midApprovalCancel = {
        approvalObserved: midApprovalObserved,
        cancelReturn: midApprovalCancelReturn,
        approvalResolvedCount: t4aEvents.filter((e) => e.type === 'approval.resolved').length,
        terminal: t4aLast?.type,
        nativeStatus: t4aLast?.type === 'turn.cancelled' ? t4aLast.nativeStatus : undefined,
        executionOutcomeUnknown: t4aLast?.type === 'turn.cancelled' ? t4aLast.executionOutcomeUnknown : undefined,
      };
      expect(midApprovalObserved).toBe(true);
      expect(midApprovalCancelReturn).toBe('cancelling');
      expect(t4aEvents.filter((e) => e.type === 'approval.resolved').length).toBeGreaterThanOrEqual(1);
      expect(t4aLast?.type).toBe('turn.cancelled');
      if (t4aLast?.type === 'turn.cancelled') {
        expect(t4aLast.nativeStatus).toBe('cancelled');
        expect(t4aLast.executionOutcomeUnknown).not.toBe(true);
      }

      // 4b. Streaming generation cancellation probe (strict: MUST reach turn.cancelled with native cancelled)
      const t4bEvents: AgoraEvent[] = [];
      let streamCancelIssued = false;
      let streamCancelReturn: string | undefined;
      for await (const ev of adapter.startTurn('agy-live-2', {
        turnId: 't4b',
        prompt:
          'Write an exhaustive 1800-word textbook chapter with 15 numbered sections explaining Multi-Paxos, Fast Paxos, Raft, Viewstamped Replication, and formal linearizability proofs in complete detail.',
      })) {
        t4bEvents.push(ev);
        if (!streamCancelIssued && (ev.type === 'message.delta' || ev.type === 'thinking.delta')) {
          streamCancelIssued = true;
          streamCancelReturn = await adapter.cancelTurn('agy-live-2', 't4b');
        }
      }
      const t4bLast = t4bEvents.at(-1);
      agyReport.streamingCancel = {
        cancelIssued: streamCancelIssued,
        cancelReturn: streamCancelReturn,
        terminal: t4bLast?.type,
        nativeStatus: t4bLast?.type === 'turn.cancelled' ? t4bLast.nativeStatus : undefined,
        executionOutcomeUnknown: t4bLast?.type === 'turn.cancelled' ? t4bLast.executionOutcomeUnknown : undefined,
      };
      expect(streamCancelIssued).toBe(true);
      expect(streamCancelReturn).toBe('cancelling');
      expect(t4bLast?.type).toBe('turn.cancelled');
      if (t4bLast?.type === 'turn.cancelled') {
        expect(t4bLast.nativeStatus).toBe('cancelled');
        expect(t4bLast.executionOutcomeUnknown).not.toBe(true);
      }

      await adapter.closeSession('agy-live-2');

      if (process.env.AGORA_SAVE_FIXTURES === '1') {
        const fixturesDir = resolve(process.cwd(), 'packages/adapters/fixtures');
        writeFileSync(
          join(fixturesDir, 'agy-1.5.30-scenarios-sample.json'),
          JSON.stringify(
            {
              meta: {
                engineKind: 'agy-acp',
                cliVersion: (report.cliVersions as Record<string, string>).agy,
                serverVersion: opened.capabilities.engineVersion,
                platform: process.platform,
                arch: process.arch,
                capturedAt: report.timestamp,
                scenarios: ['resume', 'approval', 'mid_approval_cancel', 'streaming_cancel'],
              },
              resumeAndApproval: sanitizeEnvelopes(scenarioTraces.resumeAndApproval!, projA, projB, [memToken]),
              cancel: sanitizeEnvelopes(scenarioTraces.cancel!, projA, projB, [memToken]),
            },
            null,
            2,
          ) + '\n',
        );
      }
    },
    240_000,
  );
});
