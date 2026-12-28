import { deliveryOutcome } from '@agora/core';
import { kbReceipt } from './kb-results.js';
import type { MemberModel, Task, TaskStatus, WaveRunSummary } from '@agora/protocol';

export const taskLabels: Record<TaskStatus, string> = {
  pending: '排队中', ready: '已派单', running: '执行中', waiting_dependency: '等待协作',
  awaiting_human: '等答复', awaiting_review: '待补交付', paused: '已暂停', needs_reconciliation: '待核对',
  succeeded: '已交付', failed: '失败', timed_out: '已超时',
  cancelled: '已取消',
};

export function taskLabel(t: Pick<Task,'status' | 'progress' | 'checksPassed' | 'deliveryState' | 'assessment' | 'activity' | 'interrupted' | 'replacedBy' | 'localPassed' | 'coverageLocal'>) {
  if (t.interrupted) return t.replacedBy ? '中止已补齐' : '中止待补交';
  if (t.coverageLocal) return '本地问题已关闭';
  if (t.replacedBy) return '已有后续交付';
  if (t.localPassed) return '本地通过 · 待验证';
  if (t.status==='running' && !t.activity) return '启动中';
  if (t.status==='succeeded' && t.assessment?.some(s=>s!=='passed')) return '交付有例外';
  if (t.status === 'ready' && t.progress?.turns) return '待继续';
  if (t.status === 'succeeded' && t.checksPassed && (t.deliveryState === 'delivered' || t.deliveryState === 'accepted'))
    return '已验证';
  return taskLabels[t.status];
}

/** Presets go by their key, except the engine that takes over what Codex refuses. */
export const presetLabel = (key: string) => key === 'cyberPolicy' ? 'cyber_policy 备用' : key;

/** The engines of a task that did not end where it began. */
export const engineSwitchLabel = (s: NonNullable<Task['engineSwitch']>) => s.from + ' → ' + s.to + ' · 原引擎因 cyber_policy 中止';

const outcome = {passed:'通过',failed:'未通过',unverified:'未验证',deferred:'搁置'};
type Facts = Pick<Task, 'assessment' | 'checksPassed' | 'reviewers' | 'requestedBy' | 'deliveryState'> & {verdict?: string};
export function deliveryLabel(d: Facts) {
  const verdict = d.deliveryState ?? d.verdict;
  if (verdict !== 'delivered' && verdict !== 'accepted') return '';
  const checks = d.checksPassed === true ? '检查通过' : d.checksPassed === false ? '检查失败' : '未验证';
  const review = verdict === 'accepted' ? '已独立审核' : d.reviewers?.length ?
    '收到 ' + d.reviewers.join('、') + ' 的评审意见' : '未独立审核';
  const reported=d.assessment?.length ? '模型报告 '+d.assessment.map(s=>outcome[s]).join('、') : '';
  return ['已交付',reported,d.checksPassed==null && reported ? '' : checks,review].filter(Boolean).join(' · ');
}

type Delivery = Facts & Pick<Task, 'engineSwitch'> & { taskId?: string; replacedBy?: string; parentTaskId?: string; optional?: boolean; startupError?: string; turnError?: string; evidence?: string; title: string; assignee: string; status: TaskStatus; version?: string; review?: string; worktreeIssue?: string };

const waveLabels: Record<string, string> = {
  ...taskLabels, partial_success: '部分完成', awaiting_human: '等待处理',
};

function interruptionLabel(info?: WaveRunSummary['interruptions']) {
  if (!info?.total) return '';
  return info.unresolved.length ? info.unresolved.length+' 项中止待补交' : info.covered+' 项中止已补齐';
}

const reasons:Record<string,string>={
  model_selection:'待选模型',missing_delivery:'缺少交付物',user_input:'待答复',needs_reconciliation:'待核对执行状态',
  no_tasks:'未派单',required_failed:'必需任务未交付',optional_failed:'可选任务未交付',
  planning_interrupted:'派单被重启打断，可能还有任务没有派出',
};

/** The changes of a project as the terminal and the page read them: where, which files, and the diff. */
export function changesText(result: { projectId: string; branch?: string | null; status?: string; diff?: string }): string {
  return [result.projectId + ' · ' + (result.branch || '未绑定分支'), result.status || '工作区干净', result.diff]
    .filter(Boolean).join('\n');
}

/** Display concise command receipts. Explicit --json keeps the original output. */
export function commandReceipt(args: string[], output: string, focused?: string): string {
  const text = output.trimEnd();
  if (args.includes('--json')) return text;
  let result;
  try { result = JSON.parse(text); } catch { return text; }
  if (!result || typeof result !== 'object') return text;
  if (result.startupError) return result.startupError;
  if (result.turnError) return focused === 'chief' && !args.includes('--wave') ? '' : result.turnError;
  if (args[0] === 'kb' || (args[0] === 'library' && result.cache)) return kbReceipt(args, result, text);
  if (args[0] === 'library') {
    if(result.preview) return ['仅预览，尚未发送 · '+result.sourceId+' · '+result.preview.action,
      JSON.stringify(result.preview.body,null,2),result.technical,
      '确认全部内容后在原命令后附加 --operation '+result.preview.operation+' --confirm '+result.preview.confirm].filter(Boolean).join('\n');
    if(result.view==='draft'||result.view==='diff'||result.view==='history'||result.view==='effective'||result.view==='raw'){
      type Row={sourceId:string;docId:string;title?:string;status?:string;ref:string;revision?:number;rev?:number;excerpt?:string;isolated?:boolean};
      const status:Record<string,string>={matched:'上游匹配',behind:'父库需同步',unavailable:'父库缺失',broken:'引用失效',
        'needs-review':'上游已变，请复核','same-id':'同 ID 待区分','history-mismatch':'历史不一致',standalone:'独立条目',
        conflict:'冲突',replaced:'已换代',moved:'路径变化',editable:'草稿',clean:'无修改','same-content':'内容已一致，另查回执',unknown:'基线待核对'};
      const line=(d:Row)=>[d.sourceId??result.sourceId,d.docId,d.title,d.rev!==undefined?'草稿修订 '+d.rev:d.revision&&'v'+d.revision,
        d.status&&(status[d.status]??d.status)].filter(Boolean).join(' · ');
      const rows:Row[]|undefined=result.entries??result.hits??result.drafts;
      const read=(d:Row)=>'/library read --source '+(d.sourceId??result.sourceId)+' --id '+JSON.stringify(d.docId)+
        ' --view '+(result.view==='draft'?'draft':'raw')+' --ref '+d.ref;
      if(rows)return [[result.label??'本机草稿',rows.length+' 项',result.partial&&'来源未齐',result.truncated&&'仅显示部分结果'].filter(Boolean).join(' · '),
        ...rows.flatMap(r=>[line(r),r.excerpt,read(r)]),
        ...(result.candidates??[]).map((c:{state:string;id:string;claim:string;evidenceRef:string})=>[c.state,c.id,c.claim,c.evidenceRef].join(' · '))].filter(Boolean).join('\n');
      return [line(result),result.action==='save' && (result.discard?'已放弃当前草稿，历史保留':'已保存到本机，未发送'),
        result.dependency&&status[result.dependency],result.ref,
        ...(result.layers??[]).map((r:Row)=>read(r)),
        result.isolated&&'本篇与父项分开显示，禁止按新版沿用原证据',
        result.view==='diff'&&'原始基线',result.base,result.view==='diff'&&'已同步版本',result.remote,
        result.view==='diff'&&'本机稿件',result.content,result.deleted&&'拟删除',
        result.localEvidence?.length&&'本机证据 '+result.localEvidence.join('、'),
        result.nextOffset&&'继续读取请附 --ref '+result.ref+' --offset '+result.nextOffset].filter(Boolean).join('\n');
    }
    const report:ReturnType<typeof import('@agora/core').assessmentReport>|undefined=result.assessment;
    const options=' --source '+result.sourceId+(result.projectId ? ' --project '+result.projectId : '');
    const assessment=report ? [
      [result.sourceId,result.author,report.documents.length+' 篇',report.waveId,waveLabels[report.status ?? ''] ?? report.status,
        !report.current ? '材料已过期' : report.ready ? '可交人工决定' : report.status==='running' ? '评审中' : '尚未满足技术条件'].filter(Boolean).join(' · '),
      result.inherited && '沿用本机草稿评审，另请核对提案标题与作者',
      ...report.reviewers.map(r=>[r.model ?? r.engineKind,r.taskId,r.evidenceRef,r.parseError,
        r.flags?.length && '整批意见 '+r.flags.map(f=>outcome[f]).join('、')].filter(Boolean).join(' · ')),
      ...report.documents.flatMap(d=>[
        [d.path,d.state,d.coverage+'/'+report.required+' 位已评',d.verification].join(' · '),
        d.external && '外部证据 · '+d.external.source+' · '+d.external.input,
        ...d.opinions.filter(o=>o.note).map(o=>o.taskId+' · '+o.verdict+' · '+o.note)]),
      ...report.tests.map(t=>[t.caseId,t.resource,t.state,t.diagnostic,t.receipt && JSON.stringify(t.receipt)].filter(Boolean).join(' · ')),
      '/status --wave '+report.waveId,
    ] : ['本机无评审记录'];
    if (result.action === 'dismiss' && result.candidate)
      return ['已忽略本机候选', result.candidate.id.slice(0,8), result.candidate.claim, result.candidate.resolutionNote].filter(Boolean).join(' · ');
    if (!result.proposal && result.assessment!==undefined) {
      const target=result.proposalId ?? result.paths?.map((p:string)=>JSON.stringify(p)).join(' ');
      return [...assessment,'材料摘要 '+result.ref,target && '/library review '+target+options].filter(Boolean).join('\n');
    }
    if (result.proposal) {
      const p = result.proposal;
      const selection = options;
      const state = (name: string) => ({pending:'待审',approved:'已发布',withdrawn:'已撤回',rejected:'已驳回'}[name] ?? name);
      const mode = ({self:'管理员自审',direct:'管理员直接准入',review:'独立审核'} as Record<string,string>)[p.decisionMode];
      if (Array.isArray(p.items)) return [
        [result.sourceId, 'v'+p.revision, p.actor.name, p.actor.role].join(' · '),
        ...p.items.flatMap((x: {id:string; state:string; title:string; author:string}) =>
          [[state(x.state),x.title,x.author].join(' · '), '/library review ' + x.id + selection]),
        !p.items.length && '暂无提案', p.more && '还有更多提案，可在知识审阅站点翻页',
      ].filter(Boolean).join('\n');
      if (Array.isArray(p.changes)) return [
        [state(p.state),p.title,p.author,'基于 v'+p.baseRevision,mode,p.appliedBase && '已无冲突变基'].filter(Boolean).join(' · '),
        p.description,
        ...p.changes.flatMap((edit:{path:string; before:string|null; content:string|null})=>
          [edit.path,'原文',edit.before ?? '（新增）','提议正文',edit.content ?? '（删除）']),
        p.reason && [p.reviewer,p.reason].join(' · '),
        ...assessment,
        p.state==='pending' && p.base===p.current && '发起技术评审  /library assess '+p.id+selection+' [--double]',
        p.state === 'pending' && (p.base !== p.current ? (p.rebaseable
          ? '基版本已更新但无文件冲突，可用 /library approve ' + p.id + selection + ' --ref ' + p.fingerprint + ' --rebase --message "变基并批准"'
          : '基版本已变更，请重新提审') :
          '核对后可用 /library approve ' + p.id + selection + ' --ref ' + p.fingerprint + ' --message "审核意见"'),
      ].filter(Boolean).join('\n');
      return [[result.sourceId,state(p.state),mode,p.rebased && '无冲突变基',p.revision && 'v'+p.revision,p.id].filter(Boolean).join(' · '),
        p.state === 'pending' && '/library review ' + p.id + selection,
        result.technical, result.syncedRevision && '本机已同步 v' + result.syncedRevision, result.syncWarning].filter(Boolean).join('\n');
    }
    const source = [result.label, result.sourceId, result.revision && 'v' + result.revision, result.version?.slice(0,12), result.projectId,
      result.checkout === 'worktree' && '任务工作副本'].filter(Boolean).join(' · ');
    const scope = ' --scope ' + result.scope + (result.projectId ? ' --project ' + result.projectId : '');
    const libraries = (result.sources ?? []).map((s: {sourceId:string;name?:string;available:boolean;revision?:number;error?:string}) =>
      [s.name, s.sourceId, s.available ? 'v' + s.revision : '不可用 · ' + s.error].filter(Boolean).join(' · '));
    if (args[1] === 'sources') return libraries.join('\n') || '当前范围尚未登记共享库';
    if (args[1] === 'sync') return source + ' · 已同步 ' + result.total + ' 篇';
    const coverage = result.partial || libraries.length > 1 ? libraries : [];
    if (result.available === false && !result.candidates?.length) return source + ' · 尚未配置资料目录';
    if (typeof result.content === 'string') return [source, result.path,
      result.backlinks?.length && '反向引用 · ' + result.backlinks.map((b: {path:string; docId:string}) => b.docId + '(' + b.path + ')').join('、'),
      result.localCandidates?.length && '⚠ 本机存在 ' + result.localCandidates.length + ' 条关联候选（含反例或待核对） · ' +
        result.localCandidates.map((c: {claim:string; counterexample?:string}) => [c.claim, c.counterexample].filter(Boolean).join(' / ')).join('；'),
      result.content].filter(Boolean).join('\n');
    if (Array.isArray(result.hits)) return [
      source, ...coverage, '已查 ' + result.scanned + ' 篇 · ' + result.hits.length + ' 条结果',
      result.skipped && '已跳过 ' + result.skipped + ' 项', result.truncated && '仅显示部分结果，建议缩小范围',
      ...result.hits.flatMap((h: {path:string;line:number;excerpt:string;ref:string;sourceId?:string}) =>
        [(h.sourceId ? h.sourceId + ' · ' : '') + h.path + ' · 第 ' + h.line + ' 行', h.excerpt,
          '/library read ' + JSON.stringify(h.path) + scope + ' --ref ' + h.ref]),
    ].filter(Boolean).join('\n');
    if (Array.isArray(result.entries) && !result.files) return [
      source, ...coverage, result.total + ' 篇',
      ...result.entries.map((e: {path:string;sourceId:string;ref:string}) =>
        e.sourceId + ' · /library read ' + JSON.stringify(e.path) + scope + ' --ref ' + e.ref),
      result.truncated && '仅显示部分文件，可用 --source 或 --prefix 筛选',
    ].filter(Boolean).join('\n');
    if (Array.isArray(result.files)) return [
      source + ' · ' + result.total + ' 个文件', ...result.files, result.truncated && '仅显示部分文件，可用 --query 筛选',
      ...(result.candidates as ReturnType<typeof import('@agora/core').candidates> ?? []).map(c=>
        [c.id.slice(0,8),c.state,c.claim,c.scope,c.evidence,c.counterexample,c.relatedId,c.taskId,c.evidenceRef].filter(Boolean).join(' · ')),
      result.total && '/library read <路径>' + scope + (result.ref ? ' --ref ' + result.ref : ''),
    ].filter(Boolean).join('\n');
  }
  if (args[0] === 'task' && args[1] === 'report' && result.report) {
    const r = result.report;
    if (r.interrupted) return [r.assignee,taskLabel(r),r.turnError,r.replacedBy,r.coverageReason].filter(Boolean).join('\n');
    return [r.assignee, deliveryLabel(r), r.replacedBy && '复审依据 '+r.replacedBy, r.coverageReason, r.evidence, r.review].filter(Boolean).join('\n');
  }
  if (args[0]==='task' && args[1]==='link' && result.replacedBy) {
    return ['已关联 '+(result.taskIds??[result.taskId]).join('、')+' → '+result.replacedBy,
      interruptionLabel(result.summary?.interruptions)].filter(Boolean).join(' · ');
  }
  if (result.reviewer?.agentId) {
    const r = result.reviewer;
    return ['直接审阅 · ' + r.agentId + ' · ' + [r.model, r.effort].filter(Boolean).join(' · '),
      waveLabels[result.status] ?? result.status, ...((result.deliveries ?? []) as Delivery[]).map(d =>
        [d.engineSwitch && engineSwitchLabel(d.engineSwitch), d.startupError, d.turnError, deliveryLabel(d), d.evidence, d.review]
          .filter(Boolean).join('\n'))].filter(Boolean).join('\n');
  }
  if (Array.isArray(result)) {
    if (args[0] !== 'model') return text;
    return (result as MemberModel[]).map(m => [m.agentId, m.engineKind, m.model ?? '未载入', m.effort ?? '未载入',
      m.standInFor && '暂代 ' + m.standInFor, m.pending && '下轮切换', m.hold?.message].filter(Boolean).join(' · ')).join('\n');
  }
  if (args[0] === 'model' && args[1] === 'default') {
    return Object.entries(result as Record<string, { model: string; effort: string } | false>)
      .map(([role, m]) => presetLabel(role) + ' · ' + (m ? m.model + ' · ' + m.effort : '已关闭')).join('\n');
  }
  if (result.waveId && result.exitCode !== undefined) {
    if (result.status === 'running' && result.reason === 'in_progress') return '待继续执行 · ' + result.waveId;
    const deliveries: Delivery[] = result.deliveries ?? [];
    const completed = new Set(deliveries.filter(d => d.status === 'succeeded' && d.evidence).map(d => d.taskId));
    // A successful parent has already summarized its helpers. Never copy their prompts and
    // reports into the conversation. Keep failures visible and JSON receipts lossless.
    const visible = deliveries.filter(d => !d.replacedBy && (!d.parentTaskId || !completed.has(d.parentTaskId) ||
      d.status !== 'succeeded' || d.checksPassed===false || d.assessment?.some(s=>s!=='passed') || d.startupError || d.worktreeIssue));
    const hidden = deliveries.length - visible.length;
    const stopped=interruptionLabel(result.interruptions);
    const lines = [[waveLabels[result.status] ?? result.status,
      !result.interruptions?.unresolved?.length && reasons[result.reason], stopped,
      result.exceptions?.length && result.exceptions.length+' 份验收有例外', result.waveId].filter(Boolean).join(' · ')];
    if (result.interruptions?.unresolved?.length) lines.push('待补交  '+result.interruptions.unresolved.join('、'));
    if (result.exceptions?.length) lines.push('验收例外  '+result.exceptions.join('、'));
    for (const d of deliveries) if (d.replacedBy && d.status==='failed')
      lines.push('中止记录  '+d.taskId+' → '+d.replacedBy+(d.turnError?' · '+d.turnError:''));
    for (const d of visible) {
      if (d.assignee === focused && d.evidence && d.verdict === 'delivered' && d.status === 'succeeded' &&
          d.checksPassed!==false && !d.assessment?.some(s=>s!=='passed') && !d.startupError && !d.worktreeIssue && !d.review && !args.includes('--wave')) continue;
      const label = d.title?.replace(/\s+/g, ' ').trim();
      const brief = label?.length > 96 ? label.slice(0, 95) + '…' : label;
      lines.push([d.optional && '可选协作', !d.verdict && taskLabels[d.status], d.assignee, brief, d.version].filter(Boolean).join(' · '));
      const labelText = deliveryLabel(d);
      if (labelText) lines.push('  ' + labelText);
      if (d.engineSwitch) lines.push('  换引擎  ' + engineSwitchLabel(d.engineSwitch));
      if (d.evidence && focused !== d.assignee) lines.push(d.evidence.length>650 ? d.evidence.slice(0,600)+'…（任务页可看全文）' : d.evidence);
      if (d.startupError) lines.push('  ' + d.startupError);
      if (d.turnError && (d.assignee !== focused || args.includes('--wave'))) lines.push('  ' + d.turnError);
      if (d.worktreeIssue) lines.push('  工作副本  ' + d.worktreeIssue);
      if (d.review) lines.push('  验收意见  ' + d.review);
    }
    if (hidden) lines.push('已汇总 ' + hidden + ' 份协作结果 · 在任务页查看交付');
    if (lines.length === 1 && !stopped && deliveries.length && result.exitCode === 0) return '';
    if (result.resumeOwner) lines.push('接续目标  /task resume '+result.resumeOwner+' --run');
    if (result.goalPaused) lines.push('恢复目标  /wave resume ' + result.waveId);
    else if (result.exitCode === 2) lines.push('处理后继续  /auto --wave ' + result.waveId);
    return lines.join('\n');
  }
  if (result.status==='remembered' && typeof result.answer==='string') return result.answer;
  // The persistent stream already displays Chief's answer and the model change event.
  if (typeof result.answer === 'string' && result.answer) return '';
  if (result.agentId && result.from && result.to) return result.pending ? '当前轮次结束后切换型号' : '';
  if ((args[0] === 'message' || (args[0] === 'auto' && result.messageId)) && result.agentId) {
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
  if (args[0] === 'worktree' && args[1] === 'discard' && result.worktree?.worktreeId) {
    const kept: string[] = result.keptBranches ?? (result.keptBranch ? [result.keptBranch] : []);
    return result.worktree.worktreeId + ' · 副本已丢弃' + (kept.length ? '。未合并的改动' +
      (result.savedChanges ? '（含未提交的部分）' : '') + '保存在分支 ' + kept.join('、') + '，不需要时运行 git branch -D ' + kept.join(' ')
      : '，没有未合并的改动') + (result.workBranch ? '。副本最后在分支 ' + result.workBranch + ' 上工作，该分支保持不变' : '') +
      (result.deletedIgnored ? '。已删除 ' + result.deletedIgnored + ' 项被忽略的文件或目录' : '');
  }
  if (args[0] === 'changes' && result.projectId) return changesText(result);
  if (args[0] === 'task' && args[1] === 'scratch' && result.repoWrite === false)
    return args[2] + ' · 本地仓库只读';
  if (args[0] === 'task' && args[1] === 'pause' && typeof result.paused === 'boolean') {
    return args[2] + (result.paused ? ' · 已暂停' : ' · 当前状态无法暂停');
  }
  if (args[0] === 'task' && args[1] === 'resume' && Array.isArray(result.evaluations)) {
    return args[2] + ' · 已处理恢复请求，请在任务列表查看进度';
  }
  if (result.taskId && result.status) return result.taskId + ' · ' + (waveLabels[result.status] ?? result.status);
  if (result.project?.projectId) return '项目 ' + result.project.projectId + ' · ' + result.project.status;
  if (result.worker?.agentId) return '已添加成员 ' + result.worker.agentId;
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
  const current=group.filter(t=>!t.replacedBy);
  const pending=current.filter(t=>!finished(t));
  const active=pending.filter(t=>t.status==='running');
  const waiting=pending.filter(t=>t.status!=='running'&&!t.attention&&!['awaiting_review','awaiting_human','needs_reconciliation'].includes(t.status));
  const attention=group.some(t=>t.attention)||pending.some(t=>['awaiting_review','awaiting_human','needs_reconciliation'].includes(t.status));
  const {exceptions}=outcome;
  const history=interruptionLabel(outcome.interruptions);
  const control=root.goalControl ?? {paused:false,revision:0};
  const paused=!!pending.length && control.paused;
  const runningMembers=control.running??[...new Set(active.map(t=>t.assignee))];
  const uncertainMembers=control.uncertain??[];
  const label=paused ? (runningMembers.length?'暂停中':uncertainMembers.length?'已暂停 · 停止待核对':'已暂停') : attention && pending.length ? '待处理' : active.length ? '进行中' : pending.length ?
    (pending.every(t=>t.status==='paused')?'已暂停':'等待中') :
    root.goalIssue==='cancelled'||current.every(t=>t.status==='cancelled') ? '已取消' :
    outcome.failed ? '失败' : root.goalIssue==='planning_interrupted' ? '派单中断' :
    outcome.partial ? '部分交付' : group.some(t=>t.attention?.verify) ? '合并待复验' :
    exceptions.length ? '已交付 · 验收有例外' : '已交付';
  const recent=current.filter(t=>finished(t)).sort((a,b)=>b.updatedAt-a.updatedAt);
  const highlights=[...new Set([...group.filter(t=>t.attention),...active,...pending,...recent.filter(t=>t.required && t.status==='failed'),...recent.filter(t=>exceptions.includes(t.taskId)),...recent])]
    .slice(0,5).map(t=>t.taskId);
  return {waveId,rootId:root.taskId,label,history,paused,controlRevision:control.revision,
    runningMembers,uncertainMembers,exceptions:exceptions.length,open:!!pending.length,title:(root.goalTitle || root.title).replace(/\s+/g,' ').slice(0,120),
    started:group.reduce((v,t)=>Math.min(v,t.createdAt),root.createdAt),
    updated:group.reduce((v,t)=>Math.max(v,t.updatedAt),root.updatedAt),
    delivered:current.filter(t=>t.status==='succeeded').length,total:current.length,
    active:runningMembers.length,members:new Set(group.map(t=>t.assignee)).size,
    waiting:waiting.length,highlights};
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

/**
 * Who asks, and the rest of the request word for word. Only the opening `member · ` and the read-only notice are taken
 * off: a command of several lines may hold any words, so nothing else of it is read as a label.
 */
export function approvalParts(summary = '', members: readonly string[] = []) {
  const [first = '', ...rest] = summary.split('\n');
  const parts = first.split(' · ');
  const outside = parts[0] === '只读会话申请在沙箱外执行';
  if (outside) parts.shift();
  const member = parts.length > 1 && members.includes(parts[0]!) ? parts.shift()! : '';
  return { outside, member, text: [parts.join(' · '), ...rest].join('\n') };
}
