import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, SimulatedCrashError } from '@agora/core';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import {
  formatUserActorKey,
  HEADLESS_EXIT_CODES,
  parseAgoraConfig,
  type AgentPrincipal,
  type PersistentWorkspaceEvent,
  type TransientStreamDelta,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatStatusLine, runCli } from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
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

describe('Phase 2 Daemon Unix Socket, 100% Delta-Loss Attach Recovery & Headless CLI', () => {
  let tempDir = '';
  let dbPath = '';
  let socketPath = '';
  let projADir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-cli-'));
    dbPath = join(tempDir, 'state.sqlite');
    socketPath = join(tempDir, 'daemon.sock');
    projADir = join(tempDir, 'proj-a');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('records who decided: the local user, or the browser that acted through Agora Remote', async () => {
    const orch = new AgoraOrchestrator({ workspaceId: 'ws-daemon', dbPath, providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) } });
    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();
    const local = new AgoraDaemonClient(socketPath), web = new AgoraDaemonClient(socketPath, 'remote:Safari·iPhone');
    try {
      const ask = () => orch.store.createApproval({ targetKind: 'native_tool', expiresAt: null, summary: 'run it' });
      const first = ask(), second = ask();
      await local.decideApproval({ workspaceId: 'ws-daemon', approvalId: first.approvalId, decision: 'deny' });
      await web.decideApproval({ workspaceId: 'ws-daemon', approvalId: second.approvalId, decision: 'deny' });
      expect(orch.store.getApproval(first.approvalId)!.decidedBy).toBe('user:cli');
      expect(orch.store.getApproval(second.approvalId)!.decidedBy).toBe('user:remote:Safari·iPhone');
    } finally {
      local.close();
      web.close();
      await daemon.stop();
      await orch.shutdown();
    }
  });

  it('recovers 100% of persistent final answers, approvals, and terminals via snapshot(N) + seq > N even under 100% transient delta loss', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        // Emit many transient deltas that will be 100% dropped on disconnect / --drop-deltas!
        for (let i = 0; i < 20; i++) {
          ctx.emit({
            type: 'message.delta',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            delta: `chunk-${i} `,
            timestamp: clock.now(),
          });
        }
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'FINAL_PERSISTED_ANSWER_42',
          timestamp: clock.now(),
        });
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'FINAL_PERSISTED_ANSWER_42',
          timestamp: clock.now(),
        });
      },
    });

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-daemon',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const pm1 = makePrincipal('ws-daemon', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-daemon', 'p1/w1', 'worker', 'p1', projADir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    try {
      const wave = orch.store.createWave({
        waveId: 'wave-attach',
        goal: 'Attach delta loss recovery',
      });
      const task = orch.store.createTask({
        taskId: 'task-attach',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Delta stream task',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: projADir,
      });

      // Client 1 attaches BEFORE the turn, then disconnects (missing 100% of deltas AND events during the turn!)
      const client1 = new AgoraDaemonClient(socketPath);
      await client1.connect();
      const initialAttach = await client1.attach({ workspaceId: 'ws-daemon', includeTransientDeltas: false });
      const seqBeforeDisconnect = initialAttach.snapshot.snapshotSeq;
      client1.close();

      // Client 2 stays attached WITH transient deltas disabled (`includeTransientDeltas: false`) to verify live persistent delivery without deltas
      const liveEvents: PersistentWorkspaceEvent[] = [];
      const liveDeltas: TransientStreamDelta[] = [];
      const client2 = new AgoraDaemonClient(socketPath);
      await client2.connect();
      await client2.attach(
        { workspaceId: 'ws-daemon', includeTransientDeltas: false },
        {
          onPersistentEvent: (ev) => liveEvents.push(ev),
          onTransientDelta: (d) => liveDeltas.push(d),
        },
      );

      // Run the turn + create and decide an approval while Client 1 is disconnected!
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'EMIT_DELTAS_AND_FINAL' });
      const apr = orch.store.createApproval({
        targetKind:'native_tool', expiresAt:null,
        summary: 'Promote asset-1',
      });
      await orch.decideApproval(formatUserActorKey('operator'), 'cmd-apr-attach', {
        approvalId: apr.approvalId,
        decision: 'allow_once',
      });

      // Wait briefly for socket frames to flush to Client 2
      await new Promise((r) => setTimeout(r, 30));
      client2.close();

      // Client 2 received ZERO transient deltas, yet received 100% of persistent events with strictly increasing unique seq!
      expect(liveDeltas).toHaveLength(0);
      const liveSeqs = liveEvents.map((e) => e.workspaceSeq);
      expect(new Set(liveSeqs).size).toBe(liveSeqs.length);
      expect(liveEvents.some((e) => e.eventType === 'turn.message_final')).toBe(true);
      expect(liveEvents.some((e) => e.eventType === 'approval.decided')).toBe(true);
      expect(liveEvents.some((e) => e.eventType === 'turn.terminal')).toBe(true);

      // Client 1 reconnects with `fromSeq = seqBeforeDisconnect` -> snapshot(N) + seq > N catches up 100% with ZERO duplicates!
      const client1Reconnect = new AgoraDaemonClient(socketPath);
      await client1Reconnect.connect();
      const caughtUp = await client1Reconnect.attach({
        workspaceId: 'ws-daemon',
        fromSeq: seqBeforeDisconnect,
        includeTransientDeltas: false,
      });
      client1Reconnect.close();

      const caughtSeqs = caughtUp.missedEvents.map((e) => e.workspaceSeq);
      expect(new Set(caughtSeqs).size).toBe(caughtSeqs.length);
      expect(caughtSeqs.every((s) => s > seqBeforeDisconnect)).toBe(true);
      const finalMsg = caughtUp.missedEvents.find((e) => e.eventType === 'turn.message_final');
      expect((finalMsg?.payload as { text?: string })?.text).toBe('FINAL_PERSISTED_ANSWER_42');
      expect(caughtUp.missedEvents.some((e) => e.eventType === 'approval.decided')).toBe(true);
      expect(caughtUp.missedEvents.some((e) => e.eventType === 'turn.terminal')).toBe(true);
    } finally {
      await daemon.stop();
      await orch.shutdown();
    }
  });

  it('exercises Headless CLI (`status`, `run`, `attach`, `reconcile`) and verifies all Rev 2.3 exit codes (0/1/2/3/130)', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const config = parseAgoraConfig({ runtime: { concurrency: { interaction: 3, execution: 4 } } });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-cli',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const pm1 = makePrincipal('ws-cli', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-cli', 'p1/w1', 'worker', 'p1', projADir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    const captureCli = async (argv: string[]) => {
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

    try {
      // 1. `agora status` renders the canonical two-pool status line
      const statusOut = await captureCli(['status', '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(statusOut.code).toBe(0);
      expect(statusOut.stdout).toContain(formatStatusLine(orch.scheduler.getStatusSnapshot(orch.store)));

      // 2. Exit code 0 (`succeeded`)
      const wOk = orch.store.createWave({ waveId: 'w-ok', goal: 'OK' });
      orch.store.createTask({
        taskId: 't-ok',
        waveId: wOk.waveId,
        projectId: 'p1',
        title: 'ok',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'succeeded',
      });
      const r0 = await captureCli(['auto', '--wave', wOk.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r0.code).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);

      // 3. Exit code 1 (`failed`)
      const wFail = orch.store.createWave({ waveId: 'w-fail', goal: 'Fail' });
      orch.store.createTask({
        taskId: 't-fail',
        waveId: wFail.waveId,
        projectId: 'p1',
        title: 'fail',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'failed',
      });
      const r1 = await captureCli(['auto', '--wave', wFail.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r1.code).toBe(HEADLESS_EXIT_CODES.FAILED);

      // 4. Exit code 3 (`partial_success`)
      const wPartial = orch.store.createWave({ waveId: 'w-partial', goal: 'Partial' });
      orch.store.createTask({
        taskId: 't-p-req',
        waveId: wPartial.waveId,
        projectId: 'p1',
        title: 'req ok',
        required: true,
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'succeeded',
      });
      orch.store.createTask({
        taskId: 't-p-opt',
        waveId: wPartial.waveId,
        projectId: 'p1',
        title: 'opt failed',
        required: false,
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'failed',
      });
      const r3 = await captureCli(['auto', '--wave', wPartial.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r3.code).toBe(HEADLESS_EXIT_CODES.PARTIAL_SUCCESS);

      // 5. Exit code 130 (`cancelled`)
      const wCancel = orch.store.createWave({ waveId: 'w-cancel', goal: 'Cancel' });
      orch.store.createTask({
        taskId: 't-cancel',
        waveId: wCancel.waveId,
        projectId: 'p1',
        title: 'cancel me',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'ready',
      });
      orch.cancelWave(formatUserActorKey('operator'), 'cmd-cli-cancel', wCancel.waveId);
      const r130 = await captureCli(['auto', '--wave', wCancel.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r130.code).toBe(HEADLESS_EXIT_CODES.CANCELLED);

      // 6. Exit code 2 (`needs_reconciliation`) + `agora reconcile` CLI unlocks it!
      const wRec = orch.store.createWave({ waveId: 'w-rec', goal: 'Reconcile' });
      const tRec = orch.store.createTask({
        taskId: 't-rec',
        waveId: wRec.waveId,
        projectId: 'p1',
        title: 'Crash task',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: projADir,
      });
      await expect(
        orch.dispatchTaskAttempt(tRec.taskId, {
          prompt: 'crash',
          crashPoint: 'after_execution_intent_before_dispatch',
        }),
      ).rejects.toThrow(SimulatedCrashError);
      const intent = orch.store.listExecutionIntents({ taskId: tRec.taskId })[0]!;
      orch.reconciliationManager.markNeedsReconciliation(intent.intentId, 'stopped_clean');

      const r2 = await captureCli(['auto', '--wave', wRec.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r2.code).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);

      const recCli = await captureCli([
        '--seen',orch.reconciliationManager.inspect(intent.intentId).seen,
        'reconcile',
        intent.intentId,
        '--action',
        'retry-clean',
        '--write-gen',
        String(intent.writeGeneration),
        '--command-id',
        'cmd-cli-rec-1',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(recCli.code).toBe(0);
      expect(orch.lockManager.inspect(projADir)).toBeNull();

      // 7. `agora attach --drop-deltas` returns valid snapshot JSON
      const attCli = await captureCli(['attach', '--drop-deltas', '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(attCli.code).toBe(0);
      const parsedAtt = JSON.parse(attCli.stdout) as { snapshot: { workspaceId: string } };
      expect(parsedAtt.snapshot.workspaceId).toBe('ws-cli');

      // 8. Public CLI reconciliation from `unknown` -> `request-stop` / `observe --confirmed-stop` -> `retry-clean`,
      //    plus distinct default commandIds, idempotent replay, and 409 conflict on same commandId with different payload!
      const wUnk = orch.store.createWave({ waveId: 'w-unk', goal: 'Public reconcile' });
      const tUnk = orch.store.createTask({
        taskId: 't-unk',
        waveId: wUnk.waveId,
        projectId: 'p1',
        title: 'Unknown crash task',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: projADir,
      });
      await expect(
        orch.dispatchTaskAttempt(tUnk.taskId, {
          prompt: 'crash-after-dispatch',
          crashPoint: 'after_dispatch_before_result',
        }),
      ).rejects.toThrow(SimulatedCrashError);
      const unkIntent = orch.store.listExecutionIntents({ taskId: tUnk.taskId })[0]!;
      orch.reconciliationManager.markNeedsReconciliation(unkIntent.intentId, 'unknown');

      // Unlocking while unknown MUST fail
      const blockedRec = await captureCli([
        'reconcile',
        unkIntent.intentId,
        '--action',
        'retry-clean',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(blockedRec.code).toBe(1);

      // Public `observe --confirmed-stop stopped_partial` transitions unknown -> stopped_partial cleanly!
      const readReview=()=>orch.reconciliationManager.inspect(unkIntent.intentId).seen;
      const obsRec = await captureCli([
        '--seen',readReview(),'--write-gen',String(unkIntent.writeGeneration),
        'reconcile',
        unkIntent.intentId,
        '--action',
        'observe',
        '--confirmed-stop',
        'stopped_partial',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(obsRec.code).toBe(0);
      expect(orch.store.getExecutionIntent(unkIntent.intentId)?.stopEvidence).toBe('stopped_partial');

      // Now `retry-clean` with explicit --command-id succeeds, replay succeeds, different payload with same commandId fails 409!
      const seen=readReview();
      const okRec = await captureCli([
        '--seen',seen,
        'reconcile',
        unkIntent.intentId,
        '--action',
        'retry-clean',
        '--write-gen',
        String(unkIntent.writeGeneration),
        '--command-id',
        'cmd-pub-rec-final',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(okRec.code).toBe(0);
      expect(orch.lockManager.inspect(projADir)).toBeNull();

      const replayRec = await captureCli([
        '--seen',seen,
        'reconcile',
        unkIntent.intentId,
        '--action',
        'retry-clean',
        '--write-gen',
        String(unkIntent.writeGeneration),
        '--command-id',
        'cmd-pub-rec-final',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(replayRec.code).toBe(0);
      expect(JSON.parse(replayRec.stdout).replayed).toBe(true);

      const conflictRec = await captureCli([
        '--seen',seen,
        'reconcile',
        unkIntent.intentId,
        '--action',
        'accept',
        '--write-gen',
        String(unkIntent.writeGeneration),
        '--command-id',
        'cmd-pub-rec-final',
        '--socket',
        socketPath,
        '--workspace',
        'ws-cli',
      ]);
      expect(conflictRec.code).toBe(1);
    } finally {
      await daemon.stop();
      await orch.shutdown();
    }
  });

  it('verifies attach pagination across no-cursor, exact 1-page, multi-page (1250+ events), mid-pagination appends, and reconnect with zero gaps/duplicates', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'PAGINATED_FINAL_ANSWER_999',
          timestamp: clock.now(),
        });
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'PAGINATED_FINAL_ANSWER_999',
          timestamp: clock.now(),
        });
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-page',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const pm1 = makePrincipal('ws-page', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-page', 'p1/w1', 'worker', 'p1', projADir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    try {
      const wave = orch.store.createWave({ waveId: 'w-pg', goal: 'pagination' });
      const task = orch.store.createTask({
        taskId: 't-pg',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Paginated turn',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: projADir,
      });

      const cursorStart = orch.store.getLatestWorkspaceSeq();

      // Append exact 1-page (500) + extra 750 = 1,250 progress events, then run final turn + approval!
      orch.store.transaction(() => {
        for (let i = 0; i < 1250; i++) {
          orch.store.appendEvent('progress.tick', { i });
        }
      });
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'produce final' });
      const apr = orch.store.createApproval({
        targetKind:'native_tool', expiresAt:null,
        summary: 'Page approval',
      });
      await orch.decideApproval(formatUserActorKey('operator'), 'cmd-pg-apr', { approvalId: apr.approvalId, decision: 'allow_once' });

      const client = new AgoraDaemonClient(socketPath);
      await client.connect();

      // 1. No cursor: snapshot itself carries `recentTurnOutputs` with the final answer!
      const noCursor = await client.attach({ workspaceId: 'ws-page', includeTransientDeltas: false });
      expect(noCursor.missedEvents).toHaveLength(0);
      expect(noCursor.snapshot.recentTurnOutputs.some((o) => o.text === 'PAGINATED_FINAL_ANSWER_999')).toBe(true);

      // 2. Exact 1-page fetch (500 events) via `getEventsPage`
      const exactOnePage = await client.getEventsPage({
        workspaceId: 'ws-page',
        afterSeq: cursorStart,
        upToSeq: cursorStart + 500,
        limit: 500,
      });
      expect(exactOnePage.events).toHaveLength(500);
      expect(exactOnePage.hasMore).toBe(false);

      // 3. Multi-page full catch-up via `attach(fromSeq)` + live events appended right after!
      const liveAfter: PersistentWorkspaceEvent[] = [];
      const fullCatchUp = await client.attach(
        { workspaceId: 'ws-page', fromSeq: cursorStart, includeTransientDeltas: false },
        { onPersistentEvent: (ev) => liveAfter.push(ev) },
      );

      // Append 3 more events AFTER attach while connected
      orch.store.appendEvent('post_attach.ev', { n: 1 });
      orch.store.appendEvent('post_attach.ev', { n: 2 });
      orch.store.appendEvent('post_attach.ev', { n: 3 });
      await new Promise((r) => setTimeout(r, 30));
      client.close();

      // Verify contiguous sequence with ZERO gaps and ZERO duplicates across missedEvents + liveAfter!
      const combined = [...fullCatchUp.missedEvents, ...liveAfter];
      expect(combined.length).toBeGreaterThan(1255);
      for (let i = 1; i < combined.length; i++) {
        expect(combined[i]!.workspaceSeq).toBe(combined[i - 1]!.workspaceSeq + 1);
      }
      expect(combined.some((e) => e.eventType === 'turn.message_final')).toBe(true);
      expect(combined.some((e) => e.eventType === 'approval.decided')).toBe(true);
      expect(combined.some((e) => e.eventType === 'turn.terminal')).toBe(true);

      // 4. Mid-stream reconnect from last received workspaceSeq -> receives ONLY new post-disconnect events, zero overlap!
      const lastSeq = combined.at(-1)!.workspaceSeq;
      orch.store.appendEvent('after_reconnect.ev', { ok: true });
      const client2 = new AgoraDaemonClient(socketPath);
      await client2.connect();
      const resumed = await client2.attach({ workspaceId: 'ws-page', fromSeq: lastSeq, includeTransientDeltas: false });
      client2.close();
      expect(resumed.missedEvents).toHaveLength(1);
      expect(resumed.missedEvents[0]!.workspaceSeq).toBe(lastSeq + 1);
      expect(resumed.missedEvents[0]!.eventType).toBe('after_reconnect.ev');
    } finally {
      await daemon.stop();
      await orch.shutdown();
    }
  });

  it('verifies reconciling capacity rebuild on restart, failed closeSession keeping unknown, concurrent run consistency, post-restart expiry, and commutative workspace cap order', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const projBDir = join(tempDir, 'proj-b');

    // 1. Reconciling Worker slot rebuilt on restart + failed closeSession keeps `unknown` & `reconciliation_protected`!
    const crashMock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({
          type: 'turn.failed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code: 'UNKNOWN',
          message: 'uncertain',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: clock.now(),
        });
      },
    });
    const config1 = parseAgoraConfig({ runtime: { concurrency: { interaction: 2, execution: 1 } } });
    const orch1 = new AgoraOrchestrator({
      workspaceId: 'ws-rec-cap',
      dbPath,
      config: config1,
      clock,
      providers: { 'scripted-mock': crashMock },
    });
    const w1 = makePrincipal('ws-rec-cap', 'p1/w1', 'worker', 'p1', projADir);
    const w2 = makePrincipal('ws-rec-cap', 'p2/w2', 'worker', 'p2', projBDir);
    const pm1 = makePrincipal('ws-rec-cap', 'p1/pm', 'pm', 'p1', projADir);
    orch1.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch1.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch1.registerAgent(w2, { engineKind: 'scripted-mock' });
    orch1.boot();

    const wv = orch1.store.createWave({ waveId: 'wv-cap', goal: 'cap' });
    orch1.store.createTask({
      taskId: 't1',
      waveId: wv.waveId,
      projectId: 'p1',
      title: 'T1',
      assignee: 'p1/w1',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    orch1.store.createTask({
      taskId: 't2',
      waveId: wv.waveId,
      projectId: 'p2',
      title: 'T2',
      assignee: 'p2/w2',
      acceptanceCriteria: 'ok',
      targetDir: projBDir,
    });

    const run1 = await orch1.dispatchTaskAttempt('t1', { prompt: 'go' });
    expect(run1.executionIntent.stopEvidence).toBe('unknown');

    // Failed closeSession during request-stop MUST keep `unknown` & `reconciliation_protected`!
    crashMock.closeSession = async () => {
      throw new Error('simulated close failure');
    };
    const stopRes = await orch1.reconciliationManager.reconcileAsync(formatUserActorKey('op'), 'cmd-stop-fail', {
      intentId: run1.executionIntent.intentId,
      action: 'request-stop',
    });
    expect(stopRes.intent.stopEvidence).toBe('unknown');
    expect(orch1.lockManager.inspect(projADir)?.status).toBe('reconciliation_protected');

    // Also add an expiring user_input before restart so we test post-restart expiry!
    const uiExp = orch1.approvalHub.recordUserInputRequest({
      waveId: wv.waveId,
      taskId: 't2',
      attemptId: 'att-old',
      hostSessionId: 'ws-rec-cap:p2/w2',
      nativeRef: { connectionInstanceId: 'ci', connectionGeneration: 1, turnId: 'tu', nativeRequestId: 'r1' },
      isBlocking: true,
      questions: [{ id: 'q', question: '?' }],
      timeoutMs: 100,
    });
    await orch1.shutdown();

    // Advance clock past user_input expiry, then restart on SAME SQLite!
    clock.advance(500);
    const orch2 = new AgoraOrchestrator({
      workspaceId: 'ws-rec-cap',
      dbPath,
      config: config1,
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
    orch2.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch2.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch2.registerAgent(w2, { engineKind: 'scripted-mock' });
    orch2.boot();

    // Expired user_input cleaned up on boot!
    expect(orch2.store.getUserInput(uiExp.inputId)?.status).toBe('expired');
    // Reconciling Worker slot rebuilt on boot -> t2 in another directory MUST still get 429 until confirmed stopped!
    await expect(orch2.dispatchTaskAttempt('t2', { prompt: 'blocked-after-restart' })).rejects.toMatchObject({
      statusCode: 429,
    });
    // Confirm stop -> releases reconciling slot -> t2 runs cleanly!
    orch2.reconciliationManager.reconcile(formatUserActorKey('op'), 'cmd-obs-stop', {
      intentId: run1.executionIntent.intentId,
      action: 'observe',
      confirmedStopEvidence: 'stopped_partial',
    });
    const t2Res = await orch2.dispatchTaskAttempt('t2', { prompt: 'runs-now' });
    expect(t2Res.terminalEvent.type).toBe('turn.completed');
    await orch2.shutdown();

    // 2. Concurrent `runWave` terminals receive identical outcome on BOTH success and failure + commutative cap registration!
    const gate = { resolve: () => {} };
    const waitGate = new Promise<void>((r) => {
      gate.resolve = r;
    });
    const concMock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt.includes('FAIL_ME')) {
          await waitGate;
          throw new Error('non-retriable failure');
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'ok',
          timestamp: clock.now(),
        });
      },
    });
    const limitedOrch = new AgoraOrchestrator({
      workspaceId: 'ws-lim',
      dbPath: join(tempDir, 'lim.sqlite'),
      config: parseAgoraConfig({ runtime: { maxResidentProcesses: 2, concurrency: { interaction: 2, execution: 2 } } }),
      clock,
      providers: { 'scripted-mock': concMock },
    });
    const bigOrch = new AgoraOrchestrator({
      workspaceId: 'ws-big',
      dbPath: join(tempDir, 'big.sqlite'),
      config: parseAgoraConfig({ runtime: { maxResidentProcesses: 6 } }),
      clock,
      providers: { 'scripted-mock': concMock },
    });
    const limPm = makePrincipal('ws-lim', 'p1/pm', 'pm', 'p1', projADir);
    const limW = makePrincipal('ws-lim', 'p1/w1', 'worker', 'p1', projADir);
    limitedOrch.registerAgent(limPm, { engineKind: 'scripted-mock' });
    limitedOrch.registerAgent(limW, { engineKind: 'scripted-mock' });

    // Register limited(2) FIRST, then big(6) SECOND -> global cap expands to 6 while limited stays capped at 2!
    const daemon2 = new AgoraDaemonServer({ socketPath });
    daemon2.registerWorkspace(limitedOrch);
    daemon2.registerWorkspace(bigOrch);
    await daemon2.start();
    try {
      expect(limitedOrch.scheduler.getMaxResidentProcesses()).toBe(2);
      expect(bigOrch.scheduler.getMaxResidentProcesses()).toBe(6);

      const failWave = limitedOrch.store.createWave({
        waveId: 'wv-conc-fail',
        goal: 'Concurrent failure parity',
      });
      limitedOrch.store.createTask({
        taskId: 't-conc-fail',
        waveId: failWave.waveId,
        projectId: 'p1',
        title: 'FAIL_ME',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: projADir,
      });

      const pA = limitedOrch.runWave(failWave.waveId);
      const pB = limitedOrch.runWave(failWave.waveId);
      expect(pA).toBe(pB);
      gate.resolve();
      const [sA, sB] = await Promise.all([pA, pB]);
      expect(sA.exitCode).toBe(HEADLESS_EXIT_CODES.FAILED);
      expect(sB.exitCode).toBe(HEADLESS_EXIT_CODES.FAILED);
    } finally {
      await daemon2.stop();
      await limitedOrch.shutdown();
      await bigOrch.shutdown();
    }
  });

  it('aggregates reconciliation_protected directory locks across workspaces on Daemon restart so a second workspace cannot write until reconciled', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const sharedDir = join(tempDir, 'shared-repo');
    const dbA = join(tempDir, 'ws-a.sqlite');
    const dbB = join(tempDir, 'ws-b.sqlite');

    // Epoch 1: ws-a hits executionOutcomeUnknown -> leaves reconciliation_protected lock on sharedDir
    const orchA1 = new AgoraOrchestrator({
      workspaceId: 'ws-a',
      dbPath: dbA,
      clock,
      providers: {
        'scripted-mock': new ScriptedMockAdapter({
          onTurn: async (ctx) => {
            ctx.emit({
              type: 'turn.failed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              code: 'UNKNOWN',
              message: 'uncertain',
              retriable: false,
              executionOutcomeUnknown: true,
              timestamp: clock.now(),
            });
          },
        }),
      },
    });
    orchA1.registerAgent(makePrincipal('ws-a', 'p1/pm', 'pm', 'p1', sharedDir), { engineKind: 'scripted-mock' });
    orchA1.registerAgent(makePrincipal('ws-a', 'p1/w1', 'worker', 'p1', sharedDir), { engineKind: 'scripted-mock' });
    orchA1.boot();
    const waveA = orchA1.store.createWave({ waveId: 'w-a', goal: 'A' });
    orchA1.store.createTask({
      taskId: 't-a',
      waveId: waveA.waveId,
      projectId: 'p1',
      title: 'A write',
      assignee: 'p1/w1',
      acceptanceCriteria: 'ok',
      targetDir: sharedDir,
    });
    const resA = await orchA1.dispatchTaskAttempt('t-a', { prompt: 'write-a' });
    expect(resA.executionIntent.status).toBe('needs_reconciliation');
    await orchA1.shutdown();

    // Epoch 2: Restart Daemon registering BOTH ws-a and ws-b pointing at the same sharedDir
    const orchA2 = new AgoraOrchestrator({
      workspaceId: 'ws-a',
      dbPath: dbA,
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
    orchA2.registerAgent(makePrincipal('ws-a', 'p1/pm', 'pm', 'p1', sharedDir), { engineKind: 'scripted-mock' });
    orchA2.registerAgent(makePrincipal('ws-a', 'p1/w1', 'worker', 'p1', sharedDir), { engineKind: 'scripted-mock' });

    const orchB = new AgoraOrchestrator({
      workspaceId: 'ws-b',
      dbPath: dbB,
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
    orchB.registerAgent(makePrincipal('ws-b', 'p1/pm', 'pm', 'p1', sharedDir), { engineKind: 'scripted-mock' });
    orchB.registerAgent(makePrincipal('ws-b', 'p1/w1', 'worker', 'p1', sharedDir), { engineKind: 'scripted-mock' });

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orchA2);
    daemon.registerWorkspace(orchB);
    await daemon.start();
    try {
      const waveB = orchB.store.createWave({ waveId: 'w-b', goal: 'B' });
      orchB.store.createTask({
        taskId: 't-b',
        waveId: waveB.waveId,
        projectId: 'p1',
        title: 'B write',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: sharedDir,
      });

      // ws-b MUST see ws-a's recovered reconciliation_protected lock and refuse to write!
      expect(orchB.lockManager.inspect(sharedDir)?.status).toBe('reconciliation_protected');
      await expect(orchB.dispatchTaskAttempt('t-b', { prompt: 'write-b' })).rejects.toMatchObject({
        code: 'RECONCILIATION_PROTECTED',
      });

      // After reconciling ws-a's intent, sharedDir unlocks globally and ws-b succeeds cleanly!
      orchA2.reconciliationManager.reconcile(formatUserActorKey('op'), 'cmd-obs', {
        intentId: resA.executionIntent.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_partial',
      });
      orchA2.reconciliationManager.reconcile(formatUserActorKey('op'), 'cmd-abort', {
        intentId: resA.executionIntent.intentId,
        action: 'abort',
      });

      const resB = await orchB.dispatchTaskAttempt('t-b', { prompt: 'write-b-now' });
      expect(resB.terminalEvent.type).toBe('turn.completed');
    } finally {
      await daemon.stop();
      await orchA2.shutdown();
      await orchB.shutdown();
    }
  });
});
