import { randomUUID } from 'node:crypto';
import { userPaused } from './goal-control.js';
import type { AgentPrincipal } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, deny, invalid, required } from '../support.js';
import { canWriteTask, givesOpinion, writeRoot } from './write-scope.js';
import { currentJob } from './jobs.js';
import { requirement } from './resources.js';

type State = 'saving'|'saved'|'waiting'|'offered'|'accepted'|'declined'|'resumed'|'transferred'|'completed';
export type Checkpoint = {
  id:string; taskId:string; revision:number; attemptId:string; author:string; at:number; text:string;
  state:State; recipient?:string; generation?:number; wakeBy?:string;
  pending?:string[]; decision?:string; decidedBy?:string; decidedAt?:number;
};
export const checkpoint = (store:WorkspaceStateStore,id:string)=>store.getSetting<Checkpoint>('checkpoint:'+id);

function record(store:WorkspaceStateStore,t:StoredTask,point:Checkpoint) {
  store.setSetting('checkpoint:'+t.taskId,point);
  store.appendEvent('task.checkpoint',{waveId:t.waveId,taskId:t.taskId,attemptId:point.attemptId,
    checkpointId:point.id,state:point.state,author:point.author,recipient:point.recipient,decidedBy:point.decidedBy});
  return point;
}

function children(store:WorkspaceStateStore,t:StoredTask) {
  return store.listTasks({waveId:t.waveId}).filter(child=>child.helper?.parent===t.taskId &&
    child.helper.parentRevision===t.revision && !['succeeded','failed','cancelled','timed_out'].includes(child.status));
}

// Three things decide a handoff: the recipient takes the task on in its own session, a review stays independent of its
// author, and the write scope stays as it was. Members that wait for each other are reported to Chief, never refused.
function validateRecipient(store:WorkspaceStateStore,t:StoredTask,who:string) {
  const recipient=required(store.getPrincipal(who),'Member',who);
  if (!recipient.active || who===t.assignee || (recipient.role==='worker' && recipient.projectId!==t.projectId))
    deny('接手人须为另一名在职成员');
  if (store.getPrincipal(t.assignee)?.role!=='worker') deny('Chief 的协调任务不移交');
  if (t.helper?.reviewOf?.author===who) deny('评审人必须独立于被审作者');
  if (t.repoWrite!==false && !givesOpinion(store,t)) {
    const source=required(store.getPrincipal(t.assignee),'Member',t.assignee);
    const dir=writeRoot(source,t);
    const transfer={...t,assignee:who};
    if (!dir || dir!==writeRoot(recipient,transfer)||!canWriteTask(store,transfer,recipient,dir))
      deny('接手不得改变原目录授权');
  }
  return recipient;
}

export function saveCheckpoint(store:WorkspaceStateStore,task:StoredTask,attemptId:string,text:string,
    recipient?:string,wakeBy?:string) {
  if (!text.trim()||text.length>8000) invalid('INVALID_PROGRESS','请用 1 至 8000 字记录进度、证据、外部作业和下一步');
  // The last word of a turn counts: saved progress replaces a report or progress saved earlier in it.
  store.setSetting('submission:'+attemptId,undefined);
  if (recipient && wakeBy) invalid('INVALID_PROGRESS','移交和约定唤醒人只能选择一项');
  const target=recipient ? validateRecipient(store,task,recipient) : undefined;
  if (wakeBy) {
    const actor=store.getPrincipal(wakeBy);
    if (!actor?.active || actor.agentId===task.assignee || (actor.role!=='chief' &&
        !store.listTasks({waveId:task.waveId}).some(t=>t.assignee===wakeBy))) deny('只能由同目标同伴或 Chief 通知继续');
  }
  return record(store,task,{id:'cp-'+randomUUID(),taskId:task.taskId,revision:task.revision,attemptId,
    pending:recipient?children(store,task).map(c=>c.taskId):undefined,
    author:task.assignee,text:text.trim(),at:store.now(),state:'saving',recipient,wakeBy,generation:target?.generation});
}

export function checkpointPrompt(store:WorkspaceStateStore,t:StoredTask) {
  const point=checkpoint(store,t.taskId);
  if (!point || point.revision!==t.revision) return '';
  const job=currentJob(store,t.taskId);
  return ' | 原进度与接手记录（不是新授权）'+JSON.stringify({from:point.author,progress:point.text,
    instruction:point.decision,by:point.decidedBy,resources:requirement(store,t.taskId),
    job:job?.attemptId===point.attemptId ? job : undefined})+
    '。先核对实际版本、外部作业及未完成项，只继续剩余工作。';
}

function settle(store:WorkspaceStateStore,task:StoredTask,p:Checkpoint) {
  // A peer can accept while the outgoing member is finishing. Ownership only
  // changes inside the transaction that has proved the old writer stopped.
  if (store.listExecutionIntents({taskId:task.taskId}).some(i=>
      ['dispatched','pending_dispatch','needs_reconciliation'].includes(i.status)) ||
      store.listDirectoryLocks().some(l=>l.taskId===task.taskId)) return p;
  if (p.state==='accepted' && p.recipient) {
    const next=validateRecipient(store,task,p.recipient);
    if (next.generation!==p.generation) conflict('STALE_MEMBER','接手人已变化');
    if (store.listUserInputs({taskId:task.taskId,status:'pending'}).length ||
        store.pendingTaskInputs(task.taskId,task.revision,task.assignee).length) deny('先处理原任务未收到的用户指示');
    if(children(store,task).some(c=>!p.pending?.includes(c.taskId)))deny('移交范围已变化，请重新确认');
    const t=store.transfer(task,p.recipient);
    p=record(store,t,{...p,state:'transferred',revision:t.revision});
  } else if (p.state==='accepted') p=record(store,task,{...p,state:'resumed'});
  if (p.state==='transferred' || p.state==='resumed') {
    const held=userPaused(store,task);
    if (!held && store.getSetting('pausedBy:'+task.taskId)==='agent:chief') {
      store.setSetting('pausedBy:'+task.taskId,undefined);
      store.setSetting('userPaused:'+task.taskId,undefined);
    }
    const status=task.prePauseStatus==='waiting_dependency'?'waiting_dependency':'ready';
    store.updateTask(task.taskId,held?{prePauseStatus:status}:{status,prePauseStatus:null,pausedAt:null});
  }
  return p;
}

/** A report later in the same turn replaces the progress saved in it. */
export function dropCheckpoint(store:WorkspaceStateStore,t:StoredTask,attemptId:string) {
  const p=checkpoint(store,t.taskId);
  if (p?.attemptId!==attemptId) return;
  store.setSetting('checkpoint:'+t.taskId,undefined);
  store.appendEvent('task.checkpoint',{waveId:t.waveId,taskId:t.taskId,attemptId,checkpointId:p.id,state:'completed',author:p.author});
}

export function markSaved(store:WorkspaceStateStore,t:StoredTask,p:Checkpoint) {
  return record(store,t,{...p,state:'saved'});
}

// Waiting for a colleague is voluntary. Report a cycle without changing
// anyone's assignment or clearing either member's reason for waiting.
function reportCycle(store:WorkspaceStateStore,task:StoredTask,point:Checkpoint) {
  const first=point.wakeBy??point.recipient;
  if(!first)return;
  const links=new Map<string,string[]>();
  for (const t of store.listTasks({waveId:task.waveId,status:'paused'})) {
    const other=checkpoint(store,t.taskId);
    if(!other || other.revision!==t.revision || !['waiting','offered'].includes(other.state)) continue;
    const next=other.wakeBy??other.recipient;
    if(next) links.set(t.assignee,[...(links.get(t.assignee)??[]),next]);
  }
  const queue=[first],seen=new Set<string>();
  for(const member of queue) {
    if(member===point.author) {
      store.appendEvent('wave.control_report',{agentId:'chief',waveId:task.waveId,
        text:point.author+' 与同伴互相等待，进度已保留。请协调 '+task.taskId+' 的复验或接手人。'});
      return;
    }
    if(seen.has(member))continue;
    seen.add(member);
    queue.push(...(links.get(member)??[]));
  }
}

export function parkCheckpoint(store:WorkspaceStateStore,task:StoredTask,p:Checkpoint) {
  const waiting=store.listWaitGroups({taskId:task.taskId,status:'collecting'}).some(g=>g.taskRevision===task.revision);
  const t=store.updateTask(task.taskId,{status:'paused',pausedAt:task.pausedAt,
    prePauseStatus:waiting?'waiting_dependency':'ready'});
  if (p.state==='saving') p=record(store,t,{...p,state:p.recipient?'offered':'waiting'});
  if(p.state==='waiting' || p.state==='offered')reportCycle(store,t,p);
  if(p.state==='accepted') {
    // Losing an assignee or receiving an instruction cannot undo a known stop.
    try { return store.transaction(()=>settle(store,t,p)); }
    catch { return record(store,t,{...p,state:'declined',decision:'接手条件已改变，需负责人重新核对'}); }
  }
  return p;
}

export function decideCheckpoint(store:WorkspaceStateStore,actor:AgentPrincipal,waveId:string,id:string,
    checkpointId:string,action:'accept'|'decline'|'resume',note:string) {
  const t=required(store.getTask(id),'Task',id);
  const p=checkpoint(store,id);
  if (!p || p.id!==checkpointId || p.revision!==t.revision || p.author!==t.assignee ||
      t.waveId!==waveId || store.getWave(waveId)?.cancelledByUser ||
      !['running','paused'].includes(t.status) || !['saving','waiting','offered','declined'].includes(p.state))
    conflict('STALE_CHECKPOINT','进度记录已失效或不属于当前目标');
  if (store.getSetting('stopReview:'+id)) deny('旧执行已停止，等待 Chief 用 agora_task 决定是否恢复');
  if(action==='resume') {
    if (p.recipient && p.state!=='declined') deny('请先由接手人决定是否接受');
    if (actor.agentId!==p.author && actor.agentId!==p.wakeBy && actor.role!=='chief') deny('只有约定的唤醒人或 Chief 可以通知继续');
  } else if (!p.recipient || p.recipient!==actor.agentId || p.generation!==actor.generation || p.state==='declined')
    deny('只有本次受邀的成员可决定是否接手');
  if (!note.trim() || note.length>2000) invalid('INVALID_PROGRESS','请简述决定和依据');
  const accepted=record(store,t,{...p,state:action==='decline'?'declined':'accepted',decision:note,
    ...(action==='resume' && {recipient:undefined}),decidedBy:actor.agentId,decidedAt:store.now()});
  return settle(store,t,accepted);
}

export function resumeCheckpoint(store:WorkspaceStateStore,t:StoredTask,decidedBy:string) {
  const p=checkpoint(store,t.taskId);
  if(!p || p.revision!==t.revision || !['offered','waiting','declined'].includes(p.state)) return;
  record(store,t,{...p,state:'resumed',decidedAt:store.now(),decidedBy});
}
