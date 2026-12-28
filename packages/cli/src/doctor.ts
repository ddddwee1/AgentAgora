import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeEnvironment, namespaceIssue, sandboxIssue, supportsNativeSandbox } from '@agora/adapters';
import { AgoraDaemonClient } from '@agora/daemon';
import { recentProblems } from './daemon-log.js';
import { homePath } from './upgrade/state.js';

export interface DoctorCheckItem {
  readonly name: string;
  readonly status: 'ok' | 'warn' | 'error';
  readonly detail: string;
  readonly metadata?: Record<string, unknown>;
}

export interface DoctorReport {
  readonly healthy: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly checks: readonly DoctorCheckItem[];
}

export interface RunDoctorOptions {
  readonly socketPath?: string;
  readonly workspaceId?: string;
  readonly probeBinaries?: boolean;
  /** Agora's folder, where daemon.log is. */
  readonly home?: string;
  readonly now?: number;
}

function probeBinaryVersion(bin: string, args: readonly string[] = ['--version']): string | null {
  try {
    const out = execFileSync(bin, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    }).trim();
    const match = out.match(/\d+\.\d+\.\d+/);
    return match ? match[0] : out.split('\n')[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the local Claude Code is signed in, and how. Only these two facts are read: the account, its address and
 * organization stay out of the report.
 */
function probeClaudeLogin(): { loggedIn: boolean; method?: string } | null {
  let out: string;
  try {
    out = execFileSync('claude', ['auth', 'status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8_000, env: claudeEnvironment() });
  } catch (error) {
    // Signed out, it answers with exit status 1 and the same JSON.
    out = String((error as { stdout?: unknown }).stdout ?? '');
  }
  try {
    const status = JSON.parse(out) as { loggedIn?: unknown; authMethod?: unknown };
    return { loggedIn: status.loggedIn === true, ...(typeof status.authMethod === 'string' ? { method: status.authMethod } : {}) };
  } catch {
    return null;
  }
}

/**
 * Sign-in settings in the user's Claude Code settings file. Members read no settings file, so a sign-in kept there
 * works for the user's own sessions and not for theirs. Only the names are returned, never a value.
 */
export function claudeSettingsLogin(env: NodeJS.ProcessEnv = process.env): string[] {
  let settings: { apiKeyHelper?: unknown; env?: unknown };
  try {
    settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'settings.json'), 'utf8'));
  } catch { return []; }
  // Only what signs in or chooses the service: a cloud profile or region by itself signs nobody in.
  const names = settings.env && typeof settings.env === 'object' ? Object.keys(settings.env).filter((key) =>
    /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/.test(key)) : [];
  return [...(settings.apiKeyHelper ? ['apiKeyHelper'] : []), ...names];
}

/**
 * `agora doctor` — Environment, native sandboxes, Daemon Diagnostics (Rev 2.3 §3.4, §6.2, §9.1).
 */
export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const platform = process.platform;
  const nodeVersion = process.version;
  const nodeMajor = Number(nodeVersion.replace(/^v/, '').split('.')[0] ?? 0);

  const check = (name: string, status: DoctorCheckItem['status'], detail: string, metadata?: Record<string, unknown>) =>
    checks.push({ name, status, detail, ...(metadata ? { metadata } : {}) });
  check('node.runtime', nodeMajor >= 22 ? 'ok' : 'error', nodeMajor >= 22
    ? `Node.js ${nodeVersion} on ${platform}/${process.arch}` : `Node.js ${nodeVersion} is below required v22+`);
  const git = probeBinaryVersion('git');
  check('git.binary', git ? 'ok' : 'error', git ? `git ${git} available` : 'git executable not found on PATH');

  if (options.probeBinaries !== false) {
    const engines = [
      { bin: 'codex', kind: 'codex-app-server', label: 'Codex app-server' },
      { bin: 'agy', kind: 'agy-acp', label: 'AGY ACP' },
      { bin: 'claude', kind: 'claude-code', label: 'Claude Code' },
    ] as const;
    // On Linux the sandboxes rest on programs and kernel settings that a system may lack.
    const sandbox = sandboxIssue();
    if (platform === 'linux') check('sandbox.bubblewrap', sandbox ? 'error' : 'ok', sandbox ?? '可用。引擎命令和本地 MCP 服务可以隔离运行。');
    let found = 0;
    for (const { bin, kind, label } of engines) {
      const name = 'engine.' + kind;
      const detected = probeBinaryVersion(bin);
      if (!detected) {
        check(name, 'warn', `${label} CLI ("${bin}") not found on PATH`, { detected: null });
        continue;
      }
      found++;
      const supported = supportsNativeSandbox(platform) && !sandbox;
      // What one engine needs besides. Whether AppArmor lets AGY through shows only when a session starts.
      const unseen = kind === 'agy-acp' && platform === 'linux' ? namespaceIssue('agy') : undefined;
      const lacking = !supported ? undefined : unseen ? unseen + '已经放行时可以忽略。' : sandboxIssue(kind);
      // Claude Code works with the sign-in the user made with it. Agora never signs in itself.
      const login = kind === 'claude-code' ? probeClaudeLogin() : undefined;
      const signedOut = login !== undefined && !login?.loggedIn;
      const settingsLogin = kind === 'claude-code' ? claudeSettingsLogin() : [];
      const detail = sandbox ? '已安装，但沙箱不可用，成员无法启动。请先处理 sandbox.bubblewrap 一项。'
        : !supported ? `当前平台 ${platform} 尚不支持原生隔离`
        : lacking ? '已安装。' + lacking
        : signedOut ? '已安装，但未登录。在终端运行 claude 完成登录后再用。'
        : settingsLogin.length ? `已安装。设置文件里有登录相关的 ${settingsLogin.join('、')}，成员不读取设置文件，只用本机登录或启动 Agora 时的环境变量。请运行 claude 完成本机登录，或把这些变量设在启动 Agora 的环境里。`
        : '已安装。每次新建和恢复会话时检查协议能力和沙箱配置。';
      check(name, !supported ? 'error' : lacking || signedOut || settingsLogin.length ? 'warn' : 'ok', `${label}@${detected} · ${detail}`, {
        detected, supported, isolationCheck: 'session', verifiedReadIsolation: supported ? 'advisory' : 'unknown',
        ...(login !== undefined ? { loggedIn: !!login?.loggedIn, ...(login?.method ? { authMethod: login.method } : {}) } : {}),
      });
    }
    // One engine is enough, none is not: no member could work.
    if (!found) check('engine.none', 'error', '没有找到可用的引擎。安装并登录 codex、agy 或 claude 后，再运行 agora doctor');
  }

  // Check derived files and pending publications independently of the daemon.
  // The socket is optional.
  const socketPath = options.socketPath;
  if (socketPath && existsSync(socketPath)) {
    const client = new AgoraDaemonClient(socketPath);
    try {
      await client.connect();
      const { workspaces, unavailable = {} } =
        await client.request<{ workspaces: string[]; unavailable?: Record<string, string> }>('daemon.ping');
      for (const [id, reason] of Object.entries(unavailable)) check('workspace.' + id, 'error', reason);
      const { workspaceId } = options;
      if (workspaceId && !workspaces.includes(workspaceId)) {
        check('daemon.connection', 'ok', `Connected to Daemon · workspace "${workspaceId}" is not open`);
      } else {
        const status = await client.getStatus(workspaceId);
        checks.push({
          name: 'daemon.connection',
          status: status.status.needsReconciliation > 0 ? 'warn' : 'ok',
          detail:
            `Connected to Daemon (${status.workspaceId}, epoch=${status.daemonEpoch}) · ` +
            `reconcile=${status.status.needsReconciliation}`,
          metadata: { workspaceId: status.workspaceId, daemonEpoch: status.daemonEpoch, status: status.status },
        });
      }
    } catch (error) {
      check('daemon.connection', 'warn',
        `Daemon socket "${socketPath}" unreachable: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      client.close();
    }
  } else if (socketPath) {
    check('daemon.connection', 'warn',
        `Daemon socket "${socketPath}" does not exist (daemon not currently running)`);
  }

  // What the Daemon wrote down over the last day: problems that did not stop the work, but can explain what went wrong.
  const logFile = join(options.home ?? homePath(), 'daemon.log');
  const problems = recentProblems(logFile, (options.now ?? Date.now()) - 86_400_000);
  const count = problems.errors + problems.warnings;
  check('daemon.log', count ? 'warn' : 'ok', !count ? '最近 24 小时没有记录问题'
    : `最近 24 小时记录了 ${problems.errors} 条错误、${problems.warnings} 条警告，详见 ${logFile}。各类最近一条：` +
      problems.latest.map((entry) => '\n      ' + new Date(entry.at).toLocaleString('zh-CN', { hour12: false }) +
        ' ' + (entry.level === 'error' ? '错误' : '警告') + ' [' + entry.area + '] ' + entry.message).join(''),
    { errors: problems.errors, warnings: problems.warnings, latest: problems.latest });

  const healthy = checks.every((c) => c.status !== 'error');
  return {
    healthy,
    platform,
    arch: process.arch,
    nodeVersion,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const status = !report.healthy ? 'ISSUES FOUND' : report.checks.some(c => c.status === 'warn') ? 'WARNINGS' : 'HEALTHY';
  const lines = [`AgentAgora Doctor (${status}) · ${report.platform}/${report.arch} · Node ${report.nodeVersion}`];
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[ERROR]';
    lines.push(`  ${icon} ${c.name}: ${c.detail}`);
  }
  return `${lines.join('\n')}\n`;
}
