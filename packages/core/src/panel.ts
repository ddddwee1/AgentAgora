import type { AgoraOrchestrator } from './orchestrator.js';
import { required } from './support.js';
import { readSources } from './library.js';
import { constraintReview } from './reconcile/constraints.js';
import { findPendingMergeReacceptanceForTask } from './worktree/reacceptance.js';

type Line={ at:number; label:string; attemptId?:string; seq?:number };

// Only fixed display labels and normalized outcomes cross the relay. A decision
// is not proof of execution, and a project diff is not per-attempt evidence.
const states: Record<string,string>={
  pending:'排队',ready:'可执行',running:'执行中',waiting_dependency:'等待协作',awaiting_human:'等答复',
  awaiting_review:'待补交付',paused:'已暂停',needs_reconciliation:'待核对',succeeded:'成功',cancelled:'取消',
  timed_out:'超时',failed:'失败',stopped_clean:'干净停止',stopped_complete:'执行完整',stopped_partial:'部分执行',
  unknown:'未知',completed:'完成',engine_confirmed:'已送达',closed_unknown:'送达未知',sent_unconfirmed:'等待回执',
  stale_rejected:'旧请求已拒绝',not_sent:'未发送',accept:'保留结果',abort:'中止','retry-clean':'重排',
  deny:'拒绝',allow_once:'允许一次',allow_session:'本会话允许',expired:'已过期',delivered:'已交付',accepted:'已接纳',rejected:'未接纳',
};
const labelOf=(v:unknown)=>states[String(v)]??String(v);
function line(type:string, data:Record<string,unknown>, local:boolean) {
  switch (type) {
    case 'task.updated': return '任务状态 · '+labelOf(data.status);
    case 'task.checked': return '检查'+(local?' '+data.name:'')+(data.passed?' 通过':' 未通过')+(data.cached?' · 复用':'');
    case 'turn.tool_completed': return (local?data.toolName:'工具')+' · '+data.status+
      (typeof data.exitCode==='number'?' · 退出码 '+data.exitCode:'');
    case 'reconciliation.required': return '执行待核对';
    case 'reconciliation.evidence_updated': return '停止证据 · '+labelOf(data.stopEvidence);
    case 'reconciliation.completed': return '执行已核对 · '+labelOf(data.action);
    case 'reconciliation.conflict': return '停止证据冲突 · 请重新核实';
    case 'worktree.merged': return '工作副本已合并';
    case 'worktree.operation_unknown': return '工作副本待核对';
    case 'worktree.operation_reconciled': return '工作副本已核对';
    case 'task.evidence_linked': return '已关联复审或补交';
    case 'task.constraints_reviewed': return local?'已核对补充要求':undefined;
    case 'task.source_read': return local?'已查阅项目资料':undefined;
    case 'model.changed': return '换引擎 · '+data.from+' → '+data.to;
  }
}

export function inspectTask(ws:AgoraOrchestrator,taskId:string,local:boolean,before=Number.MAX_SAFE_INTEGER) {
  const {store}=ws;
  return store.readSnapshot(()=>{
    const task=required(store.getTask(taskId),'Task',taskId);
    const attempts=store.listAttempts(taskId);
    const ids=new Set(attempts.map(a=>a.attemptId));
    const timeline:Line[]=[];
    const events=store.timeline(taskId,before);
    for (const {type,at,data,seq} of events.slice(0,100)) {
      const label=line(type,data,local);
      if (label) timeline.push({at,seq,label,attemptId:typeof data.attemptId==='string'?data.attemptId:undefined});
    }
    if (before===Number.MAX_SAFE_INTEGER) {
      for (const a of attempts) {
        const attemptId=a.attemptId;
        timeline.push({at:a.startedAt,attemptId,label:'开始尝试 · 修订 '+a.taskRevision});
        if (a.endedAt!=null) timeline.push({at:a.endedAt,attemptId,label:(a.status==='needs_reconciliation'?'尝试待核对':'尝试结算 · '+labelOf(a.status))});
      }
      for (const a of store.listApprovals()) {
        if (!a.attemptId || !ids.has(a.attemptId)) continue;
        const by=a.decidedBy==='user:auto'?'自动':a.decidedBy?(local?a.decidedBy:'人工'):'';
        const action=typeof a.decision==='string'?a.decision:a.decision?'已选择':a.decisionState;
        timeline.push({at:a.updatedAt,attemptId:a.attemptId,label:'审批 '+a.approvalId+' · '+by+' '+labelOf(action)+' · '+labelOf(a.deliveryState)+' · 执行结果未关联'});
      }
      for (const a of store.listArtifacts(taskId)) timeline.push({at:a.createdAt,attemptId:a.attemptId,
        label:(task.helper?.action==='review'?'评审':'交付')+' · '+labelOf(a.verdict)+' · '+a.versionRef.slice(0,48)});
    }
    const reviews=store.listExecutionIntents({taskId,status:'needs_reconciliation'}).map(i=>ws.reconciliationManager.inspect(i.intentId));
    const operations=store.listUnsettledWorktreeOperations().filter(op=>
      (op.taskId===taskId||store.getWorktreeRecord(op.worktreeId)?.taskId===taskId) &&
      (op.phase==='unknown'||!ws.worktreeManager.isOperationActive(op.intentId)));
    const merge=findPendingMergeReacceptanceForTask(store,task);
    const panel={
      taskId,revision:task.revision,seq:store.getLatestWorkspaceSeq(),
      timeline:timeline.sort((a,b)=>b.at-a.at||(b.seq??0)-(a.seq??0)),
      before:events.length>100?events[99]?.seq:undefined,
      merge:merge?.mergedCommitSha, operations:operations.map(op=>({id:op.intentId,kind:op.operationType,writeGeneration:op.writeGeneration})),
      recovery:reviews.map(({items,targetDir,...r})=>{
        const requiresLocal=items.some(i=>!i.automatic)||!!(items.length&&r.dispatched);
        return {...r,requiresLocal,...(!local&&requiresLocal?{actions:r.actions.filter(a=>a!=='retry-clean')}:{})};
      })
    };
    if (!local) return panel;
    return {...panel,private:{
      reviews, constraints:constraintReview(store,task),sources:readSources(ws,taskId),
      locks:store.listDirectoryLocks().filter(l=>l.taskId===taskId).map(l=>({target:l.targetDir,generation:l.writeGeneration,status:l.status})),
      resources:store.heldResources().filter(r=>r.taskId===taskId).map(r=>r.name),
      inputs:store.listUserInputs({taskId}).map(i=>({id:i.inputId,status:i.status,attemptId:i.deliveredAttemptId??i.attemptId})),
    }};
  });
}
export type TaskInspection=Extract<ReturnType<typeof inspectTask>,{private:unknown}>;
