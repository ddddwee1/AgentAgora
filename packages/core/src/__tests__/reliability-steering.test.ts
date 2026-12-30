import { threadReply } from '../../../adapters/src/__tests__/fake-stdio-process.js';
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
import { addWorker, makeSimpleEnv } from './reliability-fixtures.js';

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
        const wave = env.orch.store.createWave({ waveId: 'wv-p02-q', goal: 'queued steer' });
        const task = env.orch.store.createTask({
          taskId: 't-p02-q', waveId: wave.waveId, projectId: 'main', title: 'Q', assignee: 'w1',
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
        const steerRes = await env.orch.intervene('user:op', 'w1', 'unconfirmed-queued-steer');
        expect(steerRes.status).toBe('unknown');
        releaseTurn();
        await turnP;
        // Original turn completed, yet unconfirmed 'queued' steer MUST remain 'unknown', NEVER 'confirmed'!
        expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'w1')?.status).toBe('unknown');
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
          else if (msg.method === 'config/read') conn.send({id:msg.id,result:{config:{}}});
          else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg,'thr-p02') });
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
        orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: p1Dir });
        addWorker(orch, 'w1', { engineKind: 'codex-app-server' });

        const wave = orch.store.createWave({ waveId: 'wv-c', goal: 'codex steer' });
        const t1 = orch.store.createTask({
          taskId: 't-c1', waveId: wave.waveId, projectId: 'main', title: 'C1', assignee: 'w1',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        const turn1P = orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn-1' });
        await firstStartSentGate;
        // Pre-ack steer while turn/start hasn't acked yet; buffered turn/completed wins!
        const steer1P = orch.intervene('user:op', 'w1', 'must-not-be-lost-buffered');
        releaseFirstAck();
        const [res1, steer1] = await Promise.all([turn1P, steer1P]);
        expect(res1.terminalEvent.type).toBe('turn.completed');
        expect(steer1.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'w1')?.status).toBe('queued');

        // A different assignment in the same wave must not receive steer1.
        const t2 = orch.store.createTask({
          taskId: 't-c2', waveId: wave.waveId, projectId: 'main', title: 'C2', assignee: 'w1',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });
        const turn2P = orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn-2' });
        // Wait briefly for turn 2 to enter dispatched state, then steer (triggers RPC error on turn/steer)
        await new Promise((r) => setTimeout(r, 20));
        const steer2 = await orch.intervene('user:op', 'w1', 'must-not-be-lost-rpc-rej');
        const res2 = await turn2P;
        expect(res2.terminalEvent.type).toBe('turn.completed');
        expect(promptsSeen[1]).not.toContain('must-not-be-lost-buffered');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'w1')?.status).toBe('queued');
        expect(steer2.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'w1')?.status).toBe('queued');

        // Both rejected messages reach the next turn of their respective assignments.
        await orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn-3' });
        expect(promptsSeen[2]).toContain('must-not-be-lost-buffered');
        expect(promptsSeen[2]).not.toContain('must-not-be-lost-rpc-rej');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'w1')?.status).toBe('confirmed');
        await orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn-4' });
        expect(promptsSeen[3]).toContain('must-not-be-lost-rpc-rej');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'w1')?.status).toBe('confirmed');
      }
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
            else if (msg.method === 'config/read') send({id:msg.id,result:{config:{}}});
            else if (msg.method === 'thread/start') send({ id: msg.id, result: threadReply(msg,'thr-r5') });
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
        orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: p1Dir });
        const w1 = addWorker(orch, 'w1', { engineKind: 'codex-app-server' });
        const wave = orch.store.createWave({ goal: `r5 p02 ${mode}` });
        const task = orch.store.createTask({
          waveId: wave.waveId, projectId: 'main', title: 'Steer target', assignee: w1.agentId, acceptanceCriteria: 'ok', targetDir: p1Dir,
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
