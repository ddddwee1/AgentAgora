import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IsolationRequirementError } from '@agora/adapters';
import { ReconcileConflictError, SimulatedCrashError, getExecutionIntentMetadata } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

describe('resume recovery', () => {
    it('[R1-P1-4] recovers task+resumeIntent atomically on transient openSession error, cancels resumeIntent on permanent isolation error, and never leaks slots or regresses completed tasks when onWorkerBranchEnded throws', async () => {
      // (1) Transient openSession failure with resumeIntentId -> task stays ready & resumeIntent stays queued, retry delivers acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-open', goal: 'openSession retry', budget: env.orch.config.runtime.waveBudget });
        const child = env.orch.store.createTask({
          taskId: 't-r4-p14-child', waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-child-1' });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'R4_CHILD_EVIDENCE', checksPassed: true,
        });
        env.orch.store.recordArtifactVerdict(childArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const parent = env.orch.store.createTask({
          taskId: 't-r4-p14-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r4-p14-wg', {
          taskId: parent.taskId, originTurnId: 'turn-p14-orig', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-orig');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri).toBeTruthy();

        let openCalls = 0;
        let startTurnPrompts: string[] = [];
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          openCalls++;
          if (openCalls === 1) throw new Error('transient ECONNRESET in openSession');
          return origOpen(input, signal);
        };
        env.setTurnHandler(async (ctx) => {
          startTurnPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'resumed ok', timestamp: 10 });
        });

        // runWave encounters transient openSession error on tick 1 -> MUST NOT leave task failed or split from resumeIntent; tick 2 succeeds!
        await env.orch.runWave(wave.waveId, { maxTicks: 5 });
        env.mock.openSession = origOpen;

        expect(openCalls).toBeGreaterThanOrEqual(2);
        expect(startTurnPrompts.some((p) => p.includes('R4_CHILD_EVIDENCE'))).toBe(true);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);

        // Permanent pre-dispatch failure (IsolationRequirementError) -> task=failed AND resumeIntent cancelled (never orphaned queued!)
        const parentPerm = env.orch.store.createTask({
          taskId: 't-r4-p14-perm', waveId: wave.waveId, projectId: 'p1', title: 'Perm fail', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r4-p14-wg-perm', {
          taskId: parentPerm.taskId, originTurnId: 'turn-p14-perm', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-perm');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const riPerm = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parentPerm.taskId)!;
        env.mock.openSession = async () => {
          throw new IsolationRequirementError('scripted-mock', 'strict', 'strict isolation unavailable');
        };
        await expect(
          env.orch.dispatchTaskAttempt(parentPerm.taskId, { prompt: 'perm', resumeIntentId: riPerm.intentId }),
        ).rejects.toThrow(IsolationRequirementError);
        env.mock.openSession = origOpen;
        expect(env.orch.store.getTask(parentPerm.taskId)?.status).toBe('failed');
        expect(env.orch.store.getResumeIntent(riPerm.intentId)?.status).toBe('cancelled');
      }

      // (2) Inject `activeIntervalStartedAt = null` DB error during prompt-exception cleanup AND after normal completed commit!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-end', goal: 'onWorkerBranchEnded fault', budget: env.orch.config.runtime.waveBudget });
        const t1 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-1', waveId: wave.waveId, projectId: 'p1', title: 'Prompt throw + end throw', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-2', waveId: wave.waveId, projectId: 'p1', title: 'Completed + end throw', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });

        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let failNullIntervalWrite = false;
        let injectedNullHits = 0;
        env.orch.store.updateWave = (id, patch) => {
          if (failNullIntervalWrite && patch.activeIntervalStartedAt === null) {
            injectedNullHits++;
            throw new Error('SQLITE_BUSY injected on activeIntervalStartedAt=null');
          }
          return origUpdateWave(id, patch);
        };

        // (2a) Prompt builder throws while activeIntervalStartedAt=null also throws -> worker.active MUST return to 0!
        failNullIntervalWrite = true;
        await expect(
          env.orch.dispatchTaskAttempt(t1.taskId, {
            prompt: () => {
              throw new Error('prompt builder exploded');
            },
          }),
        ).rejects.toThrow('prompt builder exploded');
        expect(injectedNullHits).toBe(1);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.store.getTask(t1.taskId)?.status).toBe('ready');

        // (2b) Normal turn completes cleanly, THEN activeIntervalStartedAt=null throws in onWorkerBranchEnded ->
        // worker.active MUST be 0 AND completed task MUST remain awaiting_review (NEVER regress to needs_reconciliation)!
        const done = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'succeed cleanly' });
        env.orch.store.updateWave = origUpdateWave;
        expect(injectedNullHits).toBe(2);
        expect(done.terminalEvent.type).toBe('turn.completed');
        expect(done.attempt.status).toBe('succeeded');
        expect(done.executionIntent.status).toBe('completed');
        expect(env.orch.store.getTask(t2.taskId)?.status).toBe('awaiting_review');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
      }
    });

    it('[R1-P1-4] rolls back WaveBudgetTracker pending closure on nested transaction rollback AND enforces all 3 reconcile branches (accept/abort/retry-clean) on undispatched intents', async () => {
      // --- (1) Nested budget rollback: flushPendingClosure succeeds inside outer claim tx which then throws -> pending closure MUST roll back so idle time is NEVER billed! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({
          waveId: 'wv-r6-nested-budget',
          goal: 'nested budget rollback',
          budget: { maxTotalTurns: 10, maxDurationMs: 1000, maxParallelBranches: 2 },
        });
        const t1 = env.orch.store.createTask({
          taskId: 't-r6-nb-1', waveId: wave.waveId, projectId: 'p1', title: 'Turn 1', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r6-nb-2', waveId: wave.waveId, projectId: 'p1', title: 'Turn 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });

        env.setTurnHandler(async (ctx) => {
          env.clock.advance(50);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: '50ms', timestamp: env.clock.now() });
        });

        // Inject SQLITE_BUSY on Turn 1's activeIntervalStartedAt=null closure -> pending closure stays in memory!
        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let blockClose = true;
        env.orch.store.updateWave = (id, patch) => {
          if (blockClose && patch.activeIntervalStartedAt === null) {
            throw Object.assign(new Error('SQLITE_BUSY on branch end'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };
        await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn 1' });
        blockClose = false;
        env.orch.store.updateWave = origUpdateWave;
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();

        // Advance clock by 1050ms while idle (> maxDurationMs=1000ms)
        env.clock.advance(1050);

        // (1a) Direct outer transaction calling consumeTurnOrThrow (which flushes pending closure inside nested savepoint!) and then rolling back:
        expect(() =>
          env.orch.store.transaction(() => {
            env.orch.budgetTracker.consumeTurnOrThrow(wave.waveId);
            throw new Error('outer tx rolled back after consumeTurnOrThrow');
          }),
        ).toThrow('outer tx rolled back');
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);

        // (1b) Full dispatchTaskAttempt path while pending closure is STILL deferred: pre-reserve check fails closure once (transient BUSY), clock advances 1ms during reserveResidentSlot so claim-tx flush succeeds, then createExecutionIntent throws -> outer claim tx rolls back BOTH SQLite AND pending closure!
        const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
        let preReserveBusyHits = 0;
        env.orch.store.updateWave = (id, patch) => {
          if (patch.activeIntervalStartedAt === null && preReserveBusyHits === 0) {
            preReserveBusyHits++;
            throw Object.assign(new Error('SQLITE_BUSY on pre-reserve check'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };
        env.orch.scheduler.reserveResidentSlot = async (sid, role) => {
          env.clock.advance(1);
          return origReserve(sid, role);
        };
        const origCreateEi = env.orch.store.createExecutionIntent.bind(env.orch.store);
        let injectedClaimRollback = false;
        env.orch.store.createExecutionIntent = (params) => {
          if (!injectedClaimRollback) {
            injectedClaimRollback = true;
            throw new Error('simulated claim tx failure after consumeTurnOrThrow');
          }
          return origCreateEi(params);
        };
        try {
          await expect(env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn 2 fail tx' })).rejects.toThrow(
            'simulated claim tx failure',
          );
        } finally {
          env.orch.store.updateWave = origUpdateWave;
          env.orch.scheduler.reserveResidentSlot = origReserve;
          env.orch.store.createExecutionIntent = origCreateEi;
        }
        expect(preReserveBusyHits).toBe(1);
        expect(injectedClaimRollback).toBe(true);

        // CRITICAL: Outer tx rolled back SQLite AND WaveBudgetTracker rolled back its pending closure!
        // Effective active duration MUST still be 50ms (NOT 1101ms), budget MUST NOT be exhausted!
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);
        expect(env.orch.budgetTracker.checkBudget(wave.waveId)).toEqual({ exhausted: false });

        // Retrying Turn 2 succeeds cleanly and persists exact 100ms active duration (50ms + 50ms, 0ms idle billed)!
        const done2 = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn 2 ok' });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getWave(wave.waveId)).toMatchObject({
          activeDurationMs: 100,
          activeIntervalStartedAt: null,
          totalTurnsUsed: 2,
        });
      }

      // --- (2) All 3 reconciliation branches (`accept` rejected, `abort` clean release, `retry-clean` resume preservation) on undispatched intents ---
      const setupUndispatchedReconcile = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r6-undisp-${suffix}`, goal: 'undispatched 3-branch', budget: env.orch.config.runtime.waveBudget });
        const child = env.orch.store.createTask({
          taskId: `t-r6-child-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `t-c-${suffix}` });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: `CHILD_EV_${suffix}`, checksPassed: true,
        });
        env.orch.store.recordArtifactVerdict(childArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const task = env.orch.store.createTask({
          taskId: `t-r6-parent-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
          targetDir: join(env.dir, 'p1'),
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r6-wg-${suffix}`, {
          taskId: task.taskId, originTurnId: `turn-orig-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded(`turn-orig-${suffix}`);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === task.taskId)!;

        // Add both an inbox delivery AND an answered human user_input!
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: `[UNDISP_MSG_${suffix}]`,
        });
        const uiReq = env.orch.approvalHub.recordUserInputRequest({
          taskId: task.taskId, attemptId: 'att-prior', waveId: wave.waveId, hostSessionId: `${env.orch.workspaceId}:p1/w1`,
          nativeRef: { connectionInstanceId: `conn-${suffix}`, connectionGeneration: 1, turnId: `turn-prior-${suffix}`, nativeRequestId: `ui-${suffix}` },
          questions: [{ id: 'q', header: 'Confirm', question: 'confirm?' }], isBlocking: false,
        });
        await env.orch.answerUserInput('user:op', `ans-${suffix}`, { inputId: uiReq.inputId, answers: { q: ['YES_ANSWER'] } });

        // Force pre-dispatch failure + 3x SQLITE_BUSY rollback -> falls back to markNeedsReconciliation(stopped_clean)!
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') {
            throw Object.assign(new Error('SQLITE_BUSY: persistent rollback lock'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('prompt failed pre-dispatch'); },
            resumeIntentId: ri.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;

        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        expect(ei).toMatchObject({ status: 'needs_reconciliation', stopEvidence: 'stopped_clean', nativeSessionId: null });
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
        return { env, wave, task, ri, msg, uiReq, ei };
      };

      // Branch 1 (`accept`) -> STRICTLY REJECTED (never confirms undelivered inbox or marks awaiting_review!)
      {
        const { env, task, ri, msg, ei } = await setupUndispatchedReconcile('accept');
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-acc', {
            intentId: ei.intentId, action: 'accept', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getTask(task.taskId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }

      // Branch 2 (`abort`) -> unlocks, cancels claimed resumeIntent, clears user_input, AND requeues leased inbox (never stuck leased!)
      {
        const { env, task, ri, msg, uiReq, ei } = await setupUndispatchedReconcile('abort');
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-abort', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('failed');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('cancelled');
        expect(env.orch.store.listUndeliveredAnsweredUserInputs({ taskId: task.taskId }).map((u) => u.inputId)).toContain(uiReq.inputId);
      }

      // Branch 3 (`retry-clean`) -> unlocks, requeues inbox + user_input, preserves task.revision === ri.taskRevision === wg.taskRevision === 1 (NO bumpRevision), AND requeues bound ResumeIntent by exact leaseOwner so runWave delivers acceptedResults + inbox + answer!
      {
        const { env, wave, task, ri, msg, ei } = await setupUndispatchedReconcile('retry');
        const retried = env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-retry', {
          intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(retried.lockReleased).toBe(true);
        expect(retried.resultingTaskStatus).toBe('ready');
        const updatedTask = env.orch.store.getTask(task.taskId)!;
        const updatedRi = env.orch.store.getResumeIntent(ri.intentId)!;
        const updatedWg = env.orch.store.getWaitGroup(updatedRi.waitGroupId)!;
        expect(updatedTask.revision).toBe(1);
        expect(updatedRi).toMatchObject({
          status: 'queued',
          taskRevision: 1,
        });
        expect(updatedWg.taskRevision).toBe(1);
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });

        const seenPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          seenPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'resumed ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 4 });
        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]).toContain('mode=resume');
        expect(seenPrompts[0]).toContain('CHILD_EV_retry');
        expect(seenPrompts[0]).toContain('[UNDISP_MSG_retry]');
        expect(seenPrompts[0]).toContain('YES_ANSWER');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }

      // --- (3) Per-ExecutionIntent metadata isolation: reconciling a later undispatched attempt at rev=1 MUST NOT re-queue or cancel an already-consumed ri1 (WG1) at rev=1! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-meta-iso', goal: 'per-intent meta isolation', budget: env.orch.config.runtime.waveBudget });
        const c1 = env.orch.store.createTask({
          taskId: 't-r6-mi-c1', waveId: wave.waveId, projectId: 'p1', title: 'Child 1', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c1Att = env.orch.store.createAttempt({ taskId: c1.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-mi-c1' });
        env.orch.store.updateAttemptStatus(c1Att.attemptId, 'succeeded');
        const c1Art = env.orch.store.createArtifact({ taskId: c1.taskId, attemptId: c1Att.attemptId, kind: 'report', versionRef: 'c1-v1', evidence: 'C1', checksPassed: true });
        env.orch.store.recordArtifactVerdict(c1Art.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const c2 = env.orch.store.createTask({
          taskId: 't-r6-mi-c2', waveId: wave.waveId, projectId: 'p1', title: 'Child 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c2Att = env.orch.store.createAttempt({ taskId: c2.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-mi-c2' });
        env.orch.store.updateAttemptStatus(c2Att.attemptId, 'succeeded');
        const c2Art = env.orch.store.createArtifact({ taskId: c2.taskId, attemptId: c2Att.attemptId, kind: 'report', versionRef: 'c2-v1', evidence: 'C2', checksPassed: true });
        env.orch.store.recordArtifactVerdict(c2Art.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const parent = env.orch.store.createTask({
          taskId: 't-r6-mi-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent multi-WG', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });

        // Step A: WG1 -> ri1 is claimed and consumed normally at rev=1 (remains status='claimed' in DB; its intent meta is cleaned up on completion)
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg1', {
          taskId: parent.taskId, originTurnId: 't-mi-orig1', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig1');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
        const ri1 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        const done1 = await env.orch.dispatchTaskAttempt(parent.taskId, { prompt: 'consume ri1', resumeIntentId: ri1.intentId });
        expect(done1.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');
        expect(getExecutionIntentMetadata(env.orch.store, done1.executionIntent.intentId)).toBeNull();

        // Step B: Same parent STILL at rev=1 registers WG2 -> ri2 queued; later attempt with NO resumeIntentId hits 3x SQLITE_BUSY rollback -> needs_reconciliation!
        env.orch.store.updateTask(parent.taskId, { status: 'ready' });
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, { prompt: () => { throw new Error('boom without ri'); } }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const eiNoRi = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        expect(getExecutionIntentMetadata(env.orch.store, eiNoRi.intentId)).toMatchObject({
          externallyDispatched: false,
          resumeIntentIds: [],
        });

        // Reconciling eiNoRi with `retry-clean` MUST NOT touch already-consumed ri1!
        env.orch.reconciliationManager.reconcile('user:op', 'r6-mi-retry-nori', {
          intentId: eiNoRi.intentId, action: 'retry-clean', expectedWriteGeneration: eiNoRi.writeGeneration,
        });
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiNoRi.intentId)).toBeNull();

        // Step C: Now at rev=2, register WG2 -> ri2; ALSO insert a second already-consumed riPrev at rev=2 via normal dispatch, then fail a third attempt WITH ri3 -> retry-clean re-queues ONLY ri3, NEVER touching riPrev!
        const rev2 = env.orch.store.getTask(parent.taskId)!.revision;
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg2', {
          taskId: parent.taskId, originTurnId: 't-mi-orig2', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig2');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri2 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri2.taskRevision).toBe(rev2);
        const done2 = await env.orch.dispatchTaskAttempt(parent.taskId, { prompt: 'consume ri2', resumeIntentId: ri2.intentId });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getResumeIntent(ri2.intentId)?.status).toBe('claimed');

        // Now create WG3 -> ri3 at same rev2, fail undispatched with 3x SQLITE_BUSY -> retry-clean re-queues ONLY ri3, leaving ri2 `claimed` at rev2!
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg3', {
          taskId: parent.taskId, originTurnId: 't-mi-orig3', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig3');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri3 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri3.intentId).not.toBe(ri2.intentId);
        expect(ri3.taskRevision).toBe(rev2);

        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, { prompt: () => { throw new Error('boom ri3'); }, resumeIntentId: ri3.intentId }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const eiRi3 = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        expect(getExecutionIntentMetadata(env.orch.store, eiRi3.intentId)).toMatchObject({
          externallyDispatched: false,
          resumeIntentIds: [ri3.intentId],
        });
        env.orch.reconciliationManager.reconcile('user:op', 'r6-mi-retry-ri3', {
          intentId: eiRi3.intentId, action: 'retry-clean', expectedWriteGeneration: eiRi3.writeGeneration,
        });
        expect(env.orch.store.getTask(parent.taskId)!.revision).toBe(rev2);
        expect(env.orch.store.getResumeIntent(ri3.intentId)).toMatchObject({ status: 'queued', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'claimed', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiRi3.intentId)).toBeNull();
      }

      // --- (4) Dispatched-intent abort marks leased inbox `unknown` (never stuck `leased` and never falsely `queued`) and cleans up executionIntentMeta ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-disp-abort', goal: 'dispatched abort inbox unknown', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r6-disp-abort', waveId: wave.waveId, projectId: 'p1', title: 'Dispatched abort', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[DISP_ABORT_INBOX]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run dispatched', crashPoint: 'after_dispatch_before_result' }),
        ).rejects.toThrow(SimulatedCrashError);
        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        expect(ei.status).toBe('dispatched');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toMatchObject({ externallyDispatched: true });

        // Transition crashed dispatched intent to needs_reconciliation while inbox delivery is still `leased`, confirm stop, then abort -> MUST mark leased inbox `unknown` (NOT queued, NOT stuck leased)!
        env.orch.reconciliationManager.markNeedsReconciliation(ei.intentId, 'unknown');
        env.orch.reconciliationManager.reconcile('user:op', 'r6-da-obs', {
          intentId: ei.intentId, action: 'observe', confirmedStopEvidence: 'stopped_partial', expectedWriteGeneration: ei.writeGeneration,
        });
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r6-da-abort', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('failed');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('unknown');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toBeNull();
      }
    });

    it('[R1-P1-4] keeps same-revision sibling queued resumes intact, refuses resurrecting cancelled tasks, and validates exact leaseOwner/waitGroup on undispatched retry-clean', async () => {
      const makeBoundUndispatchedScenario = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r7-p14-${suffix}`, goal: 'r7 p14', budget: env.orch.config.runtime.waveBudget });
        const makeChild = (idx: number) => {
          const c = env.orch.store.createTask({
            taskId: `t-r7-c${idx}-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: `Child ${idx}`, assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
          });
          const att = env.orch.store.createAttempt({ taskId: c.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `t-c${idx}-${suffix}` });
          env.orch.store.updateAttemptStatus(att.attemptId, 'succeeded');
          const art = env.orch.store.createArtifact({ taskId: c.taskId, attemptId: att.attemptId, kind: 'report', versionRef: `v${idx}`, evidence: `EV_${idx}_${suffix}`, checksPassed: true });
          env.orch.store.recordArtifactVerdict(art.artifactId, 'accepted', 'agent:p1/pm', 'ok');
          return c;
        };
        const c1 = makeChild(1);
        const c2 = makeChild(2);
        const parent = env.orch.store.createTask({
          taskId: `t-r7-parent-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          status: 'running', targetDir: join(env.dir, 'p1'),
        });

        // Two satisfied WaitGroups in the SAME revision=1 -> two sibling queued ResumeIntents (ri1, ri2)!
        const wg1 = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r7-wg1-${suffix}`, {
          taskId: parent.taskId, originTurnId: `orig1-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
        }).waitGroup;
        const wg2 = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r7-wg2-${suffix}`, {
          taskId: parent.taskId, originTurnId: `orig2-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        }).waitGroup;
        env.orch.waitGroupEngine.markOriginTurnEnded(`orig1-${suffix}`);
        env.orch.waitGroupEngine.markOriginTurnEnded(`orig2-${suffix}`);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri1 = env.orch.store.getResumeIntentByTaskAndWaitGroup(parent.taskId, wg1.waitGroupId)!;
        const ri2 = env.orch.store.getResumeIntentByTaskAndWaitGroup(parent.taskId, wg2.waitGroupId)!;
        expect(ri1).toMatchObject({ status: 'queued', taskRevision: 1 });
        expect(ri2).toMatchObject({ status: 'queued', taskRevision: 1 });

        // Claim ri1 and fail pre-dispatch rollback with 3x SQLITE_BUSY -> needs_reconciliation(stopped_clean)!
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, {
            prompt: () => { throw new Error('pre-dispatch boom'); },
            resumeIntentId: ri1.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const ei = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        return { env, wave, parent, wg1, wg2, ri1, ri2, ei };
      };

      // (1) Same-revision sibling queued ResumeIntent `ri2` MUST remain `queued` (NOT cancelled) when `ri1` is recovered via undispatched retry-clean,
      // AND subsequent runWave MUST consume BOTH ri1 & ri2 atomically with both acceptedResults, submit artifact, pass independent review, and end Wave succeeded/0!
      {
        const { env, wave, parent, wg1, wg2, ri1, ri2, ei } = await makeBoundUndispatchedScenario('sibling');
        const retried = env.orch.reconciliationManager.reconcile('user:op', 'r7-sib-retry', {
          intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(retried.lockReleased).toBe(true);
        expect(retried.resultingTaskStatus).toBe('ready');
        expect(env.orch.store.getTask(parent.taskId)?.revision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg1.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg2.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
        // CRITICAL: sibling ri2 at revision 1 was NOT cancelled by bumpRevision and was atomically restored to queued!
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });

        const prompts: string[] = [];
        let submittedArtifactId = '';
        env.setTurnHandler(async (ctx) => {
          prompts.push(ctx.prompt);
          const attemptMatch = ctx.prompt.match(/attemptId=([^\s\]]+)/);
          if (attemptMatch && ctx.prompt.includes(`[TASK:${parent.taskId}`)) {
            submittedArtifactId = env.orch.submitArtifact(env.w1, 'r8-sib-sub', {
              taskId: parent.taskId,
              attemptId: attemptMatch[1]!,
              kind: 'report',
              versionRef: 'v-sib-combined',
              evidence: 'combined both accepted results',
              checksPassed: true,
            }).artifact.artifactId;
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(prompts.filter((p) => p.includes(`[TASK:${parent.taskId}`))).toHaveLength(1);
        expect(prompts[0]).toContain('mode=resume');
        expect(prompts[0]).toContain('EV_1_sibling');
        expect(prompts[0]).toContain('EV_2_sibling');
        // Zero leftover queued resumes -> independent PM acceptance succeeds & Wave reaches succeeded/0!
        expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(0);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        const reviewed = env.orch.reviewArtifact(env.p1Pm, 'r8-sib-accept', {
          artifactId: submittedArtifactId,
          verdict: 'accepted',
        });
        expect(reviewed.taskStatus).toBe('succeeded');
        const sumDone = env.orch.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(sumDone).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      }

      // (2) cancelTask BEFORE reconcile -> task becomes cancelled/rev2 -> retry-clean on old rev1 intent MUST throw ReconcileConflictError & NEVER resurrect task or launch old resume; abort keeps task `cancelled`!
      {
        const { env, wave, parent, ri1, ei } = await makeBoundUndispatchedScenario('cancelled');
        await env.orch.cancelTask('user:op', 'r7-cancel-before-rec', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });

        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r7-resurrect-try', {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        // Zero mutation: task still cancelled/rev2, intent still needs_reconciliation, lock still protected, old resume not requeued!
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');

        let starts = 0;
        env.setTurnHandler(async (ctx) => {
          starts++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'bad', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(starts).toBe(0);

        // Operator finalizes lock release via `abort` -> preserves `cancelled` (NEVER overwrites to `failed`) and cancels bound claimed resume!
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r7-abort-cancelled', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('cancelled');
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('cancelled');
      }

      // Aborting also validates the entire batch before releasing the first lease.
      {
        const { env, ri1, ri2, parent, ei } = await makeBoundUndispatchedScenario('abort-lease');
        const store = env.orch.store;
        const owner = store.getResumeIntentLeaseOwner(ri1.intentId);
        expect(owner).toBeTruthy();
        store.requeueResumeIntent(ri2.intentId);
        store.claimResumeIntent(ri2.intentId, 'other', { taskId: parent.taskId, taskRevision: 1 });
        expect(() => env.orch.reconciliationManager.reconcile('user:op', 'abort-lease', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        })).toThrow(ReconcileConflictError);
        expect(store.getResumeIntentLeaseOwner(ri1.intentId)).toBe(owner);
        expect(store.getResumeIntentLeaseOwner(ri2.intentId)).toBe('other');
        expect(store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }

      // (3) Claimed resume's lease_owner mismatch against intentMeta.leaseId -> retry-clean MUST throw ReconcileConflictError with ZERO mutation!
      {
        const { env, parent, ri1, ei } = await makeBoundUndispatchedScenario('lease');
        // Mutate lease_owner in DB to simulate a mismatched lease holder!
        env.orch.store.requeueResumeIntent(ri1.intentId);
        env.orch.store.claimResumeIntent(ri1.intentId, 'lease-other-owner', { taskId: parent.taskId, taskRevision: 1 });
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');

        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r7-bad-lease-retry', {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);

        // Zero mutation: intent still needs_reconciliation, lock still protected, metadata intact, resume still claimed by lease-other-owner!
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).not.toBeNull();
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');
      }
    });

    it('[R2-NEW-P0 #4] closes 0->1 dependency adoption race during reserve() wait so initial dispatch yields cleanly to mode=resume with full acceptedResults', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-reserve-race', goal: '0->1 reserve race', budget: env.orch.config.runtime.waveBudget });
      const upDone = env.orch.store.createTask({
        taskId: 't-r8-up-done', waveId: wave.waveId, projectId: 'p1', title: 'Accepted upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const upAtt = env.orch.store.createAttempt({ taskId: upDone.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'r8-up-turn' });
      env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
      const upArt = env.orch.store.createArtifact({ taskId: upDone.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'v-up', evidence: 'UP_R8_RESERVE_RESULT', checksPassed: true });
      env.orch.store.recordArtifactVerdict(upArt.artifactId, 'accepted', 'agent:chief', 'ok');

      const downReady = env.orch.store.createTask({
        taskId: 't-r8-down-ready', waveId: wave.waveId, projectId: 'p1', title: 'Downstream ready', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
      });
      const wg = env.orch.store.createWaitGroup({
        taskId: downReady.taskId, taskRevision: 1, originTurnId: 'r8-orig', originTurnEnded: true,
        quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
      });
      const dep = env.orch.store.createDependency({
        waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
        handlerAgentId: 'p1/pm', targetTaskId: upDone.taskId, deadlineAt: null,
      });

      const startedPrompts: string[] = [];
      let submittedArtifactId = '';
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt.includes(`[TASK:${downReady.taskId}`)) {
          startedPrompts.push(ctx.prompt);
          const m = ctx.prompt.match(/attemptId=([^\s\]]+)/);
          submittedArtifactId = env.orch.submitArtifact(env.w1, 'r8-res-sub', {
            taskId: downReady.taskId,
            attemptId: m![1]!,
            kind: 'report',
            versionRef: 'v-down-resumed',
            evidence: 'used UP_R8_RESERVE_RESULT',
            checksPassed: true,
          }).artifact.artifactId;
        } else if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]') && submittedArtifactId) {
          env.orch.reviewArtifact(env.p1Pm, 'r8-res-acc', {
            artifactId: submittedArtifactId, verdict: 'accepted',
          });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      // Intercept reserveResidentSlot (simulating resident slot wait while attempt=0) and adopt the requested upstream mid-reserve!
      let adoptedDuringReserve = false;
      let attemptsAtReserveTime = -1;
      const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
      env.orch.scheduler.reserveResidentSlot = async (hostSessionId, role) => {
        const unpin = await origReserve(hostSessionId, role);
        if (!adoptedDuringReserve && hostSessionId.endsWith(':p1/w1')) {
          adoptedDuringReserve = true;
          attemptsAtReserveTime = env.orch.store.listAttempts(downReady.taskId).length;
          env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-adopt-in-reserve', {
            requestId: dep.requestId, stage: 'adopted',
          });
        }
        return unpin;
      };

      try {
        const summary = await env.orch.runWave(wave.waveId, { maxTicks: 8 });
        expect(adoptedDuringReserve).toBe(true);
        expect(attemptsAtReserveTime).toBe(0);
        // CRITICAL: initial dispatch yielded cleanly at claim time -> ONLY mode=resume ever ran with full acceptedResults!
        expect(startedPrompts).toHaveLength(1);
        expect(startedPrompts[0]).not.toContain('mode=initial');
        expect(startedPrompts[0]).toContain('mode=resume');
        expect(startedPrompts[0]).toContain('UP_R8_RESERVE_RESULT');
        expect(submittedArtifactId).toBeTruthy();
        expect(env.orch.store.getTask(downReady.taskId)?.status).toBe('succeeded');
        expect(summary).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      } finally {
        env.orch.scheduler.reserveResidentSlot = origReserve;
      }
    });

    it.each(['mid-turn', 'after-turn'])('[R1-P1-4 #1] wakes a task on the second same-revision ResumeIntent (%s) and accepts the final artifact', async (arrival) => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-midturn-ri2', goal: 'mid-turn ri2 arrival', budget: env.orch.config.runtime.waveBudget });
      const makeDoneChild = (idx: number) => {
        const c = env.orch.store.createTask({
          taskId: `t-r8-mt-c${idx}`, waveId: wave.waveId, projectId: 'p1', title: `Child ${idx}`, assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const att = env.orch.store.createAttempt({ taskId: c.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `r8-mt-ct${idx}` });
        env.orch.store.updateAttemptStatus(att.attemptId, 'succeeded');
        const art = env.orch.store.createArtifact({ taskId: c.taskId, attemptId: att.attemptId, kind: 'report', versionRef: `v${idx}`, evidence: `MIDTURN_EV_${idx}`, checksPassed: true });
        env.orch.store.recordArtifactVerdict(art.artifactId, 'accepted', 'agent:p1/pm', 'ok');
        return c;
      };
      const c1 = makeDoneChild(1);
      const c2 = makeDoneChild(2);
      const parent = env.orch.store.createTask({
        taskId: 't-r8-mt-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent midturn', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
      });

      // WG1 satisfies BEFORE Turn 1 -> ri1 queued; WG2 stays collecting (`requested` dep on c2, originTurnEnded=true)!
      env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r8-mt-wg1', {
        taskId: parent.taskId, originTurnId: 'r8-mt-orig1', quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
      });
      const wg2Req = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r8-mt-wg2', {
        taskId: parent.taskId, originTurnId: 'r8-mt-orig2', quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
      });
      env.orch.waitGroupEngine.markOriginTurnEnded('r8-mt-orig1');
      env.orch.waitGroupEngine.markOriginTurnEnded('r8-mt-orig2');
      env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
      expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(1);

      const workerPrompts: string[] = [];
      let latestArtId = '';
      let turn1Observed = false;
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt.includes(`[TASK:${parent.taskId}`)) {
          workerPrompts.push(ctx.prompt);
          const attemptId = ctx.prompt.match(/attemptId=([^\s\]]+)/)![1]!;
          if (!turn1Observed) {
            turn1Observed = true;
            if (arrival === 'mid-turn') {
              env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-mt-adopt-c2', {
                requestId: wg2Req.dependencies[0]!.requestId, stage: 'adopted',
              });
              expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(1);
              env.orch.store.updateTask(parent.taskId, { status: 'running' });
            }
            env.orch.submitArtifact(env.w1, 'r8-mt-sub-1', {
              taskId: parent.taskId, attemptId, kind: 'report', versionRef: 'v-turn1', evidence: 'partial 1', checksPassed: true,
            });
          } else {
            latestArtId = env.orch.submitArtifact(env.w1, 'r8-mt-sub-2', {
              taskId: parent.taskId, attemptId, kind: 'report', versionRef: 'v-turn2', evidence: 'complete 1+2', checksPassed: true,
            }).artifact.artifactId;
          }
        } else if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]') && latestArtId) {
          env.orch.reviewArtifact(env.p1Pm, 'r8-mt-acc-2', { artifactId: latestArtId, verdict: 'accepted' });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      if (arrival === 'after-turn') {
        await env.orch.runWave(wave.waveId, { maxTicks: 1 });
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-late-c2', {
          requestId: wg2Req.dependencies[0]!.requestId, stage: 'adopted',
        });
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('ready');
      }
      const summary = await env.orch.runWave(wave.waveId, { maxTicks: 8 });
      expect(workerPrompts).toHaveLength(2);
      expect(workerPrompts[0]).toContain('MIDTURN_EV_1');
      expect(workerPrompts[1]).toContain('MIDTURN_EV_1');
      expect(workerPrompts[1]).toContain('MIDTURN_EV_2');
      expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(0);
      expect(env.orch.store.getTask(parent.taskId)?.status).toBe('succeeded');
      expect(summary).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
    });

    it('[R1-P1-4 #2] verifies attempt.taskId ownership and legal attempt.status before any reconciliation mutation or markNeedsReconciliation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-att-guard', goal: 'attempt ownership & status guard', budget: env.orch.config.runtime.waveBudget });
      const taskA = env.orch.store.createTask({
        taskId: 't-r8-att-a', waveId: wave.waveId, projectId: 'p1', title: 'Task A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      const taskB = env.orch.store.createTask({
        taskId: 't-r8-att-b', waveId: wave.waveId, projectId: 'p1', title: 'Task B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const attB = env.orch.store.createAttempt({ taskId: taskB.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 'r8-att-b-turn' });
      env.orch.store.updateAttemptStatus(attB.attemptId, 'succeeded');

      // Put Task A into needs_reconciliation(stopped_clean) with protected lock
      const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
      env.orch.store.updateExecutionIntent = (id, patch) => {
        if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
        return origUpdateEi(id, patch);
      };
      await expect(
        env.orch.dispatchTaskAttempt(taskA.taskId, { prompt: () => { throw new Error('boom'); } }),
      ).rejects.toThrow(/SQLITE_BUSY/);
      env.orch.store.updateExecutionIntent = origUpdateEi;

      const eiA = env.orch.store.listExecutionIntents({ taskId: taskA.taskId, status: 'needs_reconciliation' })[0]!;
      const realAttAId = eiA.attemptId;

      // Corrupt eiA to point to Task B's same-revision `succeeded` attempt `attB`!
      const rawDb = (env.orch.store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
      rawDb.prepare(`UPDATE execution_intents SET attempt_id = ? WHERE intent_id = ?`).run(attB.attemptId, eiA.intentId);

      // 1. markNeedsReconciliation MUST reject mismatched attempt.taskId without touching attB!
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).toThrow(ReconcileConflictError);
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');

      // 2. ALL three terminal actions (`retry-clean`, `accept`, `abort`) MUST throw ReconcileConflictError with ZERO mutation!
      for (const action of ['retry-clean', 'accept', 'abort'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-cross-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');
      expect(env.orch.store.getExecutionIntent(eiA.intentId)?.status).toBe('needs_reconciliation');
      expect(env.orch.store.getTask(taskA.taskId)?.status).toBe('needs_reconciliation');
      expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');

      // 3. Restore realAttAId and test illegal SAME-task attempt statuses:
      rawDb.prepare(`UPDATE execution_intents SET attempt_id = ? WHERE intent_id = ?`).run(realAttAId, eiA.intentId);
      // (a) `succeeded` attempt MUST block retry-clean, accept, AND abort!
      env.orch.store.updateAttemptStatus(realAttAId, 'succeeded');
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).toThrow(ReconcileConflictError);
      for (const action of ['retry-clean', 'accept', 'abort'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-succ-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      expect(env.orch.store.getAttempt(realAttAId)?.status).toBe('succeeded');
      expect(env.orch.store.getExecutionIntent(eiA.intentId)?.status).toBe('needs_reconciliation');
      // (b) `failed` attempt MUST block retry-clean & accept, while allowing `abort`!
      env.orch.store.updateAttemptStatus(realAttAId, 'failed');
      for (const action of ['retry-clean', 'accept'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-fail-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r8-fail-abort', {
        intentId: eiA.intentId, action: 'abort', expectedWriteGeneration: eiA.writeGeneration,
      });
      expect(aborted.lockReleased).toBe(true);
      expect(aborted.resultingTaskStatus).toBe('failed');
    });

    it('[R1-P1-4 #3] never fabricates satisfied status in recoverOnStartup for collecting WaitGroups with deps=[] (originTurnEnded=false or true)', async () => {
      for (const originTurnEnded of [false, true] as const) {
        const suffix = originTurnEnded ? 'ended' : 'open';
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r8-rec-${suffix}`, goal: 'no fake satisfied', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: `t-r8-rec-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Corrupt WG task', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });

        // Inject anomalous collecting WaitGroup (threshold=1, deps=[], originTurnEnded=false/true) + ResumeIntent!
        const wg = env.orch.store.createWaitGroup({
          taskId: task.taskId, taskRevision: 1, originTurnId: `r8-rec-orig-${suffix}`,
          originTurnEnded, quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const { intent: ri } = env.orch.store.insertUniqueResumeIntent({
          taskId: task.taskId, waitGroupId: wg.waitGroupId, taskRevision: 1,
        });
        expect(env.orch.store.getWaitGroup(wg.waitGroupId)?.status).toBe('collecting');

        // Claim ri on an undispatched reconciling ExecutionIntent (3x SQLITE_BUSY rollback)
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('boom'); },
            resumeIntentId: ri.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;

        // 1. BEFORE recoverOnStartup: retry-clean MUST reject with ReconcileConflictError!
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-pre-rec-${suffix}`, {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);

        // 2. Run recoverOnStartup -> MUST NOT fabricate status='satisfied' and MUST preserve originTurnEnded!
        env.orch.waitGroupEngine.recoverOnStartup();
        const wgAfter = env.orch.store.getWaitGroup(wg.waitGroupId)!;
        expect(wgAfter.status).not.toBe('satisfied');
        expect(wgAfter.status).toBe('unreachable');
        expect(wgAfter.originTurnEnded).toBe(originTurnEnded);
        // Orphaned/claimed ri for unsatisfied WaitGroup MUST NOT be silently re-queued!
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');

        // 3. AFTER recoverOnStartup: retry-clean MUST STILL reject with ReconcileConflictError!
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-post-rec-${suffix}`, {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }
    });
});
