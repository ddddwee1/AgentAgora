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
  if (/^(?:read_file|view_file|Read|Glob|Grep|WebSearch|WebFetch)\b/i.test(name) || !raw.CommandLine && /^file /i.test(name)) return '查阅资料';
  const command=[raw.command,raw.CommandLine,raw.cmd].find(x=>typeof x==='string');
  const text=String(command ?? name).replace(/\b(?:export\s+)?GIT_SSH_COMMAND=(?:"[^"]*"|'[^']*'|[^\s;]+)/g,'');
  if (/(?:^|[\s;&|/])(?:scp|rsync|sftp)\s/i.test(text)) return '传输文件';
  const remote=/(?:^|[\s;&|/])ssh\s/i.test(text);
  const gitCommand=/(?:^|[\s;&|/])git\s+[^;&|\n]*\b(?:show|fetch|diff|pull|clone|log|status)\b/i.test(text);
  const step=gitCommand ? '版本管理' : /\b(pytest|ctest|vitest|test|verify|tests|unittest|test_\w+\.py)\b/i.test(text) ? '运行测试' :
    /\b(cmake|build|make|ninja|tsc|cargo|g\+\+|gcc)\b/i.test(text) ? '编译构建' :
    /\b(git)\b/i.test(text) ? '版本管理' : '';
  if (remote) return '远端'+(step||'执行');
  if (step) return step;
  // Claude Code names its tools by one word.
  if (/file_change|apply_patch|write_file|edit_file|^(?:Write|Edit|MultiEdit|NotebookEdit)$/i.test(name)) return '修改文件';
  if (/^(?:file |read_file|view_file|rg |cat |grep )|^(?:Read|Glob|Grep|WebSearch|WebFetch)$/i.test(name)) return '查阅资料';
  return '工具执行';
}

/** A small vocabulary for the shared UI, never an extract of the command. */
export function toolLabel(name:string,input?:unknown) {
  const op=operation(name,input);
  if (op==='版本管理') {
    const raw=input && typeof input==='object'?input as Record<string,unknown>:{};
    const cmd=String(raw.command??raw.CommandLine??raw.cmd??name);
    if (/\bgit\b[^;&|\n]*\bshow\b[^;&|\n]*--stat\b/.test(cmd)) return 'Git 提交统计';
    if (/\bgit\b[^;&|\n]*\b(?:fetch|pull|clone)\b/.test(cmd)) return 'Git 获取对象';
    if (/\bgit\b[^;&|\n]*\bdiff\b/.test(cmd)) return 'Git 差异检查';
  }
  return op;
}

export function gitStage(label:string,output:unknown) {
  if (!/^(?:Git |版本管理|远端版本管理)/.test(label) || typeof output!=='string') return;
  if (/Resolving deltas:/i.test(output)) return 'resolving';
  if (/Receiving objects:|remote: (?:Enumerating|Counting) objects:/i.test(output)) return 'downloading';
}

function diagnostic(value:unknown,depth=0):{code?:string;text:string} {
  if(depth>3) return {text:''};
  if(typeof value==='string') {
    if(value.length<32768 && value.trimStart().startsWith('{')) {
      try { return diagnostic(JSON.parse(value),depth+1); } catch { /* ordinary text */ }
    }
    return {text:value};
  }
  if(!value || typeof value!=='object') return {text:''};
  const v=value as Record<string,unknown>;
  const code=typeof v.error==='string'?v.error:v.code;
  if(typeof code==='string') return {code,text:typeof v.message==='string'?v.message:code};
  return diagnostic(v.error??v.message??v.output??v.text??(Array.isArray(v.content)?v.content[0]:v.content),depth+1);
}

export function failureCategory(message?:unknown, exitCode?:number) {
  const {code,text}=diagnostic(message);
  if (code==='DOCUMENT_EXISTS') return '文档重名';
  if (code==='POLICY_FORBIDDEN') return '权限受限';
  if (code?.startsWith('INVALID_')) return '参数不符';
  if (code==='NOT_FOUND'||code==='ENOENT') return '资源缺失';
  if (code==='ETIMEDOUT'||code==='TIMEOUT') return '超时';
  // Look at diagnostics, not strings in test names, arguments or source listings.
  const s=text.slice(-8192);
  if (/(?:^|\n)\s*(?:sandbox-exec:\s*)?sandbox_apply:\s*Operation not permitted/im.test(text.slice(0,2048))) return '系统沙箱启动失败';
  if (/(?:^|\n)(?:FileNotFoundError:.*No usable temporary directory|PermissionError:.*read-only:)/i.test(s)) return '临时目录或写入受限';
  if (/(?:^|\n)(?:ConnectionRefusedError:|[^\n]{0,120}:\s*Connection refused\b)/i.test(s)) return '连接被拒绝';
  if (/(?:^|\n)(?:TimeoutError:|Timeout \(\d+:\d+:\d+\)!|(?:command |operation |request )?timed out\b)/i.test(s)) return '超时';
  if (/(?:^|\n)(?:FAILED \((?:failures|errors)=|\d+ failed(?:,| in )|AssertionError:)/.test(s)) return '测试未通过';
  if (/(?:^|\n)(?:POLICY_FORBIDDEN\b|PermissionError:|EACCES\b|permission denied\b|无权限|[^\n]{1,150}: (?:permission denied|operation not permitted)\s*$)/im.test(s)) return '权限受限';
  if (/(?:^|\n)(?:ModuleNotFoundError:|FileNotFoundError:|ENOENT\b|file does not exist\b|[^\n]{1,160}: (?:not found|command not found|no such file or directory)\b)/i.test(s)) return '资源缺失';
  if (/(?:^|\n)(?:INVALID_[A-Z_]+[: ]|invalid (?:argument|line range|ByteOffset)\b|[^\n]{0,96}error: (?:unrecognized arguments|the following arguments are required)\b)/.test(s)) return '参数不符';
  return exitCode!==undefined && exitCode!==0 ? '命令非零退出' : '执行失败';
}
