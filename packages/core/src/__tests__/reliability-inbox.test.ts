import { describe, expect, it } from 'vitest';
import { SimulatedCrashError } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

type Env = ReturnType<typeof makeSimpleEnv>;
const recipients = (env: Env, messageId: string) =>
  env.orch.store.listInboxDeliveries().filter((d) => d.messageId === messageId).map((d) => d.recipientAgentId);

describe('inbox', () => {
    it('writes channel message and inbox in one SQLite transaction, rolls back pre-dispatch failures, keeps unknown what a lost turn may have read, and enforces generation & scope isolation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-inbox', goal: 'inbox durability' });
      const task = env.orch.store.createTask({
        taskId: 't-inbox-1', waveId: wave.waveId, projectId: 'main', title: 'Inbox task', assignee: 'w1',
        acceptanceCriteria: 'ok', targetDir: env.projectDir,
      });

      // 1) Atomic same-transaction write of channel message + queued inbox delivery for the addressed member only
      const { message: sent } = env.orch.sendChannelMessage({ fromActor: 'user:op', toAgentId: 'w1', scopeId: 'project:main',
        body: '[human_override] keep-tests', targetTaskId: task.taskId });
      expect(sent.metadata).toMatchObject({ targetTask: task.taskId });
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'w1')).toMatchObject({
        messageId: sent.messageId, recipientAgentId: 'w1', generation: 1, scope: 'project:main', status: 'queued', turnLease: null,
      });
      expect(env.orch.store.listChannelMessages('project:main').some((m) => m.messageId === sent.messageId)).toBe(true);
      expect(recipients(env, sent.messageId)).toEqual(['w1']);

      // 2) Pre-dispatch crash (`after_execution_intent_before_dispatch`) -> leased -> boot() rolls back to `queued`, and the
      // execution that never reached its engine settles by itself.
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-1', crashPoint: 'after_execution_intent_before_dispatch' }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'w1')?.status).toBe('leased');
      const r1 = await env.restart();
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });
      expect(r1.orch.store.listExecutionIntents({ taskId: task.taskId })).toMatchObject([{ status: 'reconciled', stopEvidence: 'stopped_clean' }]);
      expect(r1.orch.store.getTask(task.taskId)).toMatchObject({ status: 'ready', revision: 1 });
      expect(r1.orch.lockManager.inspect(env.projectDir)).toBeNull();

      // 3) Pre-dispatch openSession failure -> rolls back to `queued` immediately!
      const origOpen = env.mock.openSession.bind(env.mock);
      env.mock.openSession = async () => {
        throw new Error('session open failed before startTurn');
      };
      await expect(r1.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-open-fail' })).rejects.toThrow('session open failed');
      env.mock.openSession = origOpen;
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });

      // 4) Post-dispatch crash (`after_dispatch_before_result`) -> boot() marks `unknown` (NEVER lost, NEVER burnt)!
      r1.orch.store.updateTask(task.taskId, { status: 'ready' });
      await expect(
        r1.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-crash-mid', crashPoint: 'after_dispatch_before_result' }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      const r2 = await env.restart();
      const afterMidCrash = r2.orch.store.getInboxDelivery(sent.messageId, 'w1')!;
      expect(afterMidCrash.status).toBe('unknown');
      expect(afterMidCrash.turnLease).toBeTruthy();
      // The user confirms the stop: the engine may have read it, so it is not handed over a second time.
      await expect(r2.orch.reconciliationManager.confirmStopped('user:op', 'confirm-mid', task.taskId))
        .resolves.toEqual({ taskId: task.taskId, status: 'ready' });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'w1')?.status).toBe('unknown');

      // 5) executionOutcomeUnknown -> preserves `unknown` without confirming!
      env.setTurnHandler(async (ctx) => {
        ctx.emit({
          type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, code: 'STREAM_DROP', message: 'dropped',
          retriable: false, executionOutcomeUnknown: true, timestamp: env.clock.now(),
        });
      });
      await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-unknown' });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'w1')?.status).toBe('unknown');
      expect(r2.orch.lockManager.inspect(env.projectDir)?.status).toBe('reconciliation_protected');
      await r2.orch.reconciliationManager.confirmStopped('user:op', 'confirm-unk', task.taskId);
      expect(r2.orch.lockManager.inspect(env.projectDir)).toBeNull();
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'completed', timestamp: env.clock.now() });
      });
      await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-ok' });
      // It comes along once, as what the user said before, and is never confirmed as delivered.
      expect(seenPrompts.at(-1)?.match(/keep-tests/g)).toHaveLength(1);
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'w1')?.status).toBe('unknown');

      // 6) Generation isolation: bump w1 generation from 1 -> 2; gen=1 message MUST NOT be delivered to gen=2!
      const { message: staleMsg } = r2.orch.sendChannelMessage({ fromActor: 'user:op', toAgentId: 'w1', scopeId: 'project:main', body: 'gen-1-only' });
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'w1')?.generation).toBe(1);
      r2.orch.store.bumpPrincipalGeneration('w1');
      expect(r2.orch.store.getPrincipal('w1')?.generation).toBe(2);
      const task2 = r2.orch.store.createTask({
        taskId: 't-inbox-gen2', waveId: wave.waveId, projectId: 'main', title: 'Gen2 task', assignee: 'w1',
        acceptanceCriteria: 'ok', targetDir: env.projectDir,
      });
      await r2.orch.dispatchTaskAttempt(task2.taskId, { prompt: 'gen2-prompt' });
      expect(seenPrompts.at(-1)).not.toContain('gen-1-only');
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'w1')?.status).toBe('queued');

      // 7) Scope isolation: Chief reads the council in a council turn, and never a member's project channel.
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-council', recipientAgentId: 'chief', generation: 1, scope: 'council', body: '[council_only] sync-contract',
      });
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-project', recipientAgentId: 'chief', generation: 1, scope: 'project:main', body: '[project_leak] forbidden',
      });
      const w2Task = r2.orch.store.createTask({
        taskId: 't-w2-scope', waveId: wave.waveId, projectId: 'main', title: 'W2 task', assignee: 'w2', acceptanceCriteria: 'ok',
      });
      await r2.orch.dispatchTaskAttempt(w2Task.taskId, { prompt: 'w2-project-work' });
      expect(seenPrompts.at(-1)).not.toContain('keep-tests');
      expect(seenPrompts.at(-1)).not.toContain('sync-contract');
      expect(seenPrompts.at(-1)).not.toContain('forbidden');
      await r2.orch.dispatchCoordinationTurn('chief', { waveId: wave.waveId, scope: 'council', prompt: '[COORD:EXTERNAL_DEP] check' });
      const councilPrompt = seenPrompts.at(-1)!;
      expect(councilPrompt).toContain('sync-contract');
      expect(councilPrompt).not.toContain('forbidden');
      expect(r2.orch.store.getInboxDelivery('msg-council', 'chief')?.status).toBe('confirmed');
      expect(r2.orch.store.getInboxDelivery('msg-project', 'chief')?.status).toBe('queued');
    });

    it('gives a turn of Chief the messages of its scope only, whatever its prompt says', async () => {
      const env = makeSimpleEnv(), prompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        prompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
      });
      const [root, council] = ['root', 'council'].map((scopeId) => env.orch.sendChannelMessage({
        scopeId, fromActor: 'user:op', toAgentId: 'chief', body: '[FOR ' + scopeId + ']' }).message.messageId);
      await env.orch.dispatchCoordinationTurn('chief', { prompt: 'a note on scope=council', scope: 'root' });
      expect(prompts[0]).toContain('[FOR root]');
      expect(prompts[0]).not.toContain('[FOR council]');
      expect([root, council].map((id) => env.orch.store.getInboxDelivery(id!, 'chief')?.status)).toEqual(['confirmed', 'queued']);
    });

    it('handles live steerTurn reliably without race-burning rejected steers or losing unknown outcomes', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-steer', goal: 'live steer' });
      const task = env.orch.store.createTask({
        taskId: 't-steer', waveId: wave.waveId, projectId: 'main', title: 'Steer target', assignee: 'w1',
        acceptanceCriteria: 'ok', targetDir: env.projectDir,
      });
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((r) => { releaseTurn = r; });
      let turnStarted!: () => void;
      const startedGate = new Promise<void>((r) => { turnStarted = r; });
      env.setTurnHandler(async (ctx) => {
        turnStarted();
        await turnGate;
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'finished', timestamp: env.clock.now() });
      });
      // Mock steerTurn rejecting AFTER the turn already completes!
      let rejectSteer!: () => void;
      const steerGate = new Promise<void>((r) => { rejectSteer = r; });
      env.mock.steerTurn = async () => {
        await steerGate;
        return 'rejected';
      };
      const turnPromise = env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'running' });
      await startedGate;
      const steerPromise = env.orch.intervene('user:op', 'w1', 'late-steer-rejected');
      // Complete the running turn BEFORE steerTurn resolves `'rejected'`!
      releaseTurn();
      await turnPromise;
      rejectSteer();
      const steerRes = await steerPromise;
      expect(steerRes.status).toBe('next_turn');
      // Because two-step `steer-pending:` lease isolated it from turn completion, it MUST NOT be falsely confirmed!
      expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });
    });

    it('[R1-P2-1] keeps stale-generation inbox deliveries unknown through a confirmed stop and through boot() recovery, never handing them to the new generation', async () => {
      // (1) Regular turn executionOutcomeUnknown -> bumpPrincipalGeneration(1->2) -> the stop is confirmed -> delivery MUST stay `unknown/1`!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-rc', goal: 'confirm gen guard' });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-rc', waveId: wave.waveId, projectId: 'main', title: 'Unknown outcome', assignee: 'w1', acceptanceCriteria: 'ok',
          targetDir: env.projectDir,
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[GEN_BUMP_CONFIRM_MSG]',
        });
        env.setTurnHandler(async (ctx) => {
          ctx.emit({
            type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, code: 'TRANSPORT_LOST', message: 'unknown outcome',
            retriable: false, executionOutcomeUnknown: true, timestamp: 1,
          });
        });
        const unknownTurn = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run unknown' });
        expect(unknownTurn.executionIntent.status).toBe('needs_reconciliation');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'w1')).toMatchObject({ status: 'unknown', generation: 1 });
        expect(env.orch.store.bumpPrincipalGeneration('w1')).toBe(2);
        await expect(env.orch.reconciliationManager.confirmStopped('user:op', 'r4-p21-confirm', task.taskId))
          .resolves.toEqual({ taskId: task.taskId, status: 'ready' });
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'w1')).toMatchObject({ status: 'unknown', generation: 1 });
        let seenGen2Prompt = '';
        env.setTurnHandler(async (ctx) => {
          seenGen2Prompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'gen2 ok', timestamp: 2 });
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r4-p21-rc-2', waveId: wave.waveId, projectId: 'main', title: 'Gen2 turn', assignee: 'w1', acceptanceCriteria: 'ok',
        });
        await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'gen2 run' });
        expect(seenGen2Prompt).not.toContain('[GEN_BUMP_CONFIRM_MSG]');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'w1')).toMatchObject({ status: 'unknown', generation: 1 });
      }

      // (2) Startup boot() recovery of pending_dispatch after generation bump (1 -> 2) MUST also retain `unknown/1` (never `queued/1`)!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-boot', goal: 'boot gen guard' });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-boot', waveId: wave.waveId, projectId: 'main', title: 'Boot crash', assignee: 'w1', acceptanceCriteria: 'ok',
          targetDir: env.projectDir,
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[GEN_BUMP_BOOT_MSG]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'crash pre-dispatch', crashPoint: 'after_execution_intent_before_dispatch' }),
        ).rejects.toBeInstanceOf(SimulatedCrashError);
        expect(env.orch.store.bumpPrincipalGeneration('w1')).toBe(2);
        const r1 = await env.restart();
        const afterBoot = r1.orch.store.getInboxDelivery(sent.message.messageId, 'w1')!;
        expect(afterBoot.status).toBe('unknown');
        expect(afterBoot.generation).toBe(1);
        expect(afterBoot.outcomeNote).toMatch(/generation changed/i);
        // The execution that never reached its engine settled by itself and freed the directory.
        expect(r1.orch.store.listExecutionIntents({ taskId: task.taskId })).toMatchObject([{ status: 'reconciled' }]);
        expect(r1.orch.lockManager.inspect(env.projectDir)).toBeNull();
        let seenBootPrompt = '';
        env.setTurnHandler(async (ctx) => {
          seenBootPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'boot gen2 ok', timestamp: 3 });
        });
        await r1.orch.dispatchTaskAttempt(task.taskId, { prompt: 'boot gen2 run' });
        expect(seenBootPrompt).not.toContain('[GEN_BUMP_BOOT_MSG]');
        expect(r1.orch.store.getInboxDelivery(sent.message.messageId, 'w1')).toMatchObject({ status: 'unknown', generation: 1 });
      }
    });

    it('[R1-P2-1-EXT] never hands queued deliveries of an earlier generation to the new one', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r5-p21-ext', goal: 'stale queued' });
      const m1 = env.orch.sendChannelMessage({
        scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[R5_STALE_QUEUED_ONE]',
      });
      const m2 = env.orch.sendChannelMessage({
        scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[R5_STALE_QUEUED_TWO]',
      });
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'w1')).toMatchObject({ status: 'queued', generation: 1 });
      expect(env.orch.store.bumpPrincipalGeneration('w1')).toBe(2);
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });
      const t1 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-auto', waveId: wave.waveId, projectId: 'main', title: 'No auto cross-gen', assignee: 'w1', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'gen2-turn-1' });
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_ONE]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_TWO]');
      for (const m of [m1, m2]) expect(env.orch.store.getInboxDelivery(m.message.messageId, 'w1')).toMatchObject({ status: 'queued', generation: 1 });
      // A message to the new generation is delivered as usual.
      const m3 = env.orch.sendChannelMessage({
        scopeId: 'project:main', fromActor: 'agent:chief', toAgentId: 'w1', body: '[R5_ACTIVE_GEN2_QUEUED]',
      });
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'w1')).toMatchObject({ status: 'queued', generation: 2 });
      const t2 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-next', waveId: wave.waveId, projectId: 'main', title: 'Gen2 next', assignee: 'w1', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'gen2-turn-2' });
      expect(seenPrompts.at(-1)).toContain('[R5_ACTIVE_GEN2_QUEUED]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_ONE]');
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'w1')?.status).toBe('confirmed');
    });
});
