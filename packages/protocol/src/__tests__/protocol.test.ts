import { describe, expect, it } from 'vitest';
import {
  AgoraEventSchema,
  ApprovalRecordSchema,
  NativeRequestIdSchema,
  TeamPatchSchema,
  formatAgentActorKey,
  formatUserActorKey,
  parseAgoraConfig,
} from '../index.js';

describe('@agora/protocol', () => {
  it('applies role concurrency defaults without a turn or duration cap', () => {
    const cfg = parseAgoraConfig({});
    expect(cfg.runtime.concurrency).toEqual({ interaction: 3, execution: 12 });
    expect(cfg.runtime.maxResidentProcesses).toBe(16);
    expect(cfg.runtime).not.toHaveProperty('fileIsolationMode');
    expect(cfg.runtime).not.toHaveProperty('defaultPermissionMode');
    expect(cfg.runtime).not.toHaveProperty('waveBudget');
    // Files of earlier releases name the mode. One that asked for approvals says so instead of being ignored.
    expect(()=>parseAgoraConfig({runtime:{defaultPermissionMode:'yolo'}})).not.toThrow();
    for (const defaultPermissionMode of ['plan','ask','auto-edit'])
      expect(()=>parseAgoraConfig({runtime:{defaultPermissionMode}})).toThrow(/审批模式已移除/);
    expect(()=>parseAgoraConfig({runtime:{fileIsolationMode:'strict'}})).toThrow();
    for (const spec of [{review:'required'},{collaboration:{mode:'peer'}},{collaboration:{mode:'cross-review'}}])
      expect(()=>parseAgoraConfig({projects:{p:spec}})).toThrow();
  });

  it('losslessly validates string and numeric NativeRequestId values', () => {
    expect(NativeRequestIdSchema.parse(42)).toBe(42);
    expect(NativeRequestIdSchema.parse('req-uuid-1')).toBe('req-uuid-1');
    expect(() => NativeRequestIdSchema.parse(1.5)).toThrow();
    expect(() => NativeRequestIdSchema.parse('')).toThrow();
  });

  it('normalizes agent and user actor keys', () => {
    expect(formatAgentActorKey('p1/w1-codex')).toBe('agent:p1/w1-codex');
    expect(formatUserActorKey('operator')).toBe('user:operator');
    expect(() => formatAgentActorKey('bad id')).toThrow();
  });

  it('validates approval records with separated decisionState and deliveryState', () => {
    const parsed = ApprovalRecordSchema.parse({
      approvalId: 'apr-1',
      workspaceId: 'ws-1',
      targetKind: 'native_tool',
      attemptId: 'att-1',
      nativeRef: {
        connectionInstanceId: 'conn-1',
        connectionGeneration: 2,
        turnId: 'turn-1',
        nativeRequestId: 7,
      },
      summary: 'run pnpm test',
      decisionState: 'decided',
      decision: 'allow_once',
      decidedBy: 'user:operator',
      deliveryState: 'sent_unconfirmed',
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expect(parsed.nativeRef?.nativeRequestId).toBe(7);
    expect(parsed.deliveryState).toBe('sent_unconfirmed');
  });

  it('validates normalized AgoraEvent usage buckets separately', () => {
    const ev = AgoraEventSchema.parse({
      type: 'usage.updated',
      hostSessionId: 'sess-1',
      turnId: 'turn-1',
      timestamp: Date.now(),
      usage: {
        turnUsage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
        sessionCumulativeUsage: { inputTokens: 500, outputTokens: 200, totalTokens: 700 },
        contextUsedTokens: 120,
        contextWindowSize: 200_000,
      },
    });
    expect(ev.type).toBe('usage.updated');
  });

  it('rejects runtime and policy fields in team configuration', () => {
    for (const invalid of [
      { runtime: {} },
      { runtime: { defaultPermissionMode: 'yolo' } },
      { runtime: { fileIsolationMode: 'none' } },
      { runtime: { maxResidentProcesses: 20 } },
      { commons: { dir: '/tmp/commons' } },
    ]) {
      expect(() => TeamPatchSchema.parse(invalid)).toThrow();
    }
  });
});
