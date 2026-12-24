// These are display filters over existing tasks, not additional workflow states.
export const sections = { attention: '待处理', running: '进行中', waiting: '等待中', closed: '已结束' };
export function sectionOf(t) {
  if (t.replacedBy || t.status === 'cancelled') return 'closed';
  if (['failed','timed_out','awaiting_human','needs_reconciliation','awaiting_review'].includes(t.status) ||
      t.checksPassed === false || t.assessment?.some(v => v !== 'passed')) return 'attention';
  if (t.status === 'running') return 'running';
  return t.status === 'succeeded' ? 'closed' : 'waiting';
}

export function taskGroups(tasks, goal, filter, scope) {
  const groups = new Map(), counts = { all: 0, attention: 0, running: 0, waiting: 0, closed: 0 };
  for (const t of tasks) {
    if (!groups.has(t.waveId)) groups.set(t.waveId, {id:t.waveId, updated:0, rows:[]});
    const group = groups.get(t.waveId);
    group.updated = Math.max(group.updated, t.updatedAt);
    if (t.taskId === goal?.rootId || (!t.parentTaskId && !group.title)) group.title = t.goalTitle || t.title;
    if (scope && t.waveId !== scope) continue;
    const section = sectionOf(t);
    counts.all++;
    counts[section]++;
    if (filter === 'all' || filter === section) group.rows.push(t);
  }
  const rank = Object.keys(sections);
  const list = [...groups.values()].sort((a,b) =>
    Number(b.id === goal?.waveId) - Number(a.id === goal?.waveId) || b.updated - a.updated);
  for (const group of list) group.rows.sort((a,b) =>
    rank.indexOf(sectionOf(a)) - rank.indexOf(sectionOf(b)) || b.updatedAt - a.updatedAt);
  return { list, counts };
}

export function modelLoad(models, nodes, usage) {
  const rows = new Map(Object.entries(usage?.models ?? {}).map(([id,u]) => [id, {id, ...u, active:0, holds:[]}]));
  const busy = new Set(nodes.filter(n => n.running).map(n => n.agentId));
  for (const m of models ?? []) {
    const id = m.engineKind + '/' + (m.confirmedModel || m.model || 'default');
    const row = rows.get(id) ?? {id, turns:0, active:0, holds:[]};
    if (busy.has(m.agentId)) row.active++;
    if (m.hold) row.holds.push(m);
    rows.set(id,row);
  }
  return [...rows.values()].sort((a,b) => b.holds.length-a.holds.length || b.active-a.active || b.turns-a.turns);
}
