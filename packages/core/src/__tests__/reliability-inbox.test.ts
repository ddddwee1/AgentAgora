import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SimulatedCrashError } from '../index.js';
import { makeGitWorkspace, makeSimpleEnv, git, expectErrorCode } from './reliability-fixtures.js';

describe('inbox', () => {
    it('writes channel message and inbox in one SQLite transaction, rolls back pre-dispatch failures, preserves unknown on crash/outcomeUnknown, and enforces generation & scope isolation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-inbox', goal: 'inbox durability', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-inbox-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Inbox task',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });

      // 1) Atomic same-transaction write of channel message + queued inbox delivery for both target and manager
      const sent = await env.orch.intervene('user:op', 'p1/w1', 'keep-tests');
      expect(sent.status).toBe('next_turn');
      expect(sent.managerNotified).toBe('p1/pm');
      const w1Row = env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')!;
      expect(w1Row).toMatchObject({
        messageId: sent.messageId,
        recipientAgentId: 'p1/w1',
        generation: 1,
        scope: 'project:p1',
        status: 'queued',
        turnLease: null,
      });
      expect(env.orch.store.listChannelMessages('project:p1').some((m) => m.messageId === sent.messageId)).toBe(true);
      const pmRows = env.orch.store.listInboxDeliveries({ recipientAgentId: 'p1/pm', status: 'queued' });
      expect(pmRows).toHaveLength(1);
      expect(pmRows[0]!.scope).toBe('project:p1');

      // 2) Pre-dispatch crash (`after_execution_intent_before_dispatch`) -> leased -> boot() rolls back to `queued`!
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, {
          prompt: 'attempt-1',
          crashPoint: 'after_execution_intent_before_dispatch',
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('leased');

      const r1 = await env.restart();
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });
      // Reconcile the pre-dispatch crashed intent so task returns to ready
      const eiPre = r1.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
      r1.orch.reconciliationManager.reconcile('user:op', 'rec-pre', {
        intentId: eiPre.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiPre.writeGeneration,
      });

      // 3) Pre-dispatch openSession failure -> rolls back to `queued` immediately!
      const origOpen = env.mock.openSession.bind(env.mock);
      env.mock.openSession = async () => {
        throw new Error('session open failed before startTurn');
      };
      await expect(r1.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-open-fail' })).rejects.toThrow(
        'session open failed',
      );
      env.mock.openSession = origOpen;
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // 4) Post-dispatch crash (`after_dispatch_before_result`) -> boot() marks `unknown` (NEVER lost, NEVER burnt)!
      r1.orch.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
      await expect(
        r1.orch.dispatchTaskAttempt(task.taskId, {
          prompt: 'attempt-crash-mid',
          crashPoint: 'after_dispatch_before_result',
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      const r2 = await env.restart();
      const afterMidCrash = r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')!;
      expect(afterMidCrash.status).toBe('unknown');
      expect(afterMidCrash.turnLease).toBeTruthy();

      // Reconcile as stopped_clean + retry-clean -> requeues `unknown` back to `queued`!
      const eiMid = r2.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;
      r2.orch.reconciliationManager.reconcile('user:op', 'obs-mid', {
        intentId: eiMid.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_clean',
      });
      r2.orch.reconciliationManager.reconcile('user:op', 'retry-mid', {
        intentId: eiMid.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiMid.writeGeneration,
      });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // 5) executionOutcomeUnknown -> preserves `unknown` without confirming!
      env.setTurnHandler(async (ctx) => {
        ctx.emit({
          type: 'turn.failed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code: 'STREAM_DROP',
          message: 'dropped',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: env.clock.now(),
        });
      });
      await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-unknown' });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('unknown');

      // Requeue explicitly via operator recovery, reconcile task, then complete cleanly -> `confirmed`!
      const eiUnk = r2.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;
      r2.orch.reconciliationManager.reconcile('user:op', 'obs-unk', {
        intentId: eiUnk.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_partial',
      });
      r2.orch.reconciliationManager.reconcile('user:op', 'retry-unk', {
        intentId: eiUnk.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiUnk.writeGeneration,
      });
      // stopped_partial did NOT auto-requeue; operator explicitly requeues!
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('unknown');
      r2.orch.store.requeueInboxDelivery(sent.messageId, 'p1/w1');
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('queued');

      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'completed',
          timestamp: env.clock.now(),
        });
      });
      const completed = await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-ok' });
      expect(seenPrompts.at(-1)).toContain('[human_override] keep-tests');
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'confirmed',
        turnLease: completed.attempt.turnId,
      });

      // 6) Generation isolation: bump p1/w1 generation from 1 -> 2; gen=1 message MUST NOT be delivered to gen=2!
      const staleMsg = await r2.orch.intervene('user:op', 'p1/w1', 'gen-1-only');
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'p1/w1')?.generation).toBe(1);
      r2.orch.store.bumpPrincipalGeneration('p1/w1');
      expect(r2.orch.store.getPrincipal('p1/w1')?.generation).toBe(2);

      const task2 = r2.orch.store.createTask({
        taskId: 't-inbox-gen2',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Gen2 task',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      await r2.orch.dispatchTaskAttempt(task2.taskId, { prompt: 'gen2-prompt' });
      expect(seenPrompts.at(-1)).not.toContain('gen-1-only');
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'p1/w1')?.status).toBe('queued');

      // 7) Scope isolation: enqueue `council` and unauthorized `project:p2` messages to `p1/pm`!
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-council-pm',
        recipientAgentId: 'p1/pm',
        generation: 1,
        scope: 'council',
        body: '[council_only] sync-contract',
      });
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-cross-proj',
        recipientAgentId: 'p1/pm',
        generation: 1,
        scope: 'project:p2',
        body: '[p2_leak] forbidden',
      });

      const pmTask = r2.orch.store.createTask({
        taskId: 't-pm-scope',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'PM project task',
        assignee: 'p1/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      await r2.orch.dispatchTaskAttempt(pmTask.taskId, { prompt: 'pm-project-work' });
      const pmTaskPrompt = seenPrompts.at(-1)!;
      // p1/pm receives its own project:p1 notice, NEVER `council` and NEVER `project:p2`!
      expect(pmTaskPrompt).toContain('[human_override to p1/w1] keep-tests');
      expect(pmTaskPrompt).not.toContain('sync-contract');
      expect(pmTaskPrompt).not.toContain('forbidden');
      expect(r2.orch.store.getInboxDelivery('msg-council-pm', 'p1/pm')?.status).toBe('queued');
      expect(r2.orch.store.getInboxDelivery('msg-cross-proj', 'p1/pm')?.status).toBe('queued');

      // Now run a `council` coordination turn for `p1/pm` -> delivers `council`, STILL blocks unauthorized `project:p2`!
      await r2.orch.dispatchCoordinationTurn('p1/pm', {
        waveId: wave.waveId,
        scope: 'council',
        prompt: '[COORD:EXTERNAL_DEP] check',
      });
      const councilPrompt = seenPrompts.at(-1)!;
      expect(councilPrompt).toContain('sync-contract');
      expect(councilPrompt).not.toContain('forbidden');
      expect(r2.orch.store.getInboxDelivery('msg-council-pm', 'p1/pm')?.status).toBe('confirmed');
      expect(r2.orch.store.getInboxDelivery('msg-cross-proj', 'p1/pm')?.status).toBe('queued');
    });

    it('handles live steerTurn reliably without race-burning rejected steers or losing unknown outcomes', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-steer', goal: 'live steer', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-steer',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Steer target',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });

      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
      let turnStarted!: () => void;
      const startedGate = new Promise<void>((r) => {
        turnStarted = r;
      });

      env.setTurnHandler(async (ctx) => {
        turnStarted();
        await turnGate;
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'finished',
          timestamp: env.clock.now(),
        });
      });

      // Mock steerTurn rejecting AFTER the turn already completes!
      let rejectSteer!: () => void;
      const steerGate = new Promise<void>((r) => {
        rejectSteer = r;
      });
      env.mock.steerTurn = async () => {
        await steerGate;
        return 'rejected';
      };

      const turnPromise = env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'running' });
      await startedGate;
      const steerPromise = env.orch.intervene('user:op', 'p1/w1', 'late-steer-rejected');

      // Complete the running turn BEFORE steerTurn resolves `'rejected'`!
      releaseTurn();
      await turnPromise;
      rejectSteer();
      const steerRes = await steerPromise;

      expect(steerRes.status).toBe('next_turn');
      // Because two-step `steer-pending:` lease isolated it from turn completion, it MUST NOT be falsely confirmed!
      expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });
    });

    it('[P2-3] rolls back intervene when manager inbox write fails and protects unknown state on conflict settlement & verifying DB fault injection for online reconcile', async () => {
      // 1) Manager inbox failure rollback inside `intervene`
      {
        const env = makeSimpleEnv();
        const eventsBefore = env.orch.store.listEventsAfter(0).length;
        const msgsBefore = env.orch.store.listChannelMessages().length;
        const inboxBefore = env.orch.listInboxDeliveries().length;

        const origEnqueue = env.orch.store.enqueueInboxDelivery.bind(env.orch.store);
        let calls = 0;
        env.orch.store.enqueueInboxDelivery = (params) => {
          calls++;
          if (calls === 2) throw new Error('injected manager inbox write failure');
          return origEnqueue(params);
        };
        await expect(env.orch.intervene('user:op', 'p1/w1', 'must-rollback-all')).rejects.toThrow(
          'injected manager inbox write failure',
        );
        env.orch.store.enqueueInboxDelivery = origEnqueue;

        expect(env.orch.store.listEventsAfter(0).length).toBe(eventsBefore);
        expect(env.orch.store.listChannelMessages().length).toBe(msgsBefore);
        expect(env.orch.listInboxDeliveries().length).toBe(inboxBefore);
      }

      // 2) Merge conflict settlement DB fault injection -> transitions cleanly to `unknown` + `reconciliation_protected` and reconciles online WITHOUT restart!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p2-3 conflict db fault', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Conflict fault', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-cf', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'README.md'), 'worktree conflict line\n');
        git(wt.worktreePath, 'add', 'README.md');
        git(wt.worktreePath, 'commit', '-m', 'wt edit');
        writeFileSync(join(env.root, 'README.md'), 'root conflict line\n');
        git(env.root, 'add', 'README.md');
        git(env.root, 'commit', '-m', 'root edit');

        const origUpdateWt = env.org.store.updateWorktreeRecord.bind(env.org.store);
        let injectedOnce = false;
        env.org.store.updateWorktreeRecord = (id, patch) => {
          if (!injectedOnce && patch.status === 'conflict') {
            injectedOnce = true;
            throw new Error('injected conflict settlement sqlite failure');
          }
          return origUpdateWt(id, patch);
        };

        expect(() =>
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-cf-fault', { worktreeId: wt.worktreeId }),
        ).toThrow('injected conflict settlement sqlite failure');
        env.org.store.updateWorktreeRecord = origUpdateWt;

        // Intent MUST be `unknown` (NOT stuck in `executing`) and locks `reconciliation_protected`!
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Reconcile online WITHOUT restart!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-cf-online', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(env.root)).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }

      // 3) Writing `verifying` DB fault injection right after Git merge -> transitions cleanly to `unknown` with targetVersion and reconciles online WITHOUT restart!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p2-3 verifying db fault', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Verifying fault', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-vf', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/vf.txt'), 'vf\n');
        git(wt.worktreePath, 'add', 'packages/core/vf.txt');
        git(wt.worktreePath, 'commit', '-m', 'vf commit');

        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let injectedOnce = false;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (!injectedOnce && patch.phase === 'verifying') {
            injectedOnce = true;
            throw new Error('injected verifying phase sqlite failure');
          }
          return origUpdateOp(id, patch);
        };

        expect(() =>
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-vf-fault', { worktreeId: wt.worktreeId }),
        ).toThrow('injected verifying phase sqlite failure');
        env.org.store.updateWorktreeOperationIntent = origUpdateOp;

        const mergedHead = git(env.root, 'rev-parse', 'HEAD');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.targetVersion).toBe(mergedHead);
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Reconcile online WITHOUT restart -> confirms merge & restores idempotency receipt!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-vf-online', {
          intentId: op.intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('merged');
        expect(env.org.lockManager.inspect(env.root)).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
        const replay = env.org.worktreeManager.mergeWorktree(pm, 'cmd-vf-fault', { worktreeId: wt.worktreeId });
        expect(replay.replayed).toBe(true);
        expect(replay.mergedCommitSha).toBe(mergedHead);
      }
    });

    it('[R1-P2-1] refuses implicit requeue when recipient generation changed until caller explicitly passes targetGeneration', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p21', goal: 'gen requeue guard', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-p21', waveId: wave.waveId, projectId: 'p1', title: 'Fail', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      const sent = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN2_EXPLICIT_REQUEUE]',
      });
      env.setTurnHandler(async (ctx) => {
        ctx.emit({ type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, code: 'FAIL', message: 'fail', retriable: false, timestamp: 1 });
      });
      await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'fail' });
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('unknown');

      // Bump p1/w1 generation from 1 -> 2
      const w1 = env.orch.store.getPrincipal('p1/w1')!;
      env.orch.store.upsertPrincipal({ ...w1, generation: 2 }, true);

      // Omitting targetGeneration MUST throw StaleGenerationError and keep status='unknown'
      expect(() =>
        env.orch.reconcileInboxDelivery('user:op', 'p21-omit', {
          messageId: sent.message.messageId,
          recipientAgentId: 'p1/w1',
          action: 'requeue',
        }),
      ).toThrow(/generation/i);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
        status: 'unknown',
        generation: 1,
      });

      // Passing stale generation 1 MUST also reject and keep status='unknown'
      expect(() =>
        env.orch.reconcileInboxDelivery('user:op', 'p21-stale', {
          messageId: sent.message.messageId,
          recipientAgentId: 'p1/w1',
          action: 'requeue',
          targetGeneration: 1,
        }),
      ).toThrow(/generation/i);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('unknown');

      // Passing explicit targetGeneration=2 succeeds -> queued/2 and consumed by gen-2 p1/w1!
      const ok = env.orch.reconcileInboxDelivery('user:op', 'p21-gen2', {
        messageId: sent.message.messageId,
        recipientAgentId: 'p1/w1',
        action: 'requeue',
        targetGeneration: 2,
      });
      expect(ok.delivery).toMatchObject({ status: 'queued', generation: 2 });

      let seenPrompt = '';
      env.setTurnHandler(async (ctx) => {
        seenPrompt = ctx.prompt;
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 2 });
      });
      const task2 = env.orch.store.createTask({
        taskId: 't-p21-2', waveId: wave.waveId, projectId: 'p1', title: 'Consume gen2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(task2.taskId, { prompt: 'gen2 run' });
      expect(seenPrompt).toContain('[GEN2_EXPLICIT_REQUEUE]');
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
    });

    it('[R1-P2-1] preserves stale-generation inbox deliveries as unknown across reconcile.execute(retry-clean) AND boot() recovery until explicitly requeued with targetGeneration', async () => {
      // (1) Regular turn executionOutcomeUnknown -> bumpPrincipalGeneration(1->2) -> reconcile(stopped_clean + retry-clean) ->
      // delivery MUST stay `unknown/1` (NEVER `queued/1`), then explicit inbox.reconcile(targetGeneration=2) delivers to gen-2!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-rc', goal: 'retry-clean gen guard', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-rc', waveId: wave.waveId, projectId: 'p1', title: 'Unknown outcome', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN_BUMP_RETRY_CLEAN_MSG]',
        });
        env.setTurnHandler(async (ctx) => {
          ctx.emit({
            type: 'turn.failed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            code: 'TRANSPORT_LOST',
            message: 'unknown outcome',
            retriable: false,
            executionOutcomeUnknown: true,
            timestamp: 1,
          });
        });
        const unknownTurn = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run unknown' });
        expect(unknownTurn.executionIntent.status).toBe('needs_reconciliation');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
          status: 'unknown',
          generation: 1,
        });

        // Bump p1/w1 generation from 1 -> 2 BEFORE reconcile retry-clean!
        expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);

        // Operator confirms stopped_clean and executes retry-clean
        env.orch.reconciliationManager.reconcile('user:op', 'r4-p21-obs', {
          intentId: unknownTurn.executionIntent.intentId,
          action: 'observe',
          expectedWriteGeneration: unknownTurn.executionIntent.writeGeneration,
          confirmedStopEvidence: 'stopped_clean',
        });
        env.orch.reconciliationManager.reconcile('user:op', 'r4-p21-retry', {
          intentId: unknownTurn.executionIntent.intentId,
          action: 'retry-clean',
          expectedWriteGeneration: unknownTurn.executionIntent.writeGeneration,
        });

        // CRITICAL: Delivery MUST NOT be blindly requeued as `queued/1`; it MUST remain `unknown/1`!
        const afterRetryClean = env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')!;
        expect(afterRetryClean.status).toBe('unknown');
        expect(afterRetryClean.generation).toBe(1);
        expect(afterRetryClean.outcomeNote).toMatch(/generation changed/i);

        // Omitting targetGeneration still rejects, while explicit targetGeneration=2 succeeds & delivers to gen-2!
        expect(() =>
          env.orch.reconcileInboxDelivery('user:op', 'r4-p21-omit', {
            messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue',
          }),
        ).toThrow(/generation/i);
        const recGen2 = env.orch.reconcileInboxDelivery('user:op', 'r4-p21-gen2', {
          messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        });
        expect(recGen2.delivery).toMatchObject({ status: 'queued', generation: 2 });

        let seenGen2Prompt = '';
        env.setTurnHandler(async (ctx) => {
          seenGen2Prompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'gen2 ok', timestamp: 2 });
        });
        await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'gen2 retry' });
        expect(seenGen2Prompt).toContain('[GEN_BUMP_RETRY_CLEAN_MSG]');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }

      // (2) Startup boot() recovery of pending_dispatch after generation bump (1 -> 2) MUST also retain `unknown/1` (never `queued/1`)!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-boot', goal: 'boot gen guard', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-boot', waveId: wave.waveId, projectId: 'p1', title: 'Boot crash', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN_BUMP_BOOT_MSG]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: 'crash pre-dispatch',
            crashPoint: 'after_execution_intent_before_dispatch',
          }),
        ).rejects.toBeInstanceOf(SimulatedCrashError);

        // Bump generation 1 -> 2 before daemon boots!
        expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);
        const r1 = await env.restart();
        const afterBoot = r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')!;
        expect(afterBoot.status).toBe('unknown');
        expect(afterBoot.generation).toBe(1);
        expect(afterBoot.outcomeNote).toMatch(/generation changed/i);

        // Reconcile the boot-recovered execution intent with retry-clean -> delivery MUST STILL stay unknown/1 and lock releases!
        const bootEi = r1.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        r1.orch.reconciliationManager.reconcile('user:op', 'r4-p21-boot-rc', {
          intentId: bootEi.intentId,
          action: 'retry-clean',
          expectedWriteGeneration: bootEi.writeGeneration,
        });
        expect(r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
          status: 'unknown',
          generation: 1,
        });

        // Explicit targetGeneration=2 requeues & delivers cleanly to gen-2!
        const recBoot = r1.orch.reconcileInboxDelivery('user:op', 'r4-p21-boot-gen2', {
          messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        });
        expect(recBoot.delivery).toMatchObject({ status: 'queued', generation: 2 });

        let seenBootPrompt = '';
        env.setTurnHandler(async (ctx) => {
          seenBootPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'boot gen2 ok', timestamp: 3 });
        });
        const t2 = r1.orch.store.createTask({
          taskId: 't-r4-p21-boot-2', waveId: wave.waveId, projectId: 'p1', title: 'Consume boot gen2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        await r1.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'boot gen2 run' });
        expect(seenBootPrompt).toContain('[GEN_BUMP_BOOT_MSG]');
        expect(r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }
    });

    it('[R1-P2-1-EXT] keeps bump_generation stale queued/1 non-auto-deliverable while supporting explicit inbox.reconcile handling and blocking active queued', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r5-p21-ext', goal: 'stale queued reconcile', budget: env.orch.config.runtime.waveBudget });

      // Enqueue two never-leased messages at generation 1
      const m1 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_STALE_QUEUED_REQUEUE]',
      });
      const m2 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_STALE_QUEUED_CONFIRM]',
      });
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });
      expect(env.orch.store.getInboxDelivery(m2.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // Bump generation 1 -> 2
      expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);

      // (1) Invariant preserved: gen-2 recipient MUST NOT auto-lease queued/1 deliveries!
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });
      const t1 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-auto', waveId: wave.waveId, projectId: 'p1', title: 'No auto cross-gen', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'gen2-turn-1' });
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_REQUEUE]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_CONFIRM]');
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });
      expect(env.orch.store.getInboxDelivery(m2.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // Discoverable via listInboxDeliveries({ staleOnly: true })
      const staleList = env.orch.listInboxDeliveries({ recipientAgentId: 'p1/w1', staleOnly: true });
      expect(staleList.map((d) => d.messageId)).toEqual(expect.arrayContaining([m1.message.messageId, m2.message.messageId]));

      // (2) Omitting targetGeneration or passing stale generation=1 rejects with STALE_GENERATION and leaves queued/1 untouched!
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-omit', {
          messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue',
        }),
        'STALE_GENERATION',
      );
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-old-gen', {
          messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 1,
        }),
        'STALE_GENERATION',
      );
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // (3) Explicit targetGeneration=2 migrates m1 to queued/2 and gen-2 recipient consumes & confirms it!
      const migrated = env.orch.reconcileInboxDelivery('user:op', 'r5-p21-migrate', {
        messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
      });
      expect(migrated.delivery).toMatchObject({ status: 'queued', generation: 2 });

      const t2 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-consume', waveId: wave.waveId, projectId: 'p1', title: 'Consume migrated', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'gen2-turn-2' });
      expect(seenPrompts.at(-1)).toContain('[R5_STALE_QUEUED_REQUEUE]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_CONFIRM]');
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')?.status).toBe('confirmed');

      // (4) Explicit confirm closes stale queued/1 m2 without delivering to gen-2!
      const confirmedStale = env.orch.reconcileInboxDelivery('user:op', 'r5-p21-confirm-stale', {
        messageId: m2.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm', note: 'superseded by gen 2',
      });
      expect(confirmedStale.delivery).toMatchObject({ status: 'confirmed', generation: 1 });

      // (5) Normal active current-generation queued/2 delivery STILL strictly rejected with INBOX_DELIVERY_NOT_UNKNOWN!
      const m3 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_ACTIVE_GEN2_QUEUED]',
      });
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 2 });
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-active-req', {
          messageId: m3.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        }),
        'INBOX_DELIVERY_NOT_UNKNOWN',
      );
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-active-conf', {
          messageId: m3.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm',
        }),
        'INBOX_DELIVERY_NOT_UNKNOWN',
      );
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 2 });
    });
});
