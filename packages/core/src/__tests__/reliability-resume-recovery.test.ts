import { describe, expect, it } from 'vitest';
import { IsolationRequirementError } from '@agora/adapters';
import { ReconcileConflictError, SimulatedCrashError } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

type Env = ReturnType<typeof makeSimpleEnv>;
const getExecutionIntentMetadata = (store: Env['orch']['store'], intentId: string) => store.getSetting('executionIntentMeta:' + intentId) ?? null;
/** The user confirms that the uncertain turn of a task has stopped. */
const confirm = (env: Env, commandId: string, taskId: string) => env.orch.reconciliationManager.confirmStopped('user:op', commandId, taskId);

describe('resume recovery', () => {
    it('[R1-P1-4] recovers task+resumeIntent atomically on transient openSession error, cancels resumeIntent on permanent isolation error, and never leaks slots or regresses completed tasks when onWorkerBranchEnded throws', async () => {
      // (1) Transient openSession failure with resumeIntentId -> task stays ready & resumeIntent stays queued, retry delivers acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-open', goal: 'openSession retry' });
        const child = env.orch.store.createTask({
          taskId: 't-r4-p14-child', waveId: wave.waveId, projectId: 'main', title: 'Child', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 't-child-1' });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'R4_CHILD_EVIDENCE',
        });
        env.orch.store.markArtifactDelivered(childArt.artifactId);

        const parent = env.orch.store.createTask({
          taskId: 't-r4-p14-parent', waveId: wave.waveId, projectId: 'main', title: 'Parent', assignee: 'w1', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.join(parent,'turn-p14-orig',[env.orch.store.updateTask(child.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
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
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('succeeded');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);

        // Permanent pre-dispatch failure (IsolationRequirementError) -> task=failed AND resumeIntent cancelled (never orphaned queued!)
        const parentPerm = env.orch.store.createTask({
          taskId: 't-r4-p14-perm', waveId: wave.waveId, projectId: 'main', title: 'Perm fail', assignee: 'w1', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.join(parentPerm,'turn-p14-perm',[env.orch.store.updateTask(child.taskId,{helper:{parent:parentPerm.taskId,action:'review'}})]);
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-perm');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const riPerm = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parentPerm.taskId)!;
        env.mock.openSession = async () => {
          throw new IsolationRequirementError('scripted-mock', 'write isolation unavailable');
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
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-end', goal: 'onWorkerBranchEnded fault' });
        const t1 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-1', waveId: wave.waveId, projectId: 'main', title: 'Prompt throw + end throw', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-2', waveId: wave.waveId, projectId: 'main', title: 'Completed + end throw', assignee: 'w1', acceptanceCriteria: 'ok',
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
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
        expect(env.orch.store.getTask(t1.taskId)?.status).toBe('ready');

        // (2b) Normal turn completes cleanly, THEN activeIntervalStartedAt=null throws in onWorkerBranchEnded ->
        // worker.active MUST be 0 AND delivered task MUST remain succeeded (NEVER regress to needs_reconciliation)!
        const done = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'succeed cleanly' });
        env.orch.store.updateWave = origUpdateWave;
        expect(injectedNullHits).toBe(2);
        expect(done.terminalEvent.type).toBe('turn.completed');
        expect(done.attempt.status).toBe('succeeded');
        expect(done.executionIntent.status).toBe('completed');
        expect(env.orch.store.getTask(t2.taskId)?.status).toBe('succeeded');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
      }
    });

    it('[R1-P1-4] rolls back WaveTracker pending closure on nested transaction rollback AND settles undispatched intents once the user confirms the stop, after a cancellation or not', async () => {
      // --- (1) Nested budget rollback: flushPendingClosure succeeds inside outer claim tx which then throws -> pending closure MUST roll back so idle time is NEVER billed! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({
          waveId: 'wv-r6-nested-budget',
          goal: 'nested budget rollback',
        });
        const t1 = env.orch.store.createTask({
          taskId: 't-r6-nb-1', waveId: wave.waveId, projectId: 'main', title: 'Turn 1', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r6-nb-2', waveId: wave.waveId, projectId: 'main', title: 'Turn 2', assignee: 'w1', acceptanceCriteria: 'ok',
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

        // Advance the clock during idle time.
        env.clock.advance(1050);

        // (1a) Direct outer transaction calling recordTurnStarted (which flushes pending closure inside nested savepoint!) and then rolling back:
        expect(() =>
          env.orch.store.transaction(() => {
            env.orch.waveTracker.recordTurnStarted(wave.waveId);
            throw new Error('outer tx rolled back after recordTurnStarted');
          }),
        ).toThrow('outer tx rolled back');
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.waveTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);

        // The turn transaction must roll back a pending interval flush with the claim.
        const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
        let preReserveBusyHits = 0;
        env.orch.store.updateWave = (id, patch) => {
          if (patch.activeIntervalStartedAt === null && preReserveBusyHits === 0) {
            preReserveBusyHits++;
            throw Object.assign(new Error('SQLITE_BUSY on pre-reserve check'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };
        env.orch.scheduler.reserveResidentSlot = async (sid) => {
          env.clock.advance(1);
          return origReserve(sid);
        };
        const origCreateEi = env.orch.store.createExecutionIntent.bind(env.orch.store);
        let injectedClaimRollback = false;
        env.orch.store.createExecutionIntent = (params) => {
          if (!injectedClaimRollback) {
            injectedClaimRollback = true;
            throw new Error('simulated claim tx failure after recordTurnStarted');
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

        // CRITICAL: Outer tx rolled back SQLite AND WaveTracker rolled back its pending closure!
        // Effective active duration MUST still be 50ms after rollback.
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.waveTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);

        // Retrying Turn 2 succeeds cleanly and persists exact 100ms active duration (50ms + 50ms, 0ms idle billed)!
        const done2 = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn 2 ok' });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getWave(wave.waveId)).toMatchObject({
          activeDurationMs: 100,
          activeIntervalStartedAt: null,
          totalTurnsUsed: 2,
        });
      }

      // --- (2) Confirming the stop of an undispatched intent: after a cancellation (clean release), or not (resume preservation) ---
      const setupUndispatchedReconcile = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r6-undisp-${suffix}`, goal: 'undispatched 3-branch' });
        const child = env.orch.store.createTask({
          taskId: `t-r6-child-${suffix}`, waveId: wave.waveId, projectId: 'main', title: 'Child', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: `t-c-${suffix}` });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: `CHILD_EV_${suffix}`,
        });
        env.orch.store.markArtifactDelivered(childArt.artifactId);

        const task = env.orch.store.createTask({
          taskId: `t-r6-parent-${suffix}`, waveId: wave.waveId, projectId: 'main', title: 'Parent', assignee: 'w1', acceptanceCriteria: 'ok', status: 'running',
          targetDir: env.projectDir,
        });
        env.orch.waitGroupEngine.join(task,`turn-orig-${suffix}`,[env.orch.store.updateTask(child.taskId,{helper:{parent:task.taskId,action:'review'}})]);
        env.orch.waitGroupEngine.markOriginTurnEnded(`turn-orig-${suffix}`);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === task.taskId)!;

        // Add both an inbox delivery AND an answered human user_input!
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: `[UNDISP_MSG_${suffix}]`,
        });
        const uiReq = env.orch.userInputs.record({
          taskId: task.taskId, attemptId: 'att-prior', waveId: wave.waveId, hostSessionId: `${env.orch.workspaceId}:w1`,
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
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('leased');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
        return { env, wave, task, ri, msg, uiReq, ei };
      };

      // Branch 1 (cancelled, then confirmed) -> unlocks, cancels claimed resumeIntent, clears user_input, AND requeues leased inbox (never stuck leased!)
      {
        const { env, task, ri, msg, uiReq, ei } = await setupUndispatchedReconcile('abort');
        env.orch.cancelTask('user:op', 'r6-undisp-cancel', task.taskId);
        // Cancelled, the directory stays protected until the stop is confirmed.
        expect(env.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');
        await expect(confirm(env, 'r6-undisp-abort', task.taskId)).resolves.toEqual({ taskId: task.taskId, status: 'cancelled' });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('reconciled');
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('cancelled');
        expect(env.orch.store.listUndeliveredAnsweredUserInputs({ taskId: task.taskId }).map((u) => u.inputId)).toContain(uiReq.inputId);
      }

      // Branch 2 (confirmed) -> unlocks, requeues inbox + user_input, preserves task.revision === ri.taskRevision === wg.taskRevision === 1 (NO bumpRevision), AND requeues bound ResumeIntent by exact leaseOwner so runWave delivers acceptedResults + inbox + answer!
      {
        const { env, wave, task, ri, msg } = await setupUndispatchedReconcile('retry');
        await expect(confirm(env, 'r6-undisp-retry', task.taskId)).resolves.toEqual({ taskId: task.taskId, status: 'ready' });
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        const updatedTask = env.orch.store.getTask(task.taskId)!;
        const updatedRi = env.orch.store.getResumeIntent(ri.intentId)!;
        const updatedWg = env.orch.store.getWaitGroup(updatedRi.waitGroupId)!;
        expect(updatedTask.revision).toBe(1);
        expect(updatedRi).toMatchObject({
          status: 'queued',
          taskRevision: 1,
        });
        expect(updatedWg.taskRevision).toBe(1);
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });

        const seenPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          seenPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'resumed ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 4 });
        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]).toContain('acceptedResults=');
        expect(seenPrompts[0]).toContain('CHILD_EV_retry');
        expect(seenPrompts[0]).toContain('[UNDISP_MSG_retry]');
        expect(seenPrompts[0]).toContain('YES_ANSWER');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('confirmed');
      }

      // --- (3) Per-ExecutionIntent metadata isolation: reconciling a later undispatched attempt at rev=1 MUST NOT re-queue or cancel an already-consumed ri1 (WG1) at rev=1! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-meta-iso', goal: 'per-intent meta isolation' });
        const c1 = env.orch.store.createTask({
          taskId: 't-r6-mi-c1', waveId: wave.waveId, projectId: 'main', title: 'Child 1', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c1Att = env.orch.store.createAttempt({ taskId: c1.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 't-mi-c1' });
        env.orch.store.updateAttemptStatus(c1Att.attemptId, 'succeeded');
        const c1Art = env.orch.store.createArtifact({ taskId: c1.taskId, attemptId: c1Att.attemptId, kind: 'report', versionRef: 'c1-v1', evidence: 'C1' });
        env.orch.store.markArtifactDelivered(c1Art.artifactId);

        const c2 = env.orch.store.createTask({
          taskId: 't-r6-mi-c2', waveId: wave.waveId, projectId: 'main', title: 'Child 2', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c2Att = env.orch.store.createAttempt({ taskId: c2.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 't-mi-c2' });
        env.orch.store.updateAttemptStatus(c2Att.attemptId, 'succeeded');
        const c2Art = env.orch.store.createArtifact({ taskId: c2.taskId, attemptId: c2Att.attemptId, kind: 'report', versionRef: 'c2-v1', evidence: 'C2' });
        env.orch.store.markArtifactDelivered(c2Art.artifactId);

        const parent = env.orch.store.createTask({
          taskId: 't-r6-mi-parent', waveId: wave.waveId, projectId: 'main', title: 'Parent multi-WG', assignee: 'w1', acceptanceCriteria: 'ok', status: 'running',
        });

        // Step A: WG1 -> ri1 is claimed and consumed normally at rev=1 (remains status='claimed' in DB; its intent meta is cleaned up on completion)
        env.orch.waitGroupEngine.join(parent,'t-mi-orig1',[env.orch.store.updateTask(c1.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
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

        // Confirming eiNoRi MUST NOT touch already-consumed ri1!
        await confirm(env, 'r6-mi-retry-nori', parent.taskId);
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiNoRi.intentId)).toBeNull();

        // Step C: Now at rev=2, register WG2 -> ri2; ALSO insert a second already-consumed riPrev at rev=2 via normal dispatch, then fail a third attempt WITH ri3 -> confirming re-queues ONLY ri3, NEVER touching riPrev!
        const rev2 = env.orch.store.getTask(parent.taskId)!.revision;
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.join(parent,'t-mi-orig2',[env.orch.store.updateTask(c2.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig2');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri2 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri2.taskRevision).toBe(rev2);
        const done2 = await env.orch.dispatchTaskAttempt(parent.taskId, { prompt: 'consume ri2', resumeIntentId: ri2.intentId });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getResumeIntent(ri2.intentId)?.status).toBe('claimed');

        // Now create WG3 -> ri3 at same rev2, fail undispatched with 3x SQLITE_BUSY -> confirming re-queues ONLY ri3, leaving ri2 `claimed` at rev2!
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.join(parent,'t-mi-orig3',[env.orch.store.updateTask(c2.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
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
        await confirm(env, 'r6-mi-retry-ri3', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)!.revision).toBe(rev2);
        expect(env.orch.store.getResumeIntent(ri3.intentId)).toMatchObject({ status: 'queued', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'claimed', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiRi3.intentId)).toBeNull();
      }

      // --- (4) A confirmed dispatched intent marks leased inbox `unknown` (never stuck `leased` and never falsely `queued`), cleans up executionIntentMeta and starts the task again in a new revision ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-disp-abort', goal: 'dispatched abort inbox unknown' });
        const task = env.orch.store.createTask({
          taskId: 't-r6-disp-abort', waveId: wave.waveId, projectId: 'main', title: 'Dispatched abort', assignee: 'w1', acceptanceCriteria: 'ok',
          targetDir: env.projectDir,
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[DISP_ABORT_INBOX]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run dispatched', crashPoint: 'after_dispatch_before_result' }),
        ).rejects.toThrow(SimulatedCrashError);
        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        expect(ei.status).toBe('dispatched');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('leased');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toMatchObject({ externallyDispatched: true });

        // Transition crashed dispatched intent to needs_reconciliation while inbox delivery is still `leased`, then confirm the stop -> MUST mark leased inbox `unknown` (NOT queued, NOT stuck leased)!
        env.orch.reconciliationManager.markNeedsReconciliation(ei.intentId, 'unknown');
        await expect(confirm(env, 'r6-da-confirm', task.taskId)).resolves.toEqual({ taskId: task.taskId, status: 'ready' });
        expect(env.orch.store.getExecutionIntent(ei.intentId)).toMatchObject({ status: 'reconciled', stopEvidence: 'stopped_partial' });
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getTask(task.taskId)?.revision).toBe(2);
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('unknown');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toBeNull();
      }
    });

    it('[R1-P1-4] keeps same-revision sibling queued resumes intact, never resurrects cancelled tasks, and hands over only resumes of its own lease once the stop is confirmed', async () => {
      const makeBoundUndispatchedScenario = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r7-p14-${suffix}`, goal: 'r7 p14' });
        const makeChild = (idx: number) => {
          const c = env.orch.store.createTask({
            taskId: `t-r7-c${idx}-${suffix}`, waveId: wave.waveId, projectId: 'main', title: `Child ${idx}`, assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
          });
          const att = env.orch.store.createAttempt({ taskId: c.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: `t-c${idx}-${suffix}` });
          env.orch.store.updateAttemptStatus(att.attemptId, 'succeeded');
          const art = env.orch.store.createArtifact({ taskId: c.taskId, attemptId: att.attemptId, kind: 'report', versionRef: `v${idx}`, evidence: `EV_${idx}_${suffix}` });
          env.orch.store.markArtifactDelivered(art.artifactId);
          return c;
        };
        const c1 = makeChild(1);
        const c2 = makeChild(2);
        const parent = env.orch.store.createTask({
          taskId: `t-r7-parent-${suffix}`, waveId: wave.waveId, projectId: 'main', title: 'Parent', assignee: 'w1', acceptanceCriteria: 'ok',
          status: 'running', targetDir: env.projectDir,
        });

        // Two satisfied WaitGroups in the SAME revision=1 -> two sibling queued ResumeIntents (ri1, ri2)!
        const wg1 = env.orch.waitGroupEngine.join(parent,`orig1-${suffix}`,[env.orch.store.updateTask(c1.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
        const wg2 = env.orch.waitGroupEngine.join(parent,`orig2-${suffix}`,[env.orch.store.updateTask(c2.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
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

      // (1) Same-revision sibling queued ResumeIntent `ri2` MUST remain `queued` (NOT cancelled) when `ri1` is recovered by a confirmed stop,
      // AND subsequent runWave MUST consume BOTH ri1 & ri2 atomically with both acceptedResults, submit artifact, pass independent review, and end Wave succeeded/0!
      {
        const { env, wave, parent, wg1, wg2, ri1, ri2, ei } = await makeBoundUndispatchedScenario('sibling');
        await expect(confirm(env, 'r7-sib-retry', parent.taskId)).resolves.toEqual({ taskId: parent.taskId, status: 'ready' });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('reconciled');
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getTask(parent.taskId)?.revision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg1.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg2.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
        // CRITICAL: sibling ri2 at revision 1 was NOT cancelled by bumpRevision and was atomically restored to queued!
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });

        const prompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          prompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(prompts[0]).toContain('EV_1_sibling');
        expect(prompts[0]).toContain('EV_2_sibling');
        expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(0);
        const sumDone = env.orch.waveTracker.evaluateWaveSummary(wave.waveId);
        expect(sumDone).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      }

      // (2) cancelTask BEFORE the confirmation -> task becomes cancelled/rev2 -> NEVER resurrect the task or launch the old resume; the confirmation keeps it `cancelled`!
      {
        const { env, wave, parent, ri1, ei } = await makeBoundUndispatchedScenario('cancelled');
        await env.orch.cancelTask('user:op', 'r7-cancel-before-rec', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });

        // Until the stop is confirmed: task still cancelled/rev2, intent still needs_reconciliation, lock still protected, old resume not requeued!
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');

        let starts = 0;
        env.setTurnHandler(async (ctx) => {
          starts++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'bad', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(starts).toBe(0);

        // The user confirms the stop -> preserves `cancelled` (NEVER overwrites to `failed` or `ready`) and cancels bound claimed resume!
        await expect(confirm(env, 'r7-confirm-cancelled', parent.taskId)).resolves.toEqual({ taskId: parent.taskId, status: 'cancelled' });
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('cancelled');
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(starts).toBe(0);
      }

      // A sibling resume that another lease took meanwhile cannot be handed back: the task starts again in a new revision,
      // which supersedes ri1, and the other lease keeps its resume.
      {
        const { env, ri1, ri2, parent } = await makeBoundUndispatchedScenario('abort-lease');
        const store = env.orch.store;
        store.requeueResumeIntent(ri2.intentId);
        store.claimResumeIntent(ri2.intentId, 'other', { taskId: parent.taskId, taskRevision: 1 });
        await expect(confirm(env, 'confirm-lease', parent.taskId)).resolves.toEqual({ taskId: parent.taskId, status: 'ready' });
        expect(store.getTask(parent.taskId)?.revision).toBe(2);
        expect(store.getResumeIntent(ri1.intentId)?.status).toBe('cancelled');
        expect(store.getResumeIntentLeaseOwner(ri2.intentId)).toBe('other');
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
      }

      // (3) Claimed resume's lease_owner mismatch against intentMeta.leaseId -> it cannot be handed over again, so the task starts again in a new revision and the resume stays with its holder!
      {
        const { env, parent, ri1, ei } = await makeBoundUndispatchedScenario('lease');
        // Mutate lease_owner in DB to simulate a mismatched lease holder!
        env.orch.store.requeueResumeIntent(ri1.intentId);
        env.orch.store.claimResumeIntent(ri1.intentId, 'lease-other-owner', { taskId: parent.taskId, taskRevision: 1 });
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');

        await expect(confirm(env, 'r7-bad-lease-retry', parent.taskId)).resolves.toEqual({ taskId: parent.taskId, status: 'ready' });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('reconciled');
        expect(env.orch.store.getTask(parent.taskId)?.revision).toBe(2);
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toBeNull();
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');
      }
    });

    it('[R2-NEW-P0 #4] closes 0->1 dependency adoption race during reserve() wait so initial dispatch yields cleanly to mode=resume with full acceptedResults', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-reserve-race', goal: '0->1 reserve race' });
      const upDone = env.orch.store.createTask({
        taskId: 't-r8-up-done', waveId: wave.waveId, projectId: 'main', title: 'Accepted upstream', assignee: 'w2', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const upAtt = env.orch.store.createAttempt({ taskId: upDone.taskId, taskRevision: 1, executorAgentId: 'w2', turnId: 'r8-up-turn' });
      env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
      const upArt = env.orch.store.createArtifact({ taskId: upDone.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'v-up', evidence: 'UP_R8_RESERVE_RESULT' });
      env.orch.store.markArtifactDelivered(upArt.artifactId);

      const downReady = env.orch.store.createTask({
        taskId: 't-r8-down-ready', waveId: wave.waveId, projectId: 'main', title: 'Downstream ready', assignee: 'w1', acceptanceCriteria: 'ok', status: 'ready',
      });
      const wg = env.orch.store.createWaitGroup({
        taskId: downReady.taskId, taskRevision: 1, originTurnId: 'r8-orig', originTurnEnded: true,
        quorum: { mode: 'all', threshold: 1 },
      });
      env.orch.store.createDependency({
        waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'w1',
        handlerAgentId: 'w2', targetTaskId: upDone.taskId,
      });

      const startedPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt.startsWith('[TASK]')) {
          startedPrompts.push(ctx.prompt);
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      // Intercept reserveResidentSlot (simulating resident slot wait while attempt=0) and adopt the requested upstream mid-reserve!
      let adoptedDuringReserve = false;
      let attemptsAtReserveTime = -1;
      const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
      env.orch.scheduler.reserveResidentSlot = async (hostSessionId) => {
        const unpin = await origReserve(hostSessionId);
        if (!adoptedDuringReserve && hostSessionId.endsWith(':w1')) {
          adoptedDuringReserve = true;
          attemptsAtReserveTime = env.orch.store.listAttempts(downReady.taskId).length;
          env.orch.waitGroupEngine.onTargetTaskSucceeded(upDone.taskId);
        }
        return unpin;
      };

      try {
        const summary = await env.orch.runWave(wave.waveId, { maxTicks: 8 });
        expect(adoptedDuringReserve).toBe(true);
        expect(attemptsAtReserveTime).toBe(0);
        // CRITICAL: initial dispatch yielded cleanly at claim time -> ONLY mode=resume ever ran with full acceptedResults!
        expect(startedPrompts).toHaveLength(1);
        expect(startedPrompts[0]).toContain('UP_R8_RESERVE_RESULT');
        expect(env.orch.store.getTask(downReady.taskId)?.status).toBe('succeeded');
        expect(summary).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      } finally {
        env.orch.scheduler.reserveResidentSlot = origReserve;
      }
    });

    it('[R1-P1-4 #2] verifies attempt.taskId ownership and legal attempt.status before any reconciliation mutation or markNeedsReconciliation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-att-guard', goal: 'attempt ownership & status guard' });
      const taskA = env.orch.store.createTask({
        taskId: 't-r8-att-a', waveId: wave.waveId, projectId: 'main', title: 'Task A', assignee: 'w1', acceptanceCriteria: 'ok',
        targetDir: env.projectDir,
      });
      const taskB = env.orch.store.createTask({
        taskId: 't-r8-att-b', waveId: wave.waveId, projectId: 'main', title: 'Task B', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const attB = env.orch.store.createAttempt({ taskId: taskB.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 'r8-att-b-turn' });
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

      // 2. Confirming the stop MUST throw ReconcileConflictError with ZERO mutation, also of Task B's attempt!
      await expect(confirm(env, 'r8-cross', taskA.taskId)).rejects.toBeInstanceOf(ReconcileConflictError);
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');
      expect(env.orch.store.getExecutionIntent(eiA.intentId)?.status).toBe('needs_reconciliation');
      expect(env.orch.store.getTask(taskA.taskId)?.status).toBe('needs_reconciliation');
      expect(env.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');

      // 3. Restore realAttAId: a closed attempt cannot be marked again, and the open one settles once confirmed.
      rawDb.prepare(`UPDATE execution_intents SET attempt_id = ? WHERE intent_id = ?`).run(realAttAId, eiA.intentId);
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).not.toThrow();
      env.orch.store.updateAttemptStatus(attB.attemptId, 'succeeded');
      await expect(confirm(env, 'r8-confirm', taskA.taskId)).resolves.toEqual({ taskId: taskA.taskId, status: 'ready' });
      expect(env.orch.store.getAttempt(realAttAId)?.status).toBe('cancelled');
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');
      expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
      env.orch.store.updateAttemptStatus(realAttAId, 'succeeded');
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).toThrow(ReconcileConflictError);
    });

    it('[R1-P1-4 #3] never fabricates satisfied status in recoverOnStartup for collecting WaitGroups with deps=[] (originTurnEnded=false or true)', async () => {
      for (const originTurnEnded of [false, true] as const) {
        const suffix = originTurnEnded ? 'ended' : 'open';
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r8-rec-${suffix}`, goal: 'no fake satisfied' });
        const task = env.orch.store.createTask({
          taskId: `t-r8-rec-${suffix}`, waveId: wave.waveId, projectId: 'main', title: 'Corrupt WG task', assignee: 'w1', acceptanceCriteria: 'ok',
          targetDir: env.projectDir,
        });

        // Inject anomalous collecting WaitGroup (threshold=1, deps=[], originTurnEnded=false/true) + ResumeIntent!
        const wg = env.orch.store.createWaitGroup({
          taskId: task.taskId, taskRevision: 1, originTurnId: `r8-rec-orig-${suffix}`,
          originTurnEnded, quorum: { mode: 'all', threshold: 1 },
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

        // 1. Run recoverOnStartup -> MUST NOT fabricate status='satisfied' and MUST preserve originTurnEnded!
        env.orch.waitGroupEngine.recoverOnStartup();
        const wgAfter = env.orch.store.getWaitGroup(wg.waitGroupId)!;
        expect(wgAfter.status).not.toBe('satisfied');
        expect(wgAfter.status).toBe('unreachable');
        expect(wgAfter.originTurnEnded).toBe(originTurnEnded);
        // Orphaned/claimed ri for unsatisfied WaitGroup MUST NOT be silently re-queued!
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');

        // The directory stays protected until the user confirms the stop.
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');

        // 2. Confirmed, the directory is free and the claimed resume goes back to the queue as the attempt held it. The group
        // stays unreachable: nothing fabricates its results.
        await expect(confirm(env, `r8-confirm-${suffix}`, task.taskId)).resolves.toEqual({ taskId: task.taskId, status: 'ready' });
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getResumeIntent(ri.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
        expect(env.orch.store.getTask(task.taskId)?.revision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg.waitGroupId)).toMatchObject({ status: 'unreachable', originTurnEnded });
      }
    });
});
