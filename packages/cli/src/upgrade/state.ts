import type { UpgradeMode } from './targets.js';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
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
export function liveUpgrade(): boolean {
  try {
    const pid = Number(readFileSync(lockPath(), 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) return true; // other launcher is claiming the lock
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ESRCH';
  }
}

/**
 * Why nothing may start: an upgrade ended halfway. Until `agora upgrade` has settled it, the saved databases may still
 * replace the present ones, and with them everything that a service writes now.
 */
export const cutOffUpgrade = () => existsSync(join(homePath(), 'upgrade-transaction.json')) && !liveUpgrade()
  ? '之前的升级中断，请先运行 agora upgrade 完成恢复' : undefined;

export function readProgress(): UpgradeProgress | undefined {
  try {
    const state: UpgradeProgress = JSON.parse(readFileSync(join(homePath(), 'upgrade.json'), 'utf8'));
    if (inProgress(state) && !liveUpgrade()) {
      return { ...state, phase: 'failed', message: '升级进程已中断，请运行 agora upgrade 恢复' };
    }
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function atomicFile(path: string, data: unknown) {
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, path);
}

export interface Handoff {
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
