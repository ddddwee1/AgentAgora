import { conflict } from '../support.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WorktreeRecord } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';
import type { WorktreeOperationIntentRecord } from '../store/records.js';

// Variables that tie Git to one repository. A daemon first started from a Git hook inherits them, and every
// command would then act on that repository, whatever directory it runs in.
const repositoryVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE'];

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of repositoryVariables) delete env[name];
  // File names as they are written, Chinese included. Quoted with octal escapes they were unreadable in messages.
  if (env.GIT_CONFIG_COUNT === undefined) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotepath', GIT_CONFIG_VALUE_0: 'false' });
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'AgentAgora',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agora@local',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'AgentAgora',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agora@local',
  };
}

const execute = promisify(execFile);

// Read-only observations run while the caller owns its directory, outside SQLite.
export async function gitRead(cwd: string, args: string[], signal?: AbortSignal) {
  const {stdout} = await execute('git', args, {
    cwd, env: {...gitEnv(), GIT_OPTIONAL_LOCKS: '0'}, encoding: 'utf8', timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024, signal,
  });
  return stdout;
}

export async function observeCheckout(cwd: string, signal?: AbortSignal) {
  try {
    const raw = await gitRead(cwd, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind',
      '--no-renames', '--untracked-files=all', '-z', '--', '.'], signal);
    const records = raw.split('\0');
    const oid = records.find(s => s.startsWith('# branch.oid '))?.slice(13);
    const files = records.filter(line => line && !line.startsWith('# '));
    const prefix = files.length ? (await gitRead(cwd, ['rev-parse', '--show-prefix'], signal)).replace(/\n$/, '') : '';
    const paths = new Set<string>();
    for (const entry of files) {
      // Porcelain v2 keeps paths NUL-delimited, including embedded spaces and newlines.
      const path = /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9}|\? )([\s\S]+)$/.exec(entry)?.[1];
      if (!path || !path.startsWith(prefix)) return null;
      paths.add(path.slice(prefix.length));
    }
    return {head: oid && /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined, paths};
  } catch { return null; }
}

export function runGit(cwd: string, args: readonly string[], timeout = 20_000): string {
  return execFileSync('git', [...args], {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  }).trim();
}

/**
 * Output that may be large, such as a diff: read as it comes without blocking, kept up to `limit` bytes and cut at a
 * line end, and counted up to `count` bytes, past which Git is stopped.
 */
export function readGitLimited(cwd: string, args: readonly string[], limit: number, count = 256 * 1024 * 1024, timeout = 60_000) {
  return new Promise<{ text: string; bytes: number; truncated: boolean; more: boolean }>((resolve, reject) => {
    // A read takes no optional locks, such as the index lock of `git status`, so it never stands in a commit's way.
    const child = spawn('git', [...args], { cwd, env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const kept: Buffer[] = [];
    let size = 0, bytes = 0, more = false, late = false, done = false, stderr = '';
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Output stopped for its size is a result, however late. Otherwise a timeout is reported as one.
      if (late && !more) return reject(new Error('git ' + args[0] + ' 超过 ' + Math.ceil(timeout / 1000) + ' 秒没有完成，已停止'));
      if (code !== 0 && !more) return reject(Object.assign(new Error('git ' + args[0] + ' 失败：' + (stderr.trim() || '退出码 ' + code)), { stderr }));
      const output = Buffer.concat(kept);
      if (bytes <= limit) return resolve({ text: output.toString('utf8').trimEnd(), bytes, truncated: false, more });
      const end = output.lastIndexOf(0x0a);
      // A line longer than half of what is shown is cut where it is, leaving out a character that the cut split.
      const text = end > output.length / 2 ? output.subarray(0, end).toString('utf8') : new TextDecoder().decode(output, { stream: true });
      resolve({ text, bytes, truncated: true, more });
    };
    // Git tidies its lock files on SIGTERM. What still runs, or still holds the output open, goes 2 seconds later.
    const stop = () => {
      child.kill('SIGTERM');
      setTimeout(() => { child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); finish(null); }, 2000).unref();
    };
    // Git that has already finished is not late: only something it started holds the output open.
    // Decided after the poll phase, so that an exit which a busy event loop has not yet seen still counts.
    const timer = setTimeout(() => setImmediate(() => {
      if (done) return;
      if (child.exitCode === null) { late = true; return stop(); }
      child.stdout.destroy(); child.stderr.destroy(); finish(child.exitCode);
    }), timeout);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (size < limit) { kept.push(chunk.subarray(0, limit - size)); size += Math.min(chunk.length, limit - size); }
      if (bytes > count && !more) { more = true; stop(); }
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { if (!done) { done = true; clearTimeout(timer); reject(error); } });
    child.on('close', finish);
    // Git has finished, but something it started may keep the output open. Its own output is complete by then.
    child.on('exit', (code) => {
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(code); }, 2000).unref();
    });
  });
}

function mergedTree(root: string, commit: string): string | undefined {
  const { status, stdout } = spawnSync('git', ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', 'HEAD', commit], {
    cwd: root, env: gitEnv(), encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  // 1 means conflicts. The tree then holds the files with their conflict markers, where the merge would leave them.
  const tree = stdout?.split('\0')[0];
  return (status === 0 || status === 1) && tree && /^[0-9a-f]{40,64}$/.test(tree) ? tree : undefined;
}

/** A path as it is spelled on the disk. Where the disk ignores case, `local.json` may be the user's `Local.json`. */
function spelling(root: string, path: string, listed: Map<string, string[]>): string {
  let dir = root;
  const parts = path.split('/').map((part) => {
    let names = listed.get(dir);
    if (!names) {
      try { names = readdirSync(dir); } catch { names = []; /* reached a file */ }
      listed.set(dir, names);
    }
    const fold = (name: string) => name.normalize('NFC').toLowerCase();
    const name = names.includes(part) ? part : names.find((name) => fold(name) === fold(part)) ?? part;
    dir = join(dir, name);
    return name;
  });
  return parts.join('/');
}

/**
 * Files outside Git that merging `commit` into the checkout would replace. Git itself stops for a new file,
 * but silently overwrites one that `.gitignore` names, such as a local configuration.
 */
export function filesInTheWay(root: string, commit: string): string[] {
  const list = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv(), encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
  const diff = (filter: string, ...range: string[]) => list('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--diff-filter=' + filter, ...range);
  const merged = mergedTree(root, commit);
  // Without the merged result: what the commit adds, of what its side changed.
  const missing = new Set(diff('A', 'HEAD', merged ?? commit));
  const written = merged ? [...missing] : diff('d', 'HEAD...' + commit).filter((path) => missing.has(path));
  const checked = new Map<string, 'free' | 'directory' | 'taken'>();
  const look = (path: string) => {
    let state = checked.get(path);
    if (!state) {
      const entry = lstatSync(join(root, path), { throwIfNoEntry: false });
      state = !entry ? 'free' : entry.isDirectory() ? 'directory' : 'taken';
      checked.set(path, state);
    }
    return state;
  };
  const taken = new Set<string>();
  for (const path of written) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const part = parts.slice(0, i).join('/'), state = look(part);
      // A file where the commit needs a directory is replaced as well, and so is a directory where it needs a file.
      if (state === 'taken' || (state === 'directory' && i === parts.length && readdirSync(join(root, part)).length)) taken.add(part);
      if (state !== 'directory') break;
    }
  }
  // Only Git knows whether it tracks a path under another spelling, as after a rename from `readme` to `README`.
  const listed = new Map<string, string[]>(), found = new Set<string>(), paths = [...taken].map((path) => spelling(root, path, listed));
  // The identity of a file, or none for one that is not there.
  const id = (path: string) => lstatSync(join(root, path), { throwIfNoEntry: false })?.ino ?? -1;
  for (let i = 0; i < paths.length; i += 200) {
    const part = paths.slice(i, i + 200);
    // A file that Git tracks under any spelling: `button.tsx` in Git may be the `Button.tsx` on the disk. The same file it
    // is when both names lead to it.
    const known = new Set(list('ls-files', '-z', '--cached', '--', ...part.map((path) => ':(literal,icase)' + path)).map(id));
    known.delete(-1);
    // Git lists the files of a folder whose case differs on the disk as untracked, although it tracks them.
    for (const path of list('--literal-pathspecs', 'ls-files', '-z', '--others', '--', ...part)) if (!known.has(id(path))) found.add(path);
    // A file in a repository of its own, such as a clone in an ignored folder, is not Git's here either.
    for (const path of part) if (look(path) === 'taken' && !known.has(id(path))) found.add(path);
  }
  return [...found];
}

/**
 * The directories in which a Git process works now, hooks included: Git waits for them. Undefined where nobody can tell.
 * Only processes of this user count, and those are the ones that can hold a commit of the daemon.
 */
export function gitWorkingDirectories(): string[] | undefined {
  const lsof = '/usr/sbin/lsof';
  if (!existsSync(lsof)) return;
  // Git itself, by its exact name: `gitui` or `gitk` may stay open in a repository for hours. Without a UTF-8 locale lsof
  // writes other letters as escapes, and such a path would never match.
  const { status, stdout, error } = spawnSync(lsof, ['-a', '-c', '/^git$/', '-d', 'cwd', '-Fn', '-w'], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
  // 1 also means that no such process runs. Then nothing is printed.
  if (error || (status !== 0 && (status !== 1 || stdout.trim()))) return;
  return stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
}

/** What Git or one of its hooks said, short enough for a status line. */
export function gitReason(error: unknown): string {
  const { code, stderr, stdout } = error as { code?: string; stderr?: unknown; stdout?: unknown };
  if (code === 'ETIMEDOUT') return 'Git 超过 20 秒没有完成';
  const said = [stderr, stdout].find(text => typeof text === 'string' && text.trim());
  const lines = String(said ?? (error instanceof Error ? error.message : error)).split('\n').map(line => line.trim()).filter(Boolean);
  return lines.slice(-4).join(' ').replaceAll(homedir(), '~').slice(0, 400);
}

export function probeGit(dir: string, args: readonly string[]): string | null {
  try {
    return runGit(dir, args);
  } catch {
    return null;
  }
}

export type GitBranchState =
  | { readonly ok: true; readonly detached: false; readonly branch: string }
  | { readonly ok: true; readonly detached: true; readonly branch: null }
  | { readonly ok: false; readonly error: string };

/**
 * Strictly distinguishes:
 * (a) an attached branch (`{ ok: true, detached: false, branch: 'refs/heads/...' }`),
 * (b) a positively verified detached HEAD (`{ ok: true, detached: true, branch: null }`), and
 * (c) a read/exec/timeout failure (`{ ok: false, error }`) — NEVER disguised as detached `null`.
 */
export function readGitBranchState(dir: string): GitBranchState {
  try {
    const ref = runGit(dir, ['symbolic-ref', '--quiet', 'HEAD']);
    if (!ref) {
      return { ok: false, error: 'git symbolic-ref HEAD returned empty ref' };
    }
    return { ok: true, detached: false, branch: ref };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      status?: number | null;
      signal?: NodeJS.Signals | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const stdout =
      typeof execErr.stdout === 'string'
        ? execErr.stdout.trim()
        : Buffer.isBuffer(execErr.stdout)
          ? execErr.stdout.toString('utf8').trim()
          : '';
    const stderr =
      typeof execErr.stderr === 'string'
        ? execErr.stderr.trim()
        : Buffer.isBuffer(execErr.stderr)
          ? execErr.stderr.toString('utf8').trim()
          : '';

    // Only exit status === 1 with zero errno/signal and empty stdout/stderr can indicate detached HEAD.
    if (
      execErr.code !== undefined ||
      execErr.signal != null ||
      execErr.status !== 1 ||
      stdout.length > 0 ||
      stderr.length > 0
    ) {
      const detail = [
        execErr.code ? `code=${execErr.code}` : '',
        execErr.signal ? `signal=${execErr.signal}` : '',
        execErr.status != null ? `status=${execErr.status}` : '',
        stderr || (execErr.message ?? String(err)),
      ]
        .filter(Boolean)
        .join(' ');
      return { ok: false, error: `Failed to read Git HEAD branch state: ${detail}` };
    }

    // Positively cross-verify detached HEAD so unreadable/mocked/reattached states cannot masquerade as detached.
    try {
      const headSha = runGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      const abbrev = runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (!headSha || abbrev !== 'HEAD') {
        return {
          ok: false,
          error: `Git HEAD state inconsistent after symbolic-ref exit 1 (head=${headSha || 'none'}, abbrev=${abbrev || 'none'})`,
        };
      }
      return { ok: true, detached: true, branch: null };
    } catch (verifyErr) {
      const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      return { ok: false, error: `Failed to verify detached HEAD state: ${msg}` };
    }
  }
}

const IN_PROGRESS_GIT_MARKERS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'index.lock'] as const;

/** Returns the active Git in-progress operation marker (e.g. `MERGE_HEAD`, `index.lock`) if present, else `null`. */
export function hasGitInProgressOperation(dir: string): string | null {
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    const rel = probeGit(dir, ['rev-parse', '--git-path', marker]);
    if (rel === null) return 'git_unreadable';
    if (existsSync(resolve(dir, rel))) return marker;
  }
  return null;
}

/** True when `ancestorRef` is an ancestor of `descendantRef` (defaults to `HEAD`) in `dir`. */
export function isAncestor(dir: string, ancestorRef: string, descendantRef = 'HEAD'): boolean {
  return probeGit(dir, ['merge-base', '--is-ancestor', ancestorRef, descendantRef]) !== null;
}

function probe(dir: string, args: string[]) {
  return probeGit(dir, args);
}

export function alreadyMerged(wt: WorktreeRecord) {
  const { repoRoot, worktreePath, branchName, headCommitSha } = wt;
  const present = existsSync(worktreePath);
  const dirty = present && runGit(worktreePath, ['status', '--porcelain']);
  const head = probe(present ? worktreePath : repoRoot, ['rev-parse', present ? 'HEAD' : branchName]);
  if (present && head === null) return false;
  const ahead = probe(repoRoot, ['rev-list', '--count', 'HEAD..' + branchName]);
  if (ahead === null || ahead === '') return false;
  const aheadNum = Number(ahead);
  return !dirty && (head ?? headCommitSha) === headCommitSha && Number.isFinite(aheadNum) && aheadNum === 0;
}

export function verifyRemoval(wt: WorktreeRecord, checkBranch: () => void) {
  const { worktreePath, repoRoot, branchName, worktreeId } = wt;
  const unmerged = (message: string) => new AgoraCoreError('WORKTREE_UNMERGED', 409, message);
  if (existsSync(worktreePath)) {
    checkBranch();
    if (runGit(worktreePath, ['status', '--porcelain'])) conflict('WORKTREE_DIRTY',
      `Worktree "${worktreeId}" has uncommitted or untracked changes; commit/merge them first or pass force=true to explicitly discard`);
  }
  if (wt.status === 'conflict') {
    throw unmerged(`Worktree "${worktreeId}" has unresolved merge conflicts; resolve/merge or pass force=true to explicitly discard`);
  }
  // Historical merge status is insufficient. Require live Git reachability.
  const branch = probe(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName]) !== null;
  if (!branch && !existsSync(worktreePath)) return;
  const ref = branch ? branchName : probe(worktreePath, ['rev-parse', 'HEAD']);
  const count = ref === null ? null : probe(repoRoot, ['rev-list', '--count', 'HEAD..' + ref]);
  const ahead = count === null ? -1 : Number(count);
  if (count === null || (branch && (!Number.isFinite(ahead) || ahead < 0))) {
    const subject = branch ? `branch "${branchName}" is fully merged` : 'commits are merged';
    throw unmerged(`Cannot verify whether worktree "${worktreeId}" ${subject}; preserving worktree (pass force=true to discard)`);
  }
  if (!Number.isFinite(ahead) || ahead > 0) {
    const detail = branch ? `branch "${branchName}" has ${ahead}` : `HEAD "${ref}" has`;
    throw unmerged(`Worktree "${worktreeId}" ${detail} unmerged commit(s); merge first or pass force=true to explicitly discard`);
  }
}

export interface PrepareDepsReceiptPayload {
  readonly version: 1;
  readonly intentId: string;
  readonly worktreeId: string;
  readonly targetVersion: string;
  readonly writeGeneration: number;
  readonly depsLockHash: string;
  readonly completedAt: number;
}

const PREPARE_RECEIPT_FILENAME = 'agora-prepare-receipt.json';

function prepareReceiptPath(dir: string): string | null {
  const gitDir = probeGit(dir, ['rev-parse', '--git-dir']);
  if (!gitDir) return null;
  return join(resolve(dir, gitDir), PREPARE_RECEIPT_FILENAME);
}

/**
 * Enumerates tracked JS/Node dependency lockfiles via NUL-delimited `git ls-files -z` WITHOUT trimming
 * leading/trailing whitespace so paths like `' pkg/package-lock.json'` stay exact across install & receipt verification.
 * Fails closed by throwing on any Git execution error.
 */
export function listDependencyLockfiles(dir: string): string[] {
  const raw = execFileSync(
    'git',
    ['ls-files', '-z', '--', 'pnpm-lock.yaml', 'package-lock.json', '*/package-lock.json'],
    {
      cwd: dir,
      env: gitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    },
  );
  return raw.split('\0').filter(Boolean).sort();
}

/** Deterministic SHA-256 digest of all tracked JS/Node dependency lockfiles in a worktree (fails closed on `git ls-files` and non-ENOENT FS errors). */
export function computeDependencyLocksDigest(dir: string): string {
  const locks = listDependencyLockfiles(dir);
  const hash = createHash('sha256');
  hash.update('agora-deps-locks:v1\0');
  for (const file of locks) {
    const abs = join(dir, file);
    hash.update(file + '\0');
    try {
      const content = readFileSync(abs);
      hash.update('present\0');
      hash.update(content);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        hash.update('missing\0');
      } else {
        throw error;
      }
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function digestPrepareReceipt(payload: PrepareDepsReceiptPayload): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: payload.version,
        intentId: payload.intentId,
        worktreeId: payload.worktreeId,
        targetVersion: payload.targetVersion,
        writeGeneration: payload.writeGeneration,
        depsLockHash: payload.depsLockHash,
        completedAt: payload.completedAt,
      }),
    )
    .digest('hex');
}

/** Atomically writes a verifiable dependency installation completion receipt inside the worktree's private gitdir. */
export function writePrepareDepsReceipt(
  dir: string,
  input: Omit<PrepareDepsReceiptPayload, 'version' | 'depsLockHash'>,
): string {
  const path = prepareReceiptPath(dir);
  if (!path) throw new Error(`Cannot locate .git directory for prepare receipt in "${dir}"`);
  const payload: PrepareDepsReceiptPayload = {
    version: 1,
    intentId: input.intentId,
    worktreeId: input.worktreeId,
    targetVersion: input.targetVersion,
    writeGeneration: input.writeGeneration,
    depsLockHash: computeDependencyLocksDigest(dir),
    completedAt: input.completedAt,
  };
  const digest = digestPrepareReceipt(payload);
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ ...payload, digest }, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, path);
  return digest;
}

/** Verifies BOTH SQLite `depsReceipt` AND the on-disk gitdir receipt against live lockfiles and intent identity. */
export function verifyPrepareDepsReceipt(dir: string, intent: WorktreeOperationIntentRecord): boolean {
  if (!intent.depsReceipt || !intent.targetVersion || !existsSync(dir)) return false;
  const path = prepareReceiptPath(dir);
  if (!path || !existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PrepareDepsReceiptPayload & { digest: string }>;
    if (
      parsed.version !== 1 ||
      parsed.intentId !== intent.intentId ||
      parsed.worktreeId !== intent.worktreeId ||
      parsed.targetVersion !== intent.targetVersion ||
      parsed.writeGeneration !== intent.writeGeneration ||
      typeof parsed.depsLockHash !== 'string' ||
      typeof parsed.completedAt !== 'number' ||
      typeof parsed.digest !== 'string'
    ) {
      return false;
    }
    const currentLockHash = computeDependencyLocksDigest(dir);
    if (parsed.depsLockHash !== currentLockHash) return false;
    const expectedDigest = digestPrepareReceipt({
      version: 1,
      intentId: parsed.intentId,
      worktreeId: parsed.worktreeId,
      targetVersion: parsed.targetVersion,
      writeGeneration: parsed.writeGeneration,
      depsLockHash: parsed.depsLockHash,
      completedAt: parsed.completedAt,
    });
    return parsed.digest === expectedDigest && parsed.digest === intent.depsReceipt;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}
