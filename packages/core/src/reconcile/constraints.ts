import type { ExecutionIntent } from '@agora/protocol';
import type { WorkspaceStateStore, StoredTask } from '../store/state-store.js';
import { computePayloadHash } from '../store/sql-store.js';
import { conflict, deny, required } from '../support.js';

export type Decision = { id: string; limit: string | null };
export type Supplement = {
  id: string; text: string; scope?: string; messageId?: string; recipient?: string;
  automatic?: boolean; delivery?: string; attemptId?:string; generation?:number; at?:number;
};
type Carry = {
  items: Supplement[]; member: string; generation: number; revision: number;
  pending: boolean;
};
const key = (taskId: string) => 'userLimits:' + taskId;
const get = (store: WorkspaceStateStore, task: StoredTask) => store.getSetting<Carry>(key(task.taskId));

export function userPaused(store: WorkspaceStateStore, task: StoredTask) {
  return store.getSetting<boolean>('userPaused:' + task.taskId) ??
    ((task.status==='paused'||task.status==='needs_reconciliation') && task.pausedAt != null && !store.getSetting<{blockedAt?:number}>('autoTree:' + task.taskId)?.blockedAt);
}

// A later turn can fail after a prior one received a steer or answer. Recover
// the entire task, excluding the original of each already reviewed constraint.
function userInputs(store:WorkspaceStateStore,task:StoredTask,current?:string,clean=false) {
  const items:Supplement[]=[];
  const member=store.getPrincipal(task.assignee);
  for (const d of store.taskUserDeliveries(task.taskId)) {
    if (!d.leaseAttemptId || store.disposed(d.messageId,d.recipientAgentId)) continue;
    items.push({id:'message:'+d.messageId,text:d.body,scope:d.scope,messageId:d.messageId,recipient:d.recipientAgentId,
      delivery:d.status,attemptId:d.leaseAttemptId,generation:d.generation,at:d.createdAt,
      automatic: clean && d.leaseAttemptId===current && d.status!=='confirmed' && !!member?.active &&
        task.assignee===d.recipientAgentId && member.generation===d.generation && member.allowedScopes.includes(d.scope)});
  }
  for (const u of store.listUserInputs({taskId:task.taskId,status:'answered'})) {
    if (!u.deliveredAttemptId || store.getAttempt(u.deliveredAttemptId)?.taskId!==task.taskId || !u.answeredBy?.startsWith('user:') ||
        store.getSetting('disposedInput:'+u.inputId)) continue;
    const to=store.getSetting<{recipient:string;generation:number}>('answerRecipient:'+u.inputId);
    items.push({id:'input:'+u.inputId,...to,at:u.updatedAt,text:JSON.stringify({questions:u.questions,answers:u.answers}),
      automatic:clean && u.deliveredAttemptId===current && (!to || (to.recipient===task.assignee && to.generation===member?.generation)),attemptId:u.deliveredAttemptId,delivery:'answered'});
  }
  return items;
}

export function supplements(store:WorkspaceStateStore,intent:ExecutionIntent,task:StoredTask,dispatched:boolean) {
  const items=new Map<string,Supplement>();
  for (const i of get(store,task)?.items??[]) items.set(i.id,i);
  for (const i of userInputs(store,task,intent.attemptId,!dispatched||intent.stopEvidence==='stopped_clean'))
    if (!items.has(i.id)) items.set(i.id,i);
  return [...items.values()];
}

function reserve(store:WorkspaceStateStore,item:Supplement) {
  if (item.messageId && item.recipient) store.setSetting('disposed:'+JSON.stringify([item.messageId,item.recipient]),true);
  if (item.id.startsWith('input:')) store.setSetting('disposedInput:'+item.id.slice(6),true);
}

function binding(store:WorkspaceStateStore, task:StoredTask) {
  const p = store.getPrincipal(task.assignee);
  return {member:task.assignee,generation:p?.generation ?? -1,revision:task.revision};
}

export function constraintReview(store:WorkspaceStateStore,task:StoredTask) {
  const record=get(store,task);
  const person=store.getPrincipal(task.assignee);
  // A recipient can be replaced even if this task was never reconciled. Derive
  // those pending decisions from durable deliveries, including on old databases.
  const changed=userInputs(store,task).filter(i=>(i.delivery==='confirmed'||i.delivery==='answered') &&
    ((!person?.active || i.recipient!==task.assignee || i.generation!==person.generation) ||
     (i.scope && !person.allowedScopes.includes(i.scope))));
  const needsReview = changed.length>0 || !!record && (record.pending || record.revision!==task.revision || record.member!==task.assignee ||
    record.generation!==person?.generation || !person.active ||
    record.items.some(i=>i.scope && !person.allowedScopes.includes(i.scope)));
  const seen=computePayloadHash([store.getSetting('reset.generation'),task.taskId,task.status,task.projectEpoch,
    binding(store,task),person?.allowedScopes,record,changed,store.getSetting('limitsVersion:'+task.taskId)]);
  return {items:[...(record?.items??[]),...changed],needsReview,seen};
}

export function checkConstraints(store: WorkspaceStateStore, task: StoredTask) {
  if (constraintReview(store,task).needsReview) return '需在本机确认用户补充';
}

// Only operator-authored restrictions are carried. The delivery history remains truthful.
export function resolveLimits(store:WorkspaceStateStore, task:StoredTask, items:Supplement[], decisions?:Decision[]) {
  const manual=items.filter(i=>!i.automatic);
  const selected=new Map(decisions?.map(d=>[d.id,d.limit]));
  if (selected.size!==manual.length || (decisions?.length??0)!==selected.size || manual.some(i=>!selected.has(i.id)))
    conflict('INPUT_REVIEW_REQUIRED','请在本机逐项确认用户补充，清单变化后需重新核对');
  if (!manual.length && !get(store,task)) return;
  const member=store.getPrincipal(task.assignee);
  const kept:Supplement[]=[];
  for (const item of manual) {
    const limit=selected.get(item.id);
    if (limit!=null) {
      if (!limit.trim() || !member?.active || (item.scope && !member.allowedScopes.includes(item.scope)))
        deny('请核对接收人、频道和限制内容');
      const text=limit.trim();
      kept.push({...item,text,automatic:false,at:text===item.text?item.at:undefined});
    }
    reserve(store,item);
  }
  // Re-confirming unchanged text preserves its place. An edit is a new decision.
  const {createdAt}=store.appendEvent('task.constraints_reviewed',{taskId:task.taskId,revision:task.revision,kept:kept.length});
  for (const item of kept) item.at??=createdAt;
  store.setSetting(key(task.taskId),kept.length?{...binding(store,task),items:kept,pending:false}:undefined);
  store.setSetting('limitsVersion:'+task.taskId,(store.getSetting<number>('limitsVersion:'+task.taskId)??0)+1);
}

export function deferLimits(store:WorkspaceStateStore,task:StoredTask,items:Supplement[]) {
  for (const item of items) reserve(store,item);
  if (items.length) store.setSetting(key(task.taskId),{...binding(store,task),items:items.map(i=>({...i,automatic:false})),pending:true});
}

export function confirmLimits(store:WorkspaceStateStore, taskId:string, seen:string, decisions:Decision[]) {
  const task=required(store.getTask(taskId),'Task',taskId);
  const review=constraintReview(store,task);
  if (review.seen!==seen || !review.items.length ||
      store.listExecutionIntents({taskId}).some(i=>i.status==='needs_reconciliation'||i.status==='pending_dispatch'))
    conflict('STALE_INPUTS','任务或输入已变化，请重新查看');
  resolveLimits(store,task,review.items,decisions);
  return {taskId};
}

// A new native session has no earlier context. Keep past input separate from
// the current instruction. Never repeat an action or treat history as approval.
export function carriedPrompt(store:WorkspaceStateStore,task:StoredTask,attemptId:string,fresh:boolean) {
  if (checkConstraints(store,task)) conflict('INPUT_REVIEW_REQUIRED','请先在本机核对用户补充');
  const record=get(store,task);
  if (!fresh) return '';
  const history=userInputs(store,task).filter(i=>i.attemptId!==attemptId &&
    (i.delivery==='answered'||i.delivery==='confirmed'));
  const inputs=[...(record?.items??[]),...history].sort((a,b)=>(a.at??0)-(b.at??0));
  return inputs.length?'\n历史补充按时间从早到晚排列。后来的明确要求优先，本轮要求优先于历史。仅保留有效限制，不重做旧操作、不授予任何权限。'+
    JSON.stringify(inputs.map(i=>({at:i.at,text:i.text}))):'';
}
