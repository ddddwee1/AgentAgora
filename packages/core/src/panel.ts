import { coordinationSummary } from './runtime/observations.js';
import { checkpoint } from './runtime/checkpoints.js';
import { currentJob } from './runtime/jobs.js';
import { safeToolHint } from './runtime/progress.js';
import type { AgoraOrchestrator } from './orchestrator.js';
import { required } from './support.js';
import { readSources } from './library.js';

type Line={ at:number; label:string; attemptId?:string; seq?:number };

// Only fixed display labels and normalized outcomes cross the relay. A decision
// is not proof of execution, and a project diff is not per-attempt evidence.
const states: Record<string,string>={
  pending:'排队',ready:'可执行',running:'执行中',waiting_dependency:'等待协作',awaiting_human:'等答复',
  awaiting_review:'待补交付',paused:'已暂停',needs_reconciliation:'待确认停止',succeeded:'成功',cancelled:'取消',
  timed_out:'超时',failed:'失败',deny:'拒绝',allow_once:'允许一次',allow_session:'本会话允许',
  delivered:'已交付',accepted:'已接纳',rejected:'未接纳',
};
const labelOf=(v:unknown)=>states[String(v)]??String(v);
function line(type:string, data:Record<string,unknown>, local:boolean) {
  switch (type) {
    case 'task.checkpoint': return '进度 · '+({saved:'进度已保存',saving:'正在保存',offered:'提议移交',accepted:'接受',declined:'拒绝接手',
      transferred:'完成移交',resumed:'从进度继续',waiting:'等待指示'} as Record<string,string>)[String(data.state)]+' · '+String(data.decidedBy??data.author);
    case 'task.job':return '后台作业 · '+String(data.status);
    case 'task.pause_notice':return '收尾 · '+String(data.state);
    case 'task.inactive':return '暂无新进展 · '+String(data.phase);
    case 'task.message':return '插话 · '+String(data.state);
    case 'task.failure_notice':return '异常已回报 · '+String(data.to);
    case 'resource.assigned':return '已分配 · '+String(data.names);
    case 'task.updated': return '任务状态 · '+labelOf(data.status);
    case 'task.report_requested': return '未收到有效交付，自动补报一次';
    case 'task.engine_retry': return '引擎暂时不可用，自动重试一次';
    case 'task.helper_interrupted': return '成员中断，已通知委派人';
    case 'turn.tool_completed': {
      const hint=safeToolHint(data.reason);
      const name=local || data.toolName==='agora_context' || data.toolName==='agora_collaborate' ? data.toolName : '工具';
      return name+' · '+(hint ?? data.status)+(typeof data.exitCode==='number'?' · 退出码 '+data.exitCode:'');
    }
    case 'reconciliation.required': return '执行中断，待确认停止';
    case 'reconciliation.completed': return data.again===false?'已确认停止':'已确认停止，任务继续';
    case 'approval.answered': return '引擎申请执行 · '+labelOf(data.decision)+(local?' · '+String(data.summary).split('\n',1)[0]:'');
    case 'task.evidence_linked': return '已关联复审或补交';
    case 'task.source_read': return local?'已查阅项目资料':undefined;
    case 'model.changed': return '换引擎 · '+data.from+' → '+data.to;
  }
}

export function inspectTask(ws:AgoraOrchestrator,taskId:string,local:boolean,before=Number.MAX_SAFE_INTEGER) {
  const {store}=ws;
  return store.readSnapshot(()=>{
    const task=required(store.getTask(taskId),'Task',taskId);
    const attempts=store.listAttempts(taskId);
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
        if (a.endedAt!=null) timeline.push({at:a.endedAt,attemptId,label:'尝试结算 · '+labelOf(a.status)});
      }
      for (const a of store.listArtifacts(taskId)) timeline.push({at:a.createdAt,attemptId:a.attemptId,
        label:(task.helper?.action==='review'?'评审':'交付')+' · '+labelOf(a.verdict)+' · '+a.versionRef.slice(0,48)});
    }
    const open=store.listExecutionIntents({taskId,status:'needs_reconciliation'});
    const panel={
      taskId,revision:task.revision,seq:store.getLatestWorkspaceSeq(),coordination:coordinationSummary(store,task),
      timeline:timeline.sort((a,b)=>b.at-a.at||(b.seq??0)-(a.seq??0)),
      before:events.length>100?events[99]?.seq:undefined,
      // Turns whose end nobody saw. Only a person who has looked at this machine can say that they are over.
      interrupted:open.map(i=>({intentId:i.intentId,attemptId:i.attemptId,at:i.updatedAt})),
    };
    if (!local) return panel;
    return {...panel,private:{
      checkpoint:checkpoint(store,taskId),job:currentJob(store,taskId),
      capture:ws.knowledge.history(task.waveId,1)[0],
      sources:readSources(ws,taskId),
      locks:store.listDirectoryLocks().filter(l=>l.taskId===taskId).map(l=>({target:l.targetDir,generation:l.writeGeneration,status:l.status})),
      resources:store.heldResources().filter(r=>r.taskId===taskId).map(r=>r.name),
      inputs:store.listUserInputs({taskId}).map(i=>({id:i.inputId,status:i.status,attemptId:i.deliveredAttemptId??i.attemptId})),
    }};
  });
}
export type TaskInspection=Extract<ReturnType<typeof inspectTask>,{private:unknown}>;
