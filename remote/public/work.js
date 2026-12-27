// These are display filters over existing tasks, not additional workflow states.
export const sections = { attention: '待处理', running: '进行中', waiting: '等待中', closed: '已结束' };
export function sectionOf(t) {
  if (t.attention) return 'attention';
  if (t.replacedBy || t.status === 'cancelled') return 'closed';
  if (['failed','timed_out','awaiting_human','needs_reconciliation','awaiting_review'].includes(t.status) ||
      t.checksPassed === false || t.assessment?.some(v => v !== 'passed')) return 'attention';
  if (t.status === 'running') return 'running';
  return t.status === 'succeeded' ? 'closed' : 'waiting';
}

// The roster stream can interleave projects. Keep the host's order within each group.
export function rosterGroups(nodes) {
  const groups = new Map([['', []]]);
  for (const node of nodes) {
    const key = node.projectId || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  return groups;
}

// Outcomes stay visible in history, but only open requests should summon the user.
export function taskTone(t) {
  switch (sectionOf(t)) {
    case 'attention':
      return t.status === 'failed' || t.status === 'timed_out' || t.checksPassed === false ||
        t.assessment?.includes('failed') ? 'danger' : 'warn';
    case 'running': return 'good';
    default: return '';
  }
}

export function goalWork(tasks, goal) {
  const requests = [], running = [], waiting = [], issues = [];
  for (const t of tasks) {
    if (t.replacedBy || (goal && t.waveId !== goal.waveId)) continue;
    switch (sectionOf(t)) {
      case 'attention':
        if (t.attention || ['awaiting_human','awaiting_review','needs_reconciliation'].includes(t.status)) requests.push(t);
        else issues.push(t);
        break;
      case 'running': running.push(t); break;
      case 'waiting': waiting.push(t); break;
    }
  }
  // The owner already has a link in the heading. Show the actual work first.
  const rows = [...running, ...issues, ...waiting.filter(t => t.taskId !== goal?.rootId)];
  if (!rows.length && !requests.length) {
    for (const id of goal?.highlights ?? []) {
      const task = tasks.find(t => t.taskId === id && id !== goal.rootId && !t.replacedBy);
      if (task) rows.push(task);
    }
  }
  return { requests, running, waiting, rows, issues };
}

/** How the tasks of a goal divide, each counted once. A delivery with an exception is delivered; the exception is told beside it. */
export function goalParts(goal, { running, requests, issues, waiting }) {
  return { total: goal.total, delivered: goal.delivered, running: running.length, waiting: waiting.length,
    attention: requests.length + issues.filter(t => t.status !== 'succeeded').length };
}

export function taskGroups(tasks, goal, filter, scope) {
  const groups = new Map(), counts = { all: 0, attention: 0, running: 0, waiting: 0, closed: 0 };
  for (const t of tasks) {
    if (!groups.has(t.waveId)) groups.set(t.waveId, {id:t.waveId, updated:0, size:0, closed:0, total:0, delivered:0, rows:[]});
    const group = groups.get(t.waveId);
    group.updated = Math.max(group.updated, t.updatedAt);
    group.size++;
    if (sectionOf(t) === 'closed') group.closed++;
    // Like the overview of the goal: what a later task replaced does not count.
    if (!t.replacedBy) {
      group.total++;
      if (t.status === 'succeeded') group.delivered++;
    }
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

// What each transcript line shows. Messages of one turn form a run with one avatar and one name. `continues` holds the
// indices of those that belong to the turn of the line before them: a member finishes many messages in one turn, and each
// is stored like the last. The user's words, a receipt and the end of a turn close the run. That a turn began or ended
// well shows in the messages themselves, so only a failed or cancelled one gets a line.
export function chatLayout(lines, continues = []) {
  const same = new Set(continues);
  let open = false;
  return lines.map((line, i) => {
    if (/^── turn\.(?:started|completed)\b/.test(line)) {
      open = false;
      return { kind: 'skip', grouped: false };
    }
    const kind = line.startsWith('── turn.') ? 'event' : line.startsWith('› ') ? 'mine'
      : line.startsWith('[DONE] ') || line.startsWith('[NOTE] ') ? 'note' : 'member';
    const grouped = kind === 'member' && (open || same.has(i));
    open = kind === 'member' && !line.startsWith('[FINAL');
    return { kind, grouped };
  });
}

/** The user's own words in a transcript line. Nothing for any other line. */
export const ownWords = (line) => /^› (?:\[human_override\] )?([\s\S]*)$/.exec(line)?.[1].trim();

/**
 * Which of the messages just sent the transcript does not hold yet. `seen` says how often the same words were in it when
 * the message left. Of two equal messages under way, the first that arrives is the first that was sent.
 */
export function unseen(lines, sent) {
  const count = new Map();
  for (const line of lines) {
    const words = ownWords(line);
    if (words) count.set(words, (count.get(words) ?? 0) + 1);
  }
  const taken = new Map();
  return sent.filter(({ words, seen }) => {
    const used = taken.get(words) ?? 0;
    if ((count.get(words) ?? 0) - seen - used <= 0) return true;
    taken.set(words, used + 1);
    return false;
  });
}

// A goal of one task often bears the task's own words, or the start of them cut with an ellipsis. Its row then names
// the task once.
export function sameTitle(goal = '', task = '') {
  const plain = (text) => String(text).replace(/\s+/g, ' ').trim();
  const a = plain(goal), b = plain(task);
  if (!a || !b) return false;
  const start = (cut, whole) => cut.endsWith('…') && cut.length > 12 && whole.startsWith(cut.slice(0, -1));
  return a === b || start(a, b) || start(b, a);
}

// Who asks, and the rest of the request word for word. Only the opening `member · ` and the read-only notice are
// taken off: a command of several lines may hold any words, so nothing else of it is read as a label.
export function approvalParts(summary = '', members = []) {
  const [first = '', ...rest] = String(summary).split('\n');
  const parts = first.split(' · ');
  const outside = parts[0] === '只读会话申请在沙箱外执行';
  if (outside) parts.shift();
  const member = parts.length > 1 && members.includes(parts[0]) ? parts.shift() : '';
  return { outside, member, text: [parts.join(' · '), ...rest].join('\n') };
}

// The indentation is delegation. Waits are separate links, including links to
// tasks that are not on this page. A cycle in a stale snapshot must not hide it.
export function executionTree(tasks) {
  const children = new Map(), rows = [], seen = new Set();
  for (const t of tasks) {
    if (!children.has(t.parentTaskId)) children.set(t.parentTaskId, []);
    children.get(t.parentTaskId).push(t);
  }
  function walk(t, depth) {
    if (seen.has(t.taskId)) return;
    seen.add(t.taskId);
    rows.push({ task: t, depth, waits: t.waitsFor ?? [] });
    for (const item of children.get(t.taskId) ?? []) walk(item, depth + 1);
  }
  for (const root of children.get(undefined) ?? []) walk(root, 0);
  for (const t of tasks) walk(t, 0);
  return rows;
}

export function riskLabel(t) {
  const r = t.attention;
  return r ? [r.execution && '旧执行待核对 ×' + r.execution, r.worktree && '工作副本待核对 ×' + r.worktree,
    r.verify && '合并版本待复验', r.inputs && '需在本机核对用户补充', r.other && '待核对'].filter(Boolean).join(' · ') : '';
}
