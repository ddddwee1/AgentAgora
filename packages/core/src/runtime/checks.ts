import { inspectReceipt, registeredChecks, type Verification, type Receipt } from '../knowledge/verification.js';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout, listDependencyLockfiles } from '../worktree/git.js';

import type { StoredTask } from '../store/state-store.js';
import { deny, invalid } from '../support.js';
import { writeRoot } from './write-scope.js';

export const checkNames = ['typecheck', 'build', 'test', 'verify'] as const;

const digest = (text:string) => createHash('sha256').update(text).digest('hex');
const recipe = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\.(?:py|sh)$/;

// Only an explicit local checks refresh pins additional project scripts.
// Never execute a path, arguments, or shell text supplied by a tool caller.
function script(root:string,name:string) {
  if (!recipe.test(name)) return;
  const file=join(root,'.agora','checks',name);
  const st=lstatSync(file,{throwIfNoEntry:false});
  if (!st?.isFile() || st.size>128*1024 || realpathSync(file)!==file || st.nlink!==1) return;
  return readFileSync(file,'utf8');
}

export function allowedChecks(root:string, includeScripts=false) {
  const checks: Record<string,string> = {};
  const path = join(root,'package.json');
  try {
    if (lstatSync(path).isFile()) {
      const scripts=JSON.parse(readFileSync(path,'utf8'))?.scripts;
      for (const name of checkNames) if (typeof scripts?.[name]==='string') checks[name]=digest(scripts[name]);
    }
  } catch { /* No valid package manifest. */ }
  const dir=join(root,'.agora','checks');
  if (includeScripts && lstatSync(dir,{throwIfNoEntry:false})?.isDirectory() && realpathSync(dir)===dir)
    for (const name of readdirSync(dir).sort()) {
      const source=script(root,name);
      if (source) checks[name]=digest(source);
    }
  return checks;
}

// Reuse only clean, identical committed source in this checkout and this wave.
// Never infer checks from prose, a dirty tree, a previous workspace or an exit signal.
export async function cleanHead(dir: string, signal: AbortSignal, ignoreKnowledgeDrafts = false) {
  const state = await observeCheckout(dir, signal);
  if (!state) return null;
  if (state.paths.size === 0) return state.head ?? null;
  if (ignoreKnowledgeDrafts && [...state.paths].every(p => p.startsWith('.agora/knowledge/')))
    return state.head ?? null;
  return null;
}

// Only ordinary reviews can run registered checks in a disposable copy.
// Formal verdicts, explicit analysis-only goals and scoped writers keep their existing restrictions.
export function canCheckCopy(store: WorkspaceStateStore, task: StoredTask) {
  return task.readOnly && !store.getSetting('readOnly.wave:' + task.waveId) &&
    task.helper?.action === 'review' &&
    store.getProject(task.projectId)?.rootDir === store.getSetting('root') &&
    checkNames.some(name=>!!store.getSetting<Record<string,string>>('local.checks')?.[name]);
}

// Keep the menu and the prompt aligned with the checks allowed for this checkout.
export function taskChecks(store:WorkspaceStateStore, task:StoredTask, readOnly:boolean) {
  const scripts=store.getSetting<Record<string,string>>('local.checks');
  if (!scripts || task.repoWrite === false) return [];
  const agent=store.getPrincipal(task.assignee);
  if (!agent || (readOnly ? !canCheckCopy(store,task) : writeRoot(store,agent,task)!==store.getSetting('root'))) return [];
  return Object.keys(scripts).filter(name=>checkNames.some(k=>k===name) || (!readOnly && recipe.test(name)));
}

export interface CheckResult { receipt?:Receipt; diagnostic?:string; name: string; ok: boolean; output: string; version: string | null; reused?: boolean; isolated?: boolean }

export async function runCheck(store: WorkspaceStateStore, cwd: string, waveId: string,
  name: string, signal: AbortSignal, fresh: boolean, isolated = false,
  retain?: (log:string, truncated:boolean)=>void, proof?:Verification): Promise<CheckResult> {
  const sourceScript = !isolated && recipe.test(name) ? script(cwd,name) : undefined;
  if (!sourceScript && !checkNames.some(entry=>entry===name)) invalid('UNKNOWN_CHECK','请选择已登记的检查');
  const canonical = realpathSync(cwd);
  const approved = proof ? registeredChecks(store, canonical) : store.getSetting<Record<string,string>>('local.checks');
  if (!approved?.[name] ||
      (!proof && canonical !== store.getSetting('root')) || (sourceScript ? digest(sourceScript) : allowedChecks(cwd)[name]) !== approved[name])
    deny('本机未授权此项目脚本，或脚本已变化');
  const source = cwd;
  const version = await cleanHead(source, signal, !!proof);
  if (proof && (!sourceScript || !fresh || !version || version!==proof.head || approved[name]!==proof.script || name!==proof.spec.check))
    deny('验证要求已登记脚本和未变化的干净提交');
  if (isolated && (!version || (await gitRead(source, ['rev-parse','--show-toplevel'],signal)).trim() !== source))
    deny('隔离验证需要已提交且干净的仓库根目录，当前改动尚未验证');
  const manager=existsSync(join(source,'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  const key = 'check:'+waveId+':'+name;
  // A script may depend on devices and a Python environment that Git cannot
  // identify. Only reuse package checks in the same execution environment.
  const environment=digest(JSON.stringify([source,manager,process.execPath,process.version,process.env.PATH,
    process.platform,process.arch,isolated,approved[name]]));
  const cached = store.getSetting<CheckResult & {environment:string}>(key);
  if (!sourceScript && !fresh && version && cached?.environment===environment && cached.version===version && cached.ok)
    return {name,ok:true,output:'',version,reused:true,isolated};
  const home = mkdtempSync(join(tmpdir(), 'agora-check-'));
  const receipt=join(home,'receipt.json');
  const env = { ...(proof && {AGORA_RECEIPT_FILE:receipt,AGORA_CHECK_CASE:proof.spec.id,AGORA_MATERIAL_SHA256:proof.ref}), PATH: process.env.PATH, HOME: home, TMPDIR: home, CI: 'true', NO_COLOR: '1',
    AGORA_HOME: join(home,'state'), AGORA_COMMONS_DIR: join(home,'commons'), AGORA_RUN_LIVE_PROBES: '0' };
  try {
    if (isolated) {
      cwd = join(home, 'checkout');
      await promisify(execFile)('git', ['-c','core.hooksPath=/dev/null','clone','--no-local','--depth=1','--no-tags','--quiet','--',source,cwd],
        {env, signal, timeout:60000});
      if (await cleanHead(cwd, signal) !== version) deny('检查版本已变化，请重试');
      await installDependencies(cwd, signal, undefined, env);
    }
    if ((!sourceScript && allowedChecks(cwd)[name]!==approved[name]) || signal.aborted) deny('检查已取消或脚本发生变化');
    const file=join(home,name);
    if (sourceScript) writeFileSync(file,sourceScript,{mode:0o600,flag:'wx'});
    const result = await new Promise<CheckResult>((resolve, reject) => {
      let output = '', log = '', truncated = false;
      let failure = '';
      const bin=sourceScript ? (name.endsWith('.sh') ? '/bin/sh' : 'python3') : manager;
      const child = spawn(bin, sourceScript ? [file] : ['run', name], { cwd, shell: false, detached: process.platform !== 'win32',
        env,
        stdio: ['ignore', 'pipe', 'pipe'] });
      const stop = () => {
        if (!child.pid) return;
        try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* exited */ }
      };
      const timer = setTimeout(stop, 20 * 60_000);
      const collect = (part:string) => {
        if (retain) {
          const length=256*1024;
          if (log.length+part.length>length) truncated=true;
          log=(log+part).slice(-length);
        }
        if (!failure) failure=part.split('\n').find(l=>/\b(error|failed|failure|exception|traceback)\b/i.test(l))?.slice(0,380) ?? '';
        output = (output + part).slice(-2048);
      };
      // First of all: a spawn that fails, for example with no file descriptor left, has no pipes and reports here.
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      if (!child.stdout || !child.stderr) return;
      child.stdout.setEncoding('utf8').on('data', collect);
      child.stderr.setEncoding('utf8').on('data', collect);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      // A process the script left behind can keep the pipes open, so close would not follow the exit.
      child.on('exit', () => {
        const leftover = setTimeout(() => { stop(); child.stdout?.destroy(); child.stderr?.destroy(); }, 2000);
        child.on('close', () => clearTimeout(leftover));
      });
      child.on('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        const ok=code===0 && !signal.aborted;
        if (!signal.aborted) retain?.(log,truncated);
        const tail=ok ? output.trimEnd().slice(-480) : output.trimEnd();
        resolve({name,ok,output:!ok && failure && !tail.includes(failure) ? failure+'\n…\n'+tail.slice(-1616) : tail,version:null,isolated});
      });
    });
    if (version && await cleanHead(cwd, signal, !!proof) === version && (!isolated || await cleanHead(source, signal) === version))
      result.version = version;
    if (isolated && !result.version) { result.ok = false; result.output += '\n版本变化，不能据此确认当前版本通过。'; }
    if (sourceScript && script(source,name)!==sourceScript) {
      result.ok=false; result.version=null; result.output='检查脚本已变化，请重新登记并核验。';
    }
    if (proof) {
      const exitOk = result.ok;
      const inspected = inspectReceipt(receipt, proof.spec);
      result.receipt = inspected.receipt;
      result.ok = exitOk && result.version === proof.head && result.receipt?.status === 'passed';
      result.diagnostic = result.ok ? undefined :
        result.version !== proof.head ? '验证期间工作区提交或草稿外文件发生变化' :
        !exitOk ? (inspected.reason ? '脚本非零退出 · ' + inspected.reason : '脚本非零退出') :
        inspected.reason ?? '回执未通过校验';
      result.output = result.ok ? '登记用例通过' : result.receipt?.status === 'failed' ? '实测失败' : '未实测或回执无效';
    }
    if (!sourceScript) store.setSetting(key, result.ok && result.version ? { ...result, output:'',environment } : undefined);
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
      // The project's .npmrc may name a program of its own as Git, which npm would run for a Git dependency: it is Git.
      : ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--git=git'];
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
        try { child.kill('SIGTERM'); } catch { /* It has exited already. */ }
        done(new InstallInterruptedError(file + ' 依赖准备已中断'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* It has exited already. */ }
        done(new InstallInterruptedError(file + ' 依赖准备超时中断，请检查本机包管理器、网络和锁文件后核对恢复'));
      }, 180_000);
      timer.unref();

      // Register spawned PID strictly without swallowing persistence failures; terminate child & enter unknown protection if registration fails.
      if (typeof child.pid === 'number' && child.pid > 0) {
        try {
          hooks?.onPidSpawned?.(child.pid);
        } catch (pidErr) {
          try { child.kill('SIGTERM'); } catch { /* It has exited already. */ }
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
