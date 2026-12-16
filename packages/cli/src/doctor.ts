import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { VERIFIED_ISOLATION_MATRIX } from '@agora/adapters';
import { CommonsCoordinator } from '@agora/core';
import { AgoraDaemonClient } from '@agora/daemon';
import type { IsolationMode } from '@agora/protocol';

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
  readonly requestedIsolationMode: IsolationMode;
  readonly checks: readonly DoctorCheckItem[];
}

export interface RunDoctorOptions {
  readonly commonsDir?: string;
  readonly socketPath?: string;
  readonly workspaceId?: string;
  readonly requestedIsolationMode?: IsolationMode;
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
 * `agora doctor` — Environment, Isolation Matrix, L2 Commons & Daemon Diagnostics (Rev 2.3 §3.4, §6.2, §9.1).
 */
export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const platform = process.platform;
  const nodeVersion = process.version;
  const nodeMajor = Number(nodeVersion.replace(/^v/, '').split('.')[0] ?? 0);
  const requestedIsolationMode: IsolationMode = options.requestedIsolationMode ?? 'write-sandboxed';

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
    for (const { bin, kind, label } of engines) {
      const name = 'engine.' + kind;
      const detected = probeBinaryVersion(bin);
      const verifiedVersions = [...(VERIFIED_ISOLATION_MATRIX[kind][platform] ?? [])];
      const versions = verifiedVersions.join(', ') || 'none';
      if (!detected) {
        check(name, 'warn', `${label} CLI ("${bin}") not found on PATH (verified on ${platform}: ${versions})`,
          { detected: null, verifiedVersions });
        continue;
      }
      const exactVerified = verifiedVersions.includes(detected);
      const strict = requestedIsolationMode === 'strict';
      const detail = strict
        ? `strict mode requires OS-enforced read isolation, currently verified as advisory on ${platform}`
        : exactVerified ? 'write-sandboxed verified (write=enforced, read=advisory — explicit notice per Rev 2.3 §3.4)'
          : `当前版本在 ${platform} 上未验证，无法启动会话。已验证版本 ${versions}。请更新 Agora 或选择已验证的引擎。`;
      check(name, strict ? 'error' : exactVerified ? 'ok' : 'warn', `${label}@${detected}: ${detail}`, {
        detected, exactVerified, verifiedWriteIsolation: exactVerified ? 'enforced' : 'unknown',
        verifiedReadIsolation: strict || exactVerified ? 'advisory' : 'unknown',
      });
    }
  }

  // Check derived files and pending publications independently of the daemon.
  const commonsDir = resolve(
    options.commonsDir ?? process.env.AGORA_COMMONS_DIR?.trim() ?? join(homedir(), '.agora', 'commons'),
  );
  if (existsSync(commonsDir)) {
    const gitignorePath = join(commonsDir, '.gitignore');
    const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
    const ignoresDerived = gitignore.includes('_index.md') && gitignore.includes('index.sqlite');
    checks.push({
      name: 'commons.gitignore',
      status: ignoresDerived ? 'ok' : 'error',
      detail: ignoresDerived
        ? `Commons .gitignore ignores derived _index.md & index.sqlite (${commonsDir})`
        : `Commons .gitignore missing _index.md or index.sqlite entries (${gitignorePath})`,
    });

    try {
      const coordinator = new CommonsCoordinator({ commonsDir });
      try {
        const st = coordinator.getStatus();
        checks.push({
          name: 'commons.health',
          status: st.pendingPublishIntents > 0 ? 'warn' : 'ok',
          detail:
            `KB=${st.totalEntries} (verified=${st.verifiedEntries}, diverged=${st.divergedGroups}) · ` +
            `Tools=${st.totalTools} (enabled=${st.enabledTools}, pending_enable=${st.pendingEnableTools}) · ` +
            `Skills=${st.totalSkills} (enabled=${st.enabledSkills}) · Tombstones=${st.activeTombstones}`,
          metadata: { ...st },
        });
      } finally {
        coordinator.close();
      }
    } catch (error) {
      check('commons.health', 'error',
        `Failed to open CommonsCoordinator: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    check('commons.health', 'warn',
        `Commons directory "${commonsDir}" not initialized yet (will initialize on first Daemon start or commons sync)`);
  }

  // The socket is optional.
  const socketPath = options.socketPath;
  if (socketPath && existsSync(socketPath)) {
    const client = new AgoraDaemonClient(socketPath);
    try {
      await client.connect();
      const status = await client.getStatus(options.workspaceId);
      checks.push({
        name: 'daemon.connection',
        status: status.status.needsReconciliation > 0 ? 'warn' : 'ok',
        detail:
          `Connected to Daemon (${status.workspaceId}, epoch=${status.daemonEpoch}) · ` +
          `reconcile=${status.status.needsReconciliation}, pendingApprovals=${status.status.pendingApprovals}`,
        metadata: { workspaceId: status.workspaceId, daemonEpoch: status.daemonEpoch, status: status.status },
      });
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
    requestedIsolationMode,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const status = !report.healthy ? 'ISSUES FOUND' : report.checks.some(c => c.status === 'warn') ? 'WARNINGS' : 'HEALTHY';
  const lines: string[] = [
    `AgentAgora Doctor (${status}) · ${report.platform}/${report.arch} · Node ${report.nodeVersion} · mode=${report.requestedIsolationMode}`,
  ];
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[ERROR]';
    lines.push(`  ${icon} ${c.name}: ${c.detail}`);
  }
  return `${lines.join('\n')}\n`;
}
