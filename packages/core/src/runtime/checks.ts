import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout } from '../worktree/git.js';
import { installDependencies } from '../worktree/parallel-worktrees.js';
import type { StoredTask } from '../store/state-store.js';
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
async function cleanHead(dir: string, signal: AbortSignal) {
  const state = await observeCheckout(dir, signal);
  return state?.paths.size === 0 ? state.head ?? null : null;
}

// Only ordinary reviews can run registered checks in a disposable copy.
// Formal verdicts, explicit analysis-only goals and scoped writers keep their existing restrictions.
export function canCheckCopy(store: WorkspaceStateStore, task: StoredTask) {
  return task.readOnly && !store.getSetting('readOnly.wave:' + task.waveId) &&
    task.helper?.action === 'review' &&
    store.getProject(task.projectId)?.rootDir === store.getSetting('root') &&
    !!store.getSetting('local.checks') && trustLevel(store) !== 'strict';
}

export interface CheckResult { name: string; ok: boolean; output: string; version: string | null; reused?: boolean; isolated?: boolean }

export async function runCheck(store: WorkspaceStateStore, cwd: string, waveId: string,
  name: string, signal: AbortSignal, fresh: boolean, isolated = false): Promise<CheckResult> {
  if (!checkNames.some(entry => entry === name)) invalid('UNKNOWN_CHECK', '请选择已登记的检查');
  const approved = store.getSetting<Record<string,string>>('local.checks');
  if (trustLevel(store) === 'strict' || !approved?.[name] ||
      realpathSync(cwd) !== store.getSetting('root') || allowedChecks(cwd)[name] !== approved[name])
    deny('本机未授权此项目脚本，或脚本已变化');
  const source = cwd;
  const version = await cleanHead(source, signal);
  if (isolated && (!version || (await gitRead(source, ['rev-parse','--show-toplevel'],signal)).trim() !== source))
    deny('隔离验证需要已提交且干净的仓库根目录，当前改动尚未验证');
  const key = 'check:' + waveId + ':' + name;
  const cached = store.getSetting<CheckResult>(key);
  if (!fresh && version && cached?.version === version && cached.ok) return { ...cached, reused: true };
  const home = mkdtempSync(join(tmpdir(), 'agora-check-'));
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, CI: 'true', NO_COLOR: '1',
    AGORA_HOME: join(home,'state'), AGORA_COMMONS_DIR: join(home,'commons'), AGORA_RUN_LIVE_PROBES: '0' };
  try {
    if (isolated) {
      cwd = join(home, 'checkout');
      await promisify(execFile)('git', ['clone','--no-local','--depth=1','--no-tags','--quiet','--',source,cwd],
        {env, signal, timeout:60000});
      if (await cleanHead(cwd, signal) !== version) deny('检查版本已变化，请重试');
      await installDependencies(cwd, signal, undefined, env);
    }
    if (allowedChecks(cwd)[name] !== approved[name] || signal.aborted) deny('检查已取消或脚本发生变化');
    const manager = existsSync(join(cwd, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
    const result = await new Promise<CheckResult>((resolve, reject) => {
      let output = '';
      const child = spawn(manager, ['run', name], { cwd, shell: false, detached: process.platform !== 'win32',
        env,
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
        resolve({name, ok: code === 0 && !signal.aborted, output, version: null, isolated});
      });
    });
    if (version && await cleanHead(cwd, signal) === version && (!isolated || await cleanHead(source, signal) === version))
      result.version = version;
    if (isolated && !result.version) { result.ok = false; result.output += '\n版本变化，不能据此确认当前版本通过。'; }
    store.setSetting(key, result.ok && result.version ? { ...result, output: '' } : undefined);
    return result;
  } finally { rmSync(home, {recursive:true,force:true}); }
}
