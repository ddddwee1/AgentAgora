import type { UpgradeMode } from './targets.js';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const homePath = () => resolve(process.env.AGORA_HOME ?? join(homedir(), '.agora'));
export const releaseRoot = dirname(fileURLToPath(new URL('../../package.json', import.meta.url)));
export const currentLink = () => join(homePath(), 'versions', 'current');
export const activeRoot = () => (existsSync(currentLink()) ? realpathSync(currentLink()) : releaseRoot);
export const versionOf = (root = releaseRoot): string =>
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

export interface UpgradeProgress {
  id: string;
  mode?: UpgradeMode;
  commit?: string;
  remoteVersion?: string;
  phase: 'stage' | 'publish' | 'deploy' | 'verify' | 'build' | 'test' | 'package' | 'drain' | 'switch' | 'check' | 'rollback' | 'done' | 'failed';
  message: string;
  from: string;
  to?: string;
  reload?: boolean;
  started: number;
}
export const inProgress = (p?: UpgradeProgress) => !!p && p.phase !== 'failed' && p.phase !== 'done';
export const switching = (p?: UpgradeProgress) => !!p && ['switch', 'check', 'deploy', 'verify', 'rollback'].includes(p.phase);
export const lockPath = () => join(homePath(), 'upgrade.lock');
const upgradeWorker = 'upgrade/worker.js';
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const confirmed = new Set<string>();

/** The process that a lock file names, while it runs. The number stays behind after a crash, and later it can belong to any other program. */
export function lockOwner(path: string, program: string): number | undefined {
  let pid: number;
  try { pid = Number(readFileSync(path, 'utf8')); }
  catch (error) { if (code(error) === 'ENOENT') return; throw error; }
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  try { process.kill(pid, 0); }
  catch (error) { if (code(error) === 'ESRCH') return; }
  if (confirmed.has(pid + program)) return pid;
  const { status, stdout } = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  // Without an answer the owner counts as running. Two of them would be worse than none.
  if (status === 0 && stdout.trim() && !stdout.includes(program)) return;
  confirmed.add(pid + program);
  return pid;
}

/** A number that a crash left behind can be this process's own by now. That one holds nothing. */
const ownerOf = (path: string, program: string) => {
  const pid = lockOwner(path, program);
  return pid === process.pid ? undefined : pid;
};

// BSD opens and locks in one step. The kernel lets go when the process ends, however it ends, so no leftover ever counts.
const O_EXLOCK = 0x20;
const kept: number[] = [];

/** Takes a lock file for this process. False while its owner runs. */
export function claimLock(path: string, program: string): boolean {
  return (process.platform === 'darwin' ? kernelLock(path, program) : undefined) ?? claimByName(path, program);
}

function kernelLock(path: string, program: string): boolean | undefined {
  for (let i = 0; i < 5; i++) {
    let fd: number;
    try { fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK, 0o600); }
    catch (error) {
      // Held: by the owner, or by a start that decides at this moment. Either way it is not this one's.
      if (code(error) === 'EAGAIN') return false;
      if (code(error) === 'ENOTSUP' || code(error) === 'EOPNOTSUPP') return undefined;
      // A leftover without write permission, as a restored backup may leave it. The file stays, only its mode changes.
      if (code(error) === 'EACCES' && i < 4) {
        if (ownerOf(path, program)) return false;
        try { chmodSync(path, 0o600); continue; } catch { return undefined; }
      }
      throw error;
    }
    let mine = false;
    try {
      // A process of an older version holds the file alone, without the kernel's lock. While it runs, the lock is its.
      if (ownerOf(path, program)) return false;
      ftruncateSync(fd, 0);
      writeSync(fd, String(process.pid), 0);
      // The name may lead to another file by now. A lock on a file without the name holds nothing.
      mine = statSync(path, { throwIfNoEntry: false })?.ino === fstatSync(fd).ino;
      if (mine) kept.push(fd);
      else continue;
      return true;
    } finally {
      if (!mine) closeSync(fd);
    }
  }
  return false;
}

function claimByName(path: string, program: string): boolean {
  // Complete before it gets the name, so a file without a number is a leftover too.
  const own = path + '.' + process.pid, old = own + '.old';
  writeFileSync(own, String(process.pid), { mode: 0o600 });
  try {
    for (let i = 0; i < 5; i++) {
      try { linkSync(own, path); return true; }
      catch (error) { if (code(error) !== 'EEXIST') throw error; }
      const judged = statSync(path, { throwIfNoEntry: false })?.ino;
      if (ownerOf(path, program)) return false;
      // Only the leftover that was judged goes: a start that took the name meanwhile keeps it.
      if (statSync(path, { throwIfNoEntry: false })?.ino !== judged) continue;
      try { renameSync(path, old); }
      catch (error) { if (code(error) !== 'ENOENT') throw error; continue; }
      if (statSync(old).ino === judged || !ownerOf(old, program)) continue;
      // Another start had replaced the leftover in the meantime. The lock is that one's.
      linkSync(old, path);
      return false;
    }
    return false;
  } finally {
    rmSync(own, { force: true });
    rmSync(old, { force: true });
  }
}
export const claimUpgrade = () => claimLock(lockPath(), upgradeWorker);
export const liveUpgrade = () => !!lockOwner(lockPath(), upgradeWorker);

const daemonLock = (home: string) => join(home, 'daemon.pid');
export const claimDaemon = (home: string) => claimLock(daemonLock(home), 'local-daemon.js');
/** The process that has the workspaces open. */
export const daemonOwner = () => lockOwner(daemonLock(homePath()), 'local-daemon.js');

/**
 * Why nothing may start: an upgrade ended halfway. Until `agora upgrade` has settled it, the saved databases may still
 * replace the present ones, and with them everything that a service writes now.
 */
export const cutOffUpgrade = () => existsSync(join(homePath(), 'upgrade-transaction.json')) && !liveUpgrade()
  ? '之前的升级中断，请先运行 agora upgrade 完成恢复' : undefined;

/**
 * Why no ordinary service may start: an upgrade holds the databases. While it runs, it starts the services that it needs
 * itself, and a recovery that has just begun may still put the saved databases back over what a service writes now.
 */
export const upgradeHold = () => cutOffUpgrade() ??
  (existsSync(join(homePath(), 'upgrade-transaction.json')) ? '正在切换版本，请稍后重试' : undefined);

export function readProgress(): UpgradeProgress | undefined {
  let state: UpgradeProgress;
  try { state = JSON.parse(readFileSync(join(homePath(), 'upgrade.json'), 'utf8')); }
  catch (error) {
    // It only tells what was shown last. A damaged one must not stop every command.
    if (code(error) === 'ENOENT' || error instanceof SyntaxError) return;
    throw error;
  }
  if (inProgress(state) && !liveUpgrade())
    return { ...state, phase: 'failed', message: '升级进程已中断，请运行 agora upgrade 恢复' };
  return state;
}

/** Waits until a file, or the names in a directory, would survive a power cut. */
export function flush(path: string) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); }
  catch (error) {
    // Some file systems cannot flush a directory. Its names then reach the disk the way that file system does it.
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(code(error) ?? '') || !fstatSync(fd).isDirectory()) throw error;
  } finally { closeSync(fd); }
}

/** The content is on the disk before the name points to it. After a power cut there is the old file or the new one, never an empty one. */
export function atomicFile(path: string, data: unknown) {
  const tmp = path + '.' + process.pid + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    flush(tmp);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  flush(dirname(path));
}

export interface Handoff {
  resetNote?: string;
  agent?: string;
  share?: string;
  upgrade: string;
  draft?: import('../tui/composer.js').Draft;
  mouse?: boolean;
}
export interface TerminalControl {
  previous?: Handoff;
  handoff: (next: Handoff) => void;
}
