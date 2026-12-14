import { join, resolve } from 'node:path';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { followUpgrade, launchUpgrade } from './upgrade/control.js';
import { isAgoraSource } from './upgrade/prepare.js';
import { liveUpgrade, readProgress, versionOf, type TerminalControl } from './upgrade/state.js';
import { agoraHome, defaultWorkspace, startLocalDaemon, stopLocalDaemon } from './startup.js';
import { userCommand, help, showResult } from './user-commands.js';
import type { ExecutionStopEvidence, IsolationMode, PoolStatusSnapshot, ReconcileAction } from '@agora/protocol';
import { CommonsCoordinator } from '@agora/core';
import { AgoraDaemonClient } from '@agora/daemon';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { startOrgTreeTui } from './tui/index.js';

export function formatStatusLine(status: PoolStatusSnapshot): string {
  return (
    `Chief ${status.chief.active}/${status.chief.limit}` +
    ` · PM ${status.pm.active}/${status.pm.limit}` +
    ` · Worker ${status.worker.active}/${status.worker.limit}` +
    ` | wait: ${status.waitingDependency} dep · ${status.pendingApprovals} approval · ${status.quotaWaiting} quota · ${status.needsReconciliation} reconcile`
  );
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Detach a foreground client when its terminal closes. Daemon tasks keep running. */
  signal?: AbortSignal;
}

function parseFlags(argv: readonly string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (['help', 'json', 'no-mouse', 'self-dev', 'background', 'dry-run', 'read-only', 'apply', 'follow', 'no-probe', 'drop-deltas', 'worktrees', 'force', 'approve-plan', 'global'].includes(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

/**
 * Phase 2 Headless CLI entrypoint (`agora run / attach / status / reconcile`).
 * Returns exact Rev 2.3 §8.1 exit codes: 0 (succeeded), 1 (failed), 2 (awaiting_human / reconcile),
 * 3 (partial_success), 130 (cancelled).
 */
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
  const asJson = flags.json === true;
  if (argv.length === 1 && argv[0] === '--version') { io.stdout(versionOf() + '\n'); return 0; }
  if (subcommand === 'upgrade' && !flags.help) {
    if (!managed) { io.stderr('升级仅适用于本机托管的服务\n'); return 1; }
    if (positionals[1] === 'status') {
      const state = readProgress();
      io.stdout((asJson ? JSON.stringify(state ?? null) : state?.message ?? '暂无升级记录') + '\n');
      return 0;
    }
    if (positionals.length !== 1 || (flags.package !== undefined && typeof flags.package !== 'string')) {
      io.stderr('agora upgrade [status | --package <archive>]\n');
      return 1;
    }
    try {
      const id = await launchUpgrade(typeof flags.package === 'string' ?
        { archive: realpathSync(flags.package) } : { source: realpathSync(rootDir) });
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
    const isolationFlag = flags.isolation === 'strict' ? ('strict' as IsolationMode) : ('write-sandboxed' as IsolationMode);
    const report = await runDoctor({
      commonsDir: typeof flags['commons-dir'] === 'string' ? flags['commons-dir'] : process.env.AGORA_COMMONS_DIR ?? join(agoraHome(), 'commons'),
      ...(typeof flags.socket === 'string' ? { socketPath: flags.socket } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      requestedIsolationMode: isolationFlag,
      ...(flags['no-probe'] === true ? { probeBinaries: false } : {}),
    });
    if (asJson) {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout(formatDoctorReport(report));
    }
    return report.healthy ? 0 : 1;
  }

  // Offline `--commons-dir` shortcut for `agora commons sync|status|tools|enable-tool|rollback-tool|revoke-tool` without a running daemon
  if (subcommand === 'commons' && typeof flags['commons-dir'] === 'string' && typeof flags.socket !== 'string') {
    const action = positionals[1] ?? 'status';
    const coordinator = new CommonsCoordinator({
      commonsDir: flags['commons-dir'],
      ...(typeof flags.remote === 'string' ? { gitRemote: flags.remote } : {}),
    });
    try {
      if (action === 'status') {
        io.stdout(`${JSON.stringify(coordinator.getStatus(), null, 2)}\n`);
        return 0;
      }
      if (action === 'sync') {
        const res = await coordinator.sync({
          ...(typeof flags.remote === 'string' ? { remote: flags.remote } : {}),
          ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return res.synced ? 0 : 1;
      }
      if (action === 'reindex') {
        io.stdout(`${JSON.stringify(coordinator.rebuildDerivedIndex(), null, 2)}\n`);
        return 0;
      }
      if (action === 'tools') {
        io.stdout(`${JSON.stringify({ tools: coordinator.listL2Tools(), localPolicy: coordinator.getLocalPolicy() }, null, 2)}\n`);
        return 0;
      }
      if (action === 'enable-tool') {
        const policy = await coordinator.enableLocalTool(positionals[2] ?? '', positionals[3] ?? '');
        io.stdout(`${JSON.stringify({ policy }, null, 2)}\n`);
        return 0;
      }
      if (action === 'rollback-tool') {
        const res = await coordinator.rollbackLocalTool(positionals[2] ?? '');
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'revoke-tool') {
        const name = positionals[2] ?? '';
        const version = positionals[3] ?? '';
        const reason = typeof flags.reason === 'string' ? flags.reason : 'Revoked via CLI';
        if (flags.global === true) {
          const res = await coordinator.revokeGlobalTool({
            name,
            version,
            revokedBy: 'user:cli',
            reason,
            ...(typeof flags.remote === 'string' ? { remote: flags.remote } : {}),
            ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
          });
          io.stdout(`${JSON.stringify({ scope: 'global', ...res }, null, 2)}\n`);
        } else {
          const policy = await coordinator.revokeLocalTool(name, version, reason);
          io.stdout(`${JSON.stringify({ scope: 'local', policy }, null, 2)}\n`);
        }
        return 0;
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
      const running = await startOrgTreeTui({
        socketPath, workspaceId, mouse: flags['no-mouse'] !== true,
        control: managed ? control : undefined, selfDevRoot,
        fromSeq: typeof flags['from-seq'] === 'string' ? Number(flags['from-seq']) : undefined,
      });
      await running.waitUntilExit();
      return 0;
    }
    const handled = await userCommand(client, workspaceId, positionals, flags, io);
    if (handled !== undefined) return handled;

    if (subcommand === 'status') {
      const waveId = typeof flags.wave === 'string' ? flags.wave : undefined;
      if (waveId) {
        const summary = await client.getWaveSummary(waveId, workspaceId);
        showResult(io, summary, asJson);
        return 0;
      }
      const res = await client.getStatus(workspaceId);
      if (asJson) {
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        io.stdout(`[${res.workspaceId} epoch=${res.daemonEpoch}] ${formatStatusLine(res.status)}\n`);
      }
      return 0;
    }

    if (subcommand === 'attach') {
      const fromSeq = typeof flags['from-seq'] === 'string' ? Number(flags['from-seq']) : undefined;
      const includeTransientDeltas = flags['drop-deltas'] !== true;
      const follow = flags.follow === true;
      if (!follow) {
        const attached = await client.attach({
          ...(workspaceId ? { workspaceId } : {}),
          ...(fromSeq !== undefined && Number.isFinite(fromSeq) ? { fromSeq } : {}),
          includeTransientDeltas,
          subscribe: false,
        });
        io.stdout(`${JSON.stringify(attached, null, 2)}\n`);
        return 0;
      }

      const orderedStream = client.createOrderedEventStream({
        ...(workspaceId ? { workspaceId } : {}),
        pageSize: 8,
        onEvent: (event) => io.stdout(`${JSON.stringify({ kind: 'event', event })}\n`),
      });

      const attached = await client.attach(
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(fromSeq !== undefined && Number.isFinite(fromSeq) ? { fromSeq } : {}),
          includeTransientDeltas,
        },
        {
          onPersistentEvent: (event) => orderedStream.onLiveEvent(event),
          ...(includeTransientDeltas
            ? { onTransientDelta: (delta) => io.stdout(`${JSON.stringify({ kind: 'delta', delta })}\n`) }
            : {}),
          onCatchupRequired: (info) => orderedStream.onCatchupRequired(info),
        },
      );
      io.stdout(`${JSON.stringify({ kind: 'snapshot', ...attached })}\n`);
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
      const expectedWriteGeneration =
        typeof flags['write-gen'] === 'string' ? Number(flags['write-gen']) : undefined;
      const commandId = typeof flags['command-id'] === 'string' ? flags['command-id'] : undefined;
      const confirmedRaw = typeof flags['confirmed-stop'] === 'string' ? flags['confirmed-stop'] : undefined;
      const confirmedStopEvidence =
        confirmedRaw === 'stopped_clean' || confirmedRaw === 'stopped_partial' || confirmedRaw === 'stopped_complete'
          ? (confirmedRaw as Exclude<ExecutionStopEvidence, 'running' | 'unknown'>)
          : undefined;
      const res = await client.reconcile({
        intentId,
        action,
        ...(expectedWriteGeneration !== undefined ? { expectedWriteGeneration } : {}),
        ...(confirmedStopEvidence ? { confirmedStopEvidence } : {}),
        ...(commandId ? { commandId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
      });
      io.stdout(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (subcommand === 'commons') {
      const action = positionals[1] ?? 'status';
      if (action === 'status') {
        const res = await client.getCommonsStatus(workspaceId);
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'reindex') {
        const res = await client.reindexCommons(workspaceId);
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'sync') {
        const res = (await client.syncCommons({
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof flags.remote === 'string' ? { remote: flags.remote } : {}),
          ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
        })) as { synced?: boolean };
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return res.synced === false ? 1 : 0;
      }
      if (action === 'search') {
        const query = typeof flags.query === 'string' ? flags.query : (positionals[2] ?? '');
        const res = await client.searchCommonsKb(query, workspaceId);
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'tools') {
        const res = await client.listCommonsTools({
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(flags.enabled === true ? { onlyEnabled: true } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'enable-tool') {
        const name = positionals[2] ?? (typeof flags.name === 'string' ? flags.name : '');
        const version = positionals[3] ?? (typeof flags.version === 'string' ? flags.version : '');
        const res = await client.enableCommonsTool({ name, version, ...(workspaceId ? { workspaceId } : {}) });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'rollback-tool') {
        const name = positionals[2] ?? (typeof flags.name === 'string' ? flags.name : '');
        const res = await client.rollbackCommonsTool({ name, ...(workspaceId ? { workspaceId } : {}) });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'revoke-tool') {
        const name = positionals[2] ?? (typeof flags.name === 'string' ? flags.name : '');
        const version = positionals[3] ?? (typeof flags.version === 'string' ? flags.version : '');
        const res = await client.revokeCommonsTool({
          name,
          version,
          global: flags.global === true,
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
          ...(typeof flags.remote === 'string' ? { remote: flags.remote } : {}),
          ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'skills') {
        const res = await client.listCommonsSkills({
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'enable-skill') {
        const name = positionals[2] ?? (typeof flags.name === 'string' ? flags.name : '');
        const version = positionals[3] ?? (typeof flags.version === 'string' ? flags.version : '');
        const res = await client.enableCommonsSkill({ name, version, ...(workspaceId ? { workspaceId } : {}) });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'revoke-skill') {
        const name = positionals[2] ?? (typeof flags.name === 'string' ? flags.name : '');
        const version = positionals[3] ?? (typeof flags.version === 'string' ? flags.version : '');
        const res = await client.revokeCommonsSkill({
          name,
          version,
          global: flags.global === true,
          ...(typeof flags.reason === 'string' ? { reason: flags.reason } : {}),
          ...(typeof flags.remote === 'string' ? { remote: flags.remote } : {}),
          ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      io.stderr(`Unknown commons subcommand: ${action}\n`);
      return 1;
    }

    if (subcommand === 'worktree') {
      const action = positionals[1] ?? 'list';
      if (action === 'list') {
        const res = await client.listWorktrees({
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof flags.project === 'string' ? { projectId: flags.project } : {}),
          ...(typeof flags.task === 'string' ? { taskId: flags.task } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'create') {
        const res = await client.createWorktree({
          projectId: String(flags.project ?? ''),
          taskId: String(flags.task ?? ''),
          agentId: String(flags.agent ?? ''),
          ...(typeof flags.base === 'string' ? { baseRef: flags.base } : {}),
          ...(typeof flags.caller === 'string' ? { callerAgentId: flags.caller } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'merge') {
        const worktreeId = positionals[2] ?? String(flags.id ?? '');
        const res = await client.mergeWorktree({
          worktreeId,
          ...(typeof flags.commit === 'string' ? { autoCommitMessage: flags.commit } : {}),
          ...(typeof flags.caller === 'string' ? { callerAgentId: flags.caller } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      if (action === 'cleanup') {
        const worktreeId = positionals[2] ?? String(flags.id ?? '');
        const res = await client.cleanupWorktree({
          worktreeId,
          ...(flags.force === true ? { force: true } : {}),
          ...(typeof flags.caller === 'string' ? { callerAgentId: flags.caller } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        });
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      io.stderr(`Unknown worktree subcommand: ${action}\n`);
      return 1;
    }

    if (subcommand === 'preset' || subcommand === '/compare' || subcommand === '/review' || subcommand === '/plan-exec') {
      const kind = subcommand === 'preset' ? String(positionals[1] ?? '').replace(/^\//, '') : subcommand.slice(1);
      const workerList = typeof flags.workers === 'string' ? flags.workers.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const res = await client.runPreset({
        kind,
        waveId: String(flags.wave ?? ''),
        projectId: String(flags.project ?? ''),
        goal: String(flags.goal ?? ''),
        ...(workerList.length > 0 ? { workerIds: workerList } : {}),
        ...(flags.worktrees === true ? { useWorktrees: true } : {}),
        ...(typeof flags.author === 'string' ? { authorWorkerId: flags.author } : {}),
        ...(typeof flags.reviewer === 'string' ? { reviewerWorkerId: flags.reviewer } : {}),
        ...(typeof flags.planner === 'string' ? { plannerAgentId: flags.planner } : {}),
        ...(typeof flags.executor === 'string' ? { executorWorkerId: flags.executor } : {}),
        ...(flags['approve-plan'] === true ? { requireHumanPlanApproval: true } : {}),
        ...(typeof flags.caller === 'string' ? { callerAgentId: flags.caller } : {}),
        ...(workspaceId ? { workspaceId } : {}),
      });
      io.stdout(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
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
