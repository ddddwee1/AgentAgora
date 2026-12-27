import { conflict } from '../support.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { WorktreeRecord } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';
import type { WorktreeOperationIntentRecord } from '../store/records.js';

// Variables that tie Git to one repository. A daemon first started from a Git hook inherits them, and every
// command would then act on that repository, whatever directory it runs in.
const repositoryVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE'];

/** Settings of every Git command Agora runs. They come after any the environment carries, and so they count. */
export const GIT_SETTINGS: readonly (readonly [string, string])[] = [
  // File names as they are written, Chinese included. Quoted with octal escapes they were unreadable in messages.
  ['core.quotepath', 'false'],
  // No hook of the repository runs. A hook is a script of the project, or runs one, and a member may have written it:
  // it would run outside the member's sandbox, with all the Daemon may reach.
  ['core.hooksPath', '/dev/null'],
  // A file system monitor is a program that Git starts. The settings above reach every Git that this one starts, also
  // the one that looks into a submodule with that submodule's settings.
  ['core.fsmonitor', 'false'],
  // A moved submodule is shown by its commits. With `diff`, Git would run a diff inside the submodule, by its settings.
  ['diff.submodule', 'short'],
  // A merge, a reset or a checkout that recursed would run Git inside each submodule, with the submodule's settings.
  ['submodule.recurse', 'false'],
];

/** A value for GIT_CONFIG_PARAMETERS, quoted as Git quotes it. */
const quoted = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";

/** The environment with Agora's settings added after those it already gives Git. */
export function withGitSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const settings = GIT_SETTINGS;
  const given = Number(env.GIT_CONFIG_COUNT);
  const count = Number.isSafeInteger(given) && given > 0 ? given : 0;
  const result: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(count + settings.length) };
  // Settings given with `-c` to a Git that started the Daemon come along here, and they outrank the counted ones. They
  // stay, Agora's own go after them.
  if (env.GIT_CONFIG_PARAMETERS?.trim())
    result.GIT_CONFIG_PARAMETERS = env.GIT_CONFIG_PARAMETERS + ' ' + settings.map(([key, value]) => quoted(key) + '=' + quoted(value)).join(' ');
  settings.forEach(([key, value], i) => {
    result['GIT_CONFIG_KEY_' + (count + i)] = key;
    result['GIT_CONFIG_VALUE_' + (count + i)] = value;
  });
  return result;
}

/**
 * Repositories whose Git folder Agora knows from the user's own repository: projects, and the copies Agora made for
 * tasks. Git runs in them with that folder named. Left to look for itself, Git would take a `.git` that a member put in
 * the work tree, and the settings of that repository can make Git run programs, outside the member's sandbox.
 */
const repositories = new Map<string, string>();

// The name as the disk has it. A folder given as `repo` that is `Repo` on disk must find the same entry.
const real = (path: string) => realpathSync.native(path);

/**
 * Git runs in `top` and below it with `gitDir` as its folder. A top keeps the folder it was given first, as long as that
 * is there: whatever is found later in its work tree cannot take it over.
 */
export function trustRepository(top: string, gitDir: string): void {
  const key = real(top), held = repositories.get(key);
  if (!held || !existsSync(held)) repositories.set(key, resolve(gitDir));
}

/** A copy that is gone. */
export function forgetRepository(top: string): void {
  repositories.delete(resolve(top));
  try { repositories.delete(real(top)); } catch { /* Removed already, under the name above. */ }
}

/** The innermost known repository that holds `dir`. */
export function knownRepository(dir: string): { top: string; gitDir: string } | undefined {
  if (!repositories.size) return undefined;
  let at: string;
  try { at = real(dir); } catch { return undefined; }
  for (;;) {
    const gitDir = repositories.get(at);
    if (gitDir) return { top: at, gitDir };
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/**
 * A repository found inside a known one, when it is one of its own: in a folder of which the outer repository keeps
 * nothing, such as an ignored one, or a submodule whose repository lies in the outer repository's Git folder. A `.git`
 * that a member put into a folder of the outer repository, or one that names the outer work tree, is none of these.
 */
export function nestedRepository(outer: { top: string; gitDir: string }, found: { top: string; gitDir: string }) {
  let top: string;
  try { top = real(found.top); } catch { return undefined; } // Gone already.
  if (!top.startsWith(outer.top + sep)) return undefined;
  const rel = relative(outer.top, top);
  let listing: string;
  try {
    // Any case: a folder renamed on a disk that ignores case is the same folder to Git's index. All of it, however long.
    listing = runGit(outer.top, ['ls-files', '--cached', '-s', '-z', '--', ':(literal,icase)' + rel], 60_000, 1 << 30);
  } catch {
    return undefined; // Git cannot tell: the folder stays the outer repository's.
  }
  const entries = listing.split('\0').filter(Boolean);
  if (!entries.length) return { top, gitDir: found.gitDir };
  const entry = entries[0]!, path = entry.slice(entry.indexOf('\t') + 1);
  if (entries.length !== 1 || !entry.startsWith('160000 ') || path.toLowerCase() !== rel.toLowerCase()) return undefined;
  // A submodule's repository, where Git keeps it: in the outer repository's folder, out of any member's reach. A linked
  // work tree keeps its own beside it.
  let gitDir: string;
  try { gitDir = real(found.gitDir); } catch { return undefined; }
  const homes = [join(commonGitDir(outer.gitDir), 'modules'), join(outer.gitDir, 'modules')].flatMap((home) => {
    try { return [real(home)]; } catch { return []; } // No submodule repositories there.
  });
  return homes.some((home) => gitDir.startsWith(home + sep)) ? { top, gitDir: found.gitDir } : undefined;
}

/**
 * A repository found by Git for a project, when its top holds the `.git` that names its Git folder, as every ordinary
 * repository, linked work tree and submodule has. One whose settings move its work tree elsewhere does not count.
 */
export function ownTop(found: { top: string; gitDir: string }, root: string): boolean {
  try {
    const top = real(found.top);
    return (real(root) + sep).startsWith(top + sep) && gitLink(top) === real(found.gitDir);
  } catch {
    return false; // Gone already.
  }
}

/** Where Git finds the repository of `dir` by itself, known repositories aside: for a project being registered. */
export function discoverRepository(dir: string): { top: string; gitDir: string } | undefined {
  try {
    const [top, gitDir] = execFileSync('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir'], {
      cwd: dir, env: gitEnv(), encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n');
    return top && gitDir ? { top, gitDir } : undefined;
  } catch {
    return undefined; // Not a repository, or Git cannot tell.
  }
}

/**
 * Submodules of a checkout whose folder holds a `.git`: Git would look into them with the settings of whatever
 * repository that names. Read from the index, which Git reads without entering them.
 */
export async function populatedSubmodules(dir: string): Promise<string[]> {
  return checkedOut(dir, await gitRaw(dir, ['ls-files', '-s', '-z']));
}

/** populatedSubmodules, for work that cannot wait. */
export function populatedSubmodulesNow(dir: string): string[] {
  return checkedOut(dir, runGit(dir, ['ls-files', '-s', '-z'], 60_000, 1 << 30));
}

function checkedOut(dir: string, listing: string): string[] {
  return listing.split('\0').filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((path) => existsSync(join(dir, path, '.git')));
}

/** The common folder of a repository: it holds the folders of the linked work trees. */
function commonGitDir(gitDir: string): string {
  try { return resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()); } catch { return gitDir; }
}

/**
 * The Git folder of a copy, as the repository it belongs to records it: the folder of the linked work tree whose
 * `gitdir` names the copy. The `.git` file in the copy is not read, a member may have rewritten it. For a copy that
 * the repository does not know, a folder that is not there: Git then refuses to work in it.
 */
export function copyGitDir(repoGitDir: string, copy: string): string {
  const base = join(commonGitDir(repoGitDir), 'worktrees');
  const named = (path: string) => { try { return real(path); } catch { return resolve(path); } };
  const wanted = named(copy);
  let names: string[] = [];
  try { names = readdirSync(base); } catch { /* No linked work tree at all. */ }
  for (const name of names) {
    let file: string;
    try { file = readFileSync(join(base, name, 'gitdir'), 'utf8').trim(); } catch { continue; }
    if (file && named(dirname(resolve(base, name, file))) === wanted) return join(base, name);
  }
  return join(base, '.unknown-' + basename(copy));
}

/**
 * `status` and `diff` look into each submodule for changes by starting another Git there, which takes the settings of
 * whatever repository the submodule's `.git` names: one a member may have put there, with a filter that runs a program.
 * Agora asks only whether a submodule moved to another commit, which Git reads without that.
 */
export function shielded(args: readonly string[]): string[] {
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-')) at += args[at] === '-c' || args[at] === '-C' ? 2 : 1;
  const end = args.indexOf('--', at);
  // Only an option of Agora's own counts: a path after `--` can be named anything, by a member too.
  const options = args.slice(at + 1, end < 0 ? undefined : end);
  if (!['status', 'diff'].includes(args[at]!) || options.some((arg) => arg.startsWith('--ignore-submodules'))) return [...args];
  return [...args.slice(0, at + 1), '--ignore-submodules=dirty', ...args.slice(at + 1)];
}

/**
 * Reads a `.git` file without waiting on whatever a member may have put in its place, such as a named pipe. Text that is
 * not UTF-8 would name another path here than the bytes name to Git: then it names none.
 */
function gitFile(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const seen = fstatSync(fd);
    if (!seen.isFile() || seen.size > 64 * 1024) return undefined;
    const bytes = readFileSync(fd), text = bytes.toString('utf8');
    return Buffer.from(text, 'utf8').equals(bytes) ? text : undefined;
  } catch {
    return undefined; // Not there, or not a file.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Where the `.git` in `dir` leads, read as Git reads it: the folder itself, or the one that a file starting with
 * `gitdir: ` names. Git takes every byte after those 8 up to the first NUL, without the line ends at the end of the
 * file, and joins a relative path to the folder as text, which the system then follows link by link.
 */
function gitLink(dir: string): string | undefined {
  const dotGit = join(dir, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return real(dotGit);
  } catch {
    return undefined; // No .git at all.
  }
  const text = gitFile(dotGit);
  if (!text?.startsWith('gitdir: ')) return undefined;
  const named = text.replace(/[\r\n]+$/, '').slice(8).split('\0')[0]!;
  if (!named) return undefined;
  try { return real(named.startsWith('/') ? named : dir + '/' + named); } catch { return undefined; }
}

/** Where Git keeps the submodule repositories of a repository: in its own Git folder, out of any member's reach. */
function moduleHomes(gitDir: string): string[] {
  return [join(commonGitDir(gitDir), 'modules'), join(gitDir, 'modules')].flatMap((home) => {
    try { return [real(home)]; } catch { return []; } // None there.
  });
}

/** The checked out submodules of a listing of the index: those whose repository Git keeps for this one, and the others. */
function sortSubmodules(top: string, gitDir: string, listing: string) {
  const homes = moduleHomes(gitDir), foreign: string[] = [], kept: [path: string, gitDir: string][] = [];
  for (const path of checkedOut(top, listing)) {
    const target = gitLink(join(top, path));
    if (target && homes.some((home) => target.startsWith(home + sep))) kept.push([path, target]);
    else foreign.push(path);
  }
  return { foreign, kept };
}

const listing = (top: string, gitDir: string) => ['--git-dir=' + gitDir, '--work-tree=' + top, 'ls-files', '-s', '-z'];
// Deeper than any project nests its submodules: what lies below counts as foreign.
const deepest = 8;

/**
 * Checked out submodules of a checkout, at any depth, whose `.git` leads anywhere but to a repository that Git keeps for
 * the one around it. Git looks into each submodule for changes while it merges or commits, by starting itself there with
 * that repository's settings, as `.gitmodules` says, which a member may write; or it opens the repository to merge its
 * commits. Read from each index, which Git reads without entering anything.
 */
export function foreignSubmodulesNow(top: string, gitDir: string, depth = 0): string[] {
  const { foreign, kept } = sortSubmodules(top, gitDir, runGit(top, listing(top, gitDir), 60_000, 1 << 30));
  for (const [path, inner] of kept) {
    foreign.push(...depth >= deepest ? [path] : foreignSubmodulesNow(join(top, path), inner, depth + 1).map((below) => path + '/' + below));
  }
  return foreign;
}

/** As foreignSubmodulesNow, without holding up the Daemon. */
export async function foreignSubmodules(top: string, gitDir: string, depth = 0): Promise<string[]> {
  const { foreign, kept } = sortSubmodules(top, gitDir, await gitRaw(top, listing(top, gitDir), 60_000, 1 << 30));
  for (const [path, inner] of kept) {
    foreign.push(...depth >= deepest ? [path] : (await foreignSubmodules(join(top, path), inner, depth + 1)).map((below) => path + '/' + below));
  }
  return foreign;
}

/**
 * The Git folder of a project or copy where Agora found no repository it can stand by: a path that can never exist. Git
 * then finds no repository there either, rather than one through a `.git` that a member may have put in.
 */
export const NO_REPOSITORY = '/dev/null/agora-no-repository';

type Refusal = readonly [code: string, reason: string];

function refusal(top: string, foreign: string[], verb: string): Refusal | undefined {
  if (!foreign.length) return undefined;
  const first = foreign[0]!;
  return ['FOREIGN_SUBMODULE', '子模块 ' + foreign.slice(0, 8).join('、') + (foreign.length > 8 ? ' 等 ' + foreign.length + ' 个' : '') +
    ' 的 .git 指向本仓库 .git/modules 以外的仓库，Agora 不在这里运行 git ' + verb + '：Git 会按那个仓库的设置在其中运行程序。' +
    '请在 ' + top + ' 删掉其中的 .git，再运行 git submodule update --init 重新取得；其中若有你自己的提交，先用 git -C ' + first +
    ' config --local --list 核对那个仓库的设置，再用 git submodule absorbgitdirs 收拢'];
}

function unregistered(top: string, verb: string): Refusal {
  return ['REPOSITORY_UNKNOWN', 'Agora 没有在 ' + top + ' 找到能确认的 Git 仓库（不是仓库，或者仓库的顶层没有指向它的 .git），不在这里运行 git ' +
    verb + '。请核对项目目录后重启 Daemon，Agora 会重新查找'];
}

async function refusalFor(cwd: string, verb: string): Promise<Refusal | undefined> {
  const known = knownRepository(cwd);
  if (!known) return undefined;
  if (known.gitDir === NO_REPOSITORY) return unregistered(known.top, verb);
  return refusal(known.top, await foreignSubmodules(known.top, known.gitDir), verb);
}

/** Why Agora does not run `git <verb>` in the checkout of `cwd`, if it does not: see foreignSubmodules. */
export async function foreignSubmoduleRefusal(cwd: string, verb: string): Promise<string | undefined> {
  return (await refusalFor(cwd, verb))?.[1];
}

/** Stops the work before it starts, if Agora does not run `git <verb>` in the checkout of `cwd`. */
export async function refuseForeignSubmodules(cwd: string, verb: string): Promise<void> {
  const found = await refusalFor(cwd, verb);
  if (found) conflict(found[0], found[1]);
}

// Commands that may look into submodules: to find changes, by Git starting itself there, or to merge their commits.
// `add -N` only records names. A `merge --abort` only undoes what a merge that passed this check did, under the same lock.
const touching = new Set(['merge', 'merge-tree', 'commit', 'add', 'rm', 'mv', 'checkout', 'switch', 'stash', 'cherry-pick', 'revert',
  'rebase', 'restore', 'pull', 'am']);

/** The command of `args`, when it is one that Agora runs only where every checked out submodule is Git's own. */
function guardedVerb(args: readonly string[]): string | undefined {
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-')) at += args[at] === '-c' || args[at] === '-C' ? 2 : 1;
  const sub = args[at], end = args.indexOf('--', at), rest = args.slice(at + 1, end < 0 ? undefined : end);
  if (!sub) return undefined;
  if (sub === 'merge' && rest.some((arg) => arg === '--abort' || arg === '--quit')) return undefined;
  if (sub === 'add' && rest.some((arg) => arg === '-N' || arg === '--intent-to-add')) return undefined;
  const changes = touching.has(sub) || (sub === 'reset' && rest.some((arg) => ['--hard', '--merge', '--keep'].includes(arg))) ||
    (sub === 'read-tree' && rest.includes('-u'));
  return changes ? sub : undefined;
}

function guard(cwd: string, args: readonly string[]) {
  const verb = guardedVerb(args), known = verb ? knownRepository(cwd) : undefined;
  if (!known) return;
  const found = known.gitDir === NO_REPOSITORY ? unregistered(known.top, verb!) : refusal(known.top, foreignSubmodulesNow(known.top, known.gitDir), verb!);
  if (found) conflict(found[0], found[1]);
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of repositoryVariables) delete env[name];
  return env;
}

function gitEnv(cwd?: string): NodeJS.ProcessEnv {
  const env = cleanEnv();
  const known = cwd ? knownRepository(cwd) : undefined;
  return {
    ...withGitSettings(env),
    ...(known && { GIT_DIR: known.gitDir, GIT_WORK_TREE: known.top }),
    // A look such as `git status` would otherwise take the index for a moment to save what it learned. Git now runs
    // beside the Daemon, and a member's commit in the same checkout would find the index taken.
    GIT_OPTIONAL_LOCKS: '0',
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
  guard(cwd, args);
  const {stdout} = await execute('git', shielded(args), {
    cwd, env: {...gitEnv(cwd), GIT_OPTIONAL_LOCKS: '0'}, encoding: 'utf8', timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024, signal,
  });
  return stdout;
}

/**
 * Claude Code writes a file through a folder of its own beside the work, and a write it could not finish leaves its
 * temporary file there. Such a file is no change of the member's.
 */
export const ENGINE_SCRATCH = ':(exclude,glob)**/.claude/.cc-writes/**';

export async function observeCheckout(cwd: string, signal?: AbortSignal) {
  try {
    const raw = await gitRead(cwd, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind',
      '--no-renames', '--untracked-files=all', '-z', '--', '.', ENGINE_SCRATCH], signal);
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
    const branch=records.find(s=>s.startsWith('# branch.head '))?.slice('# branch.head '.length);
    return {head: oid && /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined, branch, paths};
  } catch { return null; }
}

export function runGit(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 1024 * 1024): string {
  guard(cwd, args);
  return execFileSync('git', shielded(args), {
    cwd,
    env: gitEnv(cwd),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer,
  }).trim();
}

/**
 * A merge, a fast-forward or a commit of a large checkout may take long, and so may one that waits for a signing key or
 * runs a filter of the user's. Beside the Daemon they may take this long.
 */
export const gitLimits = { long: 10 * 60_000 };

/** A time limit as a person reads it. */
export function spoken(ms: number) {
  return ms >= 60_000 ? Math.round(ms / 60_000) + ' 分钟' : Math.ceil(ms / 1000) + ' 秒';
}

/** What runGit throws, so that callers tell a refusal by Git from a stop. `timeout` names the limit that stopped it. */
export type GitFailure = Error & {
  cmd: string; status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; code?: string; timeout?: number;
};

/**
 * Git without holding up the Daemon, which serves every workspace: a merge with slow hooks or a checkout of a large
 * repository takes seconds. Like runGit it gives the trimmed output and throws what runGit would. Past the time limit,
 * Git is stopped together with what it started, such as a hook.
 */
export async function gitAsync(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 256 * 1024 * 1024) {
  return (await gitRaw(cwd, args, timeout, maxBuffer)).trim();
}

/** As gitAsync, with the output as Git wrote it: a list split by NUL may start with a name that starts with a space. */
export function gitRaw(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 256 * 1024 * 1024): Promise<string> {
  const verb = guardedVerb(args);
  if (!verb) return spawnGit(cwd, args, timeout, maxBuffer);
  return refusalFor(cwd, verb).then((found) => {
    if (found) conflict(found[0], found[1]);
    return spawnGit(cwd, args, timeout, maxBuffer);
  });
}

function spawnGit(cwd: string, args: readonly string[], timeout: number, maxBuffer: number): Promise<string> {
  return new Promise((done, fail) => {
    const group = process.platform !== 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', shielded(args), { cwd, env: gitEnv(cwd), stdio: ['ignore', 'pipe', 'pipe'], detached: group });
    } catch (error) {
      return fail(error);
    }
    const out: Buffer[] = [], err: Buffer[] = [];
    let bytes = 0, errBytes = 0, late = false, overflow = false, settled = false;
    let hard: ReturnType<typeof setTimeout> | undefined, grace: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try { if (child.pid) process.kill(group ? -child.pid : child.pid, signal); } catch { /* already gone */ }
    };
    const stop = () => { kill('SIGTERM'); hard = setTimeout(() => kill('SIGKILL'), 2000); hard.unref(); };
    // Decided after the exits that waited behind a busy event loop: Git that has already finished is not late. The close
    // of its output, or the grace after its exit, answers for it.
    const timer = setTimeout(() => setImmediate(() => {
      if (settled || child.exitCode !== null || child.signalCode !== null) return;
      late = true;
      stop();
    }), timeout);
    const finish = (status: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(grace);
      // Its hooks get the time to stop that Git got. A hook that ignores the signal goes with the group.
      if (!late && !overflow) clearTimeout(hard);
      const stdout = Buffer.concat(out).toString('utf8'), stderr = Buffer.concat(err).toString('utf8');
      if (!error && !late && !overflow && status === 0) return done(stdout);
      const cmd = 'git ' + args.join(' ');
      const failure = (error ?? new Error(late ? cmd + ' 超过 ' + Math.ceil(timeout / 1000) + ' 秒没有完成，已停止'
        : overflow ? cmd + ' 输出超过 ' + maxBuffer + ' 字节，已停止' : 'Command failed: ' + cmd + '\n' + stderr)) as GitFailure;
      Object.assign(failure, { cmd, status, signal, stdout, stderr },
        late ? { code: 'ETIMEDOUT', signal: 'SIGTERM', timeout } : overflow ? { code: 'ENOBUFS' } : {});
      fail(failure);
    };
    // First of all: a spawn that fails, for example with no file descriptor left, has no pipes and reports here.
    child.on('error', (error) => finish(null, null, error));
    if (!child.stdout || !child.stderr) return;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBuffer) out.push(chunk);
      else if (!overflow) { overflow = true; stop(); }
    });
    child.stderr.on('data', (chunk: Buffer) => { if ((errBytes += chunk.length) <= 1024 * 1024) err.push(chunk); });
    // A process that a hook left behind can hold the pipes open. Git has answered when it exits.
    child.on('exit', (status, signal) => {
      grace = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(status, signal); }, 2000);
      grace.unref();
    });
    child.on('close', (status, signal) => finish(status, signal));
  });
}

export async function probeGitAsync(dir: string, args: readonly string[]): Promise<string | null> {
  try {
    return await gitAsync(dir, args);
  } catch {
    return null;
  }
}

/**
 * Output that may be large, such as a diff: read as it comes without blocking, kept up to `limit` bytes and cut at a
 * line end, and counted up to `count` bytes, past which Git is stopped.
 */
export function readGitLimited(cwd: string, args: readonly string[], limit: number, count = 256 * 1024 * 1024, timeout = 60_000) {
  return new Promise<{ text: string; bytes: number; truncated: boolean; more: boolean }>((resolve, reject) => {
    // A read takes no optional locks, such as the index lock of `git status`, so it never stands in a commit's way.
    guard(cwd, args);
    const child = spawn('git', shielded(args), { cwd, env: { ...gitEnv(cwd), GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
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
      setTimeout(() => { child.kill('SIGKILL'); child.stdout?.destroy(); child.stderr?.destroy(); finish(null); }, 2000).unref();
    };
    // Git that has already finished is not late: only something it started holds the output open.
    // Decided after the poll phase, so that an exit which a busy event loop has not yet seen still counts.
    const timer = setTimeout(() => setImmediate(() => {
      if (done) return;
      if (child.exitCode === null) { late = true; return stop(); }
      child.stdout?.destroy(); child.stderr?.destroy(); finish(child.exitCode);
    }), timeout);
    // First of all: a spawn that fails, for example with no file descriptor left, has no pipes and reports here.
    child.on('error', (error) => { if (!done) { done = true; clearTimeout(timer); reject(error); } });
    if (!child.stdout || !child.stderr) return;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (size < limit) { kept.push(chunk.subarray(0, limit - size)); size += Math.min(chunk.length, limit - size); }
      if (bytes > count && !more) { more = true; stop(); }
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8'); });
    child.on('close', finish);
    // Git has finished, but something it started may keep the output open. Its own output is complete by then.
    child.on('exit', (code) => {
      setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(code); }, 2000).unref();
    });
  });
}

async function mergedTree(root: string, commit: string): Promise<string | undefined> {
  let stdout: string;
  try {
    stdout = await gitRaw(root, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', 'HEAD', commit], 60_000);
  } catch (error) {
    // 1 means conflicts. The tree then holds the files with their conflict markers, where the merge would leave them.
    const { status, code, stdout: written } = error as GitFailure;
    if (status !== 1 || code) return undefined;
    stdout = written;
  }
  const tree = stdout.split('\0')[0];
  return tree && /^[0-9a-f]{40,64}$/.test(tree) ? tree : undefined;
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
export async function filesInTheWay(root: string, commit: string): Promise<string[]> {
  const list = async (...args: string[]) => (await gitRaw(root, args)).split('\0').filter(Boolean);
  const diff = (filter: string, ...range: string[]) => list('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--diff-filter=' + filter, ...range);
  const merged = await mergedTree(root, commit);
  // Without the merged result: what the commit adds, of what its side changed.
  const missing = new Set(await diff('A', 'HEAD', merged ?? commit));
  const written = merged ? [...missing] : (await diff('d', 'HEAD...' + commit)).filter((path) => missing.has(path));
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
    const known = new Set((await list('ls-files', '-z', '--cached', '--', ...part.map((path) => ':(literal,icase)' + path))).map(id));
    known.delete(-1);
    // Git lists the files of a folder whose case differs on the disk as untracked, although it tracks them.
    for (const path of await list('--literal-pathspecs', 'ls-files', '-z', '--others', '--', ...part)) if (!known.has(id(path))) found.add(path);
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
  const { code, stderr, stdout, timeout } = error as { code?: string; stderr?: unknown; stdout?: unknown; timeout?: number };
  if (code === 'ETIMEDOUT') return 'Git 超过 ' + Math.ceil((timeout ?? 20_000) / 1000) + ' 秒没有完成';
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
    const failure = branchReadFailure(err);
    if (failure) return { ok: false, error: failure };
    try {
      return detachedState(runGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']), runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']));
    } catch (verifyErr) {
      const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      return { ok: false, error: `Failed to verify detached HEAD state: ${msg}` };
    }
  }
}

/** readGitBranchState without holding up the Daemon. */
export async function readGitBranchStateAsync(dir: string): Promise<GitBranchState> {
  try {
    const ref = await gitAsync(dir, ['symbolic-ref', '--quiet', 'HEAD']);
    if (!ref) {
      return { ok: false, error: 'git symbolic-ref HEAD returned empty ref' };
    }
    return { ok: true, detached: false, branch: ref };
  } catch (err) {
    const failure = branchReadFailure(err);
    if (failure) return { ok: false, error: failure };
    try {
      return detachedState(await gitAsync(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']),
        await gitAsync(dir, ['rev-parse', '--abbrev-ref', 'HEAD']));
    } catch (verifyErr) {
      const msg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      return { ok: false, error: `Failed to verify detached HEAD state: ${msg}` };
    }
  }
}

/** Why a failed `git symbolic-ref` shows no detached HEAD, or undefined when it may show one. */
function branchReadFailure(err: unknown): string | undefined {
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
    return `Failed to read Git HEAD branch state: ${detail}`;
  }
  return undefined;
}

// Positively cross-verify detached HEAD so unreadable/mocked/reattached states cannot masquerade as detached.
function detachedState(headSha: string, abbrev: string): GitBranchState {
  if (!headSha || abbrev !== 'HEAD') {
    return {
      ok: false,
      error: `Git HEAD state inconsistent after symbolic-ref exit 1 (head=${headSha || 'none'}, abbrev=${abbrev || 'none'})`,
    };
  }
  return { ok: true, detached: true, branch: null };
}

const IN_PROGRESS_GIT_MARKERS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'index.lock'] as const;

// One Git call names the places of every marker, one per line.
const markerPaths = ['rev-parse', ...IN_PROGRESS_GIT_MARKERS.flatMap((marker) => ['--git-path', marker])];

function markerAt(dir: string, paths: string | null): string | null {
  const lines = paths?.split('\n');
  if (lines?.length !== IN_PROGRESS_GIT_MARKERS.length) return 'git_unreadable';
  return IN_PROGRESS_GIT_MARKERS.find((_, i) => existsSync(resolve(dir, lines[i]!))) ?? null;
}

/** Returns the active Git in-progress operation marker (e.g. `MERGE_HEAD`, `index.lock`) if present, else `null`. */
export function hasGitInProgressOperation(dir: string): string | null {
  return markerAt(dir, probeGit(dir, markerPaths));
}

/** hasGitInProgressOperation without holding up the Daemon. */
export async function gitInProgress(dir: string): Promise<string | null> {
  return markerAt(dir, await probeGitAsync(dir, markerPaths));
}

/** True when `ancestorRef` is an ancestor of `descendantRef` (defaults to `HEAD`) in `dir`. */
export function isAncestor(dir: string, ancestorRef: string, descendantRef = 'HEAD'): boolean {
  return probeGit(dir, ['merge-base', '--is-ancestor', ancestorRef, descendantRef]) !== null;
}

export async function alreadyMerged(wt: WorktreeRecord) {
  const { repoRoot, worktreePath, branchName, headCommitSha } = wt;
  const present = existsSync(worktreePath);
  const dirty = present && await gitAsync(worktreePath, ['status', '--porcelain']);
  const head = await probeGitAsync(present ? worktreePath : repoRoot, ['rev-parse', present ? 'HEAD' : branchName]);
  if (present && head === null) return false;
  const ahead = await probeGitAsync(repoRoot, ['rev-list', '--count', 'HEAD..' + branchName]);
  if (ahead === null || ahead === '') return false;
  const aheadNum = Number(ahead);
  return !dirty && (head ?? headCommitSha) === headCommitSha && Number.isFinite(aheadNum) && aheadNum === 0;
}

export async function verifyRemoval(wt: WorktreeRecord, checkBranch: () => void) {
  const { worktreePath, repoRoot, branchName, worktreeId } = wt;
  const unmerged = (message: string) => new AgoraCoreError('WORKTREE_UNMERGED', 409, message);
  if (existsSync(worktreePath)) {
    checkBranch();
    if (await gitAsync(worktreePath, ['status', '--porcelain'])) conflict('WORKTREE_DIRTY',
      `Worktree "${worktreeId}" has uncommitted or untracked changes; commit/merge them first or pass force=true to explicitly discard`);
  }
  if (wt.status === 'conflict') {
    throw unmerged(`Worktree "${worktreeId}" has unresolved merge conflicts; resolve/merge or pass force=true to explicitly discard`);
  }
  // Historical merge status is insufficient. Require live Git reachability.
  const branch = await probeGitAsync(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName]) !== null;
  if (!branch && !existsSync(worktreePath)) return;
  const ref = branch ? branchName : await probeGitAsync(worktreePath, ['rev-parse', 'HEAD']);
  const count = ref === null ? null : await probeGitAsync(repoRoot, ['rev-list', '--count', 'HEAD..' + ref]);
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
      env: gitEnv(dir),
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
