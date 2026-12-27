import type { TokenUsageBreakdown, UsageSnapshot, WorkProgress } from '@agora/protocol';
import type { WorkspaceStateStore } from '../store/state-store.js';

// Engine-specific counters. A provider's session cumulative value is never summed as a turn.
export function recordProgress(store: WorkspaceStateStore, taskId: string | undefined, engine: string,
  elapsedMs: number, usage?: UsageSnapshot, modelId?:string) {
  for (const key of ['usage:workspace', ...(taskId ? ['usage:task:' + taskId] : [])]) {
    const data: WorkProgress = store.getSetting<WorkProgress>(key) ?? { turns: 0, elapsedMs: 0, engines: {} };
    data.turns++;
    data.elapsedMs += Math.max(0, elapsedMs);
    const targets = [data.engines[engine] ??= {turns:0}];
    if (key === 'usage:workspace' && modelId)
      targets.push((data.models ??= {})[engine+'/'+modelId] ??= {turns:0});
    for (const model of targets) {
      model.turns++;
      model.elapsedMs = (model.elapsedMs ?? 0) + Math.max(0,elapsedMs);
      if (usage?.turnUsage) {
        const actual: TokenUsageBreakdown = usage.turnUsage;
        // Codex includes cache hits in input. AGY reports them separately.
        if (actual.inputTokens != null && (engine!=='codex-app-server' || actual.cachedInputTokens!=null)) {
          const fresh=actual.inputTokens-(engine==='codex-app-server' ? actual.cachedInputTokens! : 0);
          if (fresh>=0) model.freshInputTokens=(model.freshInputTokens ?? 0)+fresh;
        }
        for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens','reasoningOutputTokens'] as const) {
          if (actual[k] !== undefined) model[k] = (model[k] ?? 0) + actual[k];
        }
      }
      if (usage?.contextUsedTokens != null) {
        model.contextUsedTokens = usage.contextUsedTokens;
        model.contextWindowSize = usage.contextWindowSize;
      }
    }
    store.setSetting(key, data);
  }
}

// Only these labels reach the timeline. Never retain a shell command, URL,
// credential, file path, raw tool response or reasoning text for display.
export function operation(name:string, input?:unknown) {
  const tool = name.match(/^(?:Run mcp_agora_|agora::|mcp__agora__|Run )?(agora_(?:board|context|library|collaborate|check|commit|handoff|configure))$/)?.[1];
  if (tool) return tool;
  const raw=input && typeof input==='object' ? input as Record<string,unknown> : {};
  const text=[name,raw.command,raw.CommandLine,raw.cmd].filter(x=>typeof x==='string').join(' ');
  if (/\b(scp|rsync|sftp)\b/i.test(text)) return '传输文件';
  const remote=/\bssh\b/.test(text);
  const step=/\b(pytest|ctest|vitest|test|verify|tests|unittest|test_\w+\.py)\b/i.test(text) ? '运行测试' :
    /\b(cmake|build|make|ninja|tsc|cargo|g\+\+|gcc)\b/i.test(text) ? '编译构建' :
    /\b(git)\b/i.test(text) ? '版本管理' : '';
  if (remote) return '远端'+(step||'执行');
  if (step) return step;
  // Claude Code names its tools by one word.
  if (/file_change|apply_patch|write_file|edit_file|^(?:Write|Edit|MultiEdit|NotebookEdit)$/i.test(name)) return '修改文件';
  if (/^(?:file |read_file|view_file|rg |cat |grep )|^(?:Read|Glob|Grep|WebSearch|WebFetch)$/i.test(name)) return '查阅资料';
  return '工具执行';
}

export function failureCategory(message?:unknown) {
  const s=typeof message==='string'?message:'';
  if (/sandbox-exec:\s*sandbox_apply:\s*Operation not permitted/i.test(s)) return '系统沙箱启动失败';
  if (/POLICY_FORBIDDEN|permission denied|EACCES|无权限/i.test(s)) return '权限受限';
  if (/not found|ENOENT|未找到/i.test(s)) return '资源缺失';
  if (/INVALID_|invalid argument|参数/i.test(s)) return '参数不符';
  if (/timeout|timed out|超时/i.test(s)) return '超时';
  return '执行失败';
}
