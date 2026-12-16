import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { probeGit } from '../worktree/git.js';
import { deny, invalid } from '../support.js';
import { trustLevel } from './trust.js';

export const checkNames = ['typecheck', 'build', 'test', 'verify'] as const;

export function allowedChecks(root: string) {
  const path = join(root, 'package.json');
  if (!existsSync(path) || !lstatSync(path).isFile()) return {};
  const scripts = JSON.parse(readFileSync(path, 'utf8')).scripts ?? {};
  return Object.fromEntries(checkNames.filter(name => typeof scripts[name] === 'string')
    .map(name => [name, createHash('sha256').update(scripts[name]).digest('hex')]));
}

// Reuse only clean, identical committed source in this checkout and this wave.
// Never infer checks from prose, a dirty tree, a previous workspace or an exit signal.
function cleanHead(dir: string) {
  return probeGit(dir, ['status', '--porcelain', '--untracked-files=normal']) === ''
    ? probeGit(dir, ['rev-parse', '--verify', 'HEAD']) : null;
}

export interface CheckResult { name: string; ok: boolean; output: string; version: string | null; reused?: boolean }

export async function runCheck(store: WorkspaceStateStore, cwd: string, waveId: string,
  name: string, signal: AbortSignal, fresh: boolean): Promise<CheckResult> {
  if (!checkNames.some(entry => entry === name)) invalid('UNKNOWN_CHECK', '请选择已登记的检查');
  const approved = store.getSetting<Record<string,string>>('local.checks');
  if (trustLevel(store) === 'strict' || !approved?.[name] ||
      realpathSync(cwd) !== store.getSetting('root') || allowedChecks(cwd)[name] !== approved[name])
    deny('本机未授权此项目脚本，或脚本已变化');
  const version = cleanHead(cwd);
  const key = 'check:' + waveId + ':' + name;
  const cached = store.getSetting<CheckResult>(key);
  if (!fresh && version && cached?.version === version && cached.ok) return { ...cached, reused: true };
  const home = mkdtempSync(join(tmpdir(), 'agora-check-'));
  const manager = existsSync(join(cwd, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  try {
    const result = await new Promise<CheckResult>((resolve, reject) => {
      let output = '';
      const child = spawn(manager, ['run', name], { cwd, shell: false, detached: process.platform !== 'win32',
        env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, CI: 'true', NO_COLOR: '1',
          AGORA_HOME: join(home,'state'), AGORA_COMMONS_DIR: join(home,'commons'), AGORA_RUN_LIVE_PROBES: '0' },
        stdio: ['ignore', 'pipe', 'pipe'] });
      const stop = () => {
        if (!child.pid) return;
        try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* exited */ }
      };
      const timer = setTimeout(stop, 20 * 60_000);
      const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-2048); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      child.on('error', reject);
      child.on('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve({name, ok: code === 0 && !signal.aborted, output, version: version && cleanHead(cwd) === version ? version : null});
      });
    });
    store.setSetting(key, result.ok && result.version ? { ...result, output: '' } : undefined);
    return result;
  } finally { rmSync(home, {recursive:true,force:true}); }
}
