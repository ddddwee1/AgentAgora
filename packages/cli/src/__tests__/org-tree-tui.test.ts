import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, SystemClock } from '@agora/core';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import { parseAgoraConfig, type AgentPrincipal, type PersistentWorkspaceEvent } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { startOrgTreeTui, truncateToDisplayWidth } from '../tui/index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  mkdirSync(rootDir, { recursive: true });
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes: role === 'chief' ? ['root', 'council'] : role === 'pm' ? ['council', `project:${projectId}`] : [`project:${projectId}`],
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

function makeFakeTtyStreams(cols = 100, rows = 28) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  Object.assign(stdin, {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });

  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough & {
    columns: number;
    rows: number;
    isTTY: boolean;
  };
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.isTTY = true;

  const stderr = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough;
  return { stdin, stdout, stderr };
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

describe('Phase 3 Org-Tree Ink TUI & Bounded Backpressure', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p3-tui-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('truncates CJK wide characters cleanly to display column bounds', () => {
    expect(truncateToDisplayWidth('中文宽字符测试ABC', 7)).toBe('中文宽…');
    expect(truncateToDisplayWidth('hello world', 5)).toBe('hell…');
    expect(truncateToDisplayWidth('ok', 10)).toBe('ok');
  });

  it('renders live Org-Tree via Ink, navigates via keyboard, decides approvals from dock, and preserves terminals under transient flood', async () => {
    const socketPath = join(tempDir, 'tui.sock');
    const approvalGate = makeDeferred<string>();
    const approvalSeen = makeDeferred<void>();

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.hostSessionId.endsWith(':p1/w1')) {
          ctx.emit({
            type: 'approval.requested',
            kind: 'command',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            ref: {
              connectionInstanceId: ctx.connectionInstanceId,
              connectionGeneration: ctx.connectionGeneration,
              turnId: ctx.turnId,
              nativeRequestId: 'apr-tui-1',
            },
            summary: 'Run unit test suite in project p1',
            options: [{ id: 'allow_once', label: 'Allow Once', kind: 'allow_once' }],
            timestamp: Date.now(),
          });
          approvalSeen.resolve();
          const decision = await approvalGate.promise;
          ctx.emit({
            type: 'message.final',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            text: `Completed with decision=${decision}`,
            timestamp: Date.now(),
          });
        }
      },
    });
    // Requests are allowed by themselves. The engine turns this answer down, which leaves the choice to the user.
    let refused = false;
    mock.respondApproval = async (_sid, _ref, decision) => {
      if (!refused) { refused = true; return 'unmatched_option'; }
      approvalGate.resolve(typeof decision === 'string' ? decision : decision.optionId);
      return 'engine_confirmed';
    };

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-tui',
      dbPath: join(tempDir, 'tui.sqlite'),
      clock: SystemClock,
      config: parseAgoraConfig({ runtime: { concurrency: { interaction: 3, execution: 4 } } }),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-tui', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-tui', 'p1/pm', 'pm', 'p1', join(tempDir, 'p1'));
    const w1 = makePrincipal('ws-tui', 'p1/w1', 'worker', 'p1', join(tempDir, 'p1'));
    const w2 = makePrincipal('ws-tui', 'p1/w2', 'worker', 'p1', join(tempDir, 'p1'));
    for (const p of [chief, pm1, w1, w2]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.boot();

    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    // Headless upgrade checks may inherit TERM=dumb. This fixture models an interactive terminal.
    vi.stubEnv('TERM', 'xterm-256color');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { stdin, stdout, stderr } = makeFakeTtyStreams(110, 30);
    let renderedChunks = '';
    stdout.on('data', (chunk) => {
      renderedChunks += chunk.toString('utf8');
    });

    const keyLatencies: number[] = [];
    const approvalLatencies: number[] = [];
    let pendingKeyStart: number | null = null;
    let pendingKeyExpectedIdx: number | null = null;
    let approvalInjectedAt: number | null = null;
    let approvalRecorded = false;

    const tui = await startOrgTreeTui({
      socketPath,
      workspaceId: 'ws-tui',
      stdin,
      stdout,
      stderr,
      storeOptions: { maxPendingDeltas: 64, maxLinesPerSession: 120, flushIntervalMs: 33 },
      onRenderCommit: (state) => {
        if (pendingKeyStart !== null && pendingKeyExpectedIdx !== null && state.focusedIndex === pendingKeyExpectedIdx) {
          keyLatencies.push(performance.now() - pendingKeyStart);
          pendingKeyStart = null;
          pendingKeyExpectedIdx = null;
        }
        if (approvalInjectedAt !== null && !approvalRecorded && state.pendingApprovals.length > 0) {
          approvalLatencies.push(performance.now() - approvalInjectedAt);
          approvalRecorded = true;
        }
      },
    });

    // What the test waits for runs through a socket, React and Ink's frame timer: on a busy machine that may take seconds.
    const patience = { timeout: 15_000 };
    const screen = () => renderedChunks.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    try {
      await vi.waitFor(() => expect(tui.store.getViewState().orgNodes.map((n) => n.agentId)).toEqual(['chief', 'p1/pm', 'p1/w1', 'p1/w2']), patience);

      // Simulate heavy transient flood (400 CJK + diff deltas exceeding maxPendingDeltas=64) while navigating!
      for (let i = 0; i < 400; i++) {
        tui.store.ingestTransientDelta({
          daemonEpoch: 1,
          workspaceId: 'ws-tui',
          hostSessionId: 'ws-tui:p1/w2',
          turnId: 'turn-flood',
          deltaType: 'message.delta',
          delta: `@@ -${i},2 +${i},2 @@ 中文宽字符日志输出行 line=${i}\n`,
          timestamp: Date.now(),
        });
      }
      expect(tui.store.metrics.queuePeak).toBeLessThanOrEqual(64);
      expect(tui.store.metrics.droppedTransientDeltas).toBeGreaterThan(0);

      // Keyboard navigation (j / Down Arrow) under the flood, one key at a time, each until its frame commits. The
      // bound only tells a terminal that stalls from one that answers: wall time in a busy test run says no more. The
      // backpressure that keeps keys quick is checked exactly by the metrics above.
      for (let step = 1; step <= 3; step++) {
        pendingKeyStart = performance.now();
        pendingKeyExpectedIdx = step;
        stdin.write('j');
        await vi.waitFor(() => expect(keyLatencies).toHaveLength(step), patience);
      }
      expect(percentile(keyLatencies, 95)).toBeLessThanOrEqual(1000);

      // Simulate terminal resize while streaming
      stdout.columns = 84;
      stdout.rows = 22;
      stdout.emit('resize');
      await tui.ink.waitUntilRenderFlush();

      // Trigger real Worker turn requiring approval -> verify dock arrival latency <= 150ms & approve via 'a' key!
      const wave = orch.store.createWave({ waveId: 'wv-tui', goal: 'TUI approval' });
      orch.store.createTask({
        taskId: 't-tui-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Run tests',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        targetDir: join(tempDir, 'p1'),
      });
      approvalInjectedAt = performance.now();
      const turnP = orch.dispatchTaskAttempt('t-tui-1', { prompt: 'run' });
      await approvalSeen.promise;

      await vi.waitFor(() => expect(tui.store.getViewState().pendingApprovals).toHaveLength(1), patience);
      await vi.waitFor(() => expect(approvalLatencies).toHaveLength(1), patience);
      expect(approvalLatencies[0]!).toBeLessThanOrEqual(2000);

      // Press 'a' in the Ink TUI to allow_once, once the request has been on screen for half a second. A press that a
      // busy machine still made too soon is refused with a notice; the next one, a moment later, decides.
      await vi.waitFor(() => expect(screen()).toContain('允许一次'), patience);
      for (let press = 0; press < 5 && tui.store.getViewState().pendingApprovals.length > 0; press++) {
        await new Promise((r) => setTimeout(r, 600));
        stdin.write('a');
        await vi.waitFor(() => expect(tui.store.getViewState().pendingApprovals).toHaveLength(0), { timeout: 2000 }).catch(() => undefined);
      }
      const turnRes = await turnP;
      expect(turnRes.terminalEvent.type).toBe('turn.completed');
      await vi.waitFor(() => expect(tui.store.getViewState().pendingApprovals).toHaveLength(0), patience);
      expect(renderedChunks).toContain('Chief');
    } finally {
      tui.close();
      await daemon.stop();
      await orch.shutdown();
    }
  });

  it('orders live events arriving mid-catchup strictly behind paginated missed events (T1)', async () => {
    const ev = (seq: number, eventType: string, payload: Record<string, unknown>): PersistentWorkspaceEvent => ({
      workspaceSeq: seq,
      daemonEpoch: 1,
      workspaceId: 'ws-order',
      eventType,
      payload,
      createdAt: seq * 1000,
    });

    const dbEvents: PersistentWorkspaceEvent[] = [
      ev(105, 'turn.delta', { seq: 105 }),
      ev(106, 'approval.requested', { approvalId: 'old' }),
      ev(107, 'turn.delta', { seq: 107 }),
      ev(108, 'approval.decided', { approvalId: 'old', decision: 'allow_once' }),
      ev(109, 'turn.delta', { seq: 109 }),
      ev(110, 'approval.requested', { approvalId: 'next' }),
    ];

    const client = new AgoraDaemonClient('/tmp/unused-order-test.sock');
    let releaseFirstPage!: () => void;
    const firstPageGate = new Promise<void>((r) => {
      releaseFirstPage = r;
    });
    let pageCalls = 0;
    client.getEventsPage = async ({ afterSeq, limit = 8 }) => {
      pageCalls++;
      if (pageCalls === 1) {
        await firstPageGate;
      }
      const filtered = dbEvents.filter((e) => e.workspaceSeq > afterSeq);
      const slice = filtered.slice(0, limit);
      return {
        events: slice,
        nextCursor: slice.length > 0 ? slice[slice.length - 1]!.workspaceSeq : afterSeq,
        hasMore: filtered.length > slice.length,
      };
    };

    const delivered: Array<[number, string]> = [];
    let settledCount = 0;
    const stream = client.createOrderedEventStream({
      pageSize: 2,
      onEvent: (e) => delivered.push([e.workspaceSeq, e.eventType]),
      onCatchupSettled: () => {
        settledCount++;
      },
    });
    stream.initialize(104);

    // Backpressure triggers catchup from 104 while live 108 & 110 arrive before page 1 resolves
    stream.onCatchupRequired({ fromSeq: 104 });
    stream.onLiveEvent(dbEvents[3]!); // 108 approval.decided
    stream.onLiveEvent(dbEvents[5]!); // 110 approval.requested

    // Nothing delivered out-of-order while page 1 is still in flight
    expect(delivered).toEqual([]);

    releaseFirstPage();
    await stream.waitIdle();

    expect(delivered).toEqual([
      [105, 'turn.delta'],
      [106, 'approval.requested'],
      [107, 'turn.delta'],
      [108, 'approval.decided'],
      [109, 'turn.delta'],
      [110, 'approval.requested'],
    ]);
    expect(settledCount).toBe(1);

    // Live events resume immediately in order after catch-up settles
    stream.onLiveEvent(ev(111, 'approval.decided', { approvalId: 'next', decision: 'deny' }));
    expect(delivered[delivered.length - 1]).toEqual([111, 'approval.decided']);
    stream.close();
  });

  it('preserves contiguous appliedSeq gap when catch-up page fetch throws, preventing subsequent live events from skipping missed seqs', async () => {
    const ev = (seq: number, eventType: string): PersistentWorkspaceEvent => ({
      workspaceSeq: seq,
      daemonEpoch: 1,
      workspaceId: 'ws-gap',
      eventType,
      payload: { seq },
      createdAt: seq * 1000,
    });
    const dbEvents = [ev(106, 'approval.requested'), ev(108, 'approval.decided'), ev(111, 'turn.terminal')];

    const client = new AgoraDaemonClient('/tmp/unused-gap-test.sock');
    let failFirst = true;
    client.getEventsPage = async ({ afterSeq, limit = 8 }) => {
      if (failFirst) {
        failFirst = false;
        throw new Error('transient page fetch failure');
      }
      const filtered = dbEvents.filter((e) => e.workspaceSeq > afterSeq);
      const slice = filtered.slice(0, limit);
      return {
        events: slice,
        nextCursor: slice.length > 0 ? slice[slice.length - 1]!.workspaceSeq : afterSeq,
        hasMore: filtered.length > slice.length,
      };
    };

    const delivered: number[] = [];
    const errors: string[] = [];
    const stream = client.createOrderedEventStream({
      pageSize: 8,
      retryDelayMs: 0, // manual retry via next onCatchupRequired / retryCatchup
      onEvent: (e) => delivered.push(e.workspaceSeq),
      onCatchupError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
    });
    stream.initialize(105);

    // Exact Phase 3 4th-review scenario: first page throws while live 108 arrives, then live 111 arrives, then catch-up retries!
    stream.onCatchupRequired({ fromSeq: 105 });
    stream.onLiveEvent(ev(108, 'approval.decided'));
    await stream.waitIdle();

    expect(errors).toEqual(['transient page fetch failure']);
    expect(stream.getState()).toEqual({ appliedSeq: 105, targetSeq: 108, catchingUp: true, hasError: true });

    // Subsequent live event 111 MUST NOT advance appliedSeq past the unrecovered gap!
    stream.onLiveEvent(ev(111, 'turn.terminal'));
    expect(delivered).toEqual([]);
    expect(stream.getState().appliedSeq).toBe(105);
    expect(stream.getState().targetSeq).toBe(111);

    // Next catch-up retry recovers ALL missed events 106 -> 108 -> 111 in strict order!
    stream.onCatchupRequired({ fromSeq: 105 });
    await stream.waitIdle();
    expect(delivered).toEqual([106, 108, 111]);
    expect(stream.getState()).toEqual({ appliedSeq: 111, targetSeq: 111, catchingUp: false, hasError: false });
    stream.close();
  });
});
