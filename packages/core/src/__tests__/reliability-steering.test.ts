import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished } from 'vitest';
import { CodexAppServerAdapter, type JsonObject, type SpawnFunction, type SpawnedProcessLike } from '@agora/adapters';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { AgoraOrchestrator, ManualClock } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

describe('steering', () => {
    function createFakeCodexSpawn(
      onMessage: (conn: { send(m: JsonObject): void; exit(code?: number): void }, msg: JsonObject) => void,
    ): SpawnFunction {
      return () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const raw = Object.assign(new EventEmitter(), {
          pid: 88_888,
          stdin,
          stdout,
          stderr,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill(signal: NodeJS.Signals | number = 'SIGTERM') {
            if (raw.exitCode !== null || raw.signalCode !== null) return false;
            raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
            queueMicrotask(() => {
              stdout.end();
              stderr.end();
              raw.emit('exit', null, raw.signalCode);
            });
            return true;
          },
        });
        const conn = {
          send: (message: JsonObject) => {
            stdout.write(`${JSON.stringify(message)}\n`);
          },
          exit: (code = 0) => {
            if (raw.exitCode !== null) return;
            raw.exitCode = code;
            stdout.end();
            stderr.end();
            raw.emit('exit', code, null);
          },
        };
        const rl = createInterface({ input: stdin, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          onMessage(conn, JSON.parse(trimmed) as JsonObject);
        });
        return raw as unknown as SpawnedProcessLike;
      };
    }

    it('[P0-2] never confirms unconfirmed queued/pre-ack live steers on turn completion; requeues unsent steers and preserves unknown outcomes', async () => {
      // A. Provider returning 'queued' (no native confirmation) MUST NEVER be confirmed when turn completes!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-p02-q', goal: 'queued steer', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-p02-q', waveId: wave.waveId, projectId: 'p1', title: 'Q', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: join(env.dir, 'p1'),
        });
        let releaseTurn!: () => void;
        const turnGate = new Promise<void>((r) => { releaseTurn = r; });
        let started!: () => void;
        const startedGate = new Promise<void>((r) => { started = r; });
        env.setTurnHandler(async (ctx) => {
          started();
          await turnGate;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
        });
        env.mock.steerTurn = async () => 'queued';

        const turnP = env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run' });
        await startedGate;
        const steerRes = await env.orch.intervene('user:op', 'p1/w1', 'unconfirmed-queued-steer');
        expect(steerRes.status).toBe('unknown');
        releaseTurn();
        await turnP;
        // Original turn completed, yet unconfirmed 'queued' steer MUST remain 'unknown', NEVER 'confirmed'!
        expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/w1')?.status).toBe('unknown');
      }

      // B. Real CodexAppServerAdapter: pre-ack steer + buffered turn/completed arrives first -> requeued to 'queued' & delivered next turn!
      {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-p02-codex-')));
        let turnNum = 0;
        let releaseFirstAck!: () => void;
        const firstAckGate = new Promise<void>((r) => { releaseFirstAck = r; });
        let firstStartSent!: () => void;
        const firstStartSentGate = new Promise<void>((r) => { firstStartSent = r; });
        const promptsSeen: string[] = [];

        const spawnFn = createFakeCodexSpawn((conn, msg) => {
          if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
          else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: { thread: { id: 'thr-p02' }, sandbox: { type: 'workspaceWrite', networkAccess: false } } });
          else if (msg.method === 'turn/start') {
            turnNum++;
            const inputArr = (msg.params as { input?: Array<{ text?: string }> })?.input ?? [];
            promptsSeen.push(inputArr.map((x) => x.text ?? '').join('\n'));
            if (turnNum === 1) {
              firstStartSent();
              // Buffered terminal arrives BEFORE turn/start ack!
              conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'ct-1', status: 'completed' } } });
              void firstAckGate.then(() => {
                conn.send({ id: msg.id, result: { turn: { id: 'ct-1' } } });
              });
            } else if (turnNum === 2) {
              // Delayed turn/steer RPC error on turn 2!
              void firstAckGate.then(() => {
                conn.send({ id: msg.id, result: { turn: { id: 'ct-2' } } });
              });
            } else {
              conn.send({ id: msg.id, result: { turn: { id: `ct-${turnNum}` } } });
              conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: `ct-${turnNum}`, status: 'completed' } } });
            }
          } else if (msg.method === 'turn/steer') {
            conn.send({ id: msg.id, error: { code: -32001, message: 'steer rejected' } });
            conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'ct-2', status: 'completed' } } });
          }
        });

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: 'ws-p02-codex',
          dbPath: join(dir, 'state.sqlite'),
          config: parseAgoraConfig({}),
          clock: new ManualClock(),
          providers: { 'codex-app-server': codex },
        });
        onTestFinished(async () => {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        });
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const chief: AgentPrincipal = {
          workspaceId: 'ws-p02-codex', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const pm = orch.topologyManager.createProject(chief, 'p1', { projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server' }).pmPrincipal;
        orch.topologyManager.createWorker(pm, 'w1', { agentId: 'p1/w1', engineKind: 'codex-app-server' });

        const wave = orch.store.createWave({ waveId: 'wv-c', goal: 'codex steer', budget: orch.config.runtime.waveBudget });
        const t1 = orch.store.createTask({
          taskId: 't-c1', waveId: wave.waveId, projectId: 'p1', title: 'C1', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        const turn1P = orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn-1' });
        await firstStartSentGate;
        // Pre-ack steer while turn/start hasn't acked yet; buffered turn/completed wins!
        const steer1P = orch.intervene('user:op', 'p1/w1', 'must-not-be-lost-buffered');
        releaseFirstAck();
        const [res1, steer1] = await Promise.all([turn1P, steer1P]);
        expect(res1.terminalEvent.type).toBe('turn.completed');
        expect(steer1.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'p1/w1')?.status).toBe('queued');

        // Next turn (turn 2) delivers steer1, and a delayed turn/steer RPC rejection on turn 2 ALSO requeues steer2!
        const t2 = orch.store.createTask({
          taskId: 't-c2', waveId: wave.waveId, projectId: 'p1', title: 'C2', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });
        const turn2P = orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn-2' });
        // Wait briefly for turn 2 to enter dispatched state, then steer (triggers RPC error on turn/steer)
        await new Promise((r) => setTimeout(r, 20));
        const steer2 = await orch.intervene('user:op', 'p1/w1', 'must-not-be-lost-rpc-rej');
        const res2 = await turn2P;
        expect(res2.terminalEvent.type).toBe('turn.completed');
        expect(promptsSeen[1]).toContain('must-not-be-lost-buffered');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'p1/w1')?.status).toBe('confirmed');
        expect(steer2.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'p1/w1')?.status).toBe('queued');

        // Turn 3 delivers steer2 and confirms it!
        const t3 = orch.store.createTask({
          taskId: 't-c3', waveId: wave.waveId, projectId: 'p1', title: 'C3', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });
        await orch.dispatchTaskAttempt(t3.taskId, { prompt: 'turn-3' });
        expect(promptsSeen[2]).toContain('must-not-be-lost-rpc-rej');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'p1/w1')?.status).toBe('confirmed');
      }
    });

    it('[R1-P0-2] keeps Codex steer unknown (never confirmed on turn.completed and never requeued) for malformed result/error payloads and mismatched turnId', async () => {
      type SteerFrameMode =
        | 'missing_result_error'
        | 'wrong_turn_id'
        | 'accepted_string_false'
        | 'accepted_number_0'
        | 'embedded_error'
        | 'malformed_rpc_error_empty';
      const runSteerFrameCase = async (mode: SteerFrameMode) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `agora-r3-p02-${mode}-`)));
        const dbPath = join(dir, 'state.sqlite');
        const clock = new ManualClock(1_760_600_000_000);
        let releaseTurnEnd!: () => void;
        const turnEndGate = new Promise<void>((r) => { releaseTurnEnd = r; });
        let steerReceivedResolve!: () => void;
        const steerReceived = new Promise<void>((r) => { steerReceivedResolve = r; });

        const spawnFn: SpawnFunction = () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const raw = Object.assign(new EventEmitter(), {
            stdin,
            stdout,
            stderr,
            pid: 99123,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
              if (raw.exitCode !== null || raw.signalCode !== null) return false;
              raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
              queueMicrotask(() => {
                stdout.end();
                stderr.end();
                raw.emit('exit', null, raw.signalCode);
              });
              return true;
            },
          });
          const send = (obj: JsonObject) => stdout.write(JSON.stringify(obj) + '\n');
          createInterface({ input: stdin }).on('line', (line) => {
            if (!line.trim()) return;
            const msg = JSON.parse(line) as JsonObject;
            if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
            else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr-p02' }, sandbox: { type: 'workspaceWrite', networkAccess: false } } });
            else if (msg.method === 'turn/start') {
              send({ id: msg.id, result: { turn: { id: 'codex-real-turn-1' } } });
              send({ method: 'turn/started', params: { threadId: 'thr-p02', turn: { id: 'codex-real-turn-1' } } });
              void turnEndGate.then(() => {
                send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'codex-real-turn-1', status: 'completed' } } });
              });
            } else if (msg.method === 'turn/steer') {
              if (mode === 'missing_result_error') {
                send({ id: msg.id });
              } else if (mode === 'wrong_turn_id') {
                send({ id: msg.id, result: { turnId: 'codex-unrelated-turn-99' } });
              } else if (mode === 'accepted_string_false') {
                send({ id: msg.id, result: { accepted: 'false' } });
              } else if (mode === 'accepted_number_0') {
                send({ id: msg.id, result: { accepted: 0 } });
              } else if (mode === 'embedded_error') {
                send({ id: msg.id, result: { error: 'rejected' } });
              } else {
                send({ id: msg.id, error: {} });
              }
              steerReceivedResolve();
            }
          });
          return raw as SpawnedProcessLike;
        };

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: `ws-p02-${mode}`,
          dbPath,
          vaultBaseDir: join(dir, 'vault'),
          config: parseAgoraConfig({}),
          clock,
          providers: { 'codex-app-server': codex },
        });
        const chief: AgentPrincipal = {
          workspaceId: `ws-p02-${mode}`,
          agentId: 'chief',
          role: 'chief',
          projectId: null,
          generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const pm = orch.topologyManager.createProject(chief, 'init-p1', {
          projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server',
        }).pmPrincipal;
        const w1 = orch.topologyManager.createWorker(pm, 'init-w1', {
          agentId: 'p1/w1', engineKind: 'codex-app-server',
        }).worker;
        const wave = orch.store.createWave({ goal: 'p02 frame validation', budget: orch.config.runtime.waveBudget });
        const task = orch.store.createTask({
          waveId: wave.waveId, projectId: 'p1', title: 'Steer task', assignee: w1.agentId, acceptor: pm.agentId, acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        try {
          const turnP = orch.dispatchTaskAttempt(task.taskId, { prompt: 'start turn' });
          await new Promise((r) => setTimeout(r, 30));
          const steerRes = await orch.intervene('user:op', w1.agentId, `must-stay-unknown-${mode}`);
          await steerReceived;
          expect(steerRes.status).toBe('unknown');

          // Now let original turn complete cleanly -> delivery MUST STILL be `unknown`, NEVER `confirmed` and NEVER `queued`!
          releaseTurnEnd();
          const done = await turnP;
          expect(done.terminalEvent.type).toBe('turn.completed');
          const delivery = orch.store.getInboxDelivery(steerRes.messageId, w1.agentId)!;
          expect(delivery.status).toBe('unknown');
          expect(delivery.turnLease).toContain('steer-pending:');
        } finally {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      };

      await runSteerFrameCase('missing_result_error');
      await runSteerFrameCase('wrong_turn_id');
      await runSteerFrameCase('accepted_string_false');
      await runSteerFrameCase('accepted_number_0');
      await runSteerFrameCase('embedded_error');
      await runSteerFrameCase('malformed_rpc_error_empty');
    });

    it('[R1-P0-2] enforces strict allowlist on Codex turn/steer responses across all 4 malformed frames plus unknown/completed fields, keeping delivery unknown after turn.completed', async () => {
      type R5SteerCase =
        | 'success_false'
        | 'delivered_false'
        | 'turn_wrong_thread'
        | 'turn_failed_error'
        | 'turn_completed'
        | 'extra_unknown_key'
        | 'valid_empty'
        | 'valid_allowlisted';

      const runCase = async (mode: R5SteerCase) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `agora-r5-p02-${mode}-`)));
        const dbPath = join(dir, 'state.sqlite');
        const clock = new ManualClock(1_760_700_000_000);
        let releaseTurnEnd!: () => void;
        const turnEndGate = new Promise<void>((r) => { releaseTurnEnd = r; });
        let steerReceivedResolve!: () => void;
        const steerReceived = new Promise<void>((r) => { steerReceivedResolve = r; });

        const spawnFn: SpawnFunction = () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const raw = Object.assign(new EventEmitter(), {
            stdin, stdout, stderr, pid: 99551,
            exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
            kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
              if (raw.exitCode !== null || raw.signalCode !== null) return false;
              raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
              queueMicrotask(() => { stdout.end(); stderr.end(); raw.emit('exit', null, raw.signalCode); });
              return true;
            },
          });
          const send = (obj: JsonObject) => stdout.write(JSON.stringify(obj) + '\n');
          createInterface({ input: stdin }).on('line', (line) => {
            if (!line.trim()) return;
            const msg = JSON.parse(line) as JsonObject;
            if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
            else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr-r5' }, sandbox: { type: 'workspaceWrite', networkAccess: false } } });
            else if (msg.method === 'turn/start') {
              send({ id: msg.id, result: { turn: { id: 'turn-r5-1' } } });
              send({ method: 'turn/started', params: { threadId: 'thr-r5', turn: { id: 'turn-r5-1' } } });
              void turnEndGate.then(() => {
                send({ method: 'turn/completed', params: { threadId: 'thr-r5', turn: { id: 'turn-r5-1', status: 'completed' } } });
              });
            } else if (msg.method === 'turn/steer') {
              const payloads: Record<R5SteerCase, JsonObject> = {
                success_false: { success: false },
                delivered_false: { delivered: false },
                turn_wrong_thread: { accepted: true, turn: { id: 'turn-r5-1', threadId: 'other' } },
                turn_failed_error: { turn: { id: 'turn-r5-1', status: 'failed', error: { message: 'failed' } } },
                turn_completed: { turn: { id: 'turn-r5-1', status: 'completed' } },
                extra_unknown_key: { accepted: true, unexpectedFlag: true },
                valid_empty: {},
                valid_allowlisted: {
                  accepted: true, ok: true, status: 'accepted', rejected: false, stale: false, queued: false,
                  threadId: 'thr-r5', turnId: 'turn-r5-1',
                  turn: { id: 'turn-r5-1', threadId: 'thr-r5', status: 'inProgress' },
                },
              };
              send({ id: msg.id, result: payloads[mode] });
              steerReceivedResolve();
            }
          });
          return raw as SpawnedProcessLike;
        };

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: `ws-r5-p02-${mode}`,
          dbPath,
          vaultBaseDir: join(dir, 'vault'),
          config: parseAgoraConfig({}),
          clock,
          providers: { 'codex-app-server': codex },
        });
        const chief: AgentPrincipal = {
          workspaceId: `ws-r5-p02-${mode}`, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const pm = orch.topologyManager.createProject(chief, 'init-p1', {
          projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server',
        }).pmPrincipal;
        const w1 = orch.topologyManager.createWorker(pm, 'init-w1', {
          agentId: 'p1/w1', engineKind: 'codex-app-server',
        }).worker;
        const wave = orch.store.createWave({ goal: `r5 p02 ${mode}`, budget: orch.config.runtime.waveBudget });
        const task = orch.store.createTask({
          waveId: wave.waveId, projectId: 'p1', title: 'Steer target', assignee: w1.agentId, acceptor: pm.agentId, acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        try {
          const turnP = orch.dispatchTaskAttempt(task.taskId, { prompt: 'run' });
          await new Promise((r) => setTimeout(r, 30));
          const steerReceipt = await orch.intervene('user:op', w1.agentId, `steer-${mode}`);
          await steerReceived;
          releaseTurnEnd();
          const done = await turnP;
          expect(done.terminalEvent.type).toBe('turn.completed');

          const delivery = orch.store.getInboxDelivery(steerReceipt.messageId, w1.agentId)!;
          if (mode === 'valid_empty' || mode === 'valid_allowlisted') {
            expect(steerReceipt.status).toBe('accepted');
            expect(delivery.status).toBe('confirmed');
          } else {
            expect(steerReceipt.status).toBe('unknown');
            expect(delivery.status).toBe('unknown');
          }
        } finally {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      };

      for (const mode of [
        'success_false',
        'delivered_false',
        'turn_wrong_thread',
        'turn_failed_error',
        'turn_completed',
        'extra_unknown_key',
        'valid_empty',
        'valid_allowlisted',
      ] as const) {
        await runCase(mode);
      }
    });
});
