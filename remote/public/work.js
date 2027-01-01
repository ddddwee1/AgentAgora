// These are display filters over existing tasks, not additional workflow states.
export const sections = { attention: '待处理', running: '进行中', waiting: '等待中', closed: '已结束' };
export function sectionOf(t) {
  if (t.attention || ['awaiting_human','needs_reconciliation'].includes(t.status)) return 'attention';
  if(t.resolution?.total && ['succeeded','failed','cancelled','timed_out'].includes(t.status) && (t.resolution.updatedAt || t.resolution.state==='overdue'))
    return t.resolution.attention && !t.parentTaskId?'attention':'closed';
  if (t.status === 'cancelled') return 'closed';
  // Work handed out that stopped or came back with findings is for its owner to settle. Only a goal's own tasks ask the user.
  if (['failed','timed_out'].includes(t.status) || (t.assessmentView?.attention ?? t.assessment?.some(v => v !== 'passed'))) return t.parentTaskId ? 'closed' : 'attention';
  if (t.status === 'running') return 'running';
  return t.status === 'succeeded' ? 'closed' : 'waiting';
}

// Outcomes stay visible in history with their tone, but only open requests should summon the user.
export function taskTone(t) {
  if(t.resolution?.total && t.resolution.updatedAt && !t.attention)
    return t.resolution.state==='resolved'?'good':'warn';
  if(t.status==='succeeded' && t.assessmentView) return t.assessmentView.tone;
  if (t.status === 'failed' || t.status === 'timed_out' || t.assessment?.includes('failed')) return 'danger';
  if (sectionOf(t) === 'running') return 'good';
  return sectionOf(t) === 'attention' || t.assessment?.some(v => v !== 'passed') ? 'warn' : '';
}

export const checkLabel = {passed:'通过',failed:'未通过',retest:'待复验',deferred:'用户同意延期',unverified:'待验证'};
export const findingLabel = {open:'待修复',retest:'待复验',resolved:'已解决'};
export function nextCheck(i) {
  if (i.awaiting) return '等待用户决定';
  if (i.decision) return i.decision.owner + ' · ' + i.decision.due;
  if (i.state === 'passed') return i.verifier ? i.verifier + ' 已复验' : '证据已提交';
  const open = i.findings.find(f=>f.state==='open');
  if (open) return open.owner + ' · 修复后提交新版';
  if (i.state === 'failed') return i.owner + ' · 核对未通过项';
  if (i.state === 'retest') return i.owner + ' · 独立复验';
  return i.owner + ' · ' + (i.environment ? '补充' + i.environment + '记录' : i.independent ? '独立验证' : '补充证据');
}
export const resolutionLabels={pending:'待核对',active:'跟进中',retest:'待复验',partial:'部分解决',resolved:'已解决',
  deferred:'已延期',dismissed:'不再跟进',reopened:'重新打开',decision:'等待用户决定',unavailable:'资料不足',overdue:'已到期',live:'原任务未结束'};
export const resolutionEvents={claim:'已认领',settle:'后续交付',associate:'补登记',split:'拆分原报告',reopen:'重开',
  dismiss:'用户决定结束',defer:'用户同意延期',revoke:'撤销关联',ask:'申请用户决定',decline:'保留原状',release:'释放认领'};
export function reportText(r) {
  const sections=[r.evidence || ''];
  const a=r.acceptance;
  if(a) {
    const historical=r.resolution?.total&&r.resolution.updatedAt;
    sections.push(historical?'## 交付时的验收':'## 逐项验收', '必验通过 '+a.passed+'/'+a.total+' · 未解决 '+a.open);
    for(const i of a.items) {
      sections.push('### '+i.id+' · '+i.title+' · '+(i.required?'必验':'建议')+' · '+checkLabel[i.state],
        [i.method,i.owner,i.environment,i.candidate?.build,i.candidate?.ref,i.observed,i.verifier,i.proofRef,i.evidence,
          !historical&&nextCheck(i),i.decision?.reason].filter(Boolean).join(' · '));
      for(const f of i.findings) sections.push([f.id,findingLabel[f.state],f.owner,f.steps,f.expected,f.actual,f.origin].join(' · '));
    }
    if(a.conflict) sections.push('自报结论与逐项验收不一致，请核对原文');
    if(a.missing.length) sections.push('待落实的交付 '+a.missing.join('、'));
    if(a.covered.length) sections.push('已由其他证据覆盖 '+a.covered.join('、'));
  } else if(r.checkReceipt) sections.push(...r.checkReceipt.notes);
  if(r.history?.events.length) {
    sections.push('## 验收记录'+(r.history.before?'（本页）':''));
    for(const e of r.history.events) sections.push(['记录 '+e.seq,new Date(e.at).toISOString(),e.actor,e.taskId,e.ref,...e.notes].filter(Boolean).join(' · '));
  }
  if(r.resolution){
    const v=r.resolution;
    sections.push('## 后续处理', [r.resolutionHistory?.at && new Date(r.resolutionHistory.at).toISOString(),v.label,
      v.total>0 && '已解决 '+v.resolved+'/'+v.total,'延期 '+v.deferred,'不再跟进 '+v.dismissed].filter(Boolean).join(' · '));
    for(const source of r.sources??[])sections.push([source.title,source.checkId,source.findingId,source.label,source.owner,source.due].filter(Boolean).join(' · '));
    for(const [title,links] of [['后续任务',v.links],['原任务',v.origins]])for(const l of links)
      sections.push([title,l.taskId,l.checkId,resolutionLabels[l.state],l.build,l.verifier,l.reason].filter(Boolean).join(' · '));
    for(const e of r.resolutionHistory?.events??[])sections.push(['记录 '+e.seq,resolutionEvents[e.kind],e.actor,e.reason,e.owner,e.due].filter(Boolean).join(' · '));
  }
  return sections.join('\n\n');
}

// A missing report belongs to the assignment. Resuming the whole goal leaves that assignment blocked.
export function taskResume(task, goal, tasks = []) {
  if (task.attention || goal?.open === false || task.status === 'cancelled') return;
  if (task.status === 'paused') return { label: '恢复', id: task.taskId };
  if (task.goalControl?.paused || goal?.paused || task.startupError || task.turnError) return;
  return { label: '继续目标', id: task.waveId };
}

export function goalWork(tasks, goal) {
  const requests = [], running = [], waiting = [], issues = [];
  for (const t of tasks) {
    if (goal && t.waveId !== goal.waveId) continue;
    switch (sectionOf(t)) {
      case 'attention':
        if (t.attention || ['awaiting_human','needs_reconciliation'].includes(t.status)) requests.push(t);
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
      const task = tasks.find(t => t.taskId === id && id !== goal.rootId);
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
    group.total++;
    if (t.status === 'succeeded') group.delivered++;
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
  if (r) return [r.execution && '执行中断，核验停止中 ×' + r.execution, r.other && '核验停止中'].filter(Boolean).join(' · ');
  return '';
}
