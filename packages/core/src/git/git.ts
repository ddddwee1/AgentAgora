import { conflict } from '../support.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';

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
  // A command that recursed would run Git inside each submodule, with the submodule's settings.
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
 * Repositories whose Git folder Agora knows from the user's own repository. Git runs in them with that folder named. Left to look for itself, Git would take a `.git` that a member put in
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

/** To be looked for again. */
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

function checkedOut(dir: string, listing: string): string[] {
  return listing.split('\0').filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((path) => existsSync(join(dir, path, '.git')));
}

/** The common folder of a repository: it holds the folders of the linked work trees. */
function commonGitDir(gitDir: string): string {
  try { return resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()); } catch { return gitDir; }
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
 * the one around it. Git looks into each submodule for changes while it commits, by starting itself there with that
 * repository's settings, as `.gitmodules` says, which a member may write. Read from each index, which Git reads without
 * entering anything.
 */
export async function foreignSubmodules(top: string, gitDir: string, depth = 0): Promise<string[]> {
  const { foreign, kept } = sortSubmodules(top, gitDir, await gitRaw(top, listing(top, gitDir), 60_000, 1 << 30));
  for (const [path, inner] of kept) {
    foreign.push(...depth >= deepest ? [path] : (await foreignSubmodules(join(top, path), inner, depth + 1)).map((below) => path + '/' + below));
  }
  return foreign;
}

/**
 * The Git folder of a project where Agora found no repository it can stand by: a path that can never exist. Git
 * then finds no repository there either, rather than one through a `.git` that a member may have put in.
 */
export const NO_REPOSITORY = '/dev/null/agora-no-repository';

/** Stops a commit before it starts where Git would look into a repository that is not its own. */
export async function refuseForeignSubmodules(cwd: string): Promise<void> {
  const known = knownRepository(cwd);
  if (!known) return;
  const { top, gitDir } = known;
  if (gitDir === NO_REPOSITORY)
    conflict('REPOSITORY_UNKNOWN', 'Agora 没有在 ' + top + ' 找到能确认的 Git 仓库（不是仓库，或者仓库的顶层没有指向它的 .git），不在这里提交。' +
      '请核对项目目录后重启 Daemon，Agora 会重新查找');
  const foreign = await foreignSubmodules(top, gitDir);
  if (foreign.length)
    conflict('FOREIGN_SUBMODULE', '子模块 ' + foreign.slice(0, 8).join('、') + (foreign.length > 8 ? ' 等 ' + foreign.length + ' 个' : '') +
      ' 的 .git 指向本仓库 .git/modules 以外的仓库，Agora 不在这里提交：Git 会按那个仓库的设置在其中运行程序。' +
      '请在 ' + top + ' 删掉其中的 .git，再运行 git submodule update --init 重新取得；其中若有你自己的提交，先用 git -C ' + foreign[0] +
      ' config --local --list 核对那个仓库的设置，再用 git submodule absorbgitdirs 收拢');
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

/**
 * Whether an untracked file only holds its place. While Claude Code runs a command on Linux, its sandbox keeps an empty
 * file that nobody may write wherever the command must not create one, such as .mcp.json and .claude/settings.json. They
 * go with the command, and are no change of anyone's.
 */
export function heldBySandbox(path: string): boolean {
  if (process.platform !== 'linux' || !/(?:^|\/)\.[^/]+(?:\/[^/]+)?$/.test(path)) return false;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !stat || (stat.isFile() && !stat.size && !(stat.mode & 0o222));
}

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
      const name = path.slice(prefix.length);
      if (!entry.startsWith('? ') || !heldBySandbox(join(cwd, name))) paths.add(name);
    }
    const branch=records.find(s=>s.startsWith('# branch.head '))?.slice('# branch.head '.length);
    return {head: oid && /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined, branch, paths};
  } catch { return null; }
}

export function runGit(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 1024 * 1024): string {
  return execFileSync('git', shielded(args), {
    cwd,
    env: gitEnv(cwd),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer,
  }).trim();
}

/** A commit of a large checkout may take long, and so may one that waits for a signing key or runs a filter of the user's. */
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
 * Git without holding up the Daemon, which serves every workspace. Like runGit it gives the trimmed output and throws
 * what runGit would. Past the time limit, Git is stopped together with what it started.
 */
export async function gitAsync(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 256 * 1024 * 1024) {
  return (await gitRaw(cwd, args, timeout, maxBuffer)).trim();
}

/** As gitAsync, with the output as Git wrote it: a list split by NUL may start with a name that starts with a space. */
export function gitRaw(cwd: string, args: readonly string[], timeout = 20_000, maxBuffer = 256 * 1024 * 1024): Promise<string> {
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

/**
 * The directories in which a Git process works now, hooks included: Git waits for them. Undefined where nobody can tell.
 * Only processes of this user count, and those are the ones that can hold a commit of the daemon.
 */
export function gitWorkingDirectories(): string[] | undefined {
  // Git itself, by its exact name: `gitui` or `gitk` may stay open in a repository for hours.
  if (process.platform === 'linux') {
    let pids: string[];
    try { pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name)); } catch { return; }
    return pids.flatMap((pid) => {
      try { return readFileSync('/proc/' + pid + '/comm', 'utf8') === 'git\n' ? [readlinkSync('/proc/' + pid + '/cwd')] : []; }
      catch { return []; } // It has ended since, or belongs to another user.
    });
  }
  const lsof = '/usr/sbin/lsof';
  if (!existsSync(lsof)) return;
  // Without a UTF-8 locale lsof writes other letters as escapes, and such a path would never match.
  const { status, stdout, error } = spawnSync(lsof, ['-a', '-c', '/^git$/', '-d', 'cwd', '-Fn', '-w'], {
    encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
  // 1 also means that no such process runs. Then nothing is printed.
  if (error || (status !== 0 && (status !== 1 || stdout.trim()))) return;
  return stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
}

export function probeGit(dir: string, args: readonly string[]): string | null {
  try {
    return runGit(dir, args);
  } catch {
    return null;
  }
}
