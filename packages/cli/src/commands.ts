import { join, resolve } from 'node:path';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { followUpgrade, launchUpgrade } from './upgrade/control.js';
import { modes, preferences, setAutomatic } from './upgrade/targets.js';
import { isAgoraSource } from './upgrade/prepare.js';
import { liveUpgrade, readProgress, versionOf, type TerminalControl } from './upgrade/state.js';
import { agoraHome, defaultWorkspace, startLocalDaemon, stopLocalDaemon } from './startup.js';
import { userCommand, help, showResult, type CliIo } from './user-commands.js';
import type { InboxReconcileAction, PoolStatusSnapshot, ReconcileAction, WorktreeReconcileAction } from '@agora/protocol';
import { CommonsCoordinator } from '@agora/core';
import { AgoraDaemonClient } from '@agora/daemon';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { launchTui } from './tui/launcher.js';
export type { CliIo } from './user-commands.js';

export function formatStatusLine(status: PoolStatusSnapshot): string {
  return (
    `Chief ${status.chief.active}/${status.chief.limit}` +
    ` · PM ${status.pm.active}/${status.pm.limit}` +
    ` · Worker ${status.worker.active}/${status.worker.limit}` +
    ` | wait: ${status.waitingDependency} dep · ${status.pendingApprovals} approval · ${status.quotaWaiting} quota · ${status.needsReconciliation} reconcile`
  );
}

const switches = new Set([
  'help', 'json', 'no-mouse', 'self-dev', 'chief', 'checks', 'background', 'dry-run', 'read-only', 'apply',
  'follow', 'no-probe', 'drop-deltas', 'worktrees', 'force', 'approve-plan', 'global',
  'persist-runtime-model', 'pin-runtime-model', 'confirmed-stopped', 'refresh', 'enabled', 'stale',
]);

export function parseFlags(argv: readonly string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    const hasValue = !switches.has(key) && next && !next.startsWith('--');
    flags[key] = hasValue ? next : true;
    if (hasValue) i++;
  }
  return { positionals, flags };
}

/** Route headless commands and interactive attachment through the same workspace client. */
export async function runCli(
  argv: readonly string[],
  io: CliIo = { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) },
  control?: TerminalControl,
): Promise<number> {
  const { positionals, flags } = parseFlags(argv);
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
  if (argv.length === 1 && argv[0] === '--version') { io.stdout(versionOf() + '\n'); return 0; }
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
  if (managed && existsSync(join(agoraHome(), 'upgrade-transaction.json')) &&
    !liveUpgrade()) {
    io.stderr('之前的升级中断，请先运行 agora upgrade 完成恢复\n');
    return 1;
  }
  if (flags.help || subcommand === 'help' || (!positionals.length && !process.stdin.isTTY)) {
    io.stdout(help);
    return 0;
  }

  if (subcommand === 'doctor') {
    const report = await runDoctor({
      commonsDir: flag('commons-dir') ?? process.env.AGORA_COMMONS_DIR ?? join(agoraHome(), 'commons'),
      socketPath: flag('socket'), workspaceId, probeBinaries: !flags['no-probe'],
      requestedIsolationMode: flags.isolation === 'strict' ? 'strict' : 'write-sandboxed',
    });
    io.stdout((asJson ? JSON.stringify(report, null, 2) : formatDoctorReport(report)) + '\n');
    return report.healthy ? 0 : 1;
  }

  // Offline `--commons-dir` shortcut for `agora commons sync|status|tools|enable-tool|rollback-tool|revoke-tool` without a running daemon
  if (subcommand === 'commons' && typeof flags['commons-dir'] === 'string' && typeof flags.socket !== 'string') {
    const [, action = 'status', name = '', version = ''] = positionals;
    const git = { remote: flag('remote'), branch: flag('branch') };
    const coordinator = new CommonsCoordinator({ commonsDir: flags['commons-dir'], gitRemote: git.remote });
    try {
      switch (action) {
        case 'status': return print(coordinator.getStatus());
        case 'reindex': return print(coordinator.rebuildDerivedIndex());
        case 'tools': return print({ tools: coordinator.listL2Tools(), localPolicy: coordinator.getLocalPolicy() });
        case 'enable-tool': return print({ policy: await coordinator.enableLocalTool(name, version) });
        case 'rollback-tool': return print(await coordinator.rollbackLocalTool(name));
        case 'sync': {
          const result = await coordinator.sync(git);
          return print(result, result.synced ? 0 : 1);
        }
        case 'revoke-tool': {
          const reason = flag('reason') ?? 'Revoked via CLI';
          if (flags.global !== true) return print({ scope: 'local', policy: await coordinator.revokeLocalTool(name, version, reason) });
          const result = await coordinator.revokeGlobalTool({ name, version, revokedBy: 'user:cli', reason, ...git });
          return print({ scope: 'global', ...result });
        }
      }
    } catch (error) {
      io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    } finally {
      coordinator.close();
    }
  }

  const client = new AgoraDaemonClient(socketPath);
  const disconnect = () => client.close();
  try {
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
        fromSeq: typeof flags['from-seq'] === 'string' ? Number(flags['from-seq']) : undefined,
      }, runCli);
      await running.waitUntilExit();
      return 0;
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
        io.stderr('Usage: agora reconcile <intentId> --action <observe|request-stop|accept|abort|retry-clean>\n');
        return 1;
      }
      const evidence = flag('confirmed-stop');
      return print(await client.reconcile({
        workspaceId, intentId, action, commandId: flag('command-id') || undefined,
        expectedWriteGeneration: flag('write-gen') === undefined ? undefined : Number(flags['write-gen']),
        confirmedStopEvidence: evidence === 'stopped_clean' || evidence === 'stopped_partial' || evidence === 'stopped_complete'
          ? evidence : undefined,
      }));
    }

    const scope = workspaceId ? { workspaceId } : {};
    if (subcommand === 'commons') {
      const [, action = 'status', asset, revision] = positionals;
      const name = asset ?? flag('name') ?? '';
      const version = revision ?? flag('version') ?? '';
      const git = { ...scope, remote: flag('remote'), branch: flag('branch') };
      switch (action) {
        case 'status': return print(await client.getCommonsStatus(workspaceId));
        case 'reindex': return print(await client.reindexCommons(workspaceId));
        case 'sync': {
          const result = await client.syncCommons(git) as { synced?: boolean };
          return print(result, result.synced === false ? 1 : 0);
        }
        case 'search': return print(await client.searchCommonsKb(flag('query') ?? asset ?? '', workspaceId));
        case 'tools': return print(await client.listCommonsTools({
          ...scope, name: flag('name'), onlyEnabled: flags.enabled === true || undefined,
        }));
        case 'skills': return print(await client.listCommonsSkills({ ...scope, name: flag('name') }));
        case 'enable-tool': return print(await client.enableCommonsTool({ ...scope, name, version }));
        case 'enable-skill': return print(await client.enableCommonsSkill({ ...scope, name, version }));
        case 'rollback-tool': return print(await client.rollbackCommonsTool({ ...scope, name }));
        case 'revoke-tool':
        case 'revoke-skill': {
          const revoke = action === 'revoke-tool' ? 'revokeCommonsTool' : 'revokeCommonsSkill';
          return print(await client[revoke]({ ...git, name, version, global: flags.global === true, reason: flag('reason') }));
        }
      }
      io.stderr(`Unknown commons subcommand: ${action}\n`);
      return 1;
    }

    if (subcommand === 'worktree') {
      const action = positionals[1] ?? 'list';
      const caller = { ...scope, callerAgentId: flag('caller') };
      const worktreeId = positionals[2] ?? String(flags.id ?? '');
      switch (action) {
        case 'list': return print(await client.listWorktrees({ ...scope, projectId: flag('project'), taskId: flag('task') }));
        case 'create': return print(await client.createWorktree({
          ...caller, projectId: String(flags.project ?? ''), taskId: String(flags.task ?? ''),
          agentId: String(flags.agent ?? ''), baseRef: flag('base'),
        }));
        case 'merge': return print(await client.mergeWorktree({ ...caller, worktreeId, autoCommitMessage: flag('commit') }));
        case 'cleanup': return print(await client.cleanupWorktree({ ...caller, worktreeId, force: flags.force === true || undefined }));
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

    if (subcommand === 'preset' || subcommand === '/compare' || subcommand === '/peer' || subcommand === '/review' || subcommand === '/plan-exec') {
      const kind = subcommand === 'preset' ? String(positionals[1] ?? '').replace(/^\//, '') : subcommand.slice(1);
      const workerList = typeof flags.workers === 'string' ? flags.workers.split(',').map((s) => s.trim()).filter(Boolean) : [];
      return print(await client.runPreset({
        ...scope, kind, waveId: String(flags.wave ?? ''), projectId: String(flags.project ?? ''), goal: String(flags.goal ?? ''),
        quorumMode: flag('quorum'),
        quorumThreshold: flags.threshold === undefined ? undefined : Number(flags.threshold),
        workerIds: workerList.length ? workerList : undefined, useWorktrees: flags.worktrees === true || undefined,
        authorWorkerId: flag('author'), reviewerWorkerId: flag('reviewer'),
        plannerAgentId: flag('planner'), executorWorkerId: flag('executor'),
        requireHumanPlanApproval: flags['approve-plan'] === true || undefined, callerAgentId: flag('caller'),
      }));
    }

    io.stderr(`Unknown command: ${subcommand}\n`);
    return 1;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    io.signal?.removeEventListener('abort', disconnect);
    client.close();
  }
}
