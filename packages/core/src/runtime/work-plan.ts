import { DeliverySchema, type Autonomy, type DeliveryStop, type AgentPrincipal, formatAgentActorKey } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { conflict, deny, invalid } from '../support.js';
import { acceptanceContext } from './acceptance.js';
import { pauseRequested } from './goal-control.js';

type Step = {step: DeliveryStop; state:'started'|'done'|'failed'; text:string; at:number};
export interface WorkPlan extends Autonomy {
  owner: string;
  revision: number;
  defaults: Autonomy['delivery'];
  note?: string;
  updatedInTurn?: string;
  steps: Step[];
}

const labels = {verify:'验证',commit:'本地提交',push:'推送',deploy:'部署'};
const order = Object.keys(labels) as DeliveryStop[];
export const workPlan = (store:WorkspaceStateStore,waveId:string) => store.getSetting<WorkPlan>('workPlan:'+waveId);

export function planSummary(plan:WorkPlan,closed=false) {
  const {stopAfter,remote,branch}=plan.delivery;
  const destination = ['push','deploy'].includes(stopAfter) ? (remote?' '+remote+'/'+branch:' 当前唯一上游') : '';
  const last=plan.steps.at(-1);
  const missing=closed && !plan.steps.some(s=>s.step===stopAfter && s.state==='done');
  const finish={verify:'验证后结束，不提交',commit:'本地提交，不推送',push:'推送至'+destination+'，不部署',deploy:'推送至'+destination+' 并部署'};
  return (plan.mode==='unattended'?'无人值守':'自主')+' · '+finish[stopAfter]+
    (plan.note?' · '+plan.note:'')+(last?' · '+labels[last.step]+({started:'待核对',done:'已完成',failed:'失败'})[last.state]:'')+
    (missing && last?.step!==stopAfter?' · '+labels[stopAfter]+'未确认':'');
}

function endpoint(base:Autonomy, args:Record<string,unknown>) {
  const {stopAfter,remote,branch}=args;
  const target=remote===undefined && branch===undefined?base.delivery:{remote,branch};
  return DeliverySchema.parse({...target,stopAfter:stopAfter==='default'?base.delivery.stopAfter:stopAfter});
}

// The assigning conversation decides whether this is a change request. Never infer intent from keywords.
export function beginPlan(store:WorkspaceStateStore, task:StoredTask, prefs:Autonomy|undefined, args:Record<string,unknown>) {
  if (!prefs || task.repoWrite===false || task.helper || workPlan(store,task.waveId)) return;
  const delivery=endpoint(prefs,{...args,stopAfter:args.stopAfter??(args.repoWrite===true?'default':'verify')});
  const plan:WorkPlan={...prefs,delivery,defaults:prefs.delivery,owner:task.taskId,revision:1,steps:[]};
  store.setSetting('workPlan:'+task.waveId,plan);
  store.appendEvent('task.delivery',{waveId:task.waveId,taskId:task.taskId,text:planSummary(plan)});
}

export function chatHint(p?:Autonomy) {
  if(!p) return '';
  const d=p.delivery;
  return ' 工作区'+(p.mode==='unattended'?'无人值守':'自主')+'。明确要求改动时，即使小改动也先 delegate 自己负责交付，传 repoWrite:true、stopAfter=default（'+
    labels[d.stopAfter]+(d.remote?' '+d.remote+'/'+d.branch:'')+'）。本次用户要求优先，用 verify/commit/push/deploy 覆盖终点。查询、盘点和方案不套用交付流程。';
}

export function deliveryContext(store:WorkspaceStateStore,t:StoredTask) {
  const plan=workPlan(store,t.waveId);
  if (!plan) return;
  const responsible=plan.owner===t.taskId;
  if (!responsible && t.assignee!=='chief') return {responsible};
  return {responsible,owner:plan.owner,mode:plan.mode,revision:plan.revision,delivery:plan.delivery,note:plan.note,steps:plan.steps};
}

export function workPrompt(plan:WorkPlan,t:StoredTask,initial:boolean) {
  if (plan.owner!==t.taskId && t.assignee!=='chief') return initial?' | 仅负责本次分工，交付由负责人统一处理。':'';
  const pending=plan.steps.filter(s=>s.state==='started').map(s=>labels[s.step]+' '+s.text);
  return ' | '+planSummary(plan)+(plan.owner===t.taskId?'，你负责交付。':'，由任务 '+plan.owner+' 交付。')+
    (initial?'技术和调度自行决策，只问业务缺口。'+(plan.mode==='unattended'?'先推进其他可行分支，最后汇总问题。':''):'')+
    (pending.length?'先核对未决操作，不可重做 '+pending.join('、'):'');
}

// Store intent before external work. No commands are run or replayed by the daemon.
export function recordDelivery(org:AgoraOrchestrator,actor:AgentPrincipal,commandId:string,
  active:StoredTask|null|undefined,args:Record<string,unknown>) {
  const {store}=org;
  const actorKey=formatAgentActorKey(actor.agentId);
  const waveId=active?.waveId??String(args.waveId??'');
  return store.executeIdempotentCommand({actorKey,commandId,commandType:'work.delivery',payload:{waveId,args},handler:()=>{
    const p=workPlan(store,waveId),wave=store.getWave(waveId);
    if (!p || !wave || wave.cancelledByUser || wave.status!=='running' || (args.waveId!==undefined && args.waveId!==waveId))
      deny('请指定启用工作偏好的当前目标');
    const task=store.getTask(p.owner);
    if (!task || ['succeeded','cancelled','failed','timed_out'].includes(task.status)) deny('原交付任务已结束');
    const text=typeof args.text==='string'?args.text.trim():'';
    if(!text || text.length>400) invalid('INVALID_ARGUMENT','请用 text 简述本次例外或交付证据，最多 400 字');
    if (args.stopAfter!==undefined) {
      if (args.step!==undefined || args.state!==undefined || (actor.role!=='chief' && active?.taskId!==task.taskId) || !org.userAsking(actor.agentId))
        deny('仅按本轮用户要求更新交付终点');
      p.delivery=endpoint(args.stopAfter==='default'?{...p,delivery:p.defaults}:p,args);
      p.note=text;
      p.updatedInTurn=org.getActiveExecutionContextForAgent(actor.agentId)?.turnId;
      p.revision++;
      if(task.assignee!==actor.agentId) org.sendChannelMessage({fromActor:actorKey,toAgentId:task.assignee,
        targetTaskId:task.taskId,waveId,scopeId:task.assignee==='chief'?'root':'project:'+task.projectId,
        body:'本次交付已调整，以此为准。'+planSummary(p)});
    } else {
      if (task.taskId!==active?.taskId || task.assignee!==actor.agentId || task.repoWrite===false || task.status!=='running')
        deny('仅当前交付负责人可记录进度');
      const {state}=args, step=args.step as DeliveryStop;
      if(!order.includes(step) || (state!=='started' && state!=='done' && state!=='failed'))
        invalid('INVALID_ARGUMENT','请指定交付步骤 step 和状态 state');
      if(args.revision!==p.revision) conflict('STALE_TASK','交付约定已更新，请先核对 assignment');
      const last=p.steps.find(s=>s.step===step);
      if(order.indexOf(step)>order.indexOf(p.delivery.stopAfter) && last?.state!=='started') deny('已到本次交付终点');
      if (state==='started') {
        if (store.goalControl(waveId).paused || pauseRequested(store,task.taskId)) deny('用户已暂停');
        if (step==='push' || step==='deploy') {
          const checks=acceptanceContext(store,task);
          if(checks && (checks.total!==checks.passed || checks.open || checks.missing.length))
            deny('必验项尚未通过，请先核对验收结果');
          const needs:DeliveryStop[]=step==='push'?['verify','commit']:['verify','commit','push'];
          if(needs.some(s=>!p.steps.some(r=>r.step===s && r.state==='done'))) deny('请先记录验证、提交和此前交付步骤的成功回执');
        }
        if(p.steps.some(s=>s.state==='started') || last?.state==='done') conflict('DELIVERY_EXISTS','请先核对已执行的步骤，不要重复执行');
      } else if (last?.state!=='started' && step!=='verify' && step!=='commit') {
        deny('推送和部署前请先记录 started，结果未知时先核对');
      }
      p.steps=[...p.steps.filter(s=>s.step!==step),{step,state,text,at:store.now()}];
    }
    store.setSetting('workPlan:'+waveId,p);
    store.appendEvent('task.delivery',{waveId,taskId:task.taskId,agentId:actor.agentId,text:planSummary(p)+(args.step?' · '+text:'')});
    return {revision:p.revision,summary:planSummary(p)};
  }}).result;
}

export function summarizeWaiting(store:WorkspaceStateStore,waveId:string) {
  if(workPlan(store,waveId)?.mode!=='unattended') return;
  const pending=store.listUserInputs({status:'pending',waveId}).filter(i=>i.isBlocking);
  if(!pending.some(i=>!store.getSetting('reminded:'+i.inputId))) return;
  const groups=new Map<string,Set<string>>();
  for (const i of pending) {
    const q=i.questions.map(item=>typeof item==='object' && item && 'question' in item?String(item.question):JSON.stringify(item)).join('、');
    const tasks=groups.get(q)??new Set<string>();
    tasks.add(i.taskId??i.inputId);
    groups.set(q,tasks);
  }
  store.transaction(()=>{
    for(const i of pending)store.setSetting('reminded:'+i.inputId,true);
    store.appendEvent('wave.control_report',{waveId,agentId:'chief',text:'可推进的分支已处理，待答复 '+groups.size+' 项\n'+
      [...groups].map(([q,tasks])=>[...tasks].join('、')+' · '+q).join('\n')});
  });
}
