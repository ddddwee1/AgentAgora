import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { parse } from 'yaml';
import type { KnowledgeCase, KnowledgePolicy } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { libraryHome, libraryRegistry } from '../library-registry.js';
import { unsafeKnowledge } from './material.js';
import { deny } from '../support.js';

type Fields = Record<string,string>;
export type Verification = {
  spec:KnowledgeCase; script:string; ref:string; sourceId:string; origin:string; head:string;
};
export type Receipt = {
  caseId:string; status:'passed'|'failed'|'untested'; env:Fields; input:string;
  criterion:string; metric:string; value:number;
};
export type Observation = {attemptId:string; version:string|null; receipt?:Receipt; ok:boolean};

function fields(value:unknown):value is Fields {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.values(value).every(v=>typeof v==='string' && v.trim() && v.length<=160);
}
const matches=(actual:Fields,expected:Fields)=>Object.entries(expected).every(([k,v])=>Object.hasOwn(actual,k) && actual[k]===v);

// The article may only narrow a pre-authorized choice. Never interpret commands from prose.
export function requirement(content:string|null, rules?:KnowledgePolicy, selection?:unknown) {
  if (!content || !/^---\r?\n/.test(content)) return;
  const header=content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const invalid={gap:'未实测，检查文首 requires 格式'};
  if (!header || header.length>8192) return /^requires\s*:/m.test(content) ? invalid : undefined;
  let needs:unknown, evidence:unknown;
  try {
    const meta=parse(header,{maxAliasCount:0});
    needs=meta?.requires;
    evidence=meta?.externalEvidence;
  }
  catch { return /^requires\s*:/m.test(header) ? invalid : undefined; }
  const external=fields(evidence) && evidence.source && evidence.input ? {source:evidence.source,input:evidence.input} : undefined;
  if (evidence!==undefined && !external) return {gap:'外部证据缺少来源或输入'};
  if (needs===undefined) return external ? {external,gap:'外部证据待人工核对'} : undefined;
  if (!fields(needs) || !Object.keys(needs).length) return invalid;
  const {case:id,input,...env}=needs;
  const options=rules?.cases?.filter(c=>(!id || c.id===id) && (!input || c.input===input) && matches(c.expects,env)) ?? [];
  const selected=selection===undefined ? options : options.filter(c=>c.id===selection);
  if (options.length===1 && !selected.length) return {external,gap:'未实测，指定用例与要求不匹配'};
  if (selected.length===1) return {external,spec:selected[0]!};
  return {external,gap:options.length ? '待选择，用 --case 指定 '+options.map(c=>c.id).join(' / ') : '未实测，没有匹配的登记用例'};
}

export function verifyRegistration(store:WorkspaceStateStore, task:StoredTask, v:Verification) {
  const {rules,sources}=libraryRegistry(libraryHome(),store.workspaceId,task.projectId);
  const project=store.getProject(task.projectId);
  if (project?.status!=='active' || project.epoch!==task.projectEpoch || project.rootDir!==store.getSetting('root') ||
      !sources.some(s=>s.id===v.sourceId && s.origin===v.origin) ||
      !rules?.cases?.some(c=>JSON.stringify(c)===JSON.stringify(v.spec)) ||
      store.getSetting<Record<string,string>>('local.checks')?.[v.spec.check]!==v.script ||
      store.getSetting<{name:string}>('resource:'+task.taskId)?.name!==v.spec.resource.normalize('NFC') ||
      store.getSetting<string[]>('org.frozen')?.includes(task.projectId)) deny('验证用例或授权已变更');
}

// Read one bounded ordinary file before the private check directory is removed.
// A zero exit code without a matching, measurable receipt cannot establish a pass.
export function readReceipt(file:string,spec:KnowledgeCase):Receipt|undefined {
  try {
    const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const bytes=Buffer.alloc(8193);
    let text:string;
    try {
      const stat=fstatSync(fd);
      if (!stat.isFile() || stat.nlink!==1 || stat.size>8192 || readSync(fd,bytes)!==stat.size) return;
      text=bytes.toString('utf8',0,stat.size);
    } finally { closeSync(fd); }
    if (unsafeKnowledge('receipt',text)) return;
    const {caseId,status,env,input,criterion,metric,value}=JSON.parse(text);
    if (caseId!==spec.id || !['passed','failed','untested'].includes(status) || !fields(env) ||
        ![input,criterion,metric].every(v=>typeof v==='string' && v.trim() && v.length<=256) || !Number.isFinite(value)) return;
    const {limit}=spec;
    const applicable=matches(env,spec.expects) && (!spec.input || spec.input===input) && (!limit || metric===limit.metric);
    const outside=limit && (limit.op==='<=' ? value>limit.value : value<limit.value);
    return {caseId,env,input,criterion,metric,value,status:!applicable || status==='untested' ? 'untested' : outside ? 'failed' : status};
  } catch { return; } // Missing, malformed or linked receipts are unverified.
}
