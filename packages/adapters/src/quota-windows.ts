import type { AccountQuota, ProductionEngineKind, QuotaWindow } from '@agora/protocol';
import { asRecord, asRecords } from './protocol-utils.js';
import type { JsonObject } from './json-rpc-stdio.js';

type Limits = Pick<AccountQuota, 'windows' | 'credits' | 'unlimitedCredits' | 'blocked'>;
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const percent = (v: unknown): v is number => number(v) && v <= 100;
const count = (v: unknown): v is number => number(v) && Number.isSafeInteger(v);

// Codex timestamps are Unix seconds. The other CLIs use ISO dates.
function reset(time: unknown) {
  const ms = number(time) ? time * 1000 :
    typeof time === 'string' && /^\d{4}-\d\d-\d\dT/.test(time) ? Date.parse(time) : NaN;
  return Number.isSafeInteger(ms) && ms >= 1e12 && ms < 1e13 ? { resetsAt: ms } : {};
}

function duration(minutes: unknown, fallback: string) {
  if (!count(minutes) || !minutes || minutes > 525600) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天';
  if (minutes % 60 === 0) return minutes / 60 + ' 小时';
  return minutes + ' 分钟';
}

// Use fixed display labels. Neither arbitrary service fields nor messages
// from an unknown CLI version are safe to forward to a paired browser.
function codex(raw: JsonObject): Limits {
  const out: Limits = { windows: [] };
  const base = asRecord(raw.rateLimits);
  const byId = asRecord(raw.rateLimitsByLimitId);
  const main = base ?? asRecord(byId?.codex);
  const credits = asRecord(main?.credits);
  if (credits?.unlimited === true) out.unlimitedCredits = true;
  else if (credits) {
    const balance = typeof credits.balance === 'string' && /^\d+(?:\.\d+)?$/.test(credits.balance)
      ? Number(credits.balance) : credits.balance;
    if (number(balance)) out.credits = balance;
  }
  if (raw.ordinaryUsageAllowed === false || main?.spendControlReached === true) out.blocked = true;
  const groups = new Map<string, JsonObject>();
  if (main) groups.set(typeof main.limitId === 'string' ? main.limitId : 'codex', main);
  for (const [id, value] of Object.entries(byId ?? {})) {
    const group = asRecord(value);
    if (group) groups.set(typeof group.limitId === 'string' ? group.limitId : id, group);
  }
  let n = 0;
  for (const [id, group] of groups) {
    const name = id === 'codex' ? '' : /spark/i.test(id) ? 'Spark · ' : '组 ' + (++n) + ' · ';
    for (const key of ['primary', 'secondary']) {
      const w = asRecord(group[key]);
      if (!w || !percent(w.usedPercent)) continue;
      const label = name + duration(w.windowDurationMins, key === 'primary' ? '主窗口' : '次窗口');
      out.windows.push({ label, remainingPercent: 100 - w.usedPercent, ...reset(w.resetsAt) });
    }
    if (out.windows.length >= 24) break;
  }
  return out;
}

function agy(raw: JsonObject): Limits {
  const out: Limits = { windows: [] };
  const command = asRecord(raw.command);
  if (raw.status !== 'SUCCESS' || command?.name !== 'usage' || (raw.num_turns ?? 0) !== 0) return out;
  const groups = asRecords(asRecord(command.data)?.groups);
  for (const [i, group] of groups.entries()) {
    for (const w of asRecords(group.buckets)) {
      const id = String(w.id ?? '');
      const name = /^gemini-/.test(id) || group.name === 'Gemini Models' ? 'Gemini' :
        /^3p-/.test(id) || group.name === 'Claude and GPT models' ? 'Claude / GPT' : '组 ' + (i + 1);
      const period = w.window === 'weekly' ? '7 天' : w.window === 'daily' ? '1 天' :
        typeof w.window === 'string' && /^\d{1,3}h$/.test(w.window) ? parseInt(w.window, 10) + ' 小时' : '当前额度';
      const item = { label: name + ' · ' + period, ...reset(w.reset_time) };
      const left = w.remaining_fraction;
      const remaining = w.remaining_count ?? w.remaining_amount;
      if (number(left) && left <= 1) out.windows.push({ ...item, remainingPercent: left * 100 });
      else if (count(remaining)) out.windows.push({ ...item, remainingCount: remaining });
      if (out.windows.length >= 24) return out;
    }
  }
  return out;
}

function claude(raw: JsonObject): Limits {
  const windows: QuotaWindow[] = [];
  const limits = asRecord(raw.rate_limits);
  if (!limits || raw.rate_limits_available === false) return { windows };
  function add(label: string, value: unknown) {
    const w = asRecord(value);
    if (!w || !percent(w.utilization) || windows.some(x => x.label === label)) return;
    // The integer reading, even with a precise figure a little below 100,
    // is authoritative for a blocked window.
    const used = w.utilization === 100 || !percent(w.utilization_precise) ? w.utilization : w.utilization_precise;
    windows.push({ label, remainingPercent: 100 - used, ...reset(w.resets_at) });
  }
  add('5 小时', limits.five_hour);
  add('7 天', limits.seven_day);
  add('Opus · 7 天', limits.seven_day_opus);
  add('Sonnet · 7 天', limits.seven_day_sonnet);
  add('OAuth 应用 · 7 天', limits.seven_day_oauth_apps);
  for (const [i, w] of asRecords(limits.model_scoped).slice(0, 16).entries()) {
    const model = ['Opus', 'Sonnet', 'Haiku', 'Fable'].find(m => w.display_name === m);
    add((model ?? '型号 ' + (i + 1)) + ' · 7 天', w);
  }
  return { windows };
}

export function quotaSnapshot(adapter: ProductionEngineKind, value: unknown, checkedAt: number): AccountQuota {
  const raw = asRecord(value) ?? {};
  const data = adapter === 'agy-acp' ? agy(raw) : adapter === 'claude-code' ? claude(raw) : codex(raw);
  const windows = data.windows.slice(0, 24).map(w => {
    if (w.remainingPercent === undefined) return w;
    // Don't round a sliver of remaining capacity down to zero.
    const pct = w.remainingPercent;
    return { ...w, remainingPercent: pct > 0 && pct < 0.1 ? pct : Math.round(pct * 10) / 10 };
  });
  const available = windows.length || data.credits !== undefined || data.unlimitedCredits || data.blocked;
  const status = available ? 'ready' : adapter === 'claude-code' && raw.rate_limits_available === false
    ? 'not_applicable' : 'unavailable';
  return { adapter, ...data, windows, checkedAt, status };
}
