import { describe, expect, it } from 'vitest';
import {
  AgoraEventSchema,
  ApprovalRecordSchema,
  NativeRequestIdSchema,
  TeamPatchSchema,
  formatAgentActorKey,
  formatUserActorKey,
  isToolEligibleForAutoApprove,
  parseAgoraConfig,
} from '../index.js';

describe('@agora/protocol', () => {
  it('applies locked v1 defaults and converts maxDurationMin once to maxDurationMs', () => {
    const cfg = parseAgoraConfig({}, {});
    expect(cfg.runtime.concurrency).toEqual({ chief: 1, pm: 2, worker: 4 });
    expect(cfg.runtime.fileIsolationMode).toBe('write-sandboxed');
    expect(cfg.runtime.defaultPermissionMode).toBe('yolo');
    expect(parseAgoraConfig({ runtime: { defaultPermissionMode: 'ask' } }).runtime.defaultPermissionMode).toBe('ask');
    expect(cfg.runtime.waveBudget).toEqual({ maxTotalTurns: null, maxDurationMs: null, maxParallelBranches: 4 });
    expect(cfg.commons.dir).toBe('~/.agora/commons');
    expect(cfg.commons.toolPromotionPolicy).toBe('require-approval');
  });

  it('allows AGORA_COMMONS_DIR env override', () => {
    const cfg = parseAgoraConfig({}, { AGORA_COMMONS_DIR: '/custom/commons' });
    expect(cfg.commons.dir).toBe('/custom/commons');
  });

  it('losslessly validates string and numeric NativeRequestId values', () => {
    expect(NativeRequestIdSchema.parse(42)).toBe(42);
    expect(NativeRequestIdSchema.parse('req-uuid-1')).toBe('req-uuid-1');
    expect(() => NativeRequestIdSchema.parse(1.5)).toThrow();
    expect(() => NativeRequestIdSchema.parse('')).toThrow();
  });

  it('enforces Rev 2.3 safety floor for auto-approve tool promotion', () => {
    expect(isToolEligibleForAutoApprove({ filesystem: 'none', network: false })).toBe(true);
    expect(isToolEligibleForAutoApprove({ filesystem: 'read-only', network: false })).toBe(true);
    expect(isToolEligibleForAutoApprove({ filesystem: 'workspace-write', network: false })).toBe(false);
    expect(isToolEligibleForAutoApprove({ filesystem: 'read-only', network: true })).toBe(false);
    expect(isToolEligibleForAutoApprove({ filesystem: 'none', network: true })).toBe(false);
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

  it('allows partial positive runtime.waveBudget in TeamPatchSchema while strictly rejecting other runtime or policy fields', () => {
    expect(TeamPatchSchema.parse({
      runtime: { waveBudget: { maxTotalTurns: 80 } },
    })).toEqual({
      runtime: { waveBudget: { maxTotalTurns: 80 } },
      projects: {},
    });
    expect(TeamPatchSchema.parse({
      runtime: { waveBudget: { maxDurationMin: 1.5, maxParallelBranches: 6 } },
    })).toEqual({
      runtime: { waveBudget: { maxDurationMin: 1.5, maxParallelBranches: 6 } },
      projects: {},
    });
    expect(TeamPatchSchema.parse({
      chief: { adapter: 'agy-acp' },
      runtime: { waveBudget: { maxTotalTurns: 100, maxDurationMin: 45, maxParallelBranches: 8 } },
    }).runtime?.waveBudget).toEqual({
      maxTotalTurns: 100,
      maxDurationMin: 45,
      maxParallelBranches: 8,
    });

    for (const invalid of [
      { runtime: {} },
      { runtime: { waveBudget: {} } },
      { runtime: { waveBudget: { maxTotalTurns: undefined } } },
      { runtime: { waveBudget: { maxTotalTurns: 0 } } },
      { runtime: { waveBudget: { maxTotalTurns: -5 } } },
      { runtime: { waveBudget: { maxTotalTurns: 2.5 } } },
      { runtime: { waveBudget: { maxDurationMin: 0 } } },
      { runtime: { waveBudget: { maxDurationMin: -1 } } },
      { runtime: { waveBudget: { maxDurationMin: Number.POSITIVE_INFINITY } } },
      { runtime: { waveBudget: { maxDurationMin: 1e-9 } } },
      { runtime: { waveBudget: { maxParallelBranches: 0 } } },
      { runtime: { waveBudget: { maxParallelBranches: -2 } } },
      { runtime: { waveBudget: { maxParallelBranches: 1.5 } } },
      { runtime: { waveBudget: { maxTotalTurns: 60, maxDurationMs: 60_000 } } },
      { runtime: { waveBudget: { maxTotalTurns: 60, extra: true } } },
      { runtime: { defaultPermissionMode: 'yolo' } },
      { runtime: { waveBudget: { maxTotalTurns: 60 }, defaultPermissionMode: 'ask' } },
      { runtime: { waveBudget: { maxTotalTurns: 60 }, fileIsolationMode: 'none' } },
      { runtime: { waveBudget: { maxTotalTurns: 60 }, maxResidentProcesses: 20 } },
      { commons: { dir: '/tmp/commons' } },
    ]) {
      expect(() => TeamPatchSchema.parse(invalid)).toThrow();
    }
  });
});
