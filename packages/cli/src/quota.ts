import type { AgoraDaemonClient } from '@agora/daemon';
import { AccountQuotaSchema, ProductionEngineKindSchema, type AccountQuota } from '@agora/protocol';

const names = { 'codex-app-server': 'Codex', 'agy-acp': 'Gemini (AGY)', 'claude-code': 'Claude Code' };
const reasons = {
  missing: '未安装', unsupported: '当前 CLI 不支持额度查询', signed_out: '请先登录 CLI',
  not_applicable: '当前账号不提供套餐额度', timeout: '查询超时', unavailable: '暂时无法查询',
};

// A slow engine must not hold up the other two panels. An old daemon can lack
// the entire RPC, and this is still no reason to close the user's terminal.
export function loadQuotas(client: Pick<AgoraDaemonClient, 'request'>, refresh: boolean,
    onResult?: (snapshot: AccountQuota) => void) {
  return Promise.all(ProductionEngineKindSchema.options.map(async adapter => {
    let snapshot: AccountQuota;
    try {
      const value = AccountQuotaSchema.parse(await client.request('daemon.quota', { adapter, refresh }));
      if (value.adapter !== adapter) throw new Error('Unexpected adapter');
      snapshot = value;
    } catch {
      snapshot = { adapter, checkedAt: Date.now(), status: 'unavailable', windows: [] };
    }
    onResult?.(snapshot);
    return snapshot;
  }));
}

const two = (n: number) => String(n).padStart(2, '0');
function date(ms: number, full = false) {
  const d = new Date(ms);
  return (full ? two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' : '') + two(d.getHours()) + ':' + two(d.getMinutes());
}

export function lowQuota(q: AccountQuota) {
  return q.blocked || q.windows.some(w => (w.remainingPercent ?? 100) <= 20 || w.remainingCount === 0);
}

type Row = { text: string; tone?: 'cyan' | 'red' | 'yellow' | 'gray' };
export function quotaRows(quotas: readonly AccountQuota[], loading = false) {
  const rows: Row[] = [];
  for (const adapter of ProductionEngineKindSchema.options) {
    const q = quotas.find(item => item.adapter === adapter);
    const title = names[adapter];
    if (!q) {
      rows.push({ text: title + (loading ? ' · 查询中' : ' · 暂无数据'), tone: 'gray' });
      continue;
    }
    const header = title + ' · ' + date(q.checkedAt);
    if (q.status !== 'ready') {
      rows.push({ text: header + ' · ' + reasons[q.status], tone: 'gray' });
      continue;
    }
    rows.push({ text: header + (q.blocked ? ' · 当前受限' : ''), tone: q.blocked ? 'red' : 'cyan' });
    for (const w of q.windows) {
      const p = w.remainingPercent;
      const left = p === undefined ? w.remainingCount + ' 次' : p > 0 && p < 0.1 ? '<0.1%' : p + '%';
      const reset = w.resetsAt ? ' · ' + date(w.resetsAt, true) + ' 重置' : '';
      const exhausted = p === 0 || w.remainingCount === 0;
      const low = p !== undefined && p <= 20;
      rows.push({ text: '  ' + w.label + ' · 剩余 ' + left + reset + (exhausted ? ' · 已用尽' : low ? ' · 偏低' : ''),
        tone: exhausted ? 'red' : low ? 'yellow' : undefined });
    }
    if (q.unlimitedCredits || q.credits !== undefined)
      rows.push({ text: '  剩余点数 ' + (q.unlimitedCredits ? '不限' : q.credits!.toLocaleString('zh-CN', { maximumFractionDigits: 2 })) });
  }
  return rows;
}
