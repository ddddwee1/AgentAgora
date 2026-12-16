import type { TokenUsageBreakdown, UsageSnapshot, WorkProgress } from '@agora/protocol';
import type { WorkspaceStateStore } from '../store/state-store.js';

// Engine-specific counters. A provider's session cumulative value is never summed as a turn.
export function recordProgress(store: WorkspaceStateStore, taskId: string | undefined, engine: string,
  elapsedMs: number, usage?: UsageSnapshot) {
  for (const key of ['usage:workspace', ...(taskId ? ['usage:task:' + taskId] : [])]) {
    const data: WorkProgress = store.getSetting<WorkProgress>(key) ?? { turns: 0, elapsedMs: 0, engines: {} };
    data.turns++;
    data.elapsedMs += Math.max(0, elapsedMs);
    const model = data.engines[engine] ??= { turns: 0 };
    model.turns++;
    if (usage?.turnUsage) {
      const actual: TokenUsageBreakdown = usage.turnUsage;
      for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
        if (actual[k] !== undefined) model[k] = (model[k] ?? 0) + actual[k];
      }
    }
    if (usage?.contextUsedTokens != null) {
      model.contextUsedTokens = usage.contextUsedTokens;
      model.contextWindowSize = usage.contextWindowSize;
    }
    store.setSetting(key, data);
  }
}
