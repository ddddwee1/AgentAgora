import { describe, expect, it } from 'vitest';
import { makeSimpleEnv } from './reliability-fixtures.js';

describe('channel scope', () => {
    it('[P1-6] uses explicit trusted scopes for project coordination without guessing from literal "scope=council"', async () => {
      const env = makeSimpleEnv();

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
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
      });

      await env.orch.dispatchCoordinationTurn('p1/pm',{prompt:'contains scope=council',scope:'project:p1'});
      const reviewTurn = promptsByAgent.find(p=>p.agent==='p1/pm')!;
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
