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
  criterion?:string; metric?:string; value?:number; metrics?:Record<string,number>;
};
export type Observation = {attemptId:string; version:string|null; receipt?:Receipt; ok:boolean; diagnostic?:string};

export function registeredChecks(store:WorkspaceStateStore, root:string): Record<string,string>|undefined {
  return root===store.getSetting('root')
    ? store.getSetting<Record<string,string>>('local.checks')
    : store.getSetting<Record<string,string>>('local.checks:'+root);
}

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
  if (project?.status!=='active' || project.epoch!==task.projectEpoch ||
      !sources.some(s=>s.id===v.sourceId && s.origin===v.origin) ||
      !rules?.cases?.some(c=>JSON.stringify(c)===JSON.stringify(v.spec)) ||
      registeredChecks(store,project.rootDir)?.[v.spec.check]!==v.script ||
      store.getSetting<{name:string}>('resource:'+task.taskId)?.name!==v.spec.resource.normalize('NFC') ||
      store.getSetting<string[]>('org.frozen')?.includes(task.projectId)) deny('验证用例或授权已变更');
}

// Read one bounded ordinary file before the private check directory is removed.
// A zero exit code without a matching, measurable receipt cannot establish a pass.
export function inspectReceipt(file:string,spec:KnowledgeCase):{receipt?:Receipt;reason?:string} {
  let text:string;
  try {
    const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const bytes=Buffer.alloc(8193);
    try {
      const stat=fstatSync(fd);
      if (!stat.isFile() || stat.nlink!==1 || stat.size>8192 || readSync(fd,bytes)!==stat.size)
        return {reason:'回执文件超出 8 KiB 或非常规文件'};
      text=bytes.toString('utf8',0,stat.size);
    } finally { closeSync(fd); }
  } catch { return {reason:'未生成实测回执文件'}; }
  if (unsafeKnowledge('receipt',text)) return {reason:'回执含未脱敏路径或私密内容'};
  let parsed:Record<string,unknown>;
  try { parsed=JSON.parse(text); } catch { return {reason:'回执 JSON 格式无效'}; }
  const {caseId,status,env,input,criterion,metric,value,metrics}=parsed;
  const limits=[...(spec.limit ? [spec.limit] : []),...(spec.limits ?? [])];
  if (caseId!==spec.id) return {reason:'回执 caseId 与用例不匹配'};
  if (!['passed','failed','untested'].includes(String(status))) return {reason:'回执状态无效'};
  if (!fields(env)) return {reason:'回执缺少有效的 env 字段'};
  if (typeof input!=='string' || !input.trim() || input.length>256) return {reason:'回执缺少有效的 input 字段'};
  const hasMetric=metric!==undefined || value!==undefined || limits.length>0;
  const validMetrics=metrics && typeof metrics==='object' && !Array.isArray(metrics) &&
    Object.entries(metrics).every(([k,v])=>k.trim() && k.length<=48 && typeof v==='number' && Number.isFinite(v))
    ? (metrics as Record<string,number>) : undefined;
  if (metrics!==undefined && !validMetrics) return {reason:'回执 metrics 字段格式无效'};
  if (hasMetric && !validMetrics) {
    if (typeof metric!=='string' || !metric.trim() || metric.length>256 ||
        typeof criterion!=='string' || !criterion.trim() || criterion.length>256 ||
        typeof value!=='number' || !Number.isFinite(value)) return {reason:'回执缺少有效的指标、判据或数值'};
  } else if (criterion!==undefined && (typeof criterion!=='string' || !criterion.trim() || criterion.length>256)) {
    return {reason:'回执 criterion 字段无效'};
  }
  const envMismatch=Object.entries(spec.expects).find(([k,v])=>!Object.hasOwn(env,k) || env[k]!==v);
  if (envMismatch) return {
    receipt:{caseId,env,input,status:'untested',...(criterion ? {criterion:criterion as string} : {}),
      ...(typeof metric==='string' ? {metric} : {}),...(typeof value==='number' ? {value} : {}),...(validMetrics ? {metrics:validMetrics} : {})},
    reason:'环境字段 '+envMismatch[0]+' 不匹配',
  };
  if (spec.input && spec.input!==input) return {
    receipt:{caseId,env,input,status:'untested',...(criterion ? {criterion:criterion as string} : {}),
      ...(typeof metric==='string' ? {metric} : {}),...(typeof value==='number' ? {value} : {}),...(validMetrics ? {metrics:validMetrics} : {})},
    reason:'输入集不匹配',
  };
  const values:Record<string,number>={...(validMetrics ?? {}),...(typeof metric==='string' && typeof value==='number' ? {[metric]:value} : {})};
  for (const lim of limits) {
    if (!Object.hasOwn(values,lim.metric)) return {
      receipt:{caseId,env,input,status:'untested',...(criterion ? {criterion:criterion as string} : {}),
        ...(typeof metric==='string' ? {metric} : {}),...(typeof value==='number' ? {value} : {}),...(validMetrics ? {metrics:validMetrics} : {})},
      reason:'缺少约束指标 '+lim.metric,
    };
    const actual=values[lim.metric]!;
    const outside=lim.op==='<=' ? actual>lim.value : actual<lim.value;
    if (outside) return {
      receipt:{caseId,env,input,status:'failed',...(criterion ? {criterion:criterion as string} : {}),
        ...(typeof metric==='string' ? {metric} : {}),...(typeof value==='number' ? {value} : {}),...(validMetrics ? {metrics:validMetrics} : {})},
      reason:'指标超限 '+lim.metric+'='+actual+'（要求 '+lim.op+' '+lim.value+'）',
    };
  }
  const finalStatus=status as 'passed'|'failed'|'untested';
  return {
    receipt:{caseId,env,input,status:finalStatus,...(criterion ? {criterion:criterion as string} : {}),
      ...(typeof metric==='string' ? {metric} : {}),...(typeof value==='number' ? {value} : {}),...(validMetrics ? {metrics:validMetrics} : {})},
    ...(finalStatus!=='passed' && {reason:finalStatus==='failed' ? '回执报告失败' : '回执报告未测试'}),
  };
}

export function readReceipt(file:string,spec:KnowledgeCase):Receipt|undefined {
  return inspectReceipt(file,spec).receipt;
}
