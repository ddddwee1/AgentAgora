import { libraryHome, libraryRegistry } from '../library-registry.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import type { Artifact } from '@agora/protocol';
import { digest } from './snapshot.js';
import { unsafeKnowledge } from './material.js';

const key=(id:string,epoch?:number)=>'kb.candidates:'+JSON.stringify([id,epoch]);
type Candidate = {
  id:string; claim:string; scope:string; evidence:string; counterexample:string; relatedId:string;
  taskId:string; revision:number; evidenceRef:string; attemptId:string; version:string;
};

export function captureEnabled(store:WorkspaceStateStore,task:StoredTask) {
  if (task.readOnly || task.repoWrite===false || task.helper?.action==='review' || store.getSetting('kb.wave:'+task.waveId)) return false;
  try { return libraryRegistry(libraryHome(),store.workspaceId,task.projectId).rules?.capture===true; }
  catch { return false; } // Bad local configuration must not prevent normal work.
}

export const lessonPrompt=' | 如有值得复用的发现，可在最终报告完成标记之前另起一行写 0 或 1 条本机候选。'+
  '只写短结论，勿含凭据、绝对路径、原始日志。格式 [[agora:lesson]] {"claim":"结论","scope":"边界","evidence":"依据","counterexample":"反例或疑问","relatedId":"旧知识 ID"}，没有发现则省略。';

export function captureLesson(store:WorkspaceStateStore,task:StoredTask,answer:string|undefined,art:Artifact) {
  if (!answer?.includes('[[agora:lesson]]') || !captureEnabled(store,task)) return;
  const entries=answer.match(/^\[\[agora:lesson\]\][ \t]+.+$/gm);
  if (entries?.length!==1 || entries[0]!.length>2048 || unsafeKnowledge('lesson',entries[0]!)) return;
  let fields;
  try { fields=JSON.parse(entries[0]!.slice('[[agora:lesson]]'.length)); }
  catch { return; } // Invalid optional lessons cannot fail delivery.
  if (!fields || typeof fields!=='object') return;
  const {claim,scope,evidence='',counterexample='',relatedId=''}=fields;
  if (![claim,scope,evidence,counterexample,relatedId].every(s=>typeof s==='string' && s.length<=500) ||
      !claim.trim() || !scope.trim()) return;
  const name=key(task.projectId,task.projectEpoch);
  const id=digest(JSON.stringify([name,task.taskId,task.revision,claim,scope,evidence,counterexample,relatedId]));
  const list=store.getSetting<Candidate[]>(name) ?? [];
  const row:Candidate={id,claim,scope,evidence,counterexample,relatedId,taskId:task.taskId,revision:task.revision,
    attemptId:art.attemptId,evidenceRef:art.artifactId,version:art.versionRef};
  store.setSetting(name,[row,...list.filter(c=>c.taskId!==row.taskId || c.revision!==row.revision)].slice(0,100));
}

export function candidates(store:WorkspaceStateStore,project:string,query:string) {
  const list=store.getSetting<Candidate[]>(key(project,store.getProject(project)?.epoch)) ?? [];
  return list.flatMap(c=>{
    const task=store.getTask(c.taskId), art=store.getArtifact(c.evidenceRef);
    if (!task || task.projectId!==project || task.status!=='succeeded' || task.revision!==c.revision ||
        !art || art.taskId!==c.taskId || art.attemptId!==c.attemptId || !['accepted','delivered'].includes(art.verdict) ||
        store.getAttempt(c.attemptId)?.status!=='succeeded' ||
        ![c.claim,c.scope,c.relatedId,c.counterexample,c.evidence].join(' ').toLowerCase().includes(query)) return [];
    return [{...c,state:c.relatedId && c.counterexample ? '需核对旧知识' : c.evidence ? '候选待核对' : '待补依据'}];
  });
}
