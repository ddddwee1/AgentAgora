// How times and amounts read. Whole units only: a label that counts the seconds of an hour draws the eye for nothing.
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

// The host sends epoch milliseconds. Use the reader's local calendar, including in history.
export function messageTime(at, now = new Date()) {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const clock = date.toTimeString().slice(0, 8);
  if (date.toDateString() === now.toDateString()) return clock;
  const two = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${clock}`;
}

/** A length of time: 42 秒, 8 分钟, 3 小时 12 分, 2 天 4 小时. */
export function span(ms) {
  const t = Math.max(0, ms);
  if (t < MIN) return Math.floor(t / 1000) + ' 秒';
  if (t < HOUR) return Math.floor(t / MIN) + ' 分钟';
  const [unit, name, part, rest] = t < DAY ? [HOUR, ' 小时', MIN, ' 分'] : [DAY, ' 天', HOUR, ' 小时'];
  const more = Math.floor((t % unit) / part);
  return Math.floor(t / unit) + name + (more ? ' ' + more + rest : '');
}

/** When something happened, seen from now. After a day the date says more than the hours. */
export function ago(at, now = Date.now()) {
  const passed = now - at;
  if (passed < 5000) return '刚刚';
  if (passed < HOUR) return span(passed) + '前';
  if (passed < DAY) return Math.floor(passed / HOUR) + ' 小时前';
  const day = new Date(at);
  return (day.getFullYear() === new Date(now).getFullYear() ? '' : day.getFullYear() + ' 年 ') + (day.getMonth() + 1) + ' 月 ' + day.getDate() + ' 日';
}

export function toolInfo(tools, now = Date.now()) {
  if (!tools) return [];
  const rows = tools.running.map(t => {
    const stage = t.stage === 'downloading' ? '下载对象' : t.stage === 'resolving' ? '整理对象' : '';
    const output = t.outputAt == null ? '暂无输出回报' : '上次输出 ' + ago(t.outputAt, now);
    return [t.label, stage, '已运行 ' + span(now - t.startedAt), output].filter(Boolean).join(' · ');
  });
  if (tools.count > rows.length) rows.push('另有 ' + (tools.count - rows.length) + ' 项进行中');
  const end = tools.last;
  if (end) {
    const result = end.reason || ({ok:'已返回',cancelled:'已取消',error:'执行失败'})[end.status] || '已结束';
    rows.push(['上次 ' + end.label, end.gitTransfer && '有 Git 对象传输', end.providerStatus === 'ok' && end.status === 'error' && '工具已返回',
      result, end.exitCode != null && '退出码 ' + end.exitCode,
      end.durationMs != null && span(end.durationMs)].filter(Boolean).join(' · '));
  }
  return rows;
}

export function toolSummary(tools, now = Date.now()) {
  const first = tools?.running?.[0];
  if (!first) return '';
  return first.label + ' · ' + span(now - first.startedAt) + (tools.count > 1 ? ' · 并行 ' + tools.count + ' 项' : '');
}

/** A tool returning says nothing about how much work remains. */
export function activityInfo(live, goal, now = Date.now()) {
  const stats = [];
  if (!live.waiting) {
    stats.push(...toolInfo(live.tools, now));
    stats.push('最近活动 ' + ago(live.at, now));
    if (live.lastMessageAt != null) stats.push('上次发言 ' + ago(live.lastMessageAt, now));
    if (live.completedTools) stats.push((live.lastMessageAt == null ? '本轮' : '发言后') + '已返回 ' + live.completedTools + ' 次工具调用');
  }
  if (goal?.waveId && goal.waveId === live.waveId)
    stats.push('已交付 ' + goal.delivered + '/' + goal.total, '执行中 ' + goal.active, '等待 ' + goal.waiting);
  return stats;
}

/** 1,820,400 reads 182 万. Small amounts stay exact, and what nobody reported is a dash. */
export function compact(n) {
  if (n == null) return '—';
  if (n < 10_000) return n.toLocaleString('en-US');
  const [size, unit] = n < 100_000_000 ? [10_000, ' 万'] : [100_000_000, ' 亿'];
  const value = n / size;
  return (value < 100 ? Math.round(value * 10) / 10 : Math.round(value)).toLocaleString('en-US') + unit;
}
