import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { AgoraDaemonClient } from '@agora/daemon';

export function agoraHome() {
  return resolve(process.env.AGORA_HOME ?? join(homedir(), '.agora'));
}

export function defaultWorkspace(cwd: string) {
  const root = realpathSync(cwd);
  const label = basename(root).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) || 'local';
  return label + '-' + createHash('sha256').update(root).digest('hex').slice(0, 10);
}

function daemonOwner() {
  try { return readFileSync(join(agoraHome(), 'daemon.pid'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** The socket closes before native session teardown. Wait for the owning process to release its workspace. */
export async function stopLocalDaemon(client: AgoraDaemonClient) {
  const owner = daemonOwner();
  await client.request('daemon.stop');
  if (owner) {
    const deadline = Date.now() + 30_000;
    while (daemonOwner() === owner) {
      if (Date.now() > deadline) throw new Error('Daemon is still closing model sessions');
      await wait(50);
    }
  }
  return { stopped: true };
}

export async function startLocalDaemon(socketPath: string) {
  const probe = new AgoraDaemonClient(socketPath);
  try {
    await probe.connect();
    return;
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { probe.close(); }
  const home = agoraHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = join(home, 'daemon.log');
  const fd = openSync(log, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./local-daemon.js', import.meta.url)), home], {
      cwd: home, detached: true, stdio: ['ignore', fd, fd],
    });
    child.unref();
    for (let i = 0; i < 100; i++) {
      await wait(50);
      const test = new AgoraDaemonClient(socketPath);
      try { await test.connect(); return; } catch { if (child.exitCode) break; } finally { test.close(); }
    }
    throw new Error('Daemon did not start. Check ' + log);
  } finally { closeSync(fd); }
}
