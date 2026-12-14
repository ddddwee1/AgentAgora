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

  // 1. Node.js version check (>= 22)
  checks.push({
    name: 'node.runtime',
    status: nodeMajor >= 22 ? 'ok' : 'error',
    detail:
      nodeMajor >= 22
        ? `Node.js ${nodeVersion} on ${platform}/${process.arch}`
        : `Node.js ${nodeVersion} is below required v22+`,
  });

  // 2. Git availability check (required for L2 Commons sync & Phase 4 multi-writer worktrees)
  const gitVersion = probeBinaryVersion('git', ['--version']);
  checks.push({
    name: 'git.binary',
    status: gitVersion ? 'ok' : 'error',
    detail: gitVersion ? `git ${gitVersion} available` : 'git executable not found on PATH',
  });

  // 3. Dual-engine binaries & exact empirical isolation verification (Rev 2.3 §3.4 / §7.1)
  if (options.probeBinaries !== false) {
    const engines: Array<{
      readonly bin: string;
      readonly kind: 'codex-app-server' | 'agy-acp';
      readonly label: string;
    }> = [
      { bin: 'codex', kind: 'codex-app-server', label: 'Codex app-server' },
      { bin: 'agy', kind: 'agy-acp', label: 'AGY ACP' },
    ];

    for (const eng of engines) {
      const detected = probeBinaryVersion(eng.bin, ['--version']);
      const verifiedVersions = [...(VERIFIED_ISOLATION_MATRIX[eng.kind][platform] ?? [])];
      if (!detected) {
        checks.push({
          name: `engine.${eng.kind}`,
          status: 'warn',
          detail: `${eng.label} CLI ("${eng.bin}") not found on PATH (verified on ${platform}: ${verifiedVersions.join(', ') || 'none'})`,
          metadata: { detected: null, verifiedVersions },
        });
        continue;
      }
      const exactVerified = verifiedVersions.includes(detected);
      if (requestedIsolationMode === 'strict') {
        checks.push({
          name: `engine.${eng.kind}`,
          status: 'error',
          detail: `${eng.label}@${detected}: strict mode requires OS-enforced read isolation, currently verified as advisory on ${platform}`,
          metadata: { detected, exactVerified, verifiedWriteIsolation: exactVerified ? 'enforced' : 'unknown', verifiedReadIsolation: 'advisory' },
        });
      } else if (exactVerified) {
        checks.push({
          name: `engine.${eng.kind}`,
          status: 'ok',
          detail: `${eng.label}@${detected}: write-sandboxed verified (write=enforced, read=advisory — explicit notice per Rev 2.3 §3.4)`,
          metadata: { detected, exactVerified: true, verifiedWriteIsolation: 'enforced', verifiedReadIsolation: 'advisory' },
        });
      } else {
        checks.push({
          name: `engine.${eng.kind}`,
          status: 'warn',
          detail: `${eng.label}@${detected}: unverified version for ${platform} (verified: ${verifiedVersions.join(', ') || 'none'}); openSession will fail closed until live probes verify`,
          metadata: { detected, exactVerified: false, verifiedWriteIsolation: 'unknown', verifiedReadIsolation: 'unknown' },
        });
      }
    }
  }

  // 4. L2 Commons health (.gitignore integrity, derived index, divergences, pending local enablement, tombstones)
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
      checks.push({
        name: 'commons.health',
        status: 'error',
        detail: `Failed to open CommonsCoordinator: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  } else {
    checks.push({
      name: 'commons.health',
      status: 'warn',
      detail: `Commons directory "${commonsDir}" not initialized yet (will initialize on first Daemon start or commons sync)`,
    });
  }

  // 5. Optional Daemon connectivity check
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
      checks.push({
        name: 'daemon.connection',
        status: 'warn',
        detail: `Daemon socket "${socketPath}" unreachable: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      client.close();
    }
  } else if (socketPath) {
    checks.push({
      name: 'daemon.connection',
      status: 'warn',
      detail: `Daemon socket "${socketPath}" does not exist (daemon not currently running)`,
    });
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
  const lines: string[] = [
    `AgentAgora Doctor (${report.healthy ? 'HEALTHY' : 'ISSUES FOUND'}) · ${report.platform}/${report.arch} · Node ${report.nodeVersion} · mode=${report.requestedIsolationMode}`,
  ];
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[ERROR]';
    lines.push(`  ${icon} ${c.name}: ${c.detail}`);
  }
  return `${lines.join('\n')}\n`;
}
