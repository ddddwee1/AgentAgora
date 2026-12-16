import { createHmac, timingSafeEqual } from 'node:crypto';
import { AgentPrincipalSchema, type AgentPrincipal } from '@agora/protocol';
import { PolicyForbiddenError } from '@agora/core';

/**
 * Issues and verifies HMAC-SHA256 signed `AGORA_AGENT_TOKEN` credentials
 * bound to `(workspaceId, agentId, role, projectId, generation, allowedScopes, fileScope)`.
 */
export class AgentTokenAuthority {
  private readonly secret: string;

  constructor(secret: string, private readonly reviewSession?: (principal: AgentPrincipal) => string | undefined) {
    if (!secret || secret.length < 16) {
      throw new Error('AgentTokenAuthority secret must be at least 16 characters');
    }
    this.secret = secret;
  }

  issue(principal: AgentPrincipal): string {
    const validated = AgentPrincipalSchema.parse(principal);
    const reviewSession = this.reviewSession?.(validated);
    const payloadB64 = Buffer.from(JSON.stringify({ ...validated, reviewSession }), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.secret).update(payloadB64).digest('base64url');
    return `agt.${payloadB64}.${sig}`;
  }

  verify(token: string): AgentPrincipal {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'agt' || !parts[1] || !parts[2]) {
      throw new PolicyForbiddenError('Malformed AGORA_AGENT_TOKEN');
    }
    const [, payloadB64, providedSig] = parts;
    const expectedSig = createHmac('sha256', this.secret).update(payloadB64).digest('base64url');
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new PolicyForbiddenError('Invalid AGORA_AGENT_TOKEN signature');
    }
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const principal = AgentPrincipalSchema.parse(decoded);
    if (decoded.reviewSession !== this.reviewSession?.(principal))
      throw new PolicyForbiddenError('审核凭据不属于当前会话');
    return principal;
  }
}
