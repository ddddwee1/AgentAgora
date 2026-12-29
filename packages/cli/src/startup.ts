import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { daemonOwner, homePath, readProgress, switching, upgradeHold } from './upgrade/state.js';
import { rotateLog } from './daemon-log.js';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { AgoraDaemonClient } from '@agora/daemon';
import { nodeNetworkFlags } from './node-flags.js';

export function agoraHome() {
  return homePath();
}

export function defaultWorkspace(cwd: string) {
  const root = realpathSync(cwd);
  const label = basename(root).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) || 'local';
  return label + '-' + createHash('sha256').update(root).digest('hex').slice(0, 10);
}

/** The socket closes before native session teardown. Wait for the owning process to release its workspace. */
export async function stopLocalDaemon(client: AgoraDaemonClient, upgradeId?: string) {
  const owner = daemonOwner();
  await client.request('daemon.stop', { upgradeId });
  if (owner) {
    const deadline = Date.now() + 30_000;
    while (daemonOwner() === owner) {
      if (Date.now() > deadline) throw new Error('Daemon is still closing model sessions');
      await wait(50);
    }
  }
  return { stopped: true };
}

export async function startLocalDaemon(socketPath: string, stage?: { id: string; root: string }) {
  const probe = new AgoraDaemonClient(socketPath);
  try {
    await probe.connect();
    return;
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { probe.close(); }
  if (!stage) {
    const held = upgradeHold();
    if (held) throw new Error(held);
    if (switching(readProgress())) throw new Error('正在切换版本，请稍后重试');
  }
  const home = agoraHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = join(home, 'daemon.log');
  // Only when no Daemon writes to it: one that is still starting holds its lock before its socket answers.
  try { if (!daemonOwner()) rotateLog(log); } catch { /* A log that cannot move aside grows on. The start must not fail for it. */ }
  const fd = openSync(log, 'a', 0o600);
  try {
    const entry = stage ? join(stage.root, 'dist/local-daemon.js') : fileURLToPath(new URL('./local-daemon.js', import.meta.url));
    const child = spawn(process.execPath, [...nodeNetworkFlags(), entry, home, ...(stage ? [stage.id] : [])], {
      cwd: home, detached: true, stdio: ['ignore', fd, fd],
    });
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.unref();
    for (let i = 0; i < (stage ? 300 : 100); i++) {
      await wait(50);
      const test = new AgoraDaemonClient(socketPath);
      try { await test.connect(); return; } catch {
        // Another start at the same moment took the workspaces. Then that one's service is on its way.
        if (failure || ((child.exitCode !== null || child.signalCode) && (stage || !daemonOwner()))) break;
      } finally { test.close(); }
    }
    if (stage && child.exitCode === null && !failure) {
      child.kill('SIGTERM');
      // No turns can be admitted by an unverified candidate.
      for (let i = 0; i < 50 && child.exitCode === null && !child.signalCode; i++) await wait(50);
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }
    throw failure ?? new Error('Daemon did not start. Check ' + log);
  } finally { closeSync(fd); }
}
