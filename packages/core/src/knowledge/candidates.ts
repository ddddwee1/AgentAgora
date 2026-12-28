import { logFailure, type Artifact } from '@agora/protocol';
import { libraryHome, libraryRegistry } from '../library-registry.js';
import { lessonLimit, lessonMarker } from '../report-protocol.js';
import { givesOpinion } from '../runtime/write-scope.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { invalid } from '../support.js';
import { digest } from './snapshot.js';
import { queueLessons } from './continuity.js';
import { knowledgeIssues } from './material.js';

const key=(id:string,epoch?:number)=>'kb.candidates:'+JSON.stringify([id,epoch]);
export type CandidateStatus = 'open' | 'dismissed' | 'promoted';
export type Candidate = {
  id:string; claim:string; scope:string; evidence:string; counterexample:string; relatedId:string;
  taskId:string; revision:number; evidenceRef:string; attemptId:string; version:string;
  archive?:string; needsReview?:boolean;
  status?:CandidateStatus; resolutionNote?:string; linkedProposal?:string;
};

export function captureEnabled(store:WorkspaceStateStore,task:StoredTask) {
  if (task.repoWrite===false || task.helper?.action==='review' || givesOpinion(store,task) || store.getSetting('kb.wave:'+task.waveId)) return false;
  try { return libraryRegistry(libraryHome(),store.workspaceId,task.projectId).capture; }
  catch { return false; } // Bad local configuration must not prevent normal work.
}

export const lessonPrompt=' | 如有值得复用的发现，可在最终报告正文之后、完成标记之前写 0 至 '+lessonLimit+' 条本机候选，每条独占一行，不加代码块。'+
  '只写短结论，勿含凭据、绝对路径、原始日志。格式 '+lessonMarker+' {"claim":"结论","scope":"边界","evidence":"依据","counterexample":"反例或疑问","relatedId":"旧知识 ID"}，没有发现则省略。';

export function captureLesson(store:WorkspaceStateStore,task:StoredTask,entries:readonly string[],art:Artifact) {
  if (!entries.length || !captureEnabled(store,task)) return;
  const name=key(task.projectId,task.projectEpoch);
  const existing=store.getSetting<Candidate[]>(name) ?? [];
  const added:Candidate[]=[];
  for (const line of entries.slice(0,lessonLimit)) {
    if (line.length>2048) { logFailure('knowledge','忽略过长的本机候选')(new Error('length>2048')); continue; }
    const issues=knowledgeIssues('lesson',line);
    if (issues.length) { logFailure('knowledge','忽略未脱敏的本机候选')(new Error(issues.join('、'))); continue; }
    let fields;
    try { fields=JSON.parse(line.slice(lessonMarker.length)); }
    catch (error) { logFailure('knowledge','忽略格式无效的本机候选')(error); continue; }
    if (!fields || typeof fields!=='object') continue;
    const {claim,scope,evidence='',counterexample='',relatedId=''}=fields as Record<string,unknown>;
    if (![claim,scope,evidence,counterexample,relatedId].every(s=>typeof s==='string' && s.length<=500) ||
        !(claim as string).trim() || !(scope as string).trim()) continue;
    const id=digest(JSON.stringify([name,task.taskId,task.revision,claim,scope,evidence,counterexample,relatedId]));
    if (added.some(a=>a.id===id)) continue;
    added.push({id,claim:claim as string,scope:scope as string,evidence:evidence as string,
      counterexample:counterexample as string,relatedId:relatedId as string,
      taskId:task.taskId,revision:task.revision,attemptId:art.attemptId,evidenceRef:art.artifactId,version:art.versionRef,status:'open'});
  }
  if (!added.length) return;
  queueLessons(store,task.projectId,task.projectEpoch??1,added);
  store.setSetting(name,[...added,...existing.filter(c=>c.taskId!==task.taskId || c.revision!==task.revision)].slice(0,100));
}

export function resolveCandidate(store:WorkspaceStateStore,project:string,idOrPrefix:string,status:CandidateStatus,note?:string,linkedProposal?:string) {
  const name=key(project,store.getProject(project)?.epoch);
  const list=store.getSetting<Candidate[]>(name) ?? [];
  const retained=name.replace('kb.candidates:','kb.retained:');
  const history=store.getSetting<Candidate[]>(retained)??[];
  const target=idOrPrefix.trim().toLowerCase();
  if (!target || target.length<6) invalid('INVALID_CANDIDATE','请提供至少 6 位候选 ID');
  const matches=[...list,...history].filter(c=>c.id===target || c.id.startsWith(target));
  if (!matches.length) invalid('CANDIDATE_NOT_FOUND','未找到对应的本机候选');
  if (matches.length>1) invalid('CANDIDATE_AMBIGUOUS','匹配到多条候选，请提供更长的 ID');
  const chosen=matches[0]!;
  const updated:Candidate={...chosen,status,...(note && {resolutionNote:note.slice(0,300)}),...(linkedProposal && {linkedProposal})};
  store.setSetting(chosen.archive?retained:name,(chosen.archive?history:list).map(c=>c.id===chosen.id ? updated : c));
  queueLessons(store,project,store.getProject(project)?.epoch??1,[updated]);
  return updated;
}

export function candidates(store:WorkspaceStateStore,project:string,query:string,includeResolved=false) {
  const name=key(project,store.getProject(project)?.epoch);
  const list=[...store.getSetting<Candidate[]>(name)??[],...store.getSetting<Candidate[]>(name.replace('kb.candidates:','kb.retained:'))??[]];
  return list.flatMap(c=>{
    const status:CandidateStatus=c.status ?? 'open';
    if (!includeResolved && status!=='open') return [];
    const task=store.getTask(c.taskId), art=store.getArtifact(c.evidenceRef);
    if (!c.archive && (!task || task.projectId!==project || task.status!=='succeeded' || task.revision!==c.revision ||
        !art || art.taskId!==c.taskId || art.attemptId!==c.attemptId || !['accepted','delivered'].includes(art.verdict) ||
        store.getAttempt(c.attemptId)?.status!=='succeeded') ||
        ![c.claim,c.scope,c.relatedId,c.counterexample,c.evidence].join(' ').toLowerCase().includes(query)) return [];
    const state=status==='dismissed' ? '已忽略' : status==='promoted' ? '已整理' :
      c.needsReview ? '归档证据待核对' : c.relatedId && c.counterexample ? '需核对旧知识' : c.evidence ? '候选待核对' : '待补依据';
    return [{...c,status,state}];
  });
}
