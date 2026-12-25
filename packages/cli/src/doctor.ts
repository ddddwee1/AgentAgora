import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { supportsNativeSandbox } from '@agora/adapters';
import { AgoraDaemonClient } from '@agora/daemon';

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
    ] as const;
    let found = 0;
    for (const { bin, kind, label } of engines) {
      const name = 'engine.' + kind;
      const detected = probeBinaryVersion(bin);
      if (!detected) {
        check(name, 'warn', `${label} CLI ("${bin}") not found on PATH`, { detected: null });
        continue;
      }
      found++;
      const supported = supportsNativeSandbox(platform);
      const detail = !supported ? `当前平台 ${platform} 尚不支持原生隔离`
        : '已安装。每次新建和恢复会话时检查协议能力和沙箱配置。';
      check(name, !supported ? 'error' : 'ok', `${label}@${detected} · ${detail}`, {
        detected, supported, isolationCheck: 'session', verifiedReadIsolation: supported ? 'advisory' : 'unknown',
      });
    }
    // One engine is enough, none is not: no member could work.
    if (!found) check('engine.none', 'error', '没有找到可用的引擎。安装并登录 codex 或 agy 后，再运行 agora doctor');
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
            `reconcile=${status.status.needsReconciliation}, pendingApprovals=${status.status.pendingApprovals}`,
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
