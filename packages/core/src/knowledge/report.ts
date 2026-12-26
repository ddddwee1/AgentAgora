import { clippedReply, type WorkspaceStateStore } from '../store/state-store.js';
import { reviewMaterial } from '../runtime/review-material.js';
import { allowedChecks } from '../runtime/checks.js';
import type { Job } from './assessment.js';
import { verifyRegistration, type Observation, type Verification } from './verification.js';

type Opinion={index:number;verdict:'pass'|'test'|'uncertain'|'block';note:string};
function validOpinions(rows:unknown,indices:number[]):rows is Opinion[] {
  return Array.isArray(rows) && rows.length<=indices.length &&
    new Set(rows.map(r=>(r as Opinion)?.index)).size===rows.length &&
    rows.every(r=>r && typeof r==='object' && indices.includes((r as Opinion).index) &&
      ['pass','block','test','uncertain'].includes((r as Opinion).verdict) &&
      typeof (r as Opinion).note==='string' && !!(r as Opinion).note.trim() && (r as Opinion).note.length<=500);
}
function parseOpinions(text:string,indices:number[]):{rows:Opinion[];parseError?:string} {
  if (text.includes(clippedReply)) return {rows:[],parseError:'评审输出被截断，无法解析'};
  const trimmed=text.trim();
  const candidates:string[]=[trimmed.replace(/^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i,'$1')];
  const fenced=[...trimmed.matchAll(/\x60{3}(?:json)?\s*(\[[\s\S]*?\])\s*\x60{3}/gi)].map(m=>m[1]!);
  if (fenced.length===1) candidates.push(fenced[0]!);
  const first=trimmed.indexOf('['), last=trimmed.lastIndexOf(']');
  if (first>=0 && last>first) candidates.push(trimmed.slice(first,last+1));
  for (const raw of new Set(candidates)) {
    try {
      const parsed=JSON.parse(raw);
      if (validOpinions(parsed,indices)) return {rows:parsed};
    } catch { /* try next candidate */ }
  }
  return {rows:[],parseError:'评审输出不是有效的 JSON 裁决数组'};
}

export function assessmentReport(store:WorkspaceStateStore,job:Job,current:boolean,head:string|null) {
  const {waveId,required}=job;
  const wave=store.getWave(waveId);
  const tasks=store.listTasks({waveId});
  const facts=store.deliveryFacts(tasks,waveId);
  const delivery=(taskId:string)=>{
    const task=store.getTask(taskId), fact=facts.get(taskId);
    const art=fact?.artifactId && store.getArtifact(fact.artifactId);
    if (task && art && !fact.interrupted && !fact.replacedBy && ['accepted','delivered'].includes(art.verdict) &&
        !reviewMaterial(store,task,art.attemptId)?.needsReview) return art;
  };
  const reviewers=job.readers.map(({taskId,agentId,engineKind,model,hash,indices,paged})=>{
    const art=delivery(taskId);
    const verified=art && store.getSetting('kb.read:'+art.attemptId)===hash && art.checksPassed!==false;
    const flags=facts.get(taskId)?.assessment;
    const parsed=verified ? parseOpinions(store.readEvidence(art) ?? '',indices) : {rows:[] as Opinion[]};
    return {taskId,agentId,engineKind,model,paged,complete:!!verified,status:store.getTask(taskId)?.status,flags,
      evidenceRef:art?.artifactId,attemptId:art?.attemptId,indices,
      ...(parsed.parseError && {parseError:parsed.parseError}),
      rows:parsed.rows};
  });
  const tests=tasks.flatMap(task=>{
    const v=store.getSetting<Verification>('kb.check:'+task.taskId);
    if (!v) return [];
    const art=delivery(task.taskId);
    const observation=store.getSetting<Observation>('kb.observation:'+task.taskId);
    let stale=head!==v.head || v.ref!==job.ref;
    try {
      verifyRegistration(store,task,v);
      stale ||= allowedChecks(job.root,true)[v.spec.check]!==v.script;
    } catch { stale=true; } // Changed policy or unavailable checkout.
    const receipt=observation?.receipt;
    const passed=observation?.ok && art && observation.attemptId===art.attemptId &&
      observation.version===v.head && receipt?.status==='passed' && art.checksPassed===true;
    const waiting=task.status==='ready' && store.resourceBlocker(task)?.reason;
    const state=stale ? '已过期' : waiting || (task.status==='running' ? '实测中' : passed ? '实测通过' :
      receipt?.status==='failed' ? '实测失败' : '未实测');
    return [{state,caseId:v.spec.id,taskId:task.taskId,resource:v.spec.resource,script:v.script,version:v.head,
      attemptId:observation?.attemptId,evidenceRef:art?.artifactId,receipt,
      ...(!passed && observation?.diagnostic && {diagnostic:observation.diagnostic})}];
  });
  // A completion marker covers the whole batch. It can veto readiness, but it
  // cannot identify which particular article has a counterexample.
  const exception=reviewers.some(r=>r.flags?.some(f=>f!=='passed'));
  const documents=job.documents.map(({path,test,gap,skipped,external},index)=>{
    const opinions=reviewers.filter(r=>r.indices.includes(index)).map(r=>({
      taskId:r.taskId,...r.rows.find(row=>row.index===index)}));
    const measured=tests.find(t=>t.taskId===test);
    const coverage=opinions.filter(o=>o.verdict).length;
    const blocked=opinions.some(o=>o.verdict==='block');
    const uncertain=opinions.some(o=>o.verdict==='uncertain');
    const needs=!!test || opinions.some(o=>o.verdict==='test');
    const verification=gap ?? measured?.state ?? (needs ? '未实测' : '未要求实测');
    const state=!current ? '材料已过期' : blocked ? '有阻断' : skipped||reviewers.some(r=>r.indices.includes(index)&&r.paged&&!r.complete) ? '未覆盖' :
      coverage<required ? '评审未完成' : uncertain ? '待核对' : gap || needs && verification!=='实测通过' ? verification : '本篇通过';
    return {path,state,coverage,opinions,verification,test,external};
  });
  return {waveId,created:job.created,current,status:wave?.status,required,
    ready:current && wave?.status==='succeeded' && !wave.cancelledByUser && !exception && documents.every(d=>d.state==='本篇通过'),
    reviewers:reviewers.map(({rows,...reviewer})=>reviewer),tests,documents};
}
