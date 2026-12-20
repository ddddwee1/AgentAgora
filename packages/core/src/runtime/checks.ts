import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout, listDependencyLockfiles } from '../worktree/git.js';

import type { StoredTask } from '../store/state-store.js';
import { deny, invalid } from '../support.js';
import { writeRoot } from './write-scope.js';

export const checkNames = ['typecheck', 'build', 'test', 'verify'] as const;

export function allowedChecks(root: string) {
  const path = join(root, 'package.json');
  try {
    if (!lstatSync(path).isFile()) return {};
    const scripts = JSON.parse(readFileSync(path, 'utf8'))?.scripts;
    return Object.fromEntries(checkNames.filter(name => typeof scripts?.[name] === 'string')
      .map(name => [name, createHash('sha256').update(scripts[name]).digest('hex')]));
  } catch {
    // Missing, inaccessible or incomplete manifests grant no host execution.
    return {};
  }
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
    Object.keys(store.getSetting('local.checks') ?? {}).length > 0;
}

// Keep the menu and the prompt aligned with the checks allowed for this checkout.
export function taskChecks(store:WorkspaceStateStore, task:StoredTask, readOnly:boolean) {
  const scripts=store.getSetting<Record<string,string>>('local.checks');
  if (!scripts || task.repoWrite === false) return [];
  const agent=store.getPrincipal(task.assignee);
  if (!agent || (readOnly ? !canCheckCopy(store,task) : writeRoot(store,agent,task)!==store.getSetting('root'))) return [];
  return checkNames.filter(name=>scripts[name]);
}

export interface CheckResult { name: string; ok: boolean; output: string; version: string | null; reused?: boolean; isolated?: boolean }

export async function runCheck(store: WorkspaceStateStore, cwd: string, waveId: string,
  name: string, signal: AbortSignal, fresh: boolean, isolated = false): Promise<CheckResult> {
  if (!checkNames.some(entry => entry === name)) invalid('UNKNOWN_CHECK', '请选择已登记的检查');
  const approved = store.getSetting<Record<string,string>>('local.checks');
  if (!approved?.[name] ||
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

class InstallInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallInterruptedError';
  }
}

export class InstallCleanExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallCleanExitError';
  }
}

export interface InstallLifecycleHooks {
  readonly onBeforeSpawn?: () => void;
  readonly onPidSpawned?: (pid: number) => void;
  readonly onChildExited?: () => void;
}

const MAX_INSTALL_STDERR_CHARS = 4096;

export async function installDependencies(
  root: string,
  signal?: AbortSignal,
  hooks?: InstallLifecycleHooks,
  env = process.env,
) {
  const locks = listDependencyLockfiles(root);
  for (const file of locks) {
    const cwd = dirname(join(root, file));
    try {
      statSync(join(cwd, 'package.json'));
    } catch (statErr) {
      const code = (statErr as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') continue;
      throw statErr;
    }
    if (signal?.aborted) {
      throw new InstallInterruptedError(file + ' 依赖准备已中断');
    }
    // Persist `processStopped=false` strictly BEFORE spawning each child process.
    try {
      hooks?.onBeforeSpawn?.();
    } catch (preSpawnErr) {
      throw new InstallInterruptedError(
        `${file} 依赖准备启动前持久化状态失败：${preSpawnErr instanceof Error ? preSpawnErr.message : String(preSpawnErr)}`,
      );
    }
    const pnpm = file === 'pnpm-lock.yaml';
    const command = pnpm ? 'pnpm' : 'npm';
    const args = pnpm ? ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']
      : ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
    await new Promise<void>((resolveInstall, rejectInstall) => {
      if (signal?.aborted) {
        rejectInstall(new InstallInterruptedError(file + ' 依赖准备已中断'));
        return;
      }
      const child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...env, CI: 'true', GIT_TERMINAL_PROMPT: '0' },
      });
      // Explicitly drain stderr with a bounded diagnostic tail so large warnings never fill the OS pipe buffer and deadlock.
      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderrTail.length < MAX_INSTALL_STDERR_CHARS) {
          stderrTail += text.slice(0, MAX_INSTALL_STDERR_CHARS - stderrTail.length);
        }
      });
      child.stderr?.resume();

      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        child.stderr?.destroy();
        if (err) rejectInstall(err);
        else resolveInstall();
      };
      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        done(new InstallInterruptedError(file + ' 依赖准备已中断'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        done(new InstallInterruptedError(file + ' 依赖准备超时中断，请检查本机包管理器、网络和锁文件后核对恢复'));
      }, 180_000);
      timer.unref();

      // Register spawned PID strictly without swallowing persistence failures; terminate child & enter unknown protection if registration fails.
      if (typeof child.pid === 'number' && child.pid > 0) {
        try {
          hooks?.onPidSpawned?.(child.pid);
        } catch (pidErr) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          done(
            new InstallInterruptedError(
              `${file} 依赖准备登记子进程 PID 失败：${pidErr instanceof Error ? pidErr.message : String(pidErr)}`,
            ),
          );
          return;
        }
      }

      child.once('error', () => {
        if (settled) return;
        try {
          hooks?.onChildExited?.();
        } catch (exitPersistErr) {
          done(
            new InstallInterruptedError(
              `${file} 依赖准备子进程退出状态落盘失败：${exitPersistErr instanceof Error ? exitPersistErr.message : String(exitPersistErr)}`,
            ),
          );
          return;
        }
        done(new InstallCleanExitError(file + ' 依赖准备失败，请检查本机包管理器、网络和锁文件后恢复任务'));
      });
      child.once('exit', (code, exitSignal) => {
        if (settled) return;
        try {
          hooks?.onChildExited?.();
        } catch (exitPersistErr) {
          done(
            new InstallInterruptedError(
              `${file} 依赖准备子进程退出状态落盘失败：${exitPersistErr instanceof Error ? exitPersistErr.message : String(exitPersistErr)}`,
            ),
          );
          return;
        }
        if (code === 0 && !exitSignal) done();
        else if (exitSignal) done(new InstallInterruptedError(file + ' 依赖准备被信号中断 (' + exitSignal + ')'));
        else {
          const detail = stderrTail.trim() ? `（${stderrTail.trim().slice(0, 200)}）` : '';
          done(new InstallCleanExitError(file + ' 依赖准备失败，请检查本机包管理器、网络和锁文件后恢复任务' + detail));
        }
      });
    });
  }
}
