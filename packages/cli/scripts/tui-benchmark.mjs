/**
 * Rev 2.3 §8.1 Quantitative Ink TUI Backpressure Benchmark (Apple Silicon / macOS):
 *  - Runs BOTH 4-way (1 real Wave) AND 7-way (2 real Waves) for 60s each (~40 delta/s per stream)
 *  - Mixes code diffs, long logs, Chinese wide characters, periodic terminal resizes,
 *    priority approvals, and 1 throttled slow `attach` client
 *  - Separate Daemon process & Ink TUI process for exact per-process RSS measurement
 *  - Measures TRUE ANSI stdout frame visibility latencies (key focus indicator `▶ <agent>` & approval ID in bottom dock)
 *  - Unthrottles the slow `attach` client at the end, performs snapshot catch-up if degraded, and verifies
 *    EXACT terminal turnId set parity (0 lost terminals) & bounded socket backlog!
 *
 * Pass thresholds (Rev 2.3 §8.1):
 *  - Key-to-screen render P95 <= 80 ms (verified in actual stdout ANSI frames)
 *  - Approval-to-dock render P95 <= 150 ms (verified in actual stdout ANSI frames)
 *  - Bounded queue peak (<= maxPendingDeltas), transient-only drops, 0 lost terminals/approvals on BOTH TUI and slow client
 *  - 60s RSS growth: TUI client <= +50 MB, Daemon <= +80 MB, combined <= +120 MB
 */
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedMockAdapter } from '../../adapters/dist/testing/index.js';
import { AgoraOrchestrator, SystemClock } from '../../core/dist/index.js';
import { AgoraDaemonServer, giveProof } from '../../daemon/dist/index.js';
import { parseAgoraConfig } from '../../protocol/dist/index.js';
import { startOrgTreeTui } from '../dist/tui/index.js';

const __filename = fileURLToPath(import.meta.url);

function stripAnsi(text) {
  return text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001B\][^\u0007]*\u0007/g, '');
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

function mb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

const SAMPLE_DELTAS = [
  '@@ -42,7 +42,11 @@ export async function reconcileIntent(intentId: string) {\n',
  '+  // 中文宽字符压测：验证多并发流式输出、代码 Diff 与终端缩放下的稳定渲染延迟\n',
  'INFO [2026-12-14T18:30:00Z] scheduler: pool=execution active=4/4 resident=7/10 queue=0 seq=1042\n',
  '+  const verified = computeSnapshotHash(readFileSync(targetPath, "utf8")); // 校验哈希一致性\n',
  'DEBUG [tool.progress] running vitest suite: packages/core/src/__tests__/phase3-org-and-kb.test.ts PASS (67ms)\n',
];

// ---- Child Mode 1: Daemon Process ----
if (process.argv[2] === '--daemon') {
  const socketPath = process.argv[3];
  const dir = process.argv[4];
  const streams = Number(process.argv[5]);
  const durationSec = Number(process.argv[6]);
  const waves = streams >= 7 ? 2 : 1;

  const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
  const config = parseAgoraConfig({ runtime: { concurrency: { interaction: 3, execution: 8 }, maxResidentProcesses: 12 } });
  const orch = new AgoraOrchestrator({
    workspaceId: 'ws-bench',
    dbPath: join(dir, 'bench.sqlite'),
    clock: SystemClock,
    config,
    providers: { 'scripted-mock': mock },
  });
  const register = (id, role, projectId) => {
    const root = join(dir, id.replace('/', '_'));
    mkdirSync(root, { recursive: true });
    orch.registerAgent(
      {
        workspaceId: 'ws-bench',
        agentId: id,
        role,
        projectId,
        generation: 1,
        allowedScopes: role === 'chief' ? ['root', 'council'] : [`project:${projectId}`],
        fileScope: { projectRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [root] },
      },
      { engineKind: 'scripted-mock' },
    );
  };
  register('chief', 'chief', null);
  register('p1/pm', 'pm', 'p1');
  if (waves > 1) register('p2/pm', 'pm', 'p2');

  // Create REAL Wave records (1 Wave for 4-way, 2 distinct Waves for 7-way!)
  const waveIds = ['wave-bench-1'];
  orch.store.createWave({ waveId: 'wave-bench-1', goal: 'Bench Wave 1' });
  if (waves > 1) {
    waveIds.push('wave-bench-2');
    orch.store.createWave({ waveId: 'wave-bench-2', goal: 'Bench Wave 2' });
  }

  const streamEntries = [];
  for (let i = 1; i <= streams; i++) {
    const isSecondWave = waves > 1 && i > 4;
    const proj = isSecondWave ? 'p2' : 'p1';
    const waveId = isSecondWave ? 'wave-bench-2' : 'wave-bench-1';
    const aid = `${proj}/w${i}`;
    register(aid, 'worker', proj);
    streamEntries.push({ agentId: aid, waveId });
  }
  orch.boot();

  const daemon = new AgoraDaemonServer({
    socketPath,
    slowClientDeltaDropHighWaterBytes: 32 * 1024,
    slowClientPersistentCatchupHighWaterBytes: 64 * 1024,
  });
  daemon.registerWorkspace(orch);
  await daemon.start();

  const startRss = process.memoryUsage().rss;
  let peakRss = startRss;
  process.send?.({ type: 'ready', startRss, waveIds });

  await new Promise((resolve) => {
    process.once('message', (msg) => {
      if (msg?.type === 'begin') resolve();
    });
  });

  const baselineRss = process.memoryUsage().rss;
  peakRss = baselineRss;

  let totalDeltasSent = 0;
  let totalApprovalsSent = 0;
  const terminalTurnIds = [];
  const endAt = Date.now() + durationSec * 1000;

  // Emit ~40 delta/s per stream (every 25ms -> 1 delta per stream!)
  let tick = 0;
  const deltaTimer = setInterval(() => {
    if (Date.now() >= endAt) return;
    const now = Date.now();
    tick++;
    for (let s = 0; s < streamEntries.length; s++) {
      const { agentId, waveId } = streamEntries[s];
      const delta = {
        daemonEpoch: orch.store.daemonEpoch,
        workspaceId: 'ws-bench',
        hostSessionId: `ws-bench:${agentId}`,
        turnId: `${waveId}:turn-s${s}`,
        deltaType: tick % 7 === 0 ? 'tool.progress' : 'message.delta',
        delta: `[${waveId}] ${SAMPLE_DELTAS[(tick + s) % SAMPLE_DELTAS.length]}`,
        ...(tick % 7 === 0 ? { toolCallId: `tc-${s}` } : {}),
        timestamp: now,
      };
      for (const sub of orch['subscribers']) {
        sub.onTransientDelta?.(delta);
      }
      totalDeltasSent++;
    }
    const curRss = process.memoryUsage().rss;
    if (curRss > peakRss) peakRss = curRss;
  }, 25);

  // Periodically inject priority approvals & wave-tagged terminal outputs
  const eventTimer = setInterval(() => {
    if (Date.now() >= endAt) return;
    totalApprovalsSent++;
    const waveId = waveIds[(totalApprovalsSent - 1) % waveIds.length];
    const aprId = `apr-bench-${totalApprovalsSent}`;
    orch.store.appendEvent('approval.requested', {
      waveId,
      approvalId: aprId,
      summary: `[${waveId}] Step #${totalApprovalsSent} 中文审批压测`,
      targetKind: 'native_tool',
    });
    setTimeout(() => {
      orch.store.appendEvent('approval.decided', { waveId, approvalId: aprId, decision: 'allow_once' });
    }, 350);

    if (totalApprovalsSent % 2 === 0) {
      const idx = terminalTurnIds.length;
      const target = streamEntries[idx % streamEntries.length];
      const turnId = `${target.waveId}:turn-fin-${idx + 1}`;
      terminalTurnIds.push(turnId);
      orch.store.appendEvent('turn.terminal', {
        waveId: target.waveId,
        turnId,
        agentId: target.agentId,
        terminalType: 'turn.completed',
        finalText: `[${target.waveId}] Terminal result #${idx + 1}`,
        outcomeUnknown: false,
      });
    }
  }, 1500);

  await delay(durationSec * 1000 + 250);
  clearInterval(deltaTimer);
  clearInterval(eventTimer);

  // Final marker terminal event so BOTH TUI and slow attach client verify 0 lost terminals!
  const finalTurnId = `${waveIds[0]}:turn-bench-final`;
  terminalTurnIds.push(finalTurnId);
  orch.store.appendEvent('turn.terminal', {
    waveId: waveIds[0],
    turnId: finalTurnId,
    agentId: streamEntries[0].agentId,
    terminalType: 'turn.completed',
    finalText: 'BENCH_DONE',
    outcomeUnknown: false,
  });
  await delay(300);

  const endRss = process.memoryUsage().rss;
  peakRss = Math.max(peakRss, endRss);
  const slowTelemetry = daemon.getSlowClientTelemetry();
  process.send?.({
    type: 'daemon-done',
    waveIds,
    totalDeltasSent,
    totalApprovalsSent,
    totalTerminalsSent: terminalTurnIds.length,
    terminalTurnIds,
    slowClientDroppedDeltas: slowTelemetry.droppedTransientDeltas,
    degradedCatchupEvents: slowTelemetry.degradedCatchupEvents,
    catchupNotificationsSent: slowTelemetry.catchupNotificationsSent,
    peakClientWritableBytes: slowTelemetry.peakClientWritableBytes,
    baselineRssMb: mb(baselineRss),
    endRssMb: mb(endRss),
    peakRssMb: mb(peakRss),
    rssDeltaMb: mb(endRss - baselineRss),
    peakDeltaMb: mb(peakRss - baselineRss),
  });

  // Wait for parent to finish slow-client unthrottle & paginated catch-up, then report post-catchup telemetry!
  await new Promise((resolve) => {
    process.on('message', (msg) => {
      if (msg?.type === 'collect-telemetry') {
        process.send?.({ type: 'telemetry', slowTelemetry: daemon.getSlowClientTelemetry() });
      } else if (msg?.type === 'shutdown') {
        resolve();
      }
    });
    setTimeout(resolve, 10_000);
  });
  await daemon.stop();
  await orch.shutdown();
  process.exit(0);
}

// ---- Child Mode 2: Real Ink TUI Process (verifies ACTUAL rendered ANSI stdout frames!) ----
if (process.argv[2] === '--tui') {
  const socketPath = process.argv[3];
  const durationSec = Number(process.argv[4]);

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;

  const stdout = new PassThrough();
  stdout.columns = 110;
  stdout.rows = 30;
  stdout.isTTY = true;
  const stderr = new PassThrough();
  stderr.on('data', () => {});

  const keyLatencies = [];
  const approvalLatencies = [];
  const seenApprovals = new Set();
  const seenTerminals = new Set();

  let pendingKeyStart = null;
  let pendingKeyTargetAgent = null;
  const pendingApprovalArrivedAt = new Map();

  // Inspect EVERY real rendered ANSI frame written by Ink to stdout!
  stdout.on('data', (chunk) => {
    const clean = stripAnsi(chunk.toString('utf8'));
    if (pendingKeyStart !== null && pendingKeyTargetAgent !== null) {
      // Confirm rendered terminal frame actually contains focus cursor `▶` on the target agent's row!
      const focusedLineMatched = clean
        .split('\n')
        .some((line) => line.includes('▶') && line.includes(pendingKeyTargetAgent));
      if (focusedLineMatched) {
        keyLatencies.push(performance.now() - pendingKeyStart);
        pendingKeyStart = null;
        pendingKeyTargetAgent = null;
      }
    }
    if (pendingApprovalArrivedAt.size > 0 && clean.includes('[APPROVAL')) {
      for (const [aprId, t0] of [...pendingApprovalArrivedAt.entries()]) {
        if (clean.includes(aprId)) {
          pendingApprovalArrivedAt.delete(aprId);
          seenApprovals.add(aprId);
          approvalLatencies.push(performance.now() - t0);
        }
      }
    }
  });

  const tui = await startOrgTreeTui({
    socketPath,
    workspaceId: 'ws-bench',
    stdin,
    stdout,
    stderr,
    maxFps: 30,
    storeOptions: { maxPendingDeltas: 256, maxLinesPerSession: 200, flushIntervalMs: 33 },
  });

  const origIngest = tui.store.ingestPersistentEvent.bind(tui.store);
  tui.store.ingestPersistentEvent = (ev) => {
    if (ev.eventType === 'approval.requested' && typeof ev.payload?.approvalId === 'string') {
      if (!seenApprovals.has(ev.payload.approvalId)) {
        pendingApprovalArrivedAt.set(ev.payload.approvalId, performance.now());
      }
    }
    if (ev.eventType === 'turn.terminal' && typeof ev.payload?.turnId === 'string') {
      seenTerminals.add(ev.payload.turnId);
    }
    origIngest(ev);
  };

  await delay(100);
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  process.send?.({ type: 'tui-ready', baselineRssMb: mb(baselineRss) });

  const endAt = Date.now() + durationSec * 1000;
  let navStep = 0;
  const navTimer = setInterval(() => {
    if (Date.now() >= endAt) return;
    const state = tui.store.getViewState();
    const count = state.orgNodes.length;
    if (count > 1) {
      const goingDown = navStep % 2 === 0 ? state.focusedIndex < count - 1 : state.focusedIndex === 0;
      const targetIdx = goingDown ? Math.min(count - 1, state.focusedIndex + 1) : Math.max(0, state.focusedIndex - 1);
      if (targetIdx !== state.focusedIndex && pendingKeyStart === null) {
        pendingKeyStart = performance.now();
        const target = state.orgNodes[targetIdx];
        pendingKeyTargetAgent = target.role === 'chief' && target.agentId === 'chief' ? 'Chief' : target.agentId;
        stdin.write(goingDown ? 'j' : 'k');
      }
    }
    navStep++;
    if (navStep % 10 === 0) {
      stdout.columns = navStep % 20 === 0 ? 120 : 88;
      stdout.rows = navStep % 20 === 0 ? 32 : 22;
      stdout.emit('resize');
    }
    const cur = process.memoryUsage().rss;
    if (cur > peakRss) peakRss = cur;
  }, 500);

  await delay(durationSec * 1000 + 800);
  clearInterval(navTimer);

  const endRss = process.memoryUsage().rss;
  peakRss = Math.max(peakRss, endRss);
  const metrics = { ...tui.store.metrics };
  tui.close();

  process.send?.({
    type: 'tui-done',
    keySamples: keyLatencies.length,
    unfinishedKey: pendingKeyStart !== null,
    keyP50Ms: percentile(keyLatencies, 50),
    keyP95Ms: percentile(keyLatencies, 95),
    keyMaxMs: percentile(keyLatencies, 100),
    approvalSamples: approvalLatencies.length,
    approvalP50Ms: percentile(approvalLatencies, 50),
    approvalP95Ms: percentile(approvalLatencies, 95),
    approvalMaxMs: percentile(approvalLatencies, 100),
    seenTerminals: seenTerminals.size,
    seenTerminalIds: [...seenTerminals],
    queuePeak: metrics.queuePeak,
    maxPendingDeltas: metrics.maxPendingDeltas,
    droppedTransientDeltas: metrics.droppedTransientDeltas,
    receivedTransientDeltas: metrics.receivedTransientDeltas,
    receivedPersistentEvents: metrics.receivedPersistentEvents,
    baselineRssMb: mb(baselineRss),
    endRssMb: mb(endRss),
    peakRssMb: mb(peakRss),
    rssDeltaMb: mb(endRss - baselineRss),
    peakDeltaMb: mb(peakRss - baselineRss),
  });
  process.exit(0);
}

// ---- Parent Coordinator: Runs 4-way (1 Wave) AND 7-way (2 Waves) ----
async function runScenario(label, streams, durationSec) {
  const dir = mkdtempSync(join(tmpdir(), `agora-p3-bench-${streams}-`));
  const socketPath = join(dir, 'bench.sock');
  let slowSocket = null;
  let slowDrainTimer = null;
  try {
    const daemonChild = fork(__filename, ['--daemon', socketPath, dir, String(streams), String(durationSec)], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    await new Promise((resolve, reject) => {
      daemonChild.once('message', (msg) => {
        if (msg?.type === 'ready') resolve();
      });
      daemonChild.once('exit', (code) => reject(new Error(`Daemon exited early (${code})`)));
    });

    // Attach 1 throttled slow client (reads only 512B every 500ms to induce real socket backpressure,
    // then unthrottles at end and verifies EXACT terminal set parity via live stream + snapshot catch-up!)
    slowSocket = createConnection(socketPath);
    await new Promise((resolve, reject) => {
      slowSocket.once('connect', resolve);
      slowSocket.once('error', reject);
    });

    const slowSeenTerminalIds = new Set();
    let slowReceivedDeltas = 0;
    let slowLastSeq = 0;
    let slowCatchupFromSeq = null;
    let slowCatchupRequests = 0;
    let slowBuf = '';
    const pendingRpc = new Map();

    const processSlowChunk = (chunk) => {
      if (!chunk) return;
      slowBuf += chunk.toString('utf8');
      let nl = slowBuf.indexOf('\n');
      while (nl !== -1) {
        const line = slowBuf.slice(0, nl).trim();
        slowBuf = slowBuf.slice(nl + 1);
        if (line) {
          try {
            const frame = JSON.parse(line);
            if (frame.notification === 'workspace.delta') {
              slowReceivedDeltas++;
            } else if (frame.notification === 'workspace.event' && frame.event) {
              if (frame.event.workspaceSeq > slowLastSeq) slowLastSeq = frame.event.workspaceSeq;
              if (frame.event.eventType === 'turn.terminal' && frame.event.payload?.turnId) {
                slowSeenTerminalIds.add(frame.event.payload.turnId);
              }
            } else if (frame.notification === 'workspace.catchup_required') {
              const fromSeq = typeof frame.fromSeq === 'number' ? frame.fromSeq : slowLastSeq;
              slowCatchupFromSeq = slowCatchupFromSeq === null ? fromSeq : Math.min(slowCatchupFromSeq, fromSeq);
            } else if (typeof frame.id === 'number' && pendingRpc.has(frame.id)) {
              const res = pendingRpc.get(frame.id);
              pendingRpc.delete(frame.id);
              res(frame.result);
            }
          } catch {
            // ignore partial
          }
        }
        nl = slowBuf.indexOf('\n');
      }
    };

    const call = (id, method) => new Promise((resolve) => {
      pendingRpc.set(id, resolve);
      slowSocket.write(`${JSON.stringify({ id, method, params: {} })}\n`);
    });
    slowSocket.on('data', processSlowChunk);
    giveProof(socketPath, (await call(-1, 'daemon.hello')).challenge);
    await call(-2, 'daemon.prove');
    slowSocket.off('data', processSlowChunk);
    slowSocket.write(
      `${JSON.stringify({
        id: 1,
        method: 'workspace.attach',
        params: { workspaceId: 'ws-bench', includeTransientDeltas: true, subscribe: true },
      })}\n`,
    );
    slowSocket.pause();
    slowDrainTimer = setInterval(() => {
      const chunk = slowSocket?.read(512);
      if (chunk) processSlowChunk(chunk);
    }, 500);

    // Start real Ink TUI child process
    const tuiChild = fork(__filename, ['--tui', socketPath, String(durationSec)], {
      // This child has a synthetic interactive TTY, even when the runner does not.
      env: { ...process.env, TERM: 'xterm-256color' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    await new Promise((resolve, reject) => {
      tuiChild.once('message', (msg) => {
        if (msg?.type === 'tui-ready') resolve();
      });
      tuiChild.once('exit', (code) => reject(new Error(`TUI exited early (${code})`)));
    });

    const daemonDoneP = new Promise((resolve) => {
      daemonChild.on('message', (msg) => {
        if (msg?.type === 'daemon-done') resolve(msg);
      });
    });
    const tuiDoneP = new Promise((resolve) => {
      tuiChild.on('message', (msg) => {
        if (msg?.type === 'tui-done') resolve(msg);
      });
    });

    daemonChild.send({ type: 'begin' });
    const [daemonReport, tuiReport] = await Promise.all([daemonDoneP, tuiDoneP]);

    // Unthrottle slow client, drain remaining frames, and run BOUNDED PAGINATED catch-up (`workspace.events_page`)!
    clearInterval(slowDrainTimer);
    slowDrainTimer = null;
    slowSocket.on('data', processSlowChunk);
    slowSocket.resume();
    await delay(250);

    let rpcId = 2;
    let cursor = slowCatchupFromSeq !== null ? slowCatchupFromSeq : slowLastSeq;
    while (true) {
      slowCatchupRequests++;
      const reqId = rpcId++;
      const page = await new Promise((resolve) => {
        pendingRpc.set(reqId, resolve);
        slowSocket.write(
          `${JSON.stringify({
            id: reqId,
            method: 'workspace.events_page',
            params: { workspaceId: 'ws-bench', afterSeq: cursor, limit: 8 },
          })}\n`,
        );
        setTimeout(() => resolve({ events: [], nextCursor: cursor, hasMore: false }), 2000);
      });
      const evs = page?.events ?? [];
      for (const ev of evs) {
        if (ev.eventType === 'turn.terminal' && ev.payload?.turnId) {
          slowSeenTerminalIds.add(ev.payload.turnId);
        }
      }
      if (evs.length === 0 || !page?.hasMore || page.nextCursor <= cursor) break;
      cursor = page.nextCursor;
    }

    // Collect post-catchup slow-client telemetry so catch-up write peak is included in the 256 KiB bound!
    const postTelemetry = await new Promise((resolve) => {
      const onMsg = (msg) => {
        if (msg?.type === 'telemetry') {
          daemonChild.off('message', onMsg);
          resolve(msg.slowTelemetry);
        }
      };
      daemonChild.on('message', onMsg);
      daemonChild.send({ type: 'collect-telemetry' });
      setTimeout(() => resolve(null), 2000);
    });
    if (postTelemetry) {
      daemonReport.slowClientDroppedDeltas = postTelemetry.droppedTransientDeltas;
      daemonReport.degradedCatchupEvents = postTelemetry.degradedCatchupEvents;
      daemonReport.catchupNotificationsSent = postTelemetry.catchupNotificationsSent;
      daemonReport.peakClientWritableBytes = postTelemetry.peakClientWritableBytes;
    }

    slowSocket.destroy();
    daemonChild.send({ type: 'shutdown' });
    await Promise.all([
      daemonChild.exitCode !== null ? Promise.resolve() : new Promise((r) => daemonChild.once('exit', r)),
      tuiChild.exitCode !== null ? Promise.resolve() : new Promise((r) => tuiChild.once('exit', r)),
    ]);

    const expectedTerminals = new Set(daemonReport.terminalTurnIds);
    const tuiTerminalSet = new Set(tuiReport.seenTerminalIds);
    const tuiMissingTerminals = [...expectedTerminals].filter((id) => !tuiTerminalSet.has(id));
    const slowClientMissingTerminals = [...expectedTerminals].filter((id) => !slowSeenTerminalIds.has(id));

    const combinedRssDeltaMb = Number((tuiReport.rssDeltaMb + daemonReport.rssDeltaMb).toFixed(2));
    const passed =
      tuiReport.keySamples > 0 && !tuiReport.unfinishedKey &&
      tuiReport.keyP95Ms <= 80 &&
      tuiReport.approvalSamples === daemonReport.totalApprovalsSent &&
      tuiReport.approvalP95Ms <= 150 &&
      tuiReport.queuePeak <= tuiReport.maxPendingDeltas &&
      tuiMissingTerminals.length === 0 &&
      slowClientMissingTerminals.length === 0 &&
      daemonReport.slowClientDroppedDeltas > 0 &&
      daemonReport.peakClientWritableBytes <= 256 * 1024 &&
      tuiReport.rssDeltaMb <= 50 &&
      daemonReport.rssDeltaMb <= 80 &&
      combinedRssDeltaMb <= 120;

    return {
      label,
      streams,
      durationSec,
      waveIds: daemonReport.waveIds,
      passed,
      daemon: {
        ...daemonReport,
        terminalTurnIds: undefined,
      },
      tui: {
        ...tuiReport,
        seenTerminalIds: undefined,
        missingTerminals: tuiMissingTerminals.length,
      },
      slowClient: {
        receivedDeltas: slowReceivedDeltas,
        seenTerminals: slowSeenTerminalIds.size,
        expectedTerminals: expectedTerminals.length,
        missingTerminals: slowClientMissingTerminals.length,
        catchupFromSeq: slowCatchupFromSeq,
        catchupRequests: slowCatchupRequests,
      },
      combinedRssDeltaMb,
    };
  } finally {
    if (slowDrainTimer) clearInterval(slowDrainTimer);
    slowSocket?.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}

const durationSec = Number(process.env.AGORA_BENCH_DURATION_SEC ?? '60');
const r4 = await runScenario('4-way (1 Wave)', 4, durationSec);
const r7 = await runScenario('7-way (2 Waves)', 7, durationSec);
const summary = { durationSec, results: [r4, r7] };
console.log(JSON.stringify(summary, null, 2));
if (!r4.passed || !r7.passed) {
  process.exit(1);
}
