import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, writeFileSync, readFileSync, lstatSync } from 'node:fs';
import { followUpgrade, launchUpgrade } from './upgrade/control.js';
import { modes, preferences, setAutomatic } from './upgrade/targets.js';
import { isAgoraSource } from './upgrade/prepare.js';
import { cutOffUpgrade, readProgress, versionOf, type TerminalControl } from './upgrade/state.js';
import { agoraHome, defaultWorkspace, startLocalDaemon, stopLocalDaemon } from './startup.js';
import { userCommand, help, showResult, type CliIo } from './user-commands.js';
import type { InboxReconcileAction, PoolStatusSnapshot, ReconcileAction, WorktreeReconcileAction } from '@agora/protocol';
import { AgoraDaemonClient } from '@agora/daemon';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { boardOutput } from './board.js';
import { workspaceCommand } from './workspace-command.js';
import { parseFlags } from './arguments.js';
import { deviceStatus, pairCli, remoteUrl } from './remote-pair.js';
import { kbHelp, kbRequest } from './kb.js';
import { launchTui } from './tui/launcher.js';
export type { CliIo } from './user-commands.js';

export function formatStatusLine(status: PoolStatusSnapshot): string {
  return (
    `交互 ${status.interaction.active}/${status.interaction.limit}` +
    ` · 执行 ${status.execution.active}/${status.execution.limit}` +
    ` | wait: ${status.waitingDependency} dep · ${status.pendingApprovals} approval · ${status.quotaWaiting} quota · ${status.needsReconciliation} reconcile`
  );
}

/** Route headless commands and interactive attachment through the same workspace client. */
export async function runCli(
  argv: readonly string[],
  io: CliIo = { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) },
  control?: TerminalControl,
): Promise<number> {
  if (argv.length === 1 && argv[0] === '--version') { io.stdout(versionOf() + '\n'); return 0; }
  if (argv.at(-1) === '-h' && argv.length < 3) argv = [...argv.slice(0, -1), '--help'];
  let parsed: ReturnType<typeof parseFlags>;
  try { parsed = parseFlags(argv); }
  catch (error) { io.stderr((error as Error).message + '\n'); return 1; }
  const { positionals, flags } = parsed;
  const subcommand = positionals[0] ?? 'tui';
  const managed = typeof flags.socket !== 'string';
  const socketPath = typeof flags.socket === 'string' ? flags.socket : join(agoraHome(), 'daemon.sock');
  const rootDir = typeof flags.root === 'string' ? resolve(flags.root) : process.cwd();
  const workspaceId = typeof flags.workspace === 'string' ? flags.workspace :
    managed ? (flags['self-dev'] ? 'agora-dev' : defaultWorkspace(rootDir)) : undefined;
  const flag = (name: string) => typeof flags[name] === 'string' ? flags[name] : undefined;
  const print = (value: unknown, code = 0) => {
    io.stdout(JSON.stringify(value, null, 2) + '\n');
    return code;
  };
  const asJson = flags.json === true;
  if (subcommand === 'remote') {
    const usage = 'agora remote pair [--name <设备名称>] | status | unpair\n';
    if (flags.help || positionals.length === 1) { io.stdout(usage); return 0; }
    const action = positionals[1]!;
    if (!managed || positionals.length !== 2 || !['status', 'pair', 'unpair'].includes(action) ||
        (flags.name && action !== 'pair')) { io.stderr(usage); return 1; }
    try {
      if (action === 'pair') io.stdout(await pairCli(remoteUrl(), io.stdout, flag('name')) + '\n');
      else {
        const info = await deviceStatus(remoteUrl(), action === 'unpair');
        if (asJson) return print(info);
        io.stdout([info.paired ? '已配对' : '已撤销', info.origin, info.username, info.name].join(' · ') + '\n');
      }
      return 0;
    } catch (error) { io.stderr((error as Error).message + '\n'); return 1; }
  }
  if (subcommand === 'upgrade' && !flags.help) {
    if (!managed) { io.stderr('升级仅适用于本机托管的服务\n'); return 1; }
    if (positionals[1] === 'status') {
      const state = readProgress();
      io.stdout((asJson ? JSON.stringify(state ?? null) : state?.message ?? '暂无升级记录') + '\n');
      return 0;
    }
    const scopes = modes.filter(m => flags[m] !== undefined);
    if (positionals[1] === 'auto' && positionals.length === 3 && !scopes.length && !flags.package) {
      try {
        const workspace = flag('workspace') ?? 'agora-dev';
        const value = positionals[2];
        if (value === 'on' || value === 'off') setAutomatic(rootDir, workspace, value === 'on');
        else if (value !== 'status') throw new Error('请指定 on、off 或 status');
        const { enabled, automatic, destination, site, problem } = preferences(rootDir, workspace);
        if (asJson) return print({ workspace, enabled, automatic, destination, site, problem });
        io.stdout((problem ?? (enabled ? workspace + ' · 交付后自动完整升级' + (automatic ? '已开启' : '已关闭') +
          ' · ' + destination : '本机未配置部署目标')) + '\n');
        return 0;
      } catch (error) { io.stderr((error as Error).message + '\n'); return 1; }
    }
    const mode = scopes[0] ?? 'local';
    if (positionals.length !== 1 || scopes.length > 1 || scopes.some(m => flags[m] !== true) ||
        (flags.package !== undefined && (typeof flags.package !== 'string' || mode !== 'local'))) {
      io.stderr('agora upgrade [status | auto on|off|status | --local | --full | --remote | --package <archive>]\n');
      return 1;
    }
    try {
      const id = await launchUpgrade(typeof flags.package === 'string' ?
        { archive: realpathSync(flags.package) } : { source: realpathSync(rootDir), mode });
      if (flags.background) {
        io.stdout('升级已提交，可通过 agora upgrade status 查看进度。\n');
        return 0;
      }
      return await followUpgrade(id, io.stdout);
    } catch (error) { io.stderr((error as Error).message + '\n'); return 1; }
  }
  // Stopping never harms a recovery: it only ends a service that should not run.
  const cutOff = managed && !(subcommand === 'daemon' && positionals[1] === 'stop') && cutOffUpgrade();
  if (cutOff) {
    io.stderr(cutOff + '\n');
    return 1;
  }
  if (subcommand === 'kb' && (flags.help || positionals.length === 1 || positionals[1] === 'help')) {
    io.stdout(kbHelp);
    return 0;
  }
  if (flags.help || subcommand === 'help' || (!positionals.length && !process.stdin.isTTY)) {
    io.stdout(help);
    return 0;
  }

  if (subcommand === 'doctor') {
    const report = await runDoctor({
      socketPath: existsSync(socketPath) ? socketPath : flag('socket'), workspaceId, probeBinaries: !flags['no-probe'],
    });
    io.stdout((asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report)) + '\n');
    return report.healthy ? 0 : 1;
  }


  const client = new AgoraDaemonClient(socketPath, io.operator);
  client.expectedGeneration=io.generation;
  const disconnect = () => client.close();
  try {
    if (subcommand==='workspace') {
      if(positionals[1]!=='list') return await workspaceCommand(client,socketPath,workspaceId!,positionals,flags,io);
      if(positionals.length!==2 || flags['keep-config'] || flags.confirm || flags['dry-run']) throw new Error('agora workspace list');
    }
    if (subcommand === 'board') {
      io.stdout(boardOutput(agoraHome(), positionals, flags));
      return 0;
    }
    let configFile = typeof flags.config === 'string' ? resolve(flags.config) : undefined;
    if (flags['self-dev']) {
      if (!managed || !isAgoraSource(rootDir) || !['init', 'tui', 'attach'].includes(subcommand)) {
        throw new Error('--self-dev 只能在本机 AgentAgora 源码根目录中使用');
      }
      const devFile = join(rootDir, 'agora.dev.yaml');
      configFile ??= devFile;
      if (configFile === devFile && !existsSync(devFile)) {
        writeFileSync(devFile, 'version: 1\n', { flag: 'wx', mode: 0o600 });
      }
    }
    if (managed && !(subcommand === 'daemon' && positionals[1] === 'stop')) await startLocalDaemon(socketPath);
    await client.connect();
    if (io.signal?.aborted) return 130;
    io.signal?.addEventListener('abort', disconnect, { once: true });
    if (subcommand === 'daemon' || subcommand === 'workspace') {
      if (subcommand === 'workspace' ? positionals[1] !== 'list' : !['start', 'stop'].includes(positionals[1] ?? '')) {
        throw new Error('Expected workspace list or daemon start|stop');
      }
      const method = subcommand === 'daemon' && positionals[1] === 'stop' ? 'daemon.stop' : 'daemon.ping';
      const result = managed && method === 'daemon.stop' ? await stopLocalDaemon(client) : await client.request(method);
      io.stdout(JSON.stringify(result, null, 2) + '\n');
      return 0;
    }
    let selfDevRoot: string | undefined;
    if (managed || subcommand === 'init') {
      const opened = await client.request<{ rootDir: string }>('workspace.open', { workspaceId, rootDir,
        configFile });
      if (flags['self-dev']) {
        if (realpathSync(rootDir) !== realpathSync(opened.rootDir)) {
          throw new Error('--self-dev 需要在当前工作区的 AgentAgora 源码根目录启动');
        }
        selfDevRoot = realpathSync(rootDir);
      }
      if (subcommand === 'init') {
        io.stdout(JSON.stringify(opened, null, 2) + '\n');
        return 0;
      }
    }
    if (subcommand === 'tui' || (subcommand === 'attach' && process.stdin.isTTY && !flags.follow && !asJson && managed)) {
      client.close();
      const running = await launchTui({
        socketPath, workspaceId, mouse: flags['no-mouse'] !== true,
        control: managed ? control : undefined, selfDevRoot,
        startDaemon: managed ? () => startLocalDaemon(socketPath) : undefined,
        fromSeq: typeof flags['from-seq'] === 'string' ? Number(flags['from-seq']) : undefined,
      }, runCli);
      await running.waitUntilExit();
      return 0;
    }
    if (subcommand==='prefs') {
      const [,action='list',arg,...rest]=positionals;
      const global=flags.global===true,projectId=flag('project');
      if (!global && !projectId) throw new Error('请指定 --project 项目，或 --global');
      if (io.operator && io.operator!=='cli') throw new Error('请从项目设置管理偏好');
      const create=action==='add'||action==='suggest';
      const request={action,projectId,global,id:!create?arg:undefined,scope:flag('scope'),
        expected:flag('expected')?Number(flag('expected')):undefined,
        text:create?[arg,...rest].join(' '):action==='edit'?rest.join(' '):undefined};
      if (action!=='list'&&!request.scope) throw new Error('先运行 prefs list 查看当前 scope，保存时传 --scope');
      return print(await client.request('workspace.preferences',{workspaceId,request,commandId:flag('command-id')}));
    }
    if (subcommand==='task' && ['inspect','reference','constraints'].includes(positionals[1]??'')) {
      if (io.operator && io.operator!=='cli') throw new Error('请在本机查看任务详情');
      if (!positionals[2]) throw new Error('请指定任务编号');
      return print(await client.request('task.'+positionals[1],{workspaceId,taskId:positionals[2],key:positionals[3],
        before:flag('before')?Number(flag('before')):undefined, commandId:flag('command-id'),seen:flag('seen'),
        decisions:flag('decisions')?JSON.parse(flag('decisions')!):undefined}));
    }

    const handled = await userCommand(client, workspaceId, positionals, flags, io);
    if (handled !== undefined) return handled;

    if (subcommand === 'status') {
      const waveId = flag('wave');
      if (waveId) showResult(io, await client.getWaveSummary(waveId, workspaceId), asJson);
      else {
        const res = await client.getStatus(workspaceId);
        if (asJson) return print(res);
        io.stdout('[' + res.workspaceId + ' epoch=' + res.daemonEpoch + '] ' + formatStatusLine(res.status) + '\n');
      }
      return 0;
    }

    if (subcommand === 'attach') {
      const fromSeq = Number(flag('from-seq'));
      const includeTransientDeltas = flags['drop-deltas'] !== true;
      const params = { workspaceId, fromSeq: Number.isFinite(fromSeq) ? fromSeq : undefined, includeTransientDeltas };
      if (!flags.follow) return print(await client.attach({ ...params, subscribe: false }));

      const line = (data: unknown) => io.stdout(JSON.stringify(data) + '\n');
      const orderedStream = client.createOrderedEventStream({
        workspaceId, pageSize: 8, onEvent: event => line({ kind: 'event', event }),
      });
      const attached = await client.attach(params, {
        onPersistentEvent: event => orderedStream.onLiveEvent(event),
        onTransientDelta: includeTransientDeltas ? delta => line({ kind: 'delta', delta }) : undefined,
        onCatchupRequired: info => orderedStream.onCatchupRequired(info),
      });
      line({ kind: 'snapshot', ...attached });
      orderedStream.initialize(attached.snapshot.snapshotSeq);
      await new Promise<void>((resolve) => {
        const stop = () => {
          orderedStream.close();
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
      await orderedStream.waitIdle();
      return 0;
    }

    if (subcommand === 'reconcile') {
      const intentId = positionals[1] ?? (typeof flags.intent === 'string' ? flags.intent : '');
      const action = (typeof flags.action === 'string' ? flags.action : '') as ReconcileAction;
      if (!intentId || !action) {
        io.stderr('Usage: agora reconcile <intentId> --action <inspect|observe|request-stop|accept|abort|retry-clean> [--seen <digest>] [--write-gen <n>]\n');
        return 1;
      }
      if (flags.action==='inspect') return print(await client.request('reconcile.inspect',{workspaceId,intentId}));
      const evidence = flag('confirmed-stop');
      return print(await client.reconcile({
        workspaceId, intentId, action, commandId: flag('command-id') || undefined,
        seen:flag('seen'),decisions:flag('decisions')?JSON.parse(flag('decisions')!):undefined,
        expectedWriteGeneration: flag('write-gen') === undefined ? undefined : Number(flags['write-gen']),
        confirmedStopEvidence: evidence === 'stopped_clean' || evidence === 'stopped_partial' || evidence === 'stopped_complete'
          ? evidence : undefined,
      }));
    }

    const scope = workspaceId ? { workspaceId } : {};
    if (subcommand === 'kb') {
      const params = kbRequest(positionals, flags, !!io.operator && io.operator !== 'cli');
      return print(await client.request('workspace.library', {workspaceId,...params}));
    }
    if (subcommand === 'library') {
      const [, action = 'list', ...rest] = positionals;
      if(action==='save'){
        if(io.operator && io.operator!=='cli')throw new Error('请在本机保存草稿');
        const file=flag('file');
        if(rest.length!==1||!flag('expected')||file && flag('resolve') && flag('resolve')!=='rebase')
          throw new Error('library save knowledge/文档.md --expected 修订 --file 草稿文件 [--ref 写入引用]');
        if(file && (!lstatSync(file).isFile() || lstatSync(file).size>128*1024))throw new Error('仅支持 128 KiB 内的普通文件');
        const content=file?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(file)):undefined;
        return print(await client.request('workspace.library',{workspaceId,action,projectId:flag('project'),sourceId:flag('source'),
          path:rest[0],content,docId:flag('id'),ref:flag('ref'),expected:Number(flag('expected')),resolve:flag('resolve'),
          revision:flag('revision'),candidateId:flag('candidate'),commandId:flag('command-id')??randomUUID()}));
      }
      if (action === 'dismiss') {
        if (io.operator && io.operator !== 'cli') throw new Error('请在本机处理本机候选');
        if (rest.length !== 1) throw new Error('library dismiss <候选ID> [--project 项目] [--message 理由]');
        return print(await client.request('workspace.library', {
          workspaceId, action: 'dismiss', scope: 'project', projectId: flag('project'),
          candidateId: rest[0], message: flag('message'),
        }));
      }
      const draft = action === 'submit' || action === 'admit' || action === 'delete';
      const decision = ['approve','reject','withdraw'].includes(action);
      const assess=action==='assess';
      const paths=draft || (assess || action==='review') && rest[0]?.startsWith('knowledge/');
      if (!assess && (flags.double || flags.fresh || flags.case!==undefined)) throw new Error('--case、--double 和 --fresh 仅用于 assess');
      if (flags.rebase && action !== 'approve') throw new Error('--rebase 仅用于 approve');
      if (draft || decision || action === 'review' || action === 'queue' || assess) {
        if (io.operator && io.operator !== 'cli') throw new Error('请在本机操作知识提案');
        if (!flag('source') || (flag('scope') && flag('scope') !== 'shared') ||
            flag('prefix') !== undefined || flag('query') !== undefined || (!decision && !draft && flag('ref') !== undefined) ||
            (paths ? !rest.length || rest.length>64 || rest.some(p=>!p.startsWith('knowledge/')) :
              decision || assess ? rest.length!==1 : rest.length>(action==='queue' ? 0 : 1)) ||
            (draft || decision ? !flag('message')?.trim() : flag('message')!==undefined))
          throw new Error('library review [提案ID] | assess 提案ID或草稿 [--double] [--fresh] | submit|admit|delete knowledge/文档.md --message 说明 | approve|reject|withdraw 提案ID --message 理由 [--rebase]，均需 --source 库名');
        const selection = {workspaceId,sourceId:flag('source'),projectId:flag('project')};
        const receipt = await client.request<{proposal:{state?:string;version?:string}}>('workspace.library', {
          ...selection,action, operation:flag('operation'),confirm:flag('confirm'),message:flag('message'),ref:flag('ref'),
          ...(draft && {title:flag('title'),description:flag('description'),candidateId:flag('candidate')}),
          ...(action==='approve' && flags.rebase && {rebase:true}),
          ...(paths ? rest.length===1 ? {path:rest[0]} : {paths:rest} : {proposalId:rest[0]}),
          ...(assess && {double:flags.double,fresh:flags.fresh,case:flag('case')})});
        if ((action === 'approve' || action === 'admit') && receipt.proposal.state === 'approved') {
          try {
            const synced = await client.request<{revision:number}>('workspace.library',{...selection,action:'sync'});
            return print({...receipt, syncedRevision:synced.revision});
          } catch {
            // Publishing already succeeded. Never retry the decision to refresh a cache.
            return print({...receipt, syncWarning:'已发布，本机同步未完成，请运行 /library sync --source ' + selection.sourceId});
          }
        }
        return print(receipt);
      }
      const link=action==='read' && rest[0]?.startsWith('agora://')?
        /^agora:\/\/([a-z0-9_-]+)\/([a-zA-Z0-9._-]+)(?:#[^\s]*)?$/.exec(rest[0]):undefined;
      if(link && ((flag('source') && flag('source')!==link[1])||flag('id')))throw new Error('引用来源与选择不符');
      const readById = action === 'read' && !rest.length && !!flag('id');
      if (flags.message !== undefined || !['sources','sync','list','search','read'].includes(action) ||
          (action === 'read' && !readById && rest.length !== 1) ||
          (['list','sync','sources'].includes(action) && rest.length) || (action === 'search' && rest.length && flags.query !== undefined))
        throw new Error('library sources | sync --source 库名 | list [--all] | search <关键词> [--tag 标签] [--kind 类型] | read <路径|--id 文档ID> [--ref 版本]');
      return print(await client.request('workspace.library', {workspaceId, action, projectId:flag('project'),
        // Preserve the old library and fragment for the exchange alias map.
        ...(link && {id:rest[0]}),
        sourceId:link?.[1]??flag('source'), prefix:flag('prefix'), tag:flag('tag'), kind:flag('kind'), docId:link?.[2]??flag('id'),
        ...(flags.all && {all:true}),view:flag('view'),offset:flag('offset'),limit:flag('limit'),revision:flag('revision'),
        at:flag('at'),uid:flag('uid'),libraryUid:flag('library-uid'),
        scope:flag('scope'), ref:flag('ref'), query:flag('query') ?? (action === 'search' ? rest.join(' ') : undefined),
        path:action === 'read' && !link ? rest[0] : undefined}));
    }

    if (subcommand === 'worktree') {
      const action = positionals[1] ?? 'list';
      const caller = { ...scope, callerAgentId: flag('caller') };
      switch (action) {
        case 'list': return print(await client.listWorktrees({ ...scope, projectId: flag('project'), taskId: flag('task') }));
        case 'operations': return print(await client.listWorktreeOperations({
          ...scope,
          worktreeId: positionals[2] ?? flag('worktree') ?? flag('id'),
          taskId: flag('task'),
          phase: flag('phase'),
        }));
        case 'reconcile': {
          const intentId = positionals[2] ?? flag('intent') ?? '';
          const reconcileAction = flag('action') ?? '';
          if (!intentId || !reconcileAction) {
            io.stderr('Usage: agora worktree reconcile <intentId> --action <observe|confirm_completed|confirm_aborted> [--write-gen <n> (required for confirm_completed|confirm_aborted)] [--confirmed-stopped] [--note <text>]\n');
            return 1;
          }
          const rawWriteGen = flag('write-gen');
          const expectedWriteGeneration = rawWriteGen === undefined ? undefined : Number(rawWriteGen);
          return print(await client.reconcileWorktreeOperation({
            ...caller,
            intentId,
            action: reconcileAction as WorktreeReconcileAction,
            commandId: flag('command-id') || undefined,
            ...(expectedWriteGeneration !== undefined ? { expectedWriteGeneration } : {}),
            ...(flags['confirmed-stopped'] === true ? { confirmedStopped: true } : {}),
            note: flag('note'),
          }));
        }
        case 'discard': {
          const worktreeId = positionals[2] ?? flag('worktree') ?? flag('id');
          if (!worktreeId || positionals.length > 3) throw new Error('worktree discard <副本 ID> [--delete-ignored]：丢弃已结束任务的副本，未合并的改动保存在分支里');
          return print(await client.request('worktree.discard', { ...caller, worktreeId, deleteIgnored: flags['delete-ignored'] === true,
            commandId: flag('command-id') || 'cmd-' + randomUUID() }));
        }
      }
      io.stderr(`Unknown worktree subcommand: ${action}\n`);
      return 1;
    }

    if (subcommand === 'inbox') {
      const action = positionals[1] ?? 'list';
      switch (action) {
        case 'list': {
          const rawGen = flag('generation');
          const generation = rawGen === undefined ? undefined : Number(rawGen);
          return print(await client.listInboxDeliveries({
            ...scope,
            recipientAgentId: flag('agent'),
            status: flag('status'),
            scope: flag('scope'),
            turnLease: flag('turn'),
            ...(generation !== undefined && Number.isSafeInteger(generation) && generation > 0 ? { generation } : {}),
            ...(flags.stale === true ? { staleOnly: true } : {}),
          }));
        }
        case 'reconcile': {
          const messageId = positionals[2] ?? flag('message') ?? '';
          const recipientAgentId = positionals[3] ?? flag('agent') ?? '';
          const reconcileAction = flag('action') ?? '';
          if (!messageId || !recipientAgentId || !reconcileAction) {
            io.stderr('Usage: agora inbox reconcile <messageId> <recipientAgentId> --action <confirm|requeue> [--generation <n>] [--note <text>]\n');
            return 1;
          }
          const rawGen = flag('generation');
          const targetGeneration = rawGen === undefined ? undefined : Number(rawGen);
          return print(await client.reconcileInboxDelivery({
            ...scope,
            messageId,
            recipientAgentId,
            action: reconcileAction as InboxReconcileAction,
            commandId: flag('command-id') || undefined,
            ...(targetGeneration !== undefined ? { targetGeneration } : {}),
            note: flag('note'),
          }));
        }
      }
      io.stderr(`Unknown inbox subcommand: ${action}\n`);
      return 1;
    }

    io.stderr(`Unknown command: ${subcommand}\n`);
    return 1;
  } catch (error) {
    io.onError?.(error);
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    io.signal?.removeEventListener('abort', disconnect);
    client.close();
  }
}
