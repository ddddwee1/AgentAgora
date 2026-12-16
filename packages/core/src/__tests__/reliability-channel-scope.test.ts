import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PolicyForbiddenError } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

describe('channel scope', () => {
    it('[P1-6] passes explicit trusted scopes from WaveDriver for project review, EXTERNAL_DEP, and EXTERNAL_OFFER without guessing from literal "scope=council"', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p16', goal: 'explicit coord scope', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-p16',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Task mentioning scope=council',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'verify literal scope=council in criteria does not consume council inbox',
        targetDir: join(env.dir, 'p1'),
      });

      // Seed both project and council inbox messages for p1/pm and p2/pm!
      const p1Council = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p1/pm', body: '[P1_COUNCIL_SECRET]',
      }).message.messageId;
      const p1Proj = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/w1', toAgentId: 'p1/pm', body: '[P1_PROJECT_NOTE]',
      }).message.messageId;
      const p2Council = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_NOTE]',
      }).message.messageId;
      const p2Proj = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_PRIVATE]',
      }).message.messageId;

      const promptsByAgent: Array<{ agent: string; prompt: string }> = [];
      let extReqId = '';

      env.setTurnHandler(async (ctx) => {
        const agent = ctx.hostSessionId.split(':').slice(1).join(':');
        promptsByAgent.push({ agent, prompt: ctx.prompt });
        if (agent === 'p1/w1' && ctx.prompt.includes('[TASK:t-p16')) {
          const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
          env.orch.submitArtifact(env.w1, 'sub-p16', {
            taskId: task.taskId,
            attemptId: attId,
            kind: 'report',
            versionRef: 'v1',
            evidence: 'report containing literal scope=council text',
            checksPassed: true,
          });
        } else if (agent === 'p1/pm' && ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
          const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
          env.orch.reviewArtifact(env.p1Pm, 'rev-p16', { artifactId: artId, verdict: 'accepted' });
        } else if (agent === 'p2/pm' && ctx.prompt.startsWith('[COORD:EXTERNAL_DEP_INBOUND]')) {
          env.orch.store.publishContract({
            contractId: 'api-p16',
            publisherProjectId: 'p2',
            publishedByAgentId: 'p2/pm',
            schemaPayload: '{"v":1}',
          });
          env.orch.waitGroupEngine.offerExternalDependency(env.p2Pm, 'offer-p16', {
            externalRequestId: extReqId,
            contractId: 'api-p16',
            offeredRevision: 1,
          });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
      });

      // Step 1: Run wave -> p1/w1 submits artifact with 'scope=council' -> WaveDriver wakes p1/pm with explicit project:p1 scope!
      await env.orch.runWave(wave.waveId);
      const reviewTurn = promptsByAgent.find((p) => p.agent === 'p1/pm' && p.prompt.startsWith('[COORD:REVIEW_ARTIFACT]'))!;
      expect(reviewTurn).toBeTruthy();
      expect(reviewTurn.prompt).toContain('[P1_PROJECT_NOTE]');
      expect(reviewTurn.prompt).not.toContain('[P1_COUNCIL_SECRET]');
      expect(env.orch.store.getInboxDelivery(p1Proj, 'p1/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('queued');

      // Direct PM coordination turn with literal 'scope=council' in prompt (no explicit scope) MUST also NOT consume council!
      await env.orch.dispatchCoordinationTurn('p1/pm', { prompt: 'normal note mentioning scope=council literally' });
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('queued');

      // Step 2: Create a real external dependency (p1/pm -> p2/pm) and drive WaveDriver -> EXTERNAL_DEP_INBOUND + EXTERNAL_OFFER!
      const wave2 = env.orch.store.createWave({ waveId: 'wv-p16-ext', goal: 'ext coord scopes', budget: env.orch.config.runtime.waveBudget });
      const blockerTask = env.orch.store.createTask({
        taskId: 't-p16-wait', waveId: wave2.waveId, projectId: 'p1', title: 'Waiter', assignee: 'p1/w1', acceptor: 'p1/pm',
        acceptanceCriteria: 'ok', targetDir: join(env.dir, 'p1'),
      });
      env.orch.store.updateTask(blockerTask.taskId, { status: 'waiting_dependency' });
      const wg = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'wg-p16', {
        taskId: blockerTask.taskId,
        originTurnId: 'turn-origin-p16',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', contractId: 'api-p16', summary: 'need api' }],
      });
      const ext = env.orch.waitGroupEngine.createExternalDependencyRequest(env.p1Pm, 'ext-p16', {
        internalRequestId: wg.dependencies[0]!.requestId,
        toProjectId: 'p2',
        toPmId: 'p2/pm',
        contractId: 'api-p16',
        summary: 'need api',
      });
      extReqId = ext.externalDependency.externalRequestId;

      await env.orch.runWave(wave2.waveId, { maxTicks: 6 });

      // EXTERNAL_DEP_INBOUND for p2/pm MUST consume ONLY council (NOT project:p2)!
      const extInboundTurn = promptsByAgent.find((p) => p.agent === 'p2/pm' && p.prompt.startsWith('[COORD:EXTERNAL_DEP_INBOUND]'))!;
      expect(extInboundTurn).toBeTruthy();
      expect(extInboundTurn.prompt).toContain('[P2_COUNCIL_NOTE]');
      expect(extInboundTurn.prompt).not.toContain('[P2_PROJECT_PRIVATE]');
      expect(env.orch.store.getInboxDelivery(p2Council, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(p2Proj, 'p2/pm')?.status).toBe('queued');

      // EXTERNAL_OFFER for p1/pm MUST consume council!
      const extOfferTurn = promptsByAgent.find((p) => p.agent === 'p1/pm' && p.prompt.startsWith('[COORD:EXTERNAL_OFFER]'))!;
      expect(extOfferTurn).toBeTruthy();
      expect(extOfferTurn.prompt).toContain('[P1_COUNCIL_SECRET]');
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('confirmed');
    });

    it('[R1-P1-5] isolates pm-dm:<pair> deliveries from project/council turns and delivers them via production WaveDriver pm-dm scope', async () => {
      const env = makeSimpleEnv();
      // Send a legal `pm-dm:p1__p2` directed message + `project:p2` + `council` messages to `p2/pm`!
      const dmSent = env.orch.sendChannelMessage({
        caller: env.p1Pm,
        scopeId: 'pm-dm:p1__p2',
        fromActor: 'agent:p1/pm',
        toAgentId: 'p2/pm',
        body: '[PM_DM_P1_P2_ONLY]',
      });
      expect(dmSent.delivery).toMatchObject({ status: 'queued', scope: 'pm-dm:p1__p2', recipientAgentId: 'p2/pm' });

      const projMsg = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_ONLY]',
      });
      const councilMsg = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_ONLY]',
      });

      const prompts: Array<{ agent: string; prompt: string }> = [];
      env.setTurnHandler(async (ctx) => {
        const agent = ctx.hostSessionId.split(':').slice(1).join(':');
        prompts.push({ agent, prompt: ctx.prompt });
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
      });

      // 1) project:p2 turn MUST NOT consume pm-dm or council
      await env.orch.dispatchCoordinationTurn('p2/pm', { scope: 'project:p2', prompt: 'proj turn' });
      expect(prompts.at(-1)?.prompt).toContain('[P2_PROJECT_ONLY]');
      expect(prompts.at(-1)?.prompt).not.toContain('[PM_DM_P1_P2_ONLY]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // 2) council turn MUST NOT consume pm-dm
      await env.orch.dispatchCoordinationTurn('p2/pm', { scope: 'council', prompt: 'council turn' });
      expect(prompts.at(-1)?.prompt).toContain('[P2_COUNCIL_ONLY]');
      expect(prompts.at(-1)?.prompt).not.toContain('[PM_DM_P1_P2_ONLY]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // 3) Re-seed fresh project:p2 & council messages, then run production WaveDriver -> dispatches isolated pm-dm:p1__p2 turn!
      const projMsg2 = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_FRESH]',
      });
      const councilMsg2 = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_FRESH]',
      });
      const wave = env.orch.store.createWave({ waveId: 'wv-p15-dm', goal: 'pm-dm scheduling', budget: env.orch.config.runtime.waveBudget });
      const waiter = env.orch.store.createTask({
        taskId: 't-p15-wait', waveId: wave.waveId, projectId: 'p1', title: 'Wait', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      env.orch.store.updateTask(waiter.taskId, { status: 'waiting_dependency' });

      await env.orch.runWave(wave.waveId, { maxTicks: 3 });

      const dmTurn = prompts.find((p) => p.agent === 'p2/pm' && p.prompt.startsWith('[COORD:PM_DM]'));
      expect(dmTurn).toBeTruthy();
      expect(dmTurn!.prompt).toContain('scope=pm-dm:p1__p2');
      expect(dmTurn!.prompt).toContain('[PM_DM_P1_P2_ONLY]');
      expect(dmTurn!.prompt).not.toContain('[P2_PROJECT_FRESH]');
      expect(dmTurn!.prompt).not.toContain('[P2_COUNCIL_FRESH]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(projMsg2.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(councilMsg2.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(projMsg.message.messageId).toBeTruthy();
      expect(councilMsg.message.messageId).toBeTruthy();
    });

    it('[R1-P1-5] isolates pm-dm Wave ownership/budget, isolates same-Wave cross-scope nativeSessionIds, and rejects self/unknown-peer pm-dm at send time', async () => {
      const env = makeSimpleEnv();
      // Add a 3rd project `p3` (acting as unrelated project `r` and second pm-dm peer)
      const p3Dir = join(env.dir, 'p3');
      mkdirSync(p3Dir, { recursive: true });
      const p3Pm = env.orch.topologyManager.createProject(env.chief, 'init-p3', {
        projectId: 'p3', name: 'P3', rootDir: p3Dir,
      }).pmPrincipal;
      const p3W1 = env.orch.topologyManager.createWorker(p3Pm, 'init-p3-w1', { agentId: 'p3/w1' }).worker;
      expect(p3W1.agentId).toBe('p3/w1');

      // (3) Reject illegal pm-dm:p1__p1 (self), pm-dm:p1__ghost (nonexistent peer), and self-directed pm-dm:p1__p2 at send time!
      const beforeMsgCount = env.orch.store.listInboxDeliveries().length;
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'self-dm',
        }),
      ).toThrow();
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__ghost', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'ghost-peer',
        }),
      ).toThrow();
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'self-target',
        }),
      ).toThrow();
      expect(env.orch.store.listInboxDeliveries()).toHaveLength(beforeMsgCount);

      // (1) p1->p2 has a queued pm-dm; run a Wave containing ONLY project p3 (waiting_dependency, maxTotalTurns=1) ->
      // MUST NOT consume p1->p2 pm-dm and MUST NOT spend p3 Wave's budget!
      const dm12 = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[P1_P2_DM_ISOLATED]',
      });
      expect(dm12.delivery?.status).toBe('queued');

      const waveR = env.orch.store.createWave({
        waveId: 'wv-r4-only-p3',
        goal: 'p3 isolated budget',
        budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
      });
      const taskR = env.orch.store.createTask({
        taskId: 't-r4-p3-wait', waveId: waveR.waveId, projectId: 'p3', title: 'P3 wait', assignee: 'p3/w1', acceptor: 'p3/pm', acceptanceCriteria: 'ok',
      });
      env.orch.store.updateTask(taskR.taskId, { status: 'waiting_dependency' });

      const summaryR = await env.orch.runWave(waveR.waveId, { maxTicks: 3 });
      expect(summaryR.totalTurnsUsed).toBe(0);
      expect(summaryR.status).not.toBe('failed');
      expect(env.orch.store.getInboxDelivery(dm12.message.messageId, 'p2/pm')?.status).toBe('queued');

      // (2) Same Wave: execute project:p1, pm-dm:p1__p2, pm-dm:p1__p3, and council coordination turns for p1/pm ->
      // ALL FOUR MUST obtain mutually distinct nativeSessionIds (zero cross-scope session sharing)!
      const waveIso = env.orch.store.createWave({
        waveId: 'wv-r4-scope-iso', goal: 'cross-scope session isolation', budget: env.orch.config.runtime.waveBudget,
      });
      const openedSessionIds: string[] = [];
      const origOpen = env.mock.openSession.bind(env.mock);
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        openedSessionIds.push(res.nativeSessionId);
        return res;
      };
      try {
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'project:p1', prompt: 'proj p1' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'pm-dm:p1__p2', prompt: 'dm 1-2' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'pm-dm:p1__p3', prompt: 'dm 1-3' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'council', prompt: 'council' });
      } finally {
        env.mock.openSession = origOpen;
      }
      expect(openedSessionIds).toHaveLength(4);
      expect(new Set(openedSessionIds).size).toBe(4);
    });

    it('[R1-P1-5] enforces originWaveId isolation in BOTH initial and post-openSession atomic inbox leases for same pm-dm channel', async () => {
      const env = makeSimpleEnv();
      const wa = env.orch.store.createWave({ waveId: 'wv-r5-dm-a', goal: 'Wave A', budget: env.orch.config.runtime.waveBudget });
      const wb = env.orch.store.createWave({ waveId: 'wv-r5-dm-b', goal: 'Wave B', budget: env.orch.config.runtime.waveBudget });

      const waitA = env.orch.store.createTask({
        taskId: 't-r5-dm-wa', waveId: wa.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });
      const waitB = env.orch.store.createTask({
        taskId: 't-r5-dm-wb', waveId: wb.waveId, projectId: 'p1', title: 'Wait B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });
      expect(waitA.taskId).toBeTruthy();
      expect(waitB.taskId).toBeTruthy();

      // Send msgA from p1/pm during active wa turn, and msgB during active wb turn!
      let msgAId = '';
      let msgBId = '';
      let msgCId = '';
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'sender-in-wa') {
          msgAId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[PM_DM_FROM_WA_ONLY]',
          }).message.messageId;
        } else if (ctx.prompt === 'sender-in-wb') {
          msgBId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[PM_DM_FROM_WB_PREQUEUED]',
          }).message.messageId;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: wa.waveId, scope: 'project:p1', prompt: 'sender-in-wa' });
      await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: wb.waveId, scope: 'project:p1', prompt: 'sender-in-wb' });
      expect(env.orch.store.getChannelMessage(msgAId)?.metadata?.originWaveId).toBe(wa.waveId);
      expect(env.orch.store.getChannelMessage(msgBId)?.metadata?.originWaveId).toBe(wb.waveId);

      // Hook openSession for p2/pm during wa: inject a NEW wb message (msgC) while wa's openSession is suspended (tests 2nd atomic lease!)
      const origOpen = env.mock.openSession.bind(env.mock);
      let injectedMidOpen = false;
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        if (!injectedMidOpen && input.principal.agentId === 'p2/pm') {
          injectedMidOpen = true;
          msgCId = env.orch.sendChannelMessage({
            caller: env.p1Pm,
            scopeId: 'pm-dm:p1__p2',
            fromActor: 'agent:p1/pm',
            toAgentId: 'p2/pm',
            body: '[PM_DM_FROM_WB_MID_OPENSESSION]',
            metadata: { originWaveId: wb.waveId },
          }).message.messageId;
        }
        return res;
      };

      const p2Prompts: Array<{ wave: string; prompt: string }> = [];
      let currentWaveLabel = 'wa';
      env.setTurnHandler(async (ctx) => {
        if (ctx.hostSessionId.endsWith(':p2/pm')) {
          p2Prompts.push({ wave: currentWaveLabel, prompt: ctx.prompt });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      try {
        // Run ONLY wa -> MUST lease & confirm ONLY msgA, leaving msgB and msgC untouched as queued!
        currentWaveLabel = 'wa';
        await env.orch.runWave(wa.waveId, { maxTicks: 3 });
      } finally {
        env.mock.openSession = origOpen;
      }

      expect(injectedMidOpen).toBe(true);
      const waPrompts = p2Prompts.filter((p) => p.wave === 'wa');
      expect(waPrompts).toHaveLength(1);
      expect(waPrompts[0]!.prompt).toContain('[PM_DM_FROM_WA_ONLY]');
      expect(waPrompts[0]!.prompt).not.toContain('[PM_DM_FROM_WB_PREQUEUED]');
      expect(waPrompts[0]!.prompt).not.toContain('[PM_DM_FROM_WB_MID_OPENSESSION]');
      expect(env.orch.store.getInboxDelivery(msgAId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgBId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(msgCId, 'p2/pm')?.status).toBe('queued');

      // Now run wb -> delivers & confirms BOTH msgB and msgC!
      currentWaveLabel = 'wb';
      await env.orch.runWave(wb.waveId, { maxTicks: 3 });
      const wbPrompts = p2Prompts.filter((p) => p.wave === 'wb');
      expect(wbPrompts).toHaveLength(1);
      expect(wbPrompts[0]!.prompt).toContain('[PM_DM_FROM_WB_PREQUEUED]');
      expect(wbPrompts[0]!.prompt).toContain('[PM_DM_FROM_WB_MID_OPENSESSION]');
      expect(env.orch.store.getInboxDelivery(msgBId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgCId, 'p2/pm')?.status).toBe('confirmed');
    });

    it('[R5-NEW-P2-1] refuses to lease originWaveId-bound pm-dm messages during waveId-less direct dispatch (both initial and post-openSession leases) while still delivering non-wave direct pm-dm', async () => {
      const env = makeSimpleEnv();
      const waveA = env.orch.store.createWave({ waveId: 'wv-r6-dm-a', goal: 'Wave A', budget: env.orch.config.runtime.waveBudget });
      env.orch.store.createTask({
        taskId: 't-r6-dm-wa', waveId: waveA.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });

      // (1) Pre-queued wave-bound pm-dm (originWaveId = waveA) + direct non-wave pm-dm (no originWaveId)
      const msgWaveA = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
        body: '[R6_WAVE_A_ONLY_DM]', metadata: { originWaveId: waveA.waveId },
      });
      const msgDirect = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
        body: '[R6_DIRECT_NO_WAVE_DM]',
      });

      // (2) Inject a SECOND wave-bound pm-dm mid-openSession to test the post-openSession atomic lease too!
      let msgWaveAMidOpenId = '';
      const origOpen = env.mock.openSession.bind(env.mock);
      let injectedMidOpen = false;
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        if (!injectedMidOpen && input.principal.agentId === 'p2/pm') {
          injectedMidOpen = true;
          msgWaveAMidOpenId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
            body: '[R6_WAVE_A_MID_OPEN_DM]', metadata: { originWaveId: waveA.waveId },
          }).message.messageId;
        }
        return res;
      };

      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      try {
        // Direct coordination turn WITHOUT waveId -> MUST consume ONLY msgDirect, NEVER msgWaveA or msgWaveAMidOpen!
        await env.orch.dispatchCoordinationTurn('p2/pm', {
          scope: 'pm-dm:p1__p2',
          prompt: 'direct-waveless-pm-dm',
        });
      } finally {
        env.mock.openSession = origOpen;
      }

      expect(injectedMidOpen).toBe(true);
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain('[R6_DIRECT_NO_WAVE_DM]');
      expect(seenPrompts[0]).not.toContain('[R6_WAVE_A_ONLY_DM]');
      expect(seenPrompts[0]).not.toContain('[R6_WAVE_A_MID_OPEN_DM]');
      expect(env.orch.store.getInboxDelivery(msgDirect.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgWaveA.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(msgWaveAMidOpenId, 'p2/pm')?.status).toBe('queued');

      // Direct store.leaseInboxDeliveries without waveId ALSO returns empty for originWaveId-bound pm-dm!
      const directStoreLease = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p1__p2'], turnLease: 'direct-lease-1', leaseAttemptId: 'coord:direct-1',
      });
      expect(directStoreLease).toEqual([]);

      // Unconditional canonical pm-dm format & non-self validation: malformed (`pm-dm:p2__p1`, `pm-dm:onlyone`) and self (`pm-dm:p1__p1`) scopes MUST be rejected with OR without waveId/originWaveId!
      const malformedMsg = env.orch.store.appendChannelMessage({
        scopeId: 'pm-dm:p2__p1', fromActor: 'agent:p1/pm', toActor: 'agent:p2/pm', body: '[MALFORMED_PM_DM]',
      });
      env.orch.store.enqueueInboxDelivery({
        messageId: malformedMsg.messageId, recipientAgentId: 'p2/pm', generation: 1, scope: 'pm-dm:p2__p1', body: '[MALFORMED_PM_DM]',
      });
      const selfDmMsg = env.orch.store.appendChannelMessage({
        scopeId: 'pm-dm:p1__p1', fromActor: 'agent:p1/pm', toActor: 'agent:p1/pm', body: '[SELF_PM_DM]', metadata: { originWaveId: waveA.waveId },
      });
      env.orch.store.enqueueInboxDelivery({
        messageId: selfDmMsg.messageId, recipientAgentId: 'p1/pm', generation: 1, scope: 'pm-dm:p1__p1', body: '[SELF_PM_DM]',
      });
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p2__p1'], turnLease: 'mal-direct', leaseAttemptId: 'coord:mal-1',
        }),
      ).toEqual([]);
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p1/pm', generation: 1, scopes: ['pm-dm:p1__p1'], turnLease: 'self-wave', leaseAttemptId: 'coord:self-1', waveId: waveA.waveId,
        }),
      ).toEqual([]);
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p1/pm', generation: 1, scopes: ['pm-dm:p1__p1'], turnLease: 'self-direct', leaseAttemptId: 'coord:self-2',
        }),
      ).toEqual([]);

      // Now run waveA -> delivers & confirms BOTH waveA-bound pm-dm messages!
      await env.orch.runWave(waveA.waveId, { maxTicks: 3 });
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]).toContain('[R6_WAVE_A_ONLY_DM]');
      expect(seenPrompts[1]).toContain('[R6_WAVE_A_MID_OPEN_DM]');
      expect(env.orch.store.getInboxDelivery(msgWaveA.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgWaveAMidOpenId, 'p2/pm')?.status).toBe('confirmed');
    });

    it('[R6-NEW-P1-3] validates agent:* sender identity & binds originWaveId in direct sendChannelMessage calls even when caller is omitted', async () => {
      const env = makeSimpleEnv();
      const waveA = env.orch.store.createWave({ waveId: 'wv-r7-send-a', goal: 'Wave A send', budget: env.orch.config.runtime.waveBudget });
      env.orch.store.createTask({
        taskId: 't-r7-send-wa', waveId: waveA.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });

      // (1) Omitting `caller` with `fromActor: 'agent:p1/pm'` sending pm-dm to SELF (`toAgentId: 'p1/pm'`) -> REJECTED with PolicyForbiddenError & zero queued delivery!
      expect(() =>
        env.orch.sendChannelMessage({
          scopeId: 'pm-dm:p1__p2',
          fromActor: 'agent:p1/pm',
          toAgentId: 'p1/pm',
          body: '[FORBIDDEN_SELF_PM_DM_NO_CALLER]',
        }),
      ).toThrow(PolicyForbiddenError);
      expect(env.orch.store.listInboxDeliveries({ recipientAgentId: 'p1/pm', scope: 'pm-dm:p1__p2' })).toHaveLength(0);
      expect(env.orch.store.listChannelMessages('pm-dm:p1__p2')).toHaveLength(0);

      // Unknown agent sender & caller impersonation are also strictly rejected!
      expect(() =>
        env.orch.sendChannelMessage({
          scopeId: 'council',
          fromActor: 'agent:ghost/pm',
          toAgentId: 'p2/pm',
          body: 'ghost',
        }),
      ).toThrow(PolicyForbiddenError);
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm,
          scopeId: 'pm-dm:p1__p2',
          fromActor: 'agent:p2/pm',
          toAgentId: 'p2/pm',
          body: 'spoofed',
        }),
      ).toThrow(PolicyForbiddenError);

      // (2) Inside active Wave `wa`, direct `sendChannelMessage` omitting `caller` & omitting `metadata.originWaveId` MUST bind `originWaveId = waveA.waveId`!
      let sentMsgId = '';
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        if (ctx.prompt === 'p1-pm-in-wa') {
          const res = env.orch.sendChannelMessage({
            scopeId: 'pm-dm:p1__p2',
            fromActor: 'agent:p1/pm',
            toAgentId: 'p2/pm',
            body: '[R7_AUTO_BOUND_ORIGIN_WAVE_DM]',
          });
          sentMsgId = res.message.messageId;
          expect(res.message.metadata.originWaveId).toBe(waveA.waveId);
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      await env.orch.dispatchCoordinationTurn('p1/pm', {
        waveId: waveA.waveId,
        scope: 'project:p1',
        prompt: 'p1-pm-in-wa',
      });
      expect(sentMsgId).toBeTruthy();
      expect(env.orch.store.getChannelMessage(sentMsgId)?.metadata.originWaveId).toBe(waveA.waveId);

      // WaveId-less direct coordination turn MUST NOT lease or confirm the waveA-bound pm-dm!
      await env.orch.dispatchCoordinationTurn('p2/pm', {
        scope: 'pm-dm:p1__p2',
        prompt: 'p2-waveless-must-not-lease',
      });
      expect(seenPrompts[1]).not.toContain('[R7_AUTO_BOUND_ORIGIN_WAVE_DM]');
      expect(env.orch.store.getInboxDelivery(sentMsgId, 'p2/pm')?.status).toBe('queued');

      // Specifying waveId=waveA consumes & confirms it!
      await env.orch.dispatchCoordinationTurn('p2/pm', {
        waveId: waveA.waveId,
        scope: 'pm-dm:p1__p2',
        prompt: 'p2-in-wa-consumes',
      });
      expect(seenPrompts[2]).toContain('[R7_AUTO_BOUND_ORIGIN_WAVE_DM]');
      expect(env.orch.store.getInboxDelivery(sentMsgId, 'p2/pm')?.status).toBe('confirmed');

      // (3) Legitimate non-agent `user:op` and `agent:chief` direct calls without `caller` still work!
      const userMsg = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'user:op', toAgentId: 'p1/pm', body: '[USER_OK]',
      });
      expect(userMsg.delivery?.status).toBe('queued');
      const chiefMsg = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p1/pm', body: '[CHIEF_OK]',
      });
      expect(chiefMsg.delivery?.status).toBe('queued');
    });

    it('[R5-NEW-P2-1] filters waveProjectIds on originWaveId-less pm-dm deliveries in leaseInboxDeliveries even when waveId is omitted', () => {
      const env = makeSimpleEnv();
      const sent = env.orch.sendChannelMessage({
        caller: env.p1Pm,
        scopeId: 'pm-dm:p1__p2',
        fromActor: 'agent:p1/pm',
        toAgentId: 'p2/pm',
        body: '[R7_NO_ORIGIN_WAVE_PROJECT_FILTER]',
      });
      expect(sent.message.metadata.originWaveId).toBeUndefined();
      expect(sent.delivery?.status).toBe('queued');

      // Omitting waveId while passing unrelated waveProjectIds={'p3'} MUST return [] and keep queued!
      const unrelated = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm',
        generation: 1,
        scopes: ['pm-dm:p1__p2'],
        turnLease: 'turn-r7-unrel',
        leaseAttemptId: 'coord:r7-unrel',
        waveProjectIds: new Set(['p3']),
      });
      expect(unrelated).toEqual([]);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // Omitting waveId while passing matching waveProjectIds={'p1'} MUST lease normally!
      const matched = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm',
        generation: 1,
        scopes: ['pm-dm:p1__p2'],
        turnLease: 'turn-r7-match',
        leaseAttemptId: 'coord:r7-match',
        waveProjectIds: new Set(['p1']),
      });
      expect(matched).toHaveLength(1);
      expect(matched[0]!.messageId).toBe(sent.message.messageId);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p2/pm')?.status).toBe('leased');
    });
});
