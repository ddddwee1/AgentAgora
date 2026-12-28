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
  const tool = name.match(/^(?:Run mcp_agora_|mcp_agora_|agora::|mcp__agora__|Run )?(agora_(?:board|context|library|collaborate|check|commit|handoff|configure))$/)?.[1];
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
  if (Array.isArray(value)) return diagnostic(value[0],depth+1);
  const v=value as Record<string,unknown>;
  const code=typeof v.error==='string'?v.error:v.code;
  if(typeof code==='string') return {code,text:typeof v.message==='string'?v.message:code};
  return diagnostic(v.error??v.message??v.output??v.text??(Array.isArray(v.content)?v.content[0]:v.content),depth+1);
}

// Match known diagnostics, but never send a tool's own message, paths or
// evidence IDs to subscribers. Older engines wrap MCP errors as plain text.
const hints: [RegExp,string][] = [
  [/只可查询当前任务的协作记录/, '需要正在执行的任务'],
  [/该引用不可读或已失效|跨目标接续需要 Chief 直接委派/, '报告不在可读范围或已失效，请查 results'],
  [/只有 Chief 能接续/, '仅 Chief 可跨目标接续直接委派'],
  [/跨目标接续只能交给原成员/, '接续请省略 agent，沿用原成员'],
  [/跨目标接续需要相同|followUp 只能关联/, 'followUp 需匹配原成员、任务类型和有效交付'],
  [/reviewOf 需要/, 'reviewOf 需本目标的有效交付和独立评审人'],
  [/使用独立临时目录的任务不能指定写入目录/, '临时目录与 scopeDir 冲突，请省略 scopeDir'],
  [/不能扩大.*仓库写权限/, '接续或委派不能扩大仓库写权限'],
  [/原写入目录已改变|写入范围必须在项目授权目录内|需要双方已授权的写入范围/, '目录已变化或超出授权范围'],
  [/临时成员已绑定其他目标/, '原成员仍在另一目标中执行'],
  [/旧交付的模型记录缺失/, '原模型不可用，请明确选择模型重新派单'],
  [/跨目标接续沿用原模型|当前模型与指定值不符/, '指定模型与成员绑定不符'],
  [/临时成员只接收所属目标/, '只能向同一目标的临时成员留言'],
  [/只有用户与 Chief 的直接对话|仅在用户与 Chief 的直接对话/, '仅限与 Chief 的直接对话'],
  [/直接审阅只可|仅可读取当前指定任务/, '独立审阅仅可读取指定材料'],
  [/unknown tool:.*agora_/i, '工具名不匹配，请使用工具列表中的完整名称'],
  [/不支持参数|已移除。.*本次调用未执行|应为 true 或 false/, '当前工具不支持该参数或参数类型'],
];
export function safeToolHint(reason:unknown) {
  return hints.find(([,label])=>label===reason)?.[1];
}

export function failureCategory(message?:unknown, exitCode?:number, operation?:string) {
  const {code,text}=diagnostic(message);
  if (operation?.startsWith('agora_')) {
    const hint=hints.find(([pattern])=>pattern.test(text.slice(0,2048)))?.[1];
    if (hint) return hint;
  }
  if (code==='DOCUMENT_EXISTS') return '文档重名';
  if (code==='POLICY_FORBIDDEN') return '权限受限';
  if (code?.startsWith('INVALID_')) return '参数不符';
  if (code==='NOT_FOUND'||code==='ENOENT') return '资源缺失';
  if (code==='ETIMEDOUT'||code==='TIMEOUT') return '超时';
  // Look at diagnostics, not strings in test names, arguments or source listings.
  const s=text.slice(-8192);
  if (/(?:^|\n)\s*(?:(?:sandbox-exec:\s*)?sandbox_apply:\s*Operation not permitted|bwrap: )/im.test(text.slice(0,2048))) return '系统沙箱启动失败';
  if (/(?:^|\n)(?:FileNotFoundError:.*No usable temporary directory|PermissionError:.*read-only:)/i.test(s)) return '临时目录或写入受限';
  if (/(?:^|\n)(?:ConnectionRefusedError:|[^\n]{0,120}:\s*Connection refused\b)/i.test(s)) return '连接被拒绝';
  if (/(?:^|\n)(?:TimeoutError:|Timeout \(\d+:\d+:\d+\)!|(?:command |operation |request )?timed out\b)/i.test(s)) return '超时';
  if (/(?:^|\n)(?:FAILED \((?:failures|errors)=|\d+ failed(?:,| in )|AssertionError:)/.test(s)) return '测试未通过';
  if (/(?:^|\n)(?:POLICY_FORBIDDEN\b|PermissionError:|EACCES\b|permission denied\b|command denied by sandbox\b|无权限|OSError: \[Errno 30\]|[^\n]{1,150}: (?:permission denied|operation not permitted|read-only file system)\s*$)/im.test(s)) return '权限受限';
  if (/(?:^|\n)(?:ModuleNotFoundError:|FileNotFoundError:|ENOENT\b|file does not exist\b|[^\n]{1,160}: (?:not found|command not found|no such file or directory)\b)/i.test(s)) return '资源缺失';
  if (/(?:^|\n)(?:INVALID_[A-Z_]+[: ]|invalid (?:argument|line range|ByteOffset)\b|[^\n]{0,96}error: (?:unrecognized arguments|the following arguments are required)\b)/.test(s)) return '参数不符';
  return exitCode!==undefined && exitCode!==0 ? '命令非零退出' : '执行失败';
}
