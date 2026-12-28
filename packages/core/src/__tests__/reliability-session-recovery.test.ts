import { describe, expect, it } from 'vitest';
import { addMembers } from '../org/staffing.js';
import { addWorker, makeGitWorkspace, makeSimpleEnv } from './reliability-fixtures.js';

const metadata = (env: ReturnType<typeof makeSimpleEnv>, intentId: string) => env.orch.store.getSetting('executionIntentMeta:' + intentId);

describe('session recovery', () => {
    it('retires temporary members online on reconciliation.completed', async () => {
      const env = makeSimpleEnv();
      const wave1 = env.orch.store.createWave({ waveId: 'wv-rec-1', goal: 'online retire' });
      addMembers(env.orch, wave1.waveId, [{ id: 'main/temp1', model: { engineKind: 'scripted-mock' } }]);
      const task1 = env.orch.store.createTask({
        taskId: 't-rec-1',
        waveId: wave1.waveId,
        projectId: 'main',
        title: 'Crash task',
        assignee: 'main/temp1',
        acceptanceCriteria: 'ok',
        targetDir: env.projectDir,
      });

      env.setTurnHandler(async (ctx) => {
        ctx.emit({
          type: 'turn.failed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code: 'UNKNOWN',
          message: 'dropped',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: env.clock.now(),
        });
      });

      const res = await env.orch.dispatchTaskAttempt(task1.taskId, { prompt: 'do work' });
      expect(res.executionIntent.status).toBe('needs_reconciliation');

      // Cancel wave: the temporary member MUST stay active while reconciliation intent is unresolved!
      env.orch.store.updateWave(wave1.waveId, { status: 'cancelled', cancelledByUser: true });
      env.orch.retireTemporary(wave1.waveId);
      expect(env.orch.store.getPrincipal('main/temp1')?.active).toBe(true);

      // The user confirms the stop -> `reconciliation.completed` -> online microtask retires main/temp1!
      await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'confirm-1', task1.taskId))
        .resolves.toEqual({ taskId: task1.taskId, status: 'cancelled' });

      // Flush microtask queue
      await Promise.resolve();
      await Promise.resolve();

      const completedEvents = env.orch.store.listEventsAfter(0).filter((e) => e.eventType === 'reconciliation.completed');
      expect(completedEvents.length).toBeGreaterThanOrEqual(1);
      expect(env.orch.store.getPrincipal('main/temp1')).toMatchObject({ active: false, generation: 2 });
    });

    it('[P1-4] cleans up lock, busy session, concurrency slot, task status, and inbox leases when prompt builder throws after claim', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p14', goal: 'prompt throw cleanup' });
      const targetDir = env.projectDir;
      const task = env.orch.store.createTask({
        taskId: 't-p14', waveId: wave.waveId, projectId: 'main', title: 'Prompt throw', assignee: 'w1',
        acceptanceCriteria: 'ok', targetDir,
      });

      const sent = await env.orch.intervene('user:op', 'w1', 'deliver-after-prompt-throw');
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, {
          prompt: () => {
            throw new Error('prompt construction boom');
          },
        }),
      ).rejects.toThrow('prompt construction boom');

      // Immediately after throw (NO restart!): lock, session, slot, task status, and inbox MUST all be cleanly restored!
      expect(env.orch.lockManager.inspect(targetDir)).toBeNull();
      expect(env.orch.isAgentBusy('w1')).toBe(false);
      expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
      expect(env.orch.store.getTask(task.taskId)?.status).toBe('ready');
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // Immediate redispatch without restart MUST succeed and deliver the queued message!
      const seen: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seen.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
      });
      const ok = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'second-try' });
      expect(ok.terminalEvent.type).toBe('turn.completed');
      expect(seen.at(-1)).toContain('deliver-after-prompt-throw');
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'w1')?.status).toBe('confirmed');
    });

    it('[R1-P1-4] gives a claimed resumption back when the prompt cannot be built, so that the goal goes on', async () => {
      // Dispatch with resumeIntentId when prompt(ctx) throws -> resumeIntent requeued & same ID retry gets full acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-p14-res', goal: 'resume rollback' });
        const parentTask = env.orch.store.createTask({
          taskId: 't-p14-parent',
          waveId: wave.waveId,
          projectId: 'main',
          title: 'Parent task',
          assignee: 'w1',
          acceptanceCriteria: 'ok',
          targetDir: env.projectDir,
        });
        const childTask = env.orch.store.createTask({
          taskId: 't-p14-child',
          waveId: wave.waveId,
          projectId: 'main',
          title: 'Child dep',
          assignee: 'w2',
          acceptanceCriteria: 'ok',
        });

        // Register dependency parent -> child, mark origin turn ended, complete & accept child -> creates queued ResumeIntent!
        env.orch.store.updateTask(parentTask.taskId, { status: 'waiting_dependency' });
        env.orch.waitGroupEngine.join(parentTask,'turn-parent-orig',[env.orch.store.updateTask(childTask.taskId,{helper:{parent:parentTask.taskId,action:'review'}})]);
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-parent-orig');
        const childAtt = env.orch.store.createAttempt({
          taskId: childTask.taskId, taskRevision: childTask.revision, executorAgentId: 'w2', turnId: 'turn-child-1',
        });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt=env.orch.store.createArtifact({taskId:childTask.taskId,attemptId:childAtt.attemptId,
          kind:'report',versionRef:'child-v1',evidence:'CHILD_ACCEPTED_EVIDENCE'});
        env.orch.store.markArtifactDelivered(childArt.artifactId);
        env.orch.store.updateTask(childTask.taskId,{status:'succeeded'});
        env.orch.waitGroupEngine.onTargetTaskSucceeded(childTask.taskId);

        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parentTask.taskId)!;
        expect(ri).toBeTruthy();
        expect(env.orch.store.getTask(parentTask.taskId)?.status).toBe('ready');

        // First attempt with resumeIntentId throws inside prompt(ctx)!
        await expect(
          env.orch.dispatchTaskAttempt(parentTask.taskId, {
            expectedTaskRevision: parentTask.revision,
            resumeIntentId: ri.intentId,
            prompt: () => {
              throw new Error('simulated prompt builder failure');
            },
          }),
        ).rejects.toThrow('simulated prompt builder failure');

        // ResumeIntent MUST be atomically restored to `queued` (NOT stuck `claimed`)!
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('queued');
        expect(env.orch.store.getTask(parentTask.taskId)?.status).toBe('ready');
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();

        // Retry via production runWave (which claims the SAME resumeIntentId and builds resume prompt with acceptedResults!)
        let resumedPrompt = '';
        env.setTurnHandler(async (ctx) => {
          resumedPrompt=ctx.prompt;
          ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:1,finalText:'parent-v1'});
        });

        const summary = await env.orch.runWave(wave.waveId);
        expect(summary.status).toBe('succeeded');
        expect(resumedPrompt).toContain('acceptedResults=');
        expect(resumedPrompt).toContain('CHILD_ACCEPTED_EVIDENCE');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
      }
    });

    it('[R2-NEW-P1] transitions turns to unknown on a Chief coordination stream exception so a late steer accepted receipt becomes unknown (not leaked leased/running)', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r2-p1', goal: 'late steer race' });

      let releaseStreamThrow!: () => void;
      const streamThrowGate = new Promise<void>((r) => { releaseStreamThrow = r; });
      let streamStartedResolve!: () => void;
      const streamStarted = new Promise<void>((r) => { streamStartedResolve = r; });

      let resolveLateSteer!: (res: 'accepted') => void;
      const lateSteerPromise = new Promise<'accepted'>((r) => { resolveLateSteer = r; });
      let steerCalledResolve!: () => void;
      const steerCalled = new Promise<void>((r) => { steerCalledResolve = r; });

      let capturedTurnId = '';
      const origStartTurn = env.mock.startTurn.bind(env.mock);
      const origSteer = env.mock.steerTurn.bind(env.mock);
      env.mock.startTurn = (hostSessionId, startInput) => {
        capturedTurnId = startInput.turnId;
        return (async function* () {
          yield {
            type: 'turn.started' as const,
            hostSessionId,
            turnId: startInput.turnId,
            nativeTurnOrRpcId: 'native-coord-crash',
            timestamp: 1,
          };
          streamStartedResolve();
          await streamThrowGate;
          throw new Error('simulated coordination stream transport crash');
        })();
      };
      env.mock.steerTurn = async () => {
        steerCalledResolve();
        return lateSteerPromise;
      };

      const coordPromise = env.orch.dispatchCoordinationTurn('chief', {
        waveId: wave.waveId,
        scope: 'root',
        prompt: '[COORD:STREAM_CRASH]',
      });
      await streamStarted;

      // Kick off live intervene steer while coordination turn is running (holds steer-pending lease)
      const intervenePromise = env.orch.intervene('user:op', 'chief', 'late-steer-body');
      await steerCalled;

      // Stream throws & exits coordination turn FIRST!
      releaseStreamThrow();
      await expect(coordPromise).rejects.toThrow('simulated coordination stream transport crash');
      env.mock.startTurn = origStartTurn;

      // Verify turn exited cleanly BEFORE late steer receipt arrives!
      expect(env.orch.isAgentBusy('chief')).toBe(false);
      const turnAfterThrow = env.orch.store.getTurnRecord(capturedTurnId)!;
      expect(turnAfterThrow.terminalStatus).toBe('unknown');
      expect(turnAfterThrow.endedAt).not.toBeNull();

      // NOW late steer `accepted` receipt arrives!
      resolveLateSteer('accepted');
      const steerRes = await intervenePromise;
      env.mock.steerTurn = origSteer;

      // R3-NEW-P1-3: External intervene receipt MUST report status='unknown' (NEVER 'accepted') and include messageId + outcomeNote!
      expect(steerRes.status).toBe('unknown');
      expect(steerRes.messageId).toBeTruthy();
      expect(steerRes.outcomeNote).toBeTruthy();

      // Assertions: busy=false, turn NOT running, delivery MUST be `unknown` (NEVER `leased`)!
      expect(env.orch.isAgentBusy('chief')).toBe(false);
      expect(env.orch.store.getTurnRecord(capturedTurnId)?.terminalStatus).toBe('unknown');
      const del = env.orch.store.getInboxDelivery(steerRes.messageId, 'chief')!;
      expect(del.status).toBe('unknown');

      // Nobody knows whether Chief saw it: it is not handed over a second time.
      let nextPrompt = '';
      env.setTurnHandler(async (ctx) => {
        nextPrompt = ctx.prompt;
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 5 });
      });
      await env.orch.dispatchCoordinationTurn('chief', { waveId: wave.waveId, scope: 'root', prompt: 'next coord' });
      expect(nextPrompt).not.toContain('late-steer-body');
      expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'chief')?.status).toBe('unknown');
    });

    it('[R1-P1-4] handles pauseTask during openSession rollback, SQLITE_BUSY rollback retry + slot release, and zero idle billing on activeIntervalStartedAt=null failure', async () => {
      // (1) pauseTask called while openSession is pending, then openSession throws transient error -> unpause restores ready & runWave delivers acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r5-p14-pause', goal: 'pause during openSession' });
        const child = env.orch.store.createTask({
          taskId: 't-r5-p14-child', waveId: wave.waveId, projectId: 'main', title: 'Child', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 'turn-c1' });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'R5_PAUSED_CHILD_RESULT',
        });
        env.orch.store.markArtifactDelivered(childArt.artifactId);

        const parent = env.orch.store.createTask({
          taskId: 't-r5-p14-parent', waveId: wave.waveId, projectId: 'main', title: 'Parent paused', assignee: 'w1', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.join(parent,'turn-p14-pause-orig',[env.orch.store.updateTask(child.taskId,{helper:{parent:parent.taskId,action:'review'}})]);
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-pause-orig');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri).toBeTruthy();

        const origOpen = env.mock.openSession.bind(env.mock);
        let openAttempt = 0;
        env.mock.openSession = async (input, signal) => {
          openAttempt++;
          if (openAttempt === 1) {
            // Pause task while openSession is suspended, then fail openSession with transient error!
            env.orch.waitGroupEngine.pauseTask('user:op', 'r5-pause-mid-open', parent.taskId);
            throw new Error('transient network drop during openSession');
          }
          return origOpen(input, signal);
        };

        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, {
            prompt: 'initial resume', resumeIntentId: ri.intentId, expectedTaskRevision: parent.revision,
          }),
        ).rejects.toThrow('transient network drop');
        env.mock.openSession = origOpen;

        const pausedTask = env.orch.store.getTask(parent.taskId)!;
        expect(pausedTask.status).toBe('paused');
        expect(pausedTask.prePauseStatus).toBe('ready');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('queued');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);

        // Unpause -> MUST restore to 'ready' (NOT 'failed'), and runWave executes startTurn with acceptedResults!
        env.orch.waitGroupEngine.unpauseTask('user:op', 'r5-unpause-mid-open', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('ready');

        const seenPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          seenPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 5 });
        expect(seenPrompts.some((p) => p.includes('R5_PAUSED_CHILD_RESULT'))).toBe(true);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('succeeded');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
      }

      // (2) Single SQLITE_BUSY inside pre-dispatch rollback on updateExecutionIntent -> retries cleanly & releases slot (and persistent BUSY still releases slot!)
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r5-p14-busy', goal: 'rollback SQLITE_BUSY' });
        const task = env.orch.store.createTask({
          taskId: 't-r5-p14-busy', waveId: wave.waveId, projectId: 'main', title: 'Rollback busy', assignee: 'w1', acceptanceCriteria: 'ok', targetDir: env.projectDir,
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[R5_BUSY_ROLLBACK_MSG]',
        });

        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        let busyInjections = 0;
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed' && busyInjections === 0) {
            busyInjections++;
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };

        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('prompt failed before dispatch'); },
          }),
        ).rejects.toThrow('prompt failed before dispatch');
        env.orch.store.updateExecutionIntent = origUpdateEi;

        expect(busyInjections).toBe(1);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
        expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
        expect(env.orch.store.getTask(task.taskId)?.status).toBe('ready');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('queued');

        // Immediate retry succeeds cleanly!
        let deliveredPrompt = '';
        env.setTurnHandler(async (ctx) => {
          deliveredPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        const ok = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'retry after busy' });
        expect(ok.terminalEvent.type).toBe('turn.completed');
        expect(deliveredPrompt).toContain('[R5_BUSY_ROLLBACK_MSG]');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);

        // Persistent SQLITE_BUSY (all 3 rollback retries fail) -> concurrency slot STILL unconditionally released in finally!
        const task2 = env.orch.store.createTask({
          taskId: 't-r5-p14-busy-perm', waveId: wave.waveId, projectId: 'main', title: 'Perm busy', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') {
            throw Object.assign(new Error('SQLITE_BUSY: persistent lock'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task2.taskId, { prompt: () => { throw new Error('prompt boom'); } }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
        expect(env.orch.isAgentBusy('w1')).toBe(false);
      }

      // (3) activeIntervalStartedAt=null write fails on branch end -> advancing clock 1050ms (> 1000ms limit) while idle MUST NOT bill idle time or exhaust Wave budget!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({
          waveId: 'wv-r5-p14-idle',
          goal: 'zero idle billing',
        });
        const t1 = env.orch.store.createTask({
          taskId: 't-r5-p14-idle-1', waveId: wave.waveId, projectId: 'main', title: 'Short active turn', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r5-p14-idle-2', waveId: wave.waveId, projectId: 'main', title: 'Later turn', assignee: 'w1', acceptanceCriteria: 'ok',
        });

        env.setTurnHandler(async (ctx) => {
          env.clock.advance(50);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done 50ms', timestamp: env.clock.now() });
        });

        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let blockClose = true;
        env.orch.store.updateWave = (id, patch) => {
          if (blockClose && patch.activeIntervalStartedAt === null) {
            throw Object.assign(new Error('SQLITE_BUSY on activeIntervalStartedAt=null'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };

        const done1 = await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'run 50ms' });
        expect(done1.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.waveTracker.getActiveBranchCount(wave.waveId)).toBe(0);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
        // DB still holds unclosed activeIntervalStartedAt because close write threw!
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();

        // Advance clock by 1050ms while completely idle (total wall elapsed = 1100ms > 1000ms maxDurationMs!)
        env.clock.advance(1050);
        expect(env.orch.waveTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);
        expect(env.orch.store.getTask(t2.taskId)?.status).toBe('ready');

        // Restore DB writes -> flushing/summary persists activeIntervalStartedAt=null & activeDurationMs=50 (zero idle time billed!)
        blockClose = false;
        env.orch.store.updateWave = origUpdateWave;
        const summary = env.orch.waveTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.activeDurationMs).toBe(50);
        const settled = { activeDurationMs: 50, activeIntervalStartedAt: null };
        expect(env.orch.store.getWave(wave.waveId)).toMatchObject(settled);
        // Nor does the time that the Daemon was away count.
        env.clock.advance(1050);
        expect((await env.restart()).orch.store.getWave(wave.waveId)).toMatchObject(settled);
      }
    });

    it('[R5-NEW-P1-1] releases host-session mutex idempotently by ownerToken so Turn A finally after reclaimExcessIdleWorkers never clobbers Turn B busy state or hasActiveTurn', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r6-owner-token', goal: 'session mutex ownerToken' });
      const tA = env.orch.store.createTask({
        taskId: 't-r6-turnA', waveId: wave.waveId, projectId: 'main', title: 'Turn A', assignee: 'w1', acceptanceCriteria: 'ok',
      });
      const tB = env.orch.store.createTask({
        taskId: 't-r6-turnB', waveId: wave.waveId, projectId: 'main', title: 'Turn B', assignee: 'w1', acceptanceCriteria: 'ok',
      });
      const tC = env.orch.store.createTask({
        taskId: 't-r6-turnC', waveId: wave.waveId, projectId: 'main', title: 'Turn C intruder', assignee: 'w1', acceptanceCriteria: 'ok', repoWrite: false,
      });

      let turnBStartedResolve!: () => void;
      const turnBStarted = new Promise<void>((r) => { turnBStartedResolve = r; });
      let releaseTurnB!: () => void;
      const turnBGate = new Promise<void>((r) => { releaseTurnB = r; });

      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'run-B') {
          turnBStartedResolve();
          await turnBGate;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
      });

      let turnBPromise: Promise<unknown> | null = null;
      const origReclaim = env.orch.scheduler.reclaimExcessIdleWorkers.bind(env.orch.scheduler);
      let hookedOnce = false;
      env.orch.scheduler.reclaimExcessIdleWorkers = async () => {
        if (!hookedOnce) {
          hookedOnce = true;
          // Turn A has called clearExecution() + safeReleaseLease() and is awaiting reclaimExcessIdleWorkers().
          // Start Turn B on the EXACT SAME hostSessionId BEFORE Turn A enters its `finally { clearExecution(); }`!
          turnBPromise = env.orch.dispatchTaskAttempt(tB.taskId, { prompt: 'run-B' });
          await turnBStarted;
        }
        return origReclaim();
      };

      try {
        // Turn A completes AND runs its entire `finally` block while Turn B is actively in-flight!
        const resA = await env.orch.dispatchTaskAttempt(tA.taskId, { prompt: 'run-A' });
        expect(resA.terminalEvent.type).toBe('turn.completed');
        expect(hookedOnce).toBe(true);
        expect(turnBPromise).toBeTruthy();

        // CRITICAL: Turn A's second clearExecution() MUST NOT have cleared Turn B's session mutex or hasActiveTurn!
        expect(env.orch.isAgentBusy('w1')).toBe(true);
        const residentB = env.orch.scheduler.listResidentSessions().find((s) => s.agentId === 'w1');
        expect(residentB?.hasActiveTurn).toBe(true);

        // Concurrent Turn C on the same session MUST be strictly rejected with SESSION_BUSY (429)!
        await expect(
          env.orch.dispatchTaskAttempt(tC.taskId, { prompt: 'run-C-intruder' }),
        ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });

        // Live steer onto Turn B MUST observe Turn B as owning the active session (accepted, NOT unknown)!
        const steerB = await env.orch.intervene('user:op', 'w1', 'steer-turn-B');
        expect(steerB.status).toBe('accepted');

        // Now let Turn B finish cleanly
        releaseTurnB();
        await turnBPromise;
        expect(env.orch.isAgentBusy('w1')).toBe(false);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).execution.active).toBe(0);
      } finally {
        env.orch.scheduler.reclaimExcessIdleWorkers = origReclaim;
        releaseTurnB();
      }

      // Also verify coordination turn overlap across reclaimExcessIdleWorkers on the same coordinator hostSessionId!
      let coordBStartedResolve!: () => void;
      const coordBStarted = new Promise<void>((r) => { coordBStartedResolve = r; });
      let releaseCoordB!: () => void;
      const coordBGate = new Promise<void>((r) => { releaseCoordB = r; });
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'coord-B') {
          coordBStartedResolve();
          await coordBGate;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
      });
      let coordBPromise: Promise<unknown> | null = null;
      let coordHooked = false;
      env.orch.scheduler.reclaimExcessIdleWorkers = async () => {
        if (!coordHooked) {
          coordHooked = true;
          coordBPromise = env.orch.dispatchCoordinationTurn('chief', { scope: 'root', prompt: 'coord-B' });
          await coordBStarted;
        }
        return origReclaim();
      };
      try {
        await env.orch.dispatchCoordinationTurn('chief', { scope: 'root', prompt: 'coord-A' });
        expect(coordHooked).toBe(true);
        expect(env.orch.isAgentBusy('chief')).toBe(true);
        await expect(
          env.orch.dispatchCoordinationTurn('chief', { scope: 'root', prompt: 'coord-C-intruder' }),
        ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });
        releaseCoordB();
        await coordBPromise;
        expect(env.orch.isAgentBusy('chief')).toBe(false);
      } finally {
        env.orch.scheduler.reclaimExcessIdleWorkers = origReclaim;
        releaseCoordB();
      }

      // Also cover the public `scheduler.onCapacityReleased` trigger: Turn B starts immediately when Turn A releases its slot (before Turn A's finally) and MUST complete as `turn.completed`!
      {
        const tCapA = env.orch.store.createTask({
          taskId: 't-r6-capA', waveId: wave.waveId, projectId: 'main', title: 'Cap Turn A', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        const tCapB = env.orch.store.createTask({
          taskId: 't-r6-capB', waveId: wave.waveId, projectId: 'main', title: 'Cap Turn B', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        const tCapC = env.orch.store.createTask({
          taskId: 't-r6-capC', waveId: wave.waveId, projectId: 'main', title: 'Cap Turn C', assignee: 'w1', acceptanceCriteria: 'ok', repoWrite: false,
        });
        let capBStartedResolve!: () => void;
        const capBStarted = new Promise<void>((r) => { capBStartedResolve = r; });
        let releaseCapB!: () => void;
        const capBGate = new Promise<void>((r) => { releaseCapB = r; });
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt === 'cap-run-B') {
            capBStartedResolve();
            await capBGate;
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
        });
        let capBPromise: Promise<{ readonly terminalEvent: { readonly type: string } }> | null = null;
        let triggeredCap = false;
        const unsubCap = env.orch.scheduler.onCapacityReleased(() => {
          // Ignore the earlier resident-reservation unpin emitted while Turn A is still busy; fire right on Turn A's post-turn capacity release!
          if (triggeredCap || env.orch.isAgentBusy('w1')) return;
          triggeredCap = true;
          capBPromise = env.orch.dispatchTaskAttempt(tCapB.taskId, { prompt: 'cap-run-B' });
        });
        try {
          const resCapA = await env.orch.dispatchTaskAttempt(tCapA.taskId, { prompt: 'cap-run-A' });
          expect(resCapA.terminalEvent.type).toBe('turn.completed');
          expect(triggeredCap).toBe(true);
          expect(capBPromise).toBeTruthy();
          await capBStarted;

          // Turn A has fully exited its `finally`; Turn B MUST still own the busy mutex & hasActiveTurn!
          expect(env.orch.isAgentBusy('w1')).toBe(true);
          expect(env.orch.scheduler.listResidentSessions().find((s) => s.agentId === 'w1')?.hasActiveTurn).toBe(true);
          await expect(
            env.orch.dispatchTaskAttempt(tCapC.taskId, { prompt: 'cap-run-C' }),
          ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });

          releaseCapB();
          const resCapB = await capBPromise!;
          expect(resCapB.terminalEvent.type).toBe('turn.completed');
          expect(env.orch.isAgentBusy('w1')).toBe(false);
        } finally {
          unsubCap();
          releaseCapB();
        }
      }
    });

    it('[R6-NEW-P1-1] refuses to confirm the stop of no task or of one without an uncertain execution, records nothing then, and settles what the failed rollback left behind', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r7-rec-val', goal: 'r7 reconcile validation' });
      const child = env.orch.store.createTask({
        taskId: 't-r7-rv-c', waveId: wave.waveId, projectId: 'main', title: 'C', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const cAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 't-rv-c' });
      env.orch.store.updateAttemptStatus(cAtt.attemptId, 'succeeded');
      const cArt = env.orch.store.createArtifact({ taskId: child.taskId, attemptId: cAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'RV_EV' });
      env.orch.store.markArtifactDelivered(cArt.artifactId);

      const task = env.orch.store.createTask({
        taskId: 't-r7-rv-p', waveId: wave.waveId, projectId: 'main', title: 'P', assignee: 'w1', acceptanceCriteria: 'ok',
        status: 'running', targetDir: env.projectDir,
      });
      env.orch.waitGroupEngine.join(task,'t-rv-orig',[env.orch.store.updateTask(child.taskId,{helper:{parent:task.taskId,action:'review'}})]);
      env.orch.waitGroupEngine.markOriginTurnEnded('t-rv-orig');
      env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
      const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === task.taskId)!;
      const msg = env.orch.sendChannelMessage({
        scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[R7_REC_VAL_MSG]',
      });

      // Trigger 3x SQLITE_BUSY -> needs_reconciliation(stopped_clean) with protected lock + metadata + claimed resume + leased inbox!
      const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
      env.orch.store.updateExecutionIntent = (id, patch) => {
        if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
        return origUpdateEi(id, patch);
      };
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, { prompt: () => { throw new Error('boom'); }, resumeIntentId: ri.intentId }),
      ).rejects.toThrow(/SQLITE_BUSY/);
      env.orch.store.updateExecutionIntent = origUpdateEi;
      const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;

      // A task that is not there, and one without an uncertain execution: refused, and nothing changes.
      await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'r7-confirm', 'no-such-task'))
        .rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
      await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'r7-confirm', child.taskId))
        .rejects.toMatchObject({ code: 'NOTHING_TO_CONFIRM', statusCode: 409 });
      expect(env.orch.store.getExecutionIntent(ei.intentId)).toMatchObject({ status: 'needs_reconciliation', stopEvidence: 'stopped_clean' });
      expect(env.orch.store.getTask(task.taskId)?.status).toBe('needs_reconciliation');
      expect(env.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');
      expect(metadata(env, ei.intentId)).toBeTruthy();
      expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
      expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('leased');

      // The SAME commandId confirms the real task, because nothing was recorded for the refused ones. The turn never reached
      // its engine, so the task keeps its revision and everything it was to see is handed over again.
      await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'r7-confirm', task.taskId))
        .resolves.toEqual({ taskId: task.taskId, status: 'ready' });
      expect(env.orch.lockManager.inspect(env.projectDir)).toBeNull();
      expect(metadata(env, ei.intentId)).toBeUndefined();
      expect(env.orch.store.getTask(task.taskId)?.revision).toBe(1);
      expect(env.orch.store.getResumeIntent(ri.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
      expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });
      // Asked again with that commandId, it answers the same and does nothing more.
      await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'r7-confirm', task.taskId))
        .resolves.toEqual({ taskId: task.taskId, status: 'ready' });
    });
});

describe('restart after a crash', () => {
  it('opens a workspace whose task was settled while its turn was still running', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    addWorker(org, 'named');
    org.store.createWave({ waveId: 'w', goal: 'g' });
    org.store.createTask({ taskId: 't', waveId: 'w', projectId: 'main', title: 't', assignee: 'named', acceptanceCriteria: 'ok' });
    await expect(org.dispatchTaskAttempt('t', { prompt: 'go', crashPoint: 'after_dispatch_before_result' })).rejects.toThrow();
    // A required helper failed in the meantime and closed the owner. The daemon died before the owner's turn ended.
    org.store.updateTask('t', { status: 'failed' });

    const { store, reconciliationManager } = await env.restart();
    expect(store.getTask('t')!.status).toBe('failed');
    const [intent] = store.listExecutionIntents({ taskId: 't' });
    expect(intent).toMatchObject({ status: 'needs_reconciliation', stopEvidence: 'unknown' });
    // Nobody knows whether the old turn still writes, so the directory stays protected until that is settled.
    expect(store.listDirectoryLocks()).toMatchObject([{ status: 'reconciliation_protected' }]);
    // Confirmed, it lets go of the directory and leaves the verdict as it was.
    await expect(reconciliationManager.confirmStopped('user:cli', 'done', 't')).resolves.toEqual({ taskId: 't', status: 'failed' });
    expect(store.listDirectoryLocks()).toEqual([]);
    expect(store.getExecutionIntent(intent!.intentId)).toMatchObject({ status: 'reconciled', stopEvidence: 'stopped_partial' });
  });
});
