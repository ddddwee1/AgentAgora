import { dirname, join, resolve } from 'node:path';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { followUpgrade, launchUpgrade } from './upgrade/control.js';
import { upgradeMode } from './upgrade/targets.js';
import { isAgoraSource } from './upgrade/prepare.js';
import { cutOffUpgrade, readProgress, versionOf, type TerminalControl } from './upgrade/state.js';
import { agoraHome, defaultWorkspace, startLocalDaemon, stopLocalDaemon } from './startup.js';
import { userCommand, help, type CliIo } from './user-commands.js';
import type { PoolStatusSnapshot } from '@agora/protocol';
import { startedByMember } from '@agora/adapters';
import { AgoraDaemonClient } from '@agora/daemon';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { workspaceCommand } from './workspace-command.js';
import { backups } from './workspace-files.js';
import { parseFlags } from './arguments.js';
import { deviceStatus, pairCli, remoteUrl } from './remote-pair.js';
import { kbHelp, kbRequest } from './kb.js';
import { launchTui } from './tui/launcher.js';
import { loadQuotas, quotaRows } from './quota.js';
export type { CliIo } from './user-commands.js';

export function formatStatusLine(status: PoolStatusSnapshot): string {
  return (
    `交互 ${status.interaction.active}/${status.interaction.limit}` +
    ` · 执行 ${status.activeModels??status.execution.active}/${status.execution.limit} · 作业 ${status.waitingJobs??0} · 可调度 ${status.freeExecution??0}` +
    ` | 等待协作 ${status.waitingDependency} · 等待配额 ${status.quotaWaiting} · 核验停止中 ${status.needsReconciliation}`
  );
}

/** Runs one command, or opens the terminal interface without one. */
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
  const [subcommand, action] = positionals;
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
  const wantsHelp = flags.help || subcommand === 'help' || (!subcommand && !process.stdin.isTTY);
  // A member may look, and may start an upgrade that the user asked for. That one waits for the turns at work to end.
  const forMembers = wantsHelp || subcommand === 'doctor' || (subcommand === 'upgrade' && (action === 'status' || flags.background));
  if (!forMembers && startedByMember(dirname(socketPath))) {
    io.stderr(subcommand === 'upgrade' ? '升级会等待执行中的轮次结束，未执行。用户要求成员升级时，请追加 --background，然后结束本轮。\n'
      : '这条命令由 Agora 的成员运行，不能代替用户操作 Agora，未执行。请使用 agora_ 开头的工具。Chief 排障可用 agora_task 的 status 和 recover。如果你就是用户，请换到自己打开的终端运行。\n');
    return 1;
  }
  if (subcommand === 'remote') {
    const usage = 'agora remote | remote pair [--name <设备名称>] | remote unpair\n';
    if (flags.help) { io.stdout(usage); return 0; }
    if (!managed || positionals.length > 2 || (action && !['pair', 'unpair'].includes(action)) ||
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
    if (action === 'status') {
      const state = readProgress();
      io.stdout((asJson ? JSON.stringify(state ?? null) : state?.message ?? '暂无升级记录') + '\n');
      return 0;
    }
    const archive = flag('package');
    try {
      const mode = upgradeMode(action ?? 'local');
      if (positionals.length > 2 || (archive && mode !== 'local'))
        throw new Error('agora upgrade [full | remote | status | --package <archive>] [--background]');
      const id = await launchUpgrade(archive ? { archive: realpathSync(archive) } : { source: realpathSync(rootDir), mode });
      if (flags.background) {
        io.stdout('升级已提交，可通过 agora upgrade status 查看进度。\n');
        return 0;
      }
      return await followUpgrade(id, io.stdout);
    } catch (error) { io.stderr((error as Error).message + '\n'); return 1; }
  }
  // Stopping never harms a recovery: it only ends a service that should not run.
  const cutOff = managed && subcommand !== 'daemon' && cutOffUpgrade();
  if (cutOff) {
    io.stderr(cutOff + '\n');
    return 1;
  }
  if (wantsHelp) {
    io.stdout(subcommand === 'kb' ? kbHelp : help);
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
    if (subcommand === 'workspace' && action) return await workspaceCommand(client, socketPath, workspaceId!, positionals, flags, io);
    let configFile = typeof flags.config === 'string' ? resolve(flags.config) : undefined;
    if (flags['self-dev']) {
      if (!managed || !isAgoraSource(rootDir)) {
        throw new Error('--self-dev 只能在本机 AgentAgora 源码根目录中使用');
      }
      const devFile = join(rootDir, 'agora.dev.yaml');
      configFile ??= devFile;
      if (configFile === devFile && !existsSync(devFile)) {
        writeFileSync(devFile, 'version: 1\n', { flag: 'wx', mode: 0o600 });
      }
    }
    if (subcommand === 'daemon' && (action !== 'stop' || positionals.length > 2)) throw new Error('agora daemon stop');
    if (managed && subcommand !== 'daemon') await startLocalDaemon(socketPath);
    await client.connect();
    if (io.signal?.aborted) return 130;
    io.signal?.addEventListener('abort', disconnect, { once: true });
    if (subcommand === 'daemon') return print(managed ? await stopLocalDaemon(client) : await client.request('daemon.stop'));
    if (subcommand === 'quota') {
      if (positionals.length !== 1) throw new Error('agora quota [--refresh] [--json]');
      const quotas = await loadQuotas(client, flags.refresh === true);
      if (asJson) return print(quotas);
      io.stdout('账号额度 · 本地时间\n' + quotaRows(quotas).map(row => row.text).join('\n') + '\n');
      return 0;
    }
    if (subcommand === 'workspace')
      return print({ ...await client.request<object>('daemon.ping'), backups: workspaceId ? backups(agoraHome(), workspaceId) : [] });
    let selfDevRoot: string | undefined;
    if (managed) {
      const opened = await client.request<{ rootDir: string }>('workspace.open', { workspaceId, rootDir,
        configFile });
      if (flags['self-dev']) {
        if (realpathSync(rootDir) !== realpathSync(opened.rootDir)) {
          throw new Error('--self-dev 需要在当前工作区的 AgentAgora 源码根目录启动');
        }
        selfDevRoot = realpathSync(rootDir);
      }
    }
    if (!subcommand) {
      client.close();
      const running = await launchTui({
        socketPath, workspaceId, mouse: flags['no-mouse'] !== true,
        control: managed ? control : undefined, selfDevRoot,
        startDaemon: managed ? () => startLocalDaemon(socketPath) : undefined,
      }, runCli);
      await running.waitUntilExit();
      return 0;
    }
    const handled = await userCommand(client, workspaceId, positionals, flags, io);
    if (handled !== undefined) return handled;

    if (subcommand === 'status') {
      const res = await client.getStatus(workspaceId);
      if (asJson) return print(res);
      io.stdout('[' + res.workspaceId + ' epoch=' + res.daemonEpoch + '] ' + formatStatusLine(res.status) + '\n');
      return 0;
    }

    if (subcommand === 'kb') {
      const params = kbRequest(positionals, flags, !!io.operator && io.operator !== 'cli');
      return print(await client.request('workspace.library', {workspaceId,...params}));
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
