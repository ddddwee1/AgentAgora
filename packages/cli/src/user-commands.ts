import type { AgoraDaemonClient } from '@agora/daemon';
import type { ModelHold } from '@agora/protocol';

export interface CliIo {
  onResult?(result: Result): void;
  stdout(text: string): void;
  stderr(text: string): void;
  /** The error behind the message on stderr. */
  onError?(error: unknown): void;
  /** Detach a foreground client when its terminal closes. Daemon tasks keep running. */
  signal?: AbortSignal;
  /** Who acts, when not the local user: `remote:<browser>` for an operation from Agora Remote. */
  operator?: string;
  generation?:string;
}

export const help = `AgentAgora · agora [--workspace <id>] [--no-mouse] [--self-dev]   Open the TUI. There, /status is agora status
  auto "message" [--no-repo-write]        Tell Chief. --no-repo-write keeps the work out of the project
  answer <input> "reply"                  Answer a question from a member
  status [<wave>|<task>|<msg>]            Workspace or delivery | status unresolved [cursor] | jobs [<job> <exit evidence>]
  pause|resume|cancel <wave>|<task>       pause [--drain | --interrupt] | confirm-stopped <task>
  commit [<file>... --message "summary"]  Without files, show the changes
  autonomy [off | autonomous|unattended verify|commit|push|deploy <retries> [<remote> <branch>]]
  model [catalog [--refresh]] | model set <agent> <adapter> <model> [--effort <level>] | model set <agent> preset
  model set codex|gemini|claude <model> [--effort <level>] | model set cyberPolicy|fallback <adapter> [<model>] | model set cyberPolicy|fallback off
  quota [--refresh] [--json]              Current account limits across local CLIs
  kb                                      Knowledge, see agora kb --help
  workspace [reset [--keep-config] | restore <backup>]    List workspaces and backups, or use --dry-run then --confirm <digest>
  remote [pair [--name <name>] | unpair]  This computer in Agora Remote
  upgrade [full | remote | status | --package <archive>] [--background]
  doctor | daemon stop | help | --version
  An unknown option stops the command. Quote a message that contains --words, or put it after a lone --
`;

type Result = { status?: string; messageId?: string; startupError?: string; turnError?: string; deliveries?: { status: string; replacedBy?: string; assessment?:string[]; startupError?: string; turnError?: string }[]; exitCode?: number; modelRequests?: ModelHold[]; waveId?: string; answer?: string; reason?: string };
export function showResult(io: CliIo, result: Result, json: boolean) {
  if (!result) { io.stdout('null\n'); return 0; }
  io.onResult?.(result);
  for (const hold of result.modelRequests ?? []) {
    io.stderr(hold.message + '\n' + 'agora model set ' + hold.agentId + ' <adapter> <model>' +
      (hold.waveId ? '  →  agora resume ' + hold.waveId : '') + '\n');
  }
  if (result.reason === 'no_tasks') io.stderr('Chief 未派发任何任务，本次执行未完成。\n');
  io.stdout(!json && result.answer ? result.answer + '\n' : JSON.stringify(result, null, 2) + '\n');
  return result.exitCode ?? 0;
}

// A preset goes by the name of its engine.
const engines = new Map([['codex', 'codex-app-server'], ['gemini', 'agy-acp'], ['claude', 'claude-code']]);

export async function userCommand(client: AgoraDaemonClient, workspaceId: string | undefined, args: string[],
  flags: Record<string, string | boolean>, io: CliIo): Promise<number | undefined> {
  const [name, action, id, value] = args;
  const request = (method: string, params: Record<string, unknown> = {}, commandId = flags['command-id']) =>
    client.request<Result>(method, { workspaceId, ...params, commandId });
  const output = async (method: string, params?: Record<string, unknown>) => showResult(io, await request(method, params), flags.json === true);
  // A goal and a task are told apart by their numbers.
  const kind = () => {
    if (args.length !== 2 || !/^(wave|task)-./.test(action ?? '')) throw new Error(name + ' <目标编号 wave-…|任务编号 task-…>');
    return action!.startsWith('wave-') ? 'wave' : 'task';
  };
  // The web confirmation refers to the pause state that was on screen when it opened.
  const seen = flags.seen;
  if (seen !== undefined && (kind() !== 'wave' || typeof seen !== 'string' || !/^\d+$/.test(seen) || !Number.isSafeInteger(Number(seen))))
    throw new Error('--seen 需要目标的暂停状态版本号');
  const revision = seen === undefined ? {} : { expected: Number(seen) };
  switch (name) {
    case 'auto': {
      if (!action) throw new Error('请输入消息');
      if (!flags.socket) await client.attach({ workspaceId, includeTransientDeltas: false }, {
        onPersistentEvent: event => { if (event.eventType === 'wave.created') io.stderr('Wave ' + event.payload.waveId + '\n'); },
      });
      return output('workspace.submit', { text: args.slice(1).join(' '), ...(flags['no-repo-write'] && {repoWrite:false}) });
    }
    case 'confirm-stopped':
      if(!action?.startsWith('archive-') && kind()!=='task')throw new Error('请指定任务编号');
      return output('task.confirm_stopped',{taskId:action});
    case 'jobs':
      if(action && !id)throw new Error('jobs [<作业编号> <外部作业已停止的依据>]');
      return output('job.status', action?{jobId:action,text:args.slice(2).join(' ')}:{});
    case 'pause': {
      if (flags.drain && flags.interrupt) throw new Error('只可选择 --drain 或 --interrupt 其中一项');
      const mode=flags.interrupt?'interrupt':flags.drain?'drain':'finish';
      return kind() === 'wave' ? output('wave.control', { action: 'pause', mode, waveId: action, ...revision }) : output('task.pause', { taskId: action,mode });
    }
    case 'cancel': return kind() === 'wave' ? output('wave.cancel', { waveId: action }) : output('task.cancel', { taskId: action });
    // Like auto, it follows the goal to its end.
    case 'resume':
      if (kind() === 'task') return output('task.unpause', { taskId: action, run: true });
      await request('wave.control', { action: 'resume', waveId: action, ...revision });
      return showResult(io, await request('wave.run', { waveId: action }, undefined), flags.json === true);
    case 'status':
      if (!action) return;
      if(action==='unresolved')return output('workspace.unresolved',{...(id && {cursor:id})});
      if (args.length === 2 && /^msg-.+/.test(action)) return output('message.status', { messageId: action });
      if (kind() === 'task') return output('task.report', { taskId: action });
      // A query succeeds whatever state the goal is in.
      showResult(io, await request('wave.summary', { waveId: action }), flags.json === true);
      return 0;
    case 'autonomy': {
      if (!action) {
        io.stdout(JSON.stringify((await client.getSnapshot(workspaceId)).preferences ?? {},null,2)+'\n');
        return 0;
      }
      if(action==='off' && args.length===2) return output('preferences.set',{value:null});
      if(!['autonomous','unattended'].includes(action) || !id || !value || !/^\d+$/.test(value) ||
          ![4,6].includes(args.length) || !['verify','commit','push','deploy'].includes(id))
        throw new Error('autonomy off | autonomous|unattended verify|commit|push|deploy 重试次数 [远端 分支]');
      return output('preferences.set',{value:{mode:action,maxRetries:Number(value),
        delivery:{stopAfter:id,...(args.length===6 && {remote:args[4],branch:args[5]})}}});
    }
    case 'model': {
      if (!action) {
        io.stdout(JSON.stringify({ members: await request('model.list'), presets: await request('model.default') }, null, 2) + '\n');
        return 0;
      }
      if (action === 'catalog' && !id) return output('model.catalog', { refresh: flags.refresh === true });
      const model = args[4], { effort } = flags;
      if (action === 'set' && id && value && args.length < 6) {
        const adapter = engines.get(id);
        if (adapter && !model) return output('model.default', { scope: id, adapter, model: value, effort });
        // The configuration spells it like its other keys, the error message like the engine does.
        if (/^cyber[-_]?policy$/i.test(id) || /^fallback$/i.test(id))
          return output('model.default', { scope: /^fallback$/i.test(id) ? 'fallback' : 'cyberPolicy',
            ...(value === 'off' && !model ? { off: true } : { adapter: value, model, effort }) });
        if (value === 'preset' && !model) return output('model.set', { agentId: id, inherit: true });
        if (!adapter && model) return output('model.set', { agentId: id, adapter: value, model, effort });
      }
      throw new Error('model set <成员> <引擎> <型号> [--effort <强度>] | <成员> preset | codex|gemini|claude <型号> | cyberPolicy|fallback <引擎> [型号] | cyberPolicy|fallback off');
    }
    case 'answer': {
      const record = (await client.getSnapshot(workspaceId)).userInputs.find(input => input.inputId === action);
      if (!record || !id) throw new Error('answer <inputId> "reply" or answer <inputId> <json>');
      const questions = record.questions as { id: string }[];
      const answers = id.startsWith('{') ? JSON.parse(args.slice(2).join(' ')) :
        questions.length === 1 ? { [questions[0]!.id]: [args.slice(2).join(' ')] } : undefined;
      if (!answers) throw new Error('Multiple questions require a JSON map of question IDs to answer arrays');
      return output('user_input.answer', { inputId: action, answers });
    }
    case 'commit':
      if (args.length === 1) {
        if (flags.message !== undefined) throw new Error('commit <文件>... --message "说明"，不带文件时只列出改动');
        return output('delivery.changes');
      }
      return output('delivery.commit', { files: args.slice(1), message: flags.message });
    default: return;
  }
}
