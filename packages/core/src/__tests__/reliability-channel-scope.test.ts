import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeSimpleEnv } from './reliability-fixtures.js';

describe('channel scope', () => {
    it('[P1-6] passes explicit trusted scopes from WaveDriver for project review without guessing from literal "scope=council"', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p16', goal: 'explicit coord scope' });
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
      const promptsByAgent: Array<{ agent: string; prompt: string }> = [];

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

    });
});
