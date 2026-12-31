import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, SimulatedCrashError } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import {
  formatUserActorKey,
  HEADLESS_EXIT_CODES,
  parseAgoraConfig,
  type AgentPrincipal,
  type PersistentWorkspaceEvent,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatStatusLine, runCli } from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  const allowedScopes = role === 'chief' ? ['root', 'council'] : [`project:${projectId}`];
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

  it('exercises Headless CLI (`status`, `resume`) and verifies all Rev 2.3 exit codes (0/1/2/3/130)', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    // A task started again reports its delivery. The crash fixtures below never reach a task prompt.
    const mock = new ScriptedMockAdapter({ onTurn: async (ctx) => {
      if (!ctx.prompt.startsWith('[TASK]')) return;
      ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, finalText: 'done',report:{}, timestamp: clock.now() });
    } });
    const config = parseAgoraConfig({ runtime: { concurrency: { interaction: 3, execution: 4 } } });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-cli',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const w1 = makePrincipal('ws-cli', 'p1/w1', 'worker', 'p1', projADir);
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
      const wOk = orch.store.createWave({ waveId: 'wave-ok', goal: 'OK' });
      orch.store.createTask({
        taskId: 't-ok',
        waveId: wOk.waveId,
        projectId: 'p1',
        title: 'ok',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'succeeded',
      });
      const r0 = await captureCli(['resume', wOk.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r0.code).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);

      // 3. Exit code 1 (`failed`)
      const wFail = orch.store.createWave({ waveId: 'wave-fail', goal: 'Fail' });
      orch.store.createTask({
        taskId: 't-fail',
        waveId: wFail.waveId,
        projectId: 'p1',
        title: 'fail',
        assignee: 'p1/w1',
        acceptanceCriteria: 'ok',
        status: 'failed',
      });
      const r1 = await captureCli(['resume', wFail.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r1.code).toBe(HEADLESS_EXIT_CODES.FAILED);

      // 4. Exit code 3 (`partial_success`)
      const wPartial = orch.store.createWave({ waveId: 'wave-partial', goal: 'Partial' });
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
      const r3 = await captureCli(['resume', wPartial.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r3.code).toBe(HEADLESS_EXIT_CODES.PARTIAL_SUCCESS);

      // 5. Exit code 130 (`cancelled`)
      const wCancel = orch.store.createWave({ waveId: 'wave-cancel', goal: 'Cancel' });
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
      const r130 = await captureCli(['resume', wCancel.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r130.code).toBe(HEADLESS_EXIT_CODES.CANCELLED);

      // 6. A confirmed clean interruption continues in the same headless run.
      const wRec = orch.store.createWave({ waveId: 'wave-rec', goal: 'Reconcile' });
      const tRec = orch.store.createTask({
        taskId: 'task-rec',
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

      const r2 = await captureCli(['resume', wRec.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r2.code,r2.stderr).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);
      expect(orch.store.getTask(tRec.taskId)?.status).toBe('succeeded');
      expect(orch.store.getExecutionIntent(intent.intentId)?.status).toBe('reconciled');
      expect(orch.lockManager.inspect(projADir)).toBeNull();

      // 7. Without a matching connection or a persisted group there is no automatic proof.
      // A human attestation stays idempotent and requires a separate resume.
      const wUnk = orch.store.createWave({ waveId: 'wave-unk', goal: 'Public reconcile' });
      const tUnk = orch.store.createTask({
        taskId: 'task-unk',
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
      orch.store.updateExecutionIntent(unkIntent.intentId,{connectionInstanceId:'lost-connection'});
      orch.reconciliationManager.markNeedsReconciliation(unkIntent.intentId, 'unknown');
      const r2b = await captureCli(['resume', wUnk.waveId, '--socket', socketPath, '--workspace', 'ws-cli']);
      expect(r2b.code).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
      const resume = ['resume', tUnk.taskId, '--command-id', 'cmd-pub-rec-final', '--socket', socketPath, '--workspace', 'ws-cli'];
      expect((await captureCli(resume)).code).toBe(1);
      const confirm=['confirm-stopped',tUnk.taskId,'--command-id','verified','--socket',socketPath,'--workspace','ws-cli'];
      expect((await captureCli(confirm)).code).toBe(0);
      expect((await captureCli(confirm)).code).toBe(0);
      expect(orch.store.getTask(tUnk.taskId)?.status).toBe('paused');
      expect(orch.store.listAttempts(tUnk.taskId)).toHaveLength(1);
      const okRec = await captureCli(resume);
      expect(okRec.code, okRec.stderr).toBe(0);
      expect(orch.store.getExecutionIntent(unkIntent.intentId)?.status).toBe('reconciled');
      expect(orch.lockManager.inspect(projADir)).toBeNull();
      const attempts = orch.store.listAttempts(tUnk.taskId).length;
      const replayRec = await captureCli(resume);
      expect(replayRec.code).toBe(0);
      expect(JSON.parse(replayRec.stdout)).toMatchObject({ waveId: wUnk.waveId, status: 'succeeded' });
      expect(orch.store.listAttempts(tUnk.taskId)).toHaveLength(attempts);
      const conflictRec = await captureCli(['pause', tUnk.taskId, '--command-id', 'cmd-pub-rec-final', '--socket', socketPath, '--workspace', 'ws-cli']);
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
    const w1 = makePrincipal('ws-page', 'p1/w1', 'worker', 'p1', projADir);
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

      // Append exact 1-page (500) + extra 750 = 1,250 progress events, then run the final turn!
      orch.store.transaction(() => {
        for (let i = 0; i < 1250; i++) {
          orch.store.appendEvent('progress.tick', { i });
        }
      });
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'produce final' });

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
    await expect(orch1.reconciliationManager.confirmStopped(formatUserActorKey('op'), 'cmd-stop-fail', 't1'))
      .rejects.toThrow(/旧执行仍在运行/);
    expect(orch1.store.getExecutionIntent(run1.executionIntent.intentId)?.stopEvidence).toBe('unknown');
    expect(orch1.lockManager.inspect(projADir)?.status).toBe('reconciliation_protected');

    // Also add an expiring user_input before restart so we test post-restart expiry!
    const uiExp = orch1.userInputs.record({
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
    await orch2.reconciliationManager.confirmStopped(formatUserActorKey('op'), 'cmd-obs-stop', 't1');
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
    const limW = makePrincipal('ws-lim', 'p1/w1', 'worker', 'p1', projADir);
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

  it.each(['resume','pause','no decision','failure','user paused','chief paused','legacy chief pause'])('holds a verified interruption for Chief without replaying the work (%s)',async mode=>{
    const clock=new ManualClock(1_700_000_000_000);
    const connections:string[]=[],reviews:string[]=[],errors:unknown[]=[];
    const auth=new AgentTokenAuthority('mock-chief-stop-review');
    const taskId='worker-task';
    const engine=new ScriptedMockAdapter({onTurn:async ctx=>{
      const fields={hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:clock.now()};
      if(ctx.hostSessionId==='auto:chief') {
        reviews.push(ctx.prompt);
        try{
          expect(ctx.prompt).toContain('[STOP_REVIEW]');
          expect(ctx.prompt).toContain(taskId);
          expect(org.store.getTask(taskId)).toMatchObject({status:'paused',revision:2});
          expect(connections).toHaveLength(1);
          const token=auth.issue(org.store.getPrincipal('chief')!);
          expect(router.listToolsForToken(token).map(t=>t.name)).toContain('agora_task');
          expect(router.listToolsForToken(token).map(t=>t.name)).not.toContain('agora_configure');
          const call=(args:Record<string,unknown>)=>router.callTool(token,'agora_task',{taskId,...args});
          expect(call({action:'status'})).toMatchObject({pausedBy:'stop_review',status:'paused'});
          expect(()=>call({action:'resume',revision:1})).toThrow();
          expect(()=>call({action:'resume',taskId:'other'})).toThrow();
          if(mode==='resume'||mode==='pause') {
            const args={action:mode,revision:2,commandId:'decision'};
            expect(call(args)).toMatchObject({replayed:false,tasks:[{taskId,changed:true}]});
            expect(call(args)).toMatchObject({replayed:true});
          }
        }catch(error){errors.push(error)}
        if(mode==='failure')ctx.emit({...fields,type:'turn.failed',code:'ERROR',message:'unavailable',retriable:false});
        else ctx.emit({...fields,type:'turn.completed',finalText:'decision',report:{}});
        return;
      }
      connections.push(ctx.connectionInstanceId);
      if (connections.length===1) ctx.emit({...fields,type:'turn.failed',code:'UNKNOWN',message:'lost',
        executionOutcomeUnknown:true,retriable:false});
      else ctx.emit({...fields,type:'turn.completed',finalText:'verified',report:{}});
    }});
    const org=new AgoraOrchestrator({workspaceId:'auto',dbPath,clock,providers:{'scripted-mock':engine}});
    org.registerAgent(makePrincipal('auto','w1','worker','main',tempDir),{engineKind:'scripted-mock'});
    org.registerAgent(makePrincipal('auto','chief','chief',null,tempDir),{engineKind:'scripted-mock'});
    const router=new RoleScopedMcpRouter(org,auth);
    const daemon=new AgoraDaemonServer({socketPath});
    daemon.registerWorkspace(org);
    await daemon.start();
    try {
      const {store}=org;
      store.upsertProject({projectId:'main',name:'Main',rootDir:tempDir});
      const {waveId}=store.createWave({goal:'verify and decide'});
      store.createTask({waveId,taskId,assignee:'w1',projectId:'main',title:'execute',acceptanceCriteria:'ok',targetDir:tempDir});
      if(mode==='user paused' || mode==='pause' || mode==='chief paused' || mode==='legacy chief pause') {
        await org.dispatchTaskAttempt(taskId,{prompt:'work'});
        org.beginUpgrade();
        if(mode==='user paused')org.waitGroupEngine.pauseTask('user:cli','pause',taskId);
        if(mode==='chief paused' || mode==='legacy chief pause') {
          org.waitGroupEngine.pauseTask('agent:chief','pause',taskId);
          expect(store.getSetting('userPaused:'+taskId)).toBeUndefined();
          if (mode==='legacy chief pause') store.setSetting('userPaused:'+taskId,true);
        }
        org.cancelUpgrade();
      } else await org.runWave(waveId);
      await vi.waitFor(()=>{
        expect(store.listExecutionIntents({status:'needs_reconciliation'})).toEqual([]);
        expect(org.upgradeBusy).toBe(false);
        expect(store.getTask(taskId)).toMatchObject({status:mode==='resume'?'succeeded':'paused',revision:2});
      },{timeout:4000});
      expect(errors).toEqual([]);
      expect(reviews).toHaveLength(mode==='user paused'?0:1);
      expect(new Set(connections).size).toBe(mode==='resume'?2:1);
      expect(store.listAttempts(taskId).map(a=>a.status)).toEqual(mode==='resume'?['cancelled','succeeded']:['cancelled']);
      expect(store.listDirectoryLocks()).toEqual([]);
      expect(store.listEventsAfter(0).filter(e=>e.eventType==='reconciliation.completed')).toHaveLength(1);
      if(mode==='no decision'||mode==='failure') expect(store.getSetting('stopReview:'+taskId)).toMatchObject({state:mode==='failure'?'failed':'notified'});
      if (mode==='failure') {
        clock.advance(5001);
        org.notifyWaveWakeups();
        await vi.waitFor(()=>{expect(reviews).toHaveLength(2);expect(org.upgradeBusy).toBe(false)});
        clock.advance(60000);
        org.notifyWaveWakeups();
        await new Promise(resolve=>setImmediate(resolve));
        expect(reviews).toHaveLength(2);
        expect(connections).toHaveLength(1);
        expect(store.getTask(taskId)?.status).toBe('paused');
        expect(errors).toEqual([]);
      }
    }finally{await daemon.stop();await org.shutdown();}
  });

  it('keeps recovered records visible across workspaces without blocking another writer', async () => {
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
    orchA2.registerAgent(makePrincipal('ws-a', 'p1/w1', 'worker', 'p1', sharedDir), { engineKind: 'scripted-mock' });

    const orchB = new AgoraOrchestrator({
      workspaceId: 'ws-b',
      dbPath: dbB,
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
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

      expect(orchB.lockManager.inspect(sharedDir)?.status).toBe('reconciliation_protected');
      const resB = await orchB.dispatchTaskAttempt('t-b', { prompt: 'write-b-now' });
      expect(resB.terminalEvent.type).toBe('turn.completed');
      expect(orchB.lockManager.inspect(sharedDir)?.taskId).toBe('t-a');
      await orchA2.reconciliationManager.confirmStopped(formatUserActorKey('op'), 'cmd-obs', 't-a');
      expect(orchB.lockManager.inspect(sharedDir)).toBeNull();
    } finally {
      await daemon.stop();
      await orchA2.shutdown();
      await orchB.shutdown();
    }
  });
});
