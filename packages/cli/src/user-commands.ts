import { remoteOrigin, remoteUrl } from './remote-pair.js';
import { realpathSync } from 'node:fs';
import { kbHelp } from './kb.js';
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

export const help = `AgentAgora · agora [--workspace <id>] [--config <yaml>] [--socket <socket>]
  agora [--no-mouse] [--self-dev]  Open TUI, optionally allow upgrades of this Agora checkout
  upgrade [--local | --full | --remote | --package <archive>] [--background]
  remote pair [--name <name>]            Pair this computer with your Remote account
  remote status | remote unpair          Check or revoke its device credential
  upgrade status                         View the last upgrade
  upgrade auto on|off|status             Full upgrade on successful self-dev delivery
  --version                    Active local release
  checks [refresh]             List or re-register workspace check scripts locally
  init | workspace list|backups | daemon start|stop
  workspace reset [--keep-config] [--dry-run | --confirm <digest>]
  workspace restore <backup-id> [--dry-run | --confirm <digest>]
  setup ["team requirements"] [--dry-run]   Ask Chief to configure this workspace
  setup --apply                 Apply the exact preview without a new model call
  auto "message" [--project <id> [--worker <id>] [--worktree]] [--chief] [--read-only | --no-repo-write] [--create-workers <id1,id2,...>]
  consult <project> "review instructions" [--model <id> --effort <level>] [--item <council item>] [--worker <id>]
  auto --wave <id>               Continue a wave
  model catalog [--refresh]     Discover models and reasoning levels on this machine
  model list | model set <agent> <adapter> <model> [--effort <level>]
  model default [codex|gemini|claude <model> --effort <level>]
  model default <chief|pm|worker> <adapter> [model] [--effort <level>]
  model default cyberPolicy <adapter> [model] [--effort <level>] | model default cyberPolicy off
                                Engine that takes over work Codex refuses with cyber_policy
  model inherit <agent> | model backup <agent> <number>
  reorg preview '<JSON>' | status [id] | commit|cancel <id>
  project add <project> <path> | project pause|resume|archive <project>
  worker add|pause|resume|retire <project> <agent>
  message <agent> "instruction" | inbox list|reconcile <msgId> <agent> --action <confirm|requeue> [--generation <n>]
  task link <source> [<source>...] <delivery|artifact> --message "coverage evidence"
  wave status [waveId] | wave pause|resume <waveId> [--seen <revision>]
  status --wave <id>             Reassess recorded evidence without running agents
  task report|pause|resume|scratch|retry|cancel <task>   resume --run continues a stopped owner
  task inspect <task> [--before <seq>] | task reference <task> <key>    Local evidence
  task constraints <task> --seen <digest> --decisions '<JSON>'          Confirm remaining limits locally
  reconcile <intentId> --action inspect|observe|request-stop|accept|retry-clean|abort
    --seen <digest> [--write-gen <n>] [--confirmed-stop stopped_clean|stopped_partial|stopped_complete] [--decisions '<JSON>']
  prefs list --project <id> | --global
  prefs add "text" | edit <id> "text" | confirm|disable|enable|delete <id>
    (--project <id> | --global) --scope <scope> [--expected <revision>]
  cancel <wave> | answer <input> "reply" | approve|deny <approval>
  changes [--project <id>] | commit <file>... --message "summary" [--project <id>]
  worktree list|operations|reconcile <intentId> --action <observe|confirm_completed|confirm_aborted> [--write-gen <n>] [--confirmed-stopped]  (--write-gen required for confirm_completed|confirm_aborted)
  worktree discard <副本 ID> [--delete-ignored]  丢弃已结束任务的副本，未合并的改动保存在分支里
${kbHelp}  library list --scope project | library dismiss <candidate-id>    Local project candidates
  Legacy library commands for workspaces awaiting migration
  library save knowledge/file.md --expected n [--file text.md] [--ref edit-ref] [--resolve rebase|discard|delete|restore] [--revision n]
  library list|read [path] --view effective|raw|draft|diff [--source id] [--offset n] [--limit n]
  library read --view history --source id --id doc --at version --library-uid uid --uid doc-uid
  library review --source id --operation uuid    Look up an existing submission receipt
  library review [proposal-id] --source id   List or inspect online proposals
  library assess <proposal-id|knowledge/file.md ...> --source id [--project id] [--double] [--case id] [--fresh]
  library submit|admit|delete knowledge/file.md ... --source id [--ref digest] --message "summary" [--description "details"] [--candidate id]
    [--operation uuid --confirm digest]   Confirm the exact preview before sending
  library approve|reject|withdraw <proposal-id> --source id --message "reason" [--ref fingerprint] [--rebase]
  library dismiss <candidate-id> [--project id] [--message "reason"]   Dismiss a local project lesson candidate
  library sources | sync --source id | list [--query filename] [--all] | search <words> [--tag t] [--kind k] | read <path|--id docId> [--ref ref]
    [--source id] [--prefix knowledge/subdir]   Select a published library or a subtree
    [--scope shared|project|local] [--project id]   Bound projects default to effective knowledge
  board list | board export <item> --revision <n>   Local stdout only
    --workspace <id> (--task <id> | --project <id> | --scope council)
  status | attach | tui | doctor
  An unknown option stops the command. Quote a message that contains --words, or put it after a lone --
`;

type Result = { resumeOwner?: string; status?: string; messageId?: string; startupError?: string; turnError?: string; deliveries?: { status: string; replacedBy?: string; assessment?:string[]; checksPassed?:boolean; worktreeIssue?: string; startupError?: string; turnError?: string }[]; file?: string; preview?: boolean; yaml?: string; missingDeliveries?: string[]; exitCode?: number; modelRequests?: ModelHold[]; waveId?: string; answer?: string; reason?: string };
export function showResult(io: CliIo, result: Result, json: boolean) {
  if (!result) { io.stdout('null\n'); return 0; }
  io.onResult?.(result);
  if (result.yaml && !json) {
    io.stdout((result.preview ? '配置预览，尚未写入 ' : '配置已保存并应用 ') + result.file + '\n' + result.yaml);
    if (result.preview) io.stdout('\n确认后可运行 agora setup --apply\n');
    return 0;
  }
  for (const taskId of result.missingDeliveries ?? []) {
    io.stderr('缺少交付物。核对工作区改动后可执行 agora task retry ' + taskId + '，然后 agora auto --wave ' + result.waveId + '\n');
  }
  for (const hold of result.modelRequests ?? []) {
    io.stderr(hold.message + '\n' + 'agora model set ' + hold.agentId + ' <adapter> <model>' +
      (hold.waveId ? '  →  agora auto --wave ' + hold.waveId : '') + '\n');
  }
  if (result.resumeOwner && !json)
    io.stderr('只接续负责人，保留已交付结果。执行 agora task resume '+result.resumeOwner+' --run\n');
  if (result.reason === 'no_tasks') io.stderr('Chief 未派发任何任务，本次执行未完成。\n');
  io.stdout(!json && result.answer ? result.answer + '\n' : JSON.stringify(result, null, 2) + '\n');
  return result.exitCode ?? 0;
}

export async function userCommand(client: AgoraDaemonClient, workspaceId: string | undefined, args: string[],
  flags: Record<string, string | boolean>, io: CliIo): Promise<number | undefined> {
  const [name, action, id, value] = args;
  const request = (method: string, params: Record<string, unknown> = {}) =>
    client.request<Result>(method, { workspaceId, ...params, commandId: flags['command-id'] });
  const projectId = typeof flags.project === 'string' ? flags.project : undefined;
  const output = async (method: string, params?: Record<string, unknown>) => showResult(io, await request(method, params), flags.json === true);
  switch (name) {
    case 'checks':
      if (args.length > 2 || (action && action !== 'refresh')) throw new Error('agora checks [refresh]');
      return output('workspace.checks', { refresh: action === 'refresh' });
    case 'setup':
      if (flags.apply && (action || flags['dry-run'])) throw new Error('Use setup --apply without other setup arguments');
      if (flags.apply) return output('workspace.setup', { applyPreview: true });
      return output('workspace.setup', {
        dryRun: flags['dry-run'] === true,
        text: args.slice(1).join(' ') || '请根据当前目录结构配置合适的团队。保留已有设置。独立模块各由一位 PM 负责，简单或空项目用 main，不必创建 Worker。',
      });
    case 'consult': {
      if (!action || !id || (!flags.model && (flags.effort || flags.adapter))) throw new Error('consult <项目> "审阅要求" [--model 型号 --effort 强度] [--item 看板条目]');
      return output('workspace.consult', { projectId: action, text: args.slice(2).join(' '), model: flags.model,
        itemId: flags.item, worker: flags.worker, effort: flags.effort, adapter: flags.adapter });
    }
    case 'auto': {
      const workers = flags['create-workers'];
      if (workers !== undefined && !projectId) {
        throw new Error('Expected --project <projectId> --create-workers <id1,id2,...>');
      }
      const requestedWorkerIds = typeof workers === 'string' ? workers.split(',').map(x => x.trim()) : undefined;
      if (!flags.socket) {
        const pending = new Map<string, NodeJS.Timeout>();
        await client.attach({ workspaceId, includeTransientDeltas: false }, {
          onPersistentEvent: event => {
            const id = String(event.payload.approvalId);
            if (event.eventType === 'approval.requested') {
              // Automatic decisions arrive in the same stream immediately after the request.
              pending.set(id, setTimeout(() => {
                pending.delete(id);
                io.stderr(String(event.payload.summary) + '\n→ agora approve ' + id + ' --workspace ' + workspaceId +
                  '  |  agora deny ' + id + ' --workspace ' + workspaceId + '\n');
              }, 150).unref());
            } else if (event.eventType === 'approval.decided' || event.eventType === 'approval.expired') {
              clearTimeout(pending.get(id));
              pending.delete(id);
            }
            if (event.eventType === 'wave.created') io.stderr('Wave ' + event.payload.waveId + '\n');
          },
        });
      }
      if (flags.worktree && (flags.wave || !projectId)) throw new Error('Use --worktree with auto --project');
      if (flags['no-repo-write'] && (flags.wave || flags.worktree || flags['read-only']))
        throw new Error('--no-repo-write 只适用于新任务，不能与 --worktree 或 --read-only 同用');
      if (flags['read-only'] && flags.wave) throw new Error('Use --read-only with a new message');
      if (typeof flags.wave === 'string') {
        if (action) throw new Error('Provide a goal or --wave, not both');
        return output('wave.run', { waveId: flags.wave, projectId, requestedWorkerIds });
      }
      if (!action) throw new Error('Enter a message or auto --wave <id>');
      return output('workspace.submit', { ...(io.operator?.startsWith('remote:') && {pairingOrigin:remoteOrigin(remoteUrl())}), text: args.slice(1).join(' '), projectId, requestedWorkerIds, worker: flags.worker, worktree: flags.worktree === true, chief: flags.chief === true, readOnly: flags['read-only'] === true, ...(flags['no-repo-write'] && {repoWrite:false}) });
    }
    case 'model': {
      if (!action || action === 'list') return output('model.list');
      if (action === 'catalog') return output('model.catalog', { refresh: flags.refresh === true });
      if (action === 'default') {
        if (!id) return output('model.default');
        const engines: Record<string, string> = { codex: 'codex-app-server', gemini: 'agy-acp', claude: 'claude-code' };
        const engine = id in engines;
        const adapter = engine ? engines[id] : value;
        if (!value) throw new Error('model default <scope> <adapter or model> [model] [--effort <level>]');
        // The configuration spells it like its other keys, the error message like the engine does.
        const scope = /^cyber[-_]?policy$/i.test(id) ? 'cyberPolicy' : id;
        if (scope === 'cyberPolicy' && value === 'off') return output('model.default', { scope, off: true });
        return output('model.default', { scope, adapter, model: engine ? value : args[4], effort: flags.effort });
      }
      if (action === 'inherit' && id && !value) return output('model.set', { agentId: id, inherit: true });
      if (!id || !value) throw new Error('model set <agent> <adapter> <model> or model backup <agent> <number>');
      if (action === 'backup') {
        const member = (await client.getSnapshot(workspaceId)).models?.find(m => m.agentId === id);
        const choice = member?.fallbacks[Number(value) - 1];
        if (!member || !choice) throw new Error('Choose a backup number from model list, starting at 1');
        io.stderr(id + ' · 已选择备用模型 ' + member.engineKind + '/' + (member.model ?? 'default') + ' → ' +
          choice.adapter + '/' + choice.model + ' · ' + (member.hold?.reason ?? 'user') + '\n');
        return output('model.set', { agentId: id, backup: Number(value) });
      }
      if (action !== 'set' || !args[4]) throw new Error('model set <agent> <adapter> <model>');
      return output('model.set', { agentId: id, adapter: value, model: args[4], effort: flags.effort });
    }
    case 'reorg': {
      if (action === 'preview' && id) return output('org.reorg', { action, plan: JSON.parse(args.slice(2).join(' ')) });
      if (action === 'status' || (id && ['cancel','commit'].includes(action!)))
        return output('org.reorg', { action, reorgId: id });
      throw new Error('reorg preview <JSON> | status | cancel|commit <id>');
    }
    case 'project':
      if (action === 'add' && id && value) return output('org.create_project', { projectId: id, rootDir: realpathSync(value) });
      if (action && ['pause', 'resume', 'archive'].includes(action) && id) {
        return output('org.update_project', { projectId: id, status: action === 'resume' ? 'active' : action === 'pause' ? 'paused' : 'archived' });
      }
      throw new Error('project add <id> <directory> or project pause|resume|archive <id>');
    case 'worker':
      if (!action || !['add', 'pause', 'resume', 'retire'].includes(action) || !id || !value) throw new Error('worker add|pause|resume|retire <project> <agent>');
      return output(action === 'add' ? 'org.create_worker' : 'org.update_worker', {
        projectId: id,
        agentId: value,
        active: action === 'resume',
        retire: action === 'retire',
      });
    case 'wave': {
      if (!action || !['status','pause','resume'].includes(action) || args.length>3 ||
          (action!=='status'&&!id) || (flags.seen!==undefined && !/^\d+$/.test(String(flags.seen))))
        throw new Error('wave status [waveId] | wave pause|resume <waveId> [--seen <版本>]');
      return output('wave.control',{action,waveId:id,expected:flags.seen===undefined?undefined:Number(flags.seen)});
    }
    case 'task':
      if (action==='link') {
        if (!id || !value || flags.run || typeof flags.message!=='string')
          throw new Error('task link <原任务> [<原任务>...] <后续任务或交付编号> --message "覆盖依据"');
        const proof=args.at(-1)!;
        return output('task.link',{taskIds:args.slice(2,-1),...(proof.startsWith('art-') ? {evidenceRef:proof} : {proofId:proof}),reason:flags.message});
      }
      if (!action || !['report', 'pause', 'resume', 'scratch', 'retry', 'cancel'].includes(action) || !id) throw new Error('task report|pause|resume|scratch|retry|cancel <id>');
      if (flags.run && action!=='resume') throw new Error('--run 仅适用于 task resume');
      return output('task.' + (action === 'resume' ? 'unpause' : action), { taskId: id, ...(flags.run===true && {run:true}) });
    case 'cancel': return output('wave.cancel', { waveId: action });
    case 'message': return output('workspace.message', { agentId: action, text: args.slice(2).join(' ') });
    case 'approve':
    case 'deny': return output('approval.decide', { approvalId: action, decision: name === 'approve' ? 'allow_once' : 'deny' });
    case 'answer': {
      const record = (await client.getSnapshot(workspaceId)).userInputs.find(input => input.inputId === action);
      if (!record || !id) throw new Error('answer <inputId> "reply" or answer <inputId> <json>');
      const questions = record.questions as { id: string }[];
      const answers = id.startsWith('{') ? JSON.parse(args.slice(2).join(' ')) :
        questions.length === 1 ? { [questions[0]!.id]: [args.slice(2).join(' ')] } : undefined;
      if (!answers) throw new Error('Multiple questions require a JSON map of question IDs to answer arrays');
      return output('user_input.answer', { inputId: action, answers });
    }
    case 'changes': return output('delivery.changes', { projectId: projectId ?? 'main' });
    case 'commit': return output('delivery.commit', { projectId: projectId ?? 'main', files: args.slice(1), message: flags.message });
    default: return;
  }
}
