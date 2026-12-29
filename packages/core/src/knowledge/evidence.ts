import type { KnowledgeConfig } from '@agora/protocol';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { digest } from './text.js';
import { sharingIssue } from './secrets.js';

export type Evidence = {
  taskId:string; revision:number; ref:string; version:string; body:string; negative:boolean;
};

// Discard sensitive lines, commands, log dumps and fenced content before model
// input. Apply the same check to the whole proposed entry before any write.
const restricted=/(?:\b(?:task|att|wave|intent|art)-[\da-f]{8}\b|(?:^|[\s"'\x60(])\/(?:[^\s\/]+\/)+|\b(?:ssh|scp|curl|rsync)\s|https?:\/\/|\b(?:token|secret|password|authorization|api[_-]?key)\s*[:=]|\b(?:traceback|stdout|stderr)\b|仅限本机|禁止分享|不得外传|do not share|confidential)/i;
export function unsafe(text:string) {
  return restricted.test(text) || !!sharingIssue(text);
}

export function excerpt(text:string, max=1800) {
  if (/仅限本机|禁止分享|不得外传|do not share|confidential/i.test(text)) return '';
  let fenced=false;
  const lines:string[]=[];
  for (const line of text.slice(0,12000).split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {fenced=!fenced;continue;}
    if (!fenced && line.trim() && line.length<=1000 && !unsafe(line) &&
        !/^\s*(?:\$ |\[\[agora:|\[?\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}[T ])/i.test(line))
      lines.push(line.trim());
  }
  return lines.join('\n').slice(0,max);
}

export function collectEvidence(store:WorkspaceStateStore,waveId:string,config:KnowledgeConfig) {
  const wave=store.getWave(waveId);
  if (!wave || !config.autoCapture || wave.cancelledByUser || store.goalControl(waveId).paused ||
      !['succeeded','partial_success','failed'].includes(wave.status) ||
      (!config.includeFailures && wave.status==='failed') || store.hasLiveWaveExecution(waveId)) return;
  const tasks=store.listTasks({waveId});
  if (!tasks.length || tasks.some(t=>!['succeeded','failed','cancelled','timed_out'].includes(t.status))) return;
  const facts=store.deliveryFacts(tasks,waveId);
  const entries:Evidence[]=[];
  for(const task of tasks) {
    const {taskId,revision}=task, result=facts.get(taskId);
    if (task.status==='cancelled' || task.status==='timed_out' || result?.replacedBy ||
        store.getSetting('consult:'+taskId) || task.helper?.refused || store.getSetting('engineSwitch:'+taskId)) continue;
    // Evidence from restricted handbooks or private notes stays on the machine.
    const reads=store.getSetting<{source:string}[]>('readPages:'+taskId)??[];
    if (reads.some(page=>page.source!=='kb')) continue;
    const assessment=result?.assessment??[];
    const negative=task.status==='failed' || assessment.includes('failed');
    if (negative && !config.includeFailures) continue;
    if (!negative && assessment.some(v=>v!=='passed')) continue;
    let text='',ref='',version='';
    if (task.status==='succeeded' && result?.artifactId && ['accepted','delivered'].includes(result.deliveryState??'')) {
      const report=store.getArtifact(result.artifactId);
      if (!report) continue;
      text=store.readEvidence(report)??'';
      ref=report.artifactId;
      version=report.versionRef;
    } else if (task.status==='failed') {
      const attempt=store.listAttempts(taskId).at(-1);
      if (!attempt || attempt.taskRevision!==revision || attempt.status!=='failed' ||
          !store.listExecutionIntents({taskId}).some(i=>i.attemptId===attempt.attemptId && i.status==='completed' && i.stopEvidence==='stopped_clean')) continue;
      text=store.failedReport(taskId,attempt.attemptId);
      ref=attempt.attemptId;
    }
    const body=excerpt(text);
    // Trivial work, acknowledgements, plans and unverified assertions don't
    // justify an inference. A reproducible negative result can still qualify.
    if (body.length<48 || !/(复现|实测|验证通过|回归|根因|修复|对照|测量|反例|基准|测试|误差|耗时|benchmark|tested|measured|regression|reproduc|root cause|counterexample|\d+\s*\/\s*\d+)/i.test(body)) continue;
    if (/(尚未|暂未|没有|未能|未做|未跑|未执行|未经|未进行|待)(?:实测|复现|测试|验证|运行)|(?:计划|拟于|准备|打算|下一步|后续将).{0,20}(?:回归|测试|验证|运行|实测)|\b(?:not (?:yet )?(?:tested|verified|run)|plan to (?:test|run|verify))\b/i.test(body) &&
        !/(实测结果|已复现|验证通过|测试通过|对照运行|\d+\s*\/\s*\d+|\d+\s*(?:ms\b|毫秒|秒|%)|tests? passed|reproduced)/i.test(body)) continue;
    if (negative && !/(复现|实测|根因|反例|失败|对照|failed|failure|root cause|reproduc|counterexample)/i.test(body)) continue;
    entries.push({taskId,revision,ref,version,body,negative});
  }
  if (!entries.length) return;
  const key=digest(JSON.stringify([store.workspaceId,store.project.epoch,waveId,entries]));
  // Include the owner's final synthesis and recent workers within a fixed budget.
  const sources=entries.slice(-12);
  const owner=entries.find(x=>store.getTask(x.taskId)?.assignee==='chief');
  if (owner&&!sources.includes(owner)) sources[0]=owner;
  return {key,sources};
}
