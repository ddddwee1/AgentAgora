import type { NativeApprovalRef, NativeRequestId, TokenUsageBreakdown } from '@agora/protocol';
import type { JsonObject } from './json-rpc-stdio.js';

export const TOKEN_USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'reasoningOutputTokens',
  'totalTokens',
] as const;

export type TokenUsageKey = (typeof TOKEN_USAGE_KEYS)[number];
export type TokenFieldAliases = Partial<Record<TokenUsageKey, readonly string[]>>;

export const ZERO_TOKEN_BREAKDOWN: TokenUsageBreakdown = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
};

export function asRecord(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

export function asRecords(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) return [];
  const out: JsonObject[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (rec) out.push(rec);
  }
  return out;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function isNativeRequestId(value: unknown): value is NativeRequestId {
  return (typeof value === 'number' && Number.isInteger(value)) || (typeof value === 'string' && value.length > 0);
}

export function requestKey(id: NativeRequestId): string {
  return `${typeof id}:${String(id)}`;
}

export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function makeApprovalRef(
  session: { readonly connectionInstanceId: string; readonly connectionGeneration: number },
  turnId: string,
  nativeRequestId: NativeRequestId,
): NativeApprovalRef {
  return {
    connectionInstanceId: session.connectionInstanceId,
    connectionGeneration: session.connectionGeneration,
    turnId,
    nativeRequestId,
  };
}

export function parseTokenBreakdown(raw: unknown, aliases?: TokenFieldAliases): TokenUsageBreakdown | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out: Partial<Record<TokenUsageKey, number>> = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const names = aliases ? aliases[key] : [key];
    if (!names) continue;
    for (const name of names) {
      const val = asNumber(rec[name]);
      if (val !== undefined) {
        out[key] = Math.trunc(val);
        break;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function subtractTokenBreakdowns(end: TokenUsageBreakdown, start: TokenUsageBreakdown): TokenUsageBreakdown {
  const out: Partial<Record<TokenUsageKey, number>> = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const a = end[key];
    if (a === undefined) continue;
    const b = start[key];
    out[key] = b === undefined ? a : Math.max(0, a - b);
  }
  return out;
}

export function addTokenBreakdowns(a: TokenUsageBreakdown, b: TokenUsageBreakdown): TokenUsageBreakdown {
  const out: Partial<Record<TokenUsageKey, number>> = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const x = a[key];
    const y = b[key];
    if (x !== undefined || y !== undefined) out[key] = (x ?? 0) + (y ?? 0);
  }
  return out;
}

export function tokenBreakdownEquals(a?: TokenUsageBreakdown, b?: TokenUsageBreakdown): boolean {
  return Boolean(a && b && TOKEN_USAGE_KEYS.every((key) => a[key] === b[key]));
}

export function mapPlanEntries(raw: unknown, preferContent = false): Array<{ step: string; status: string }> {
  const entries: Array<{ step: string; status: string }> = [];
  for (const rec of asRecords(raw)) {
    const step = (preferContent ? asString(rec.content) ?? asString(rec.step) : asString(rec.step)) ?? '';
    if (step.length > 0) entries.push({ step, status: asString(rec.status) ?? 'pending' });
  }
  return entries;
}
