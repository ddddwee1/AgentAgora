import { deliveryOutcome } from '@agora/core';
import { kbReceipt } from './kb-results.js';
import type { MemberModel, MessageReceipt, ModelCatalog, Task, TaskStatus } from '@agora/protocol';

export function messageReceiptLabel(receipt: MessageReceipt): string {
  switch (receipt.status) {
    case 'steering': return '本轮插话 · 等待引擎确认';
    case 'accepted': return '本轮插话已送达';
    case 'confirmed': return receipt.mode === 'steer' ? '本轮插话已送达' : '消息已送达';
    case 'queued': return '已排队 · 等待下一轮';
    case 'sending': return '随本轮发送 · 等待引擎确认';
    case 'unknown': return '投递结果未知 · 请先核对，避免重复发送';
  }
}

export const taskLabels: Record<TaskStatus, string> = {
  pending: '排队中', ready: '已派单', running: '执行中', waiting_dependency: '等待协作',
  awaiting_human: '等答复', paused: '已暂停', needs_reconciliation: '核验停止中',
  succeeded: '已交付', failed: '失败', timed_out: '已超时',
  cancelled: '已取消',
};

export function taskLabel(t: Pick<Task,'status' | 'progress' | 'assessment' | 'activity' | 'implicit'>) {
  if (t.status==='running' && !t.activity) return '启动中';
  if (t.status==='succeeded' && t.implicit) return '未提交报告 · 待复核';
  if (t.status==='succeeded' && t.assessment?.some(s=>s!=='passed')) return '交付有例外';
  if (t.status === 'ready' && t.progress?.turns) return '待继续';
  return taskLabels[t.status];
}

/** Presets go by their key, except the engine that takes over what Codex refuses. */
export const presetLabel = (key: string) => key === 'cyberPolicy' ? 'cyber_policy 备用' : key === 'fallback' ? '额度备用' : key;

const outcome = {passed:'通过',failed:'未通过',unverified:'未验证',deferred:'搁置'};
type Facts = Pick<Task, 'assessment' | 'reviewers' | 'requestedBy' | 'deliveryState' | 'implicit'> & {verdict?: string};
export function deliveryLabel(d: Facts) {
  const verdict = d.deliveryState ?? d.verdict;
  if (verdict !== 'delivered' && verdict !== 'accepted') return '';
  const review = verdict === 'accepted' ? '已独立审核' : d.reviewers?.length ?
    '收到 ' + d.reviewers.join('、') + ' 的评审意见' : '未独立审核';
  // Without a report, the member's last reply stands as the delivery until someone has checked it.
  const reported=d.implicit ? '未提交报告 · 待复核' : d.assessment?.length ? '模型报告 '+d.assessment.map(s=>outcome[s]).join('、') : '';
  return ['已交付',reported || '未验证',review].filter(Boolean).join(' · ');
}

type Delivery = Facts & { taskId?: string; parentTaskId?: string; optional?: boolean; startupError?: string; turnError?: string; evidence?: string; title: string; assignee: string; status: TaskStatus; version?: string };

const waveLabels: Record<string, string> = {
  ...taskLabels, partial_success: '部分完成', awaiting_human: '等待处理',
};

const reasons:Record<string,string>={
  model_selection:'待选模型',user_input:'待答复',needs_reconciliation:'核验停止中',
  no_tasks:'未派单',required_failed:'必需任务未交付',optional_failed:'可选任务未交付',
  planning_interrupted:'派单被重启打断，可能还有任务没有派出',
};

/** The changes in the directory as the terminal and the page read them: where, which files, and the diff. */
export function changesText(result: { branch?: string | null; status?: string; diff?: string }): string {
  return [result.branch || '未绑定分支', result.status || '工作区干净', result.diff].filter(Boolean).join('\n');
}

type Presets = Record<string, { model: string; effort: string } | false>;
const presetLines = (presets: Presets) => Object.entries(presets)
  .map(([key, m]) => presetLabel(key) + ' · ' + (m ? m.model + ' · ' + m.effort : '已关闭'));

/** Members and presets, the presets after a change, or what the engines offer. */
function modelReceipt(result: { members: MemberModel[]; presets: Presets } | Presets | ModelCatalog[]) {
  if (Array.isArray(result)) return result.flatMap(c => [c.adapter + ' · ' + c.models.length + ' 个型号' + (c.status === 'ready' ? '' : ' · ' + c.status),
    ...c.models.map(m => '  ' + [m.id, m.efforts.join(' ')].filter(Boolean).join(' · '))]).join('\n');
  if (!Array.isArray(result.members)) return presetLines(result as Presets).join('\n');
  return ['成员', ...result.members.map(m => '  ' + [m.agentId, m.engineKind, m.model ?? '未载入', m.effort ?? '未载入',
    m.pending && '下轮切换', m.hold?.message].filter(Boolean).join(' · ')),
  '预设', ...presetLines(result.presets as Presets).map(line => '  ' + line)].join('\n');
}

type Workspaces = { workspaces: string[]; unavailable?: Record<string, string>; backups: { id: string; at?: string; version?: string; valid: boolean }[] };
const workspaceReceipt = ({ workspaces, unavailable = {}, backups }: Workspaces) => ['工作区', ...workspaces.map(id => '  ' + id),
  ...Object.entries(unavailable).map(([id, why]) => '  ' + id + ' · 无法打开 · ' + why),
  ...(backups.length ? ['本工作区的备份，用 /workspace restore <编号> 恢复', ...backups.map(b => '  ' + b.id + ' · ' +
    (b.valid ? new Date(b.at!).toLocaleString() + ' · ' + b.version : '已损坏'))] : [])].join('\n');

/** Display concise command receipts. Explicit --json keeps the original output. */
export function commandReceipt(args: string[], output: string, focused?: string): string {
  const text = output.trimEnd();
  if (args.includes('--json')) return text;
  let result;
  try { result = JSON.parse(text); } catch { return text; }
  if (!result || typeof result !== 'object') return text;
  if (result.startupError) return result.startupError;
  if (result.turnError) return focused === 'chief' && args[0] !== 'status' ? '' : result.turnError;
  if (args[0] === 'kb') return kbReceipt(args, result, text);
  if (args[0] === 'status' && result.messageId && result.agentId)
    return [result.agentId, messageReceiptLabel(result), result.messageId].join(' · ');
  if (args[0] === 'status' && result.report) {
    const r = result.report;
    if (!r.evidenceRef) return [r.assignee,taskLabel(r),r.turnError].filter(Boolean).join('\n');
    return [r.assignee, deliveryLabel(r), r.evidence].filter(Boolean).join('\n');
  }
  if (args[0] === 'model' && !result.agentId) return modelReceipt(result);
  if (args[0] === 'workspace' && result.workspaces) return workspaceReceipt(result);
  if (args[0] === 'cancel' && result.summary?.waveId) result = result.summary;
  if (result.waveId && result.exitCode !== undefined) {
    if (result.status === 'running' && result.reason === 'in_progress') return '待继续执行 · ' + result.waveId;
    const deliveries: Delivery[] = result.deliveries ?? [];
    const completed = new Set(deliveries.filter(d => d.status === 'succeeded' && d.evidence).map(d => d.taskId));
    // A successful parent has already summarized its helpers. Never copy their prompts and
    // reports into the conversation. Keep failures visible and JSON receipts lossless.
    const visible = deliveries.filter(d => !d.parentTaskId || !completed.has(d.parentTaskId) ||
      d.status !== 'succeeded' || d.assessment?.some(s=>s!=='passed') || d.startupError);
    const hidden = deliveries.length - visible.length;
    const flags = (result.assessment as Task['assessment'])?.filter(s => s !== 'passed') ?? [];
    const lines = [[waveLabels[result.status] ?? result.status, reasons[result.reason],
      flags.length && '验收 ' + flags.map(s => outcome[s]).join('、'),
      result.undelivered && '必需子任务 ' + result.undelivered + ' 项未交付', result.waveId].filter(Boolean).join(' · ')];
    for (const d of visible) {
      if (d.assignee === focused && d.evidence && d.verdict === 'delivered' && d.status === 'succeeded' &&
          !d.assessment?.some(s=>s!=='passed') && !d.startupError && args[0] !== 'status') continue;
      const label = d.title?.replace(/\s+/g, ' ').trim();
      const brief = label?.length > 96 ? label.slice(0, 95) + '…' : label;
      lines.push([d.optional && '可选协作', !d.verdict && taskLabels[d.status], d.assignee, brief, d.version].filter(Boolean).join(' · '));
      const labelText = deliveryLabel(d);
      if (labelText) lines.push('  ' + labelText);
      if (d.evidence && focused !== d.assignee) lines.push(d.evidence.length>650 ? d.evidence.slice(0,600)+'…（任务页可看全文）' : d.evidence);
      if (d.startupError) lines.push('  ' + d.startupError);
      if (d.turnError && (d.assignee !== focused || args[0] === 'status')) lines.push('  ' + d.turnError);
    }
    if (hidden) lines.push('已汇总 ' + hidden + ' 份协作结果 · 在任务页查看交付');
    if (lines.length === 1 && deliveries.length && result.exitCode === 0) return '';
    if (result.goalPaused) lines.push('恢复目标  /resume ' + result.waveId);
    else if (result.exitCode === 2) lines.push('处理后继续  /resume ' + result.waveId);
    return lines.join('\n');
  }
  if (result.status==='remembered' && typeof result.answer==='string') return result.answer;
  // The persistent stream already displays Chief's answer and the model change event.
  if (result.status==='coordinating') return '已送达 Agora，Chief 正在协调。';
  if (typeof result.answer === 'string' && result.answer) return '';
  if (result.agentId && result.from && result.to) return result.pending ? '当前轮次结束后切换型号' : '';
  if (args[0] === 'auto' && result.messageId && result.agentId) {
    if (result.status==='pending') return result.mode==='queue' ? '已排队，等待成员读取。' : '本轮插话已提交，等待引擎确认。';
    if (result.status === 'unknown') {
      return [
        result.agentId + ' · 投递状态未知（待核对）',
        result.messageId && 'messageId=' + result.messageId,
      ].filter(Boolean).join(' · ');
    }
    const when =
      result.status === 'next_turn'
        ? '将在下一轮送达'
        : result.status === 'queued'
          ? '已排队'
          : result.status === 'accepted' || result.status === 'delivered' || result.status === 'confirmed'
            ? '补充指令已送达'
            : '状态 ' + String(result.status ?? '未知');
    return result.agentId + ' · ' + when;
  }
  // A question asked in a conversation has no task to continue.
  if (args[0] === 'answer' && result.record?.answers) return '答复已保存 · 随下一条消息送达';
  if (args[0] === 'commit' && result.commit) return '已提交 ' + String(result.commit).slice(0, 12) + ' · ' + result.files.join('、');
  if (args[0] === 'commit' && result.projectId) return changesText(result);
  if (args[0] === 'pause' && typeof result.paused === 'boolean') return args[1] + (result.paused ? ' · 已暂停' : ' · 当前状态无法暂停');
  if (result.taskId && result.status) return result.taskId + ' · ' + (waveLabels[result.status] ?? result.status);
  return text;
}

// Derive progress once per task snapshot, before the web view pages history.
// Never turn the number of assignments into a predicted completion percentage.
export function goalOverview(tasks:readonly Task[] = []) {
  const finished=(t:Task)=>['succeeded','cancelled','failed','timed_out'].includes(t.status);
  let latest:Task | undefined;
  for (const t of tasks) {
    if (!latest || (finished(latest) && !finished(t)) ||
        (finished(latest)===finished(t) && t.updatedAt>=latest.updatedAt)) latest=t;
  }
  if (!latest) return;
  const waveId=latest.waveId;
  const group=tasks.filter(t=>t.waveId===waveId);
  const root=group.find(t=>!t.requestedBy) ?? group[0]!;
  const outcome=deliveryOutcome(group);
  const current=group;
  const pending=current.filter(t=>!finished(t));
  const active=pending.filter(t=>t.status==='running');
  const waiting=pending.filter(t=>t.status!=='running'&&!t.attention&&!['awaiting_human','needs_reconciliation'].includes(t.status));
  const attention=group.some(t=>t.attention)||pending.some(t=>['awaiting_human','needs_reconciliation'].includes(t.status));
  // Findings in the work handed out are for its owner to settle. The goal shows those of its own delivery.
  const exceptions=outcome.assessment.some(v=>v!=='passed');
  const control=root.goalControl ?? {paused:false,revision:0};
  const paused=!!pending.length && control.paused;
  const runningMembers=control.running??[...new Set(active.map(t=>t.assignee))];
  const uncertainMembers=control.uncertain??[];
  const label=paused ? (runningMembers.length?'暂停中':uncertainMembers.length?'已暂停 · 核验停止中':'已暂停') : control.stalled ? '停滞 · 等待分支已暂停' : attention && pending.length ? '待处理' : active.length ? '进行中' : pending.length ?
    (pending.every(t=>t.status==='paused')?'已暂停':'等待中') :
    root.goalIssue==='cancelled'||current.every(t=>t.status==='cancelled') ? '已取消' :
    outcome.failed ? '失败' : root.goalIssue==='planning_interrupted' ? '派单中断' :
    outcome.partial ? '部分交付' :
    exceptions ? '已交付 · 验收有例外' : outcome.undelivered ? '已交付 · 必需子任务 '+outcome.undelivered+' 项未交付' : '已交付';
  const recent=current.filter(t=>finished(t)).sort((a,b)=>b.updatedAt-a.updatedAt);
  const highlights=[...new Set([...group.filter(t=>t.attention),...active,...pending,...recent.filter(t=>t.required && t.status==='failed'),
    ...recent.filter(t=>t.assessment?.some(v=>v!=='passed')),...recent])].slice(0,5).map(t=>t.taskId);
  return {waveId,rootId:root.taskId,label,paused,controlRevision:control.revision,
    capture:root.capture??group.find(t=>t.capture)?.capture,
    runningMembers,uncertainMembers,exceptions,open:!!pending.length,title:(root.goalTitle || root.title).replace(/\s+/g,' ').slice(0,120),
    started:group.reduce((v,t)=>Math.min(v,t.createdAt),root.createdAt),
    updated:group.reduce((v,t)=>Math.max(v,t.updatedAt),root.updatedAt),
    delivered:current.filter(t=>t.status==='succeeded').length,total:current.length,
    active:runningMembers.length,members:new Set(group.map(t=>t.assignee)).size,
    waiting:waiting.length,highlights};
}

export function captureLabel(data:NonNullable<Task['capture']>) {
  const state={queued:'待整理',reviewing:'整理中',saved:'已完成',skipped:'已跳过',failed:'整理失败'};
  return ['知识沉淀',state[data.state],data.created&&'新增 '+data.created,data.updated&&'更新 '+data.updated,
    data.notes&&'附注 '+data.notes,data.corrections&&'更正 '+data.corrections,data.duplicates&&'重复 '+data.duplicates,
    data.insufficient&&'证据不足 '+data.insufficient,data.published&&'已分享 '+data.published,
    data.pending&&'待核对 '+data.pending,data.reason].filter(Boolean).join(' · ');
}

export function goalTime(g:NonNullable<ReturnType<typeof goalOverview>>,tasks:readonly Task[],
  activity:Record<string,{at:number}> | undefined,now:number) {
  const age=(ms:number)=>{
    const sec=Math.max(0,Math.floor(ms/1000));
    return sec<60 ? sec+'秒' : sec<3600 ? Math.floor(sec/60)+'分' : Math.floor(sec/3600)+'时'+Math.floor(sec%3600/60)+'分';
  };
  const updated=tasks.reduce((ts,t)=>t.waveId===g.waveId && t.status==='running' ?
    Math.max(ts,activity?.[t.assignee]?.at ?? t.activity?.at ?? 0) : ts,g.updated);
  return age((g.open?now:g.updated)-g.started)+(g.open?' · '+age(now-updated)+'前更新':'');
}
