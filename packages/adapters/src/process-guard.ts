import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

const physical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
const agoraHome = () => physical(process.env.AGORA_HOME || join(homedir(), '.agora'));

const MEMBER_OF = 'AGORA_MEMBER_OF';

/** The environment of a member's engine. Its commands inherit the mark that names the Agora they work for. */
export function memberEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, [MEMBER_OF]: agoraHome() };
}

/** Whether a member of the Agora in `home` started this process. It stops a mistake, not a command that drops the mark. */
export function startedByMember(home: string): boolean {
  return process.env[MEMBER_OF] === physical(home);
}

/** What the guard keeps from the processes behind it. */
export function protectedProviderPaths() {
  const base = agoraHome();
  const denied = [join(homedir(), '.config', 'agora-knowledge'),
    ...['tokens', 'contributors', 'libraries', 'operator', 'archives', 'libraries.yaml', 'remote.key'].map(n => join(base, n))];
  return [...new Set(denied.flatMap(p => existsSync(p) ? [p, realpathSync(p)] : [p]))];
}

/** Folders that stay as they are, and the one place that can be written even if it lies in one of them. */
export interface WriteLimit { readonly readOnly: readonly string[]; readonly writable: string }

export interface GuardOptions {
  /**
   * The process ends when the guard does. The kernel ties that to the thread that started the guard, and an engine may
   * use a short-lived one, so only processes that Agora starts itself ask for it. The others end with their input.
   */
  readonly endWithGuard?: boolean;
  readonly limit?: WriteLimit;
}

/**
 * Starts a process, such as a stdio MCP server, without access to the protected paths and within `limit`: under Seatbelt
 * on macOS, under bubblewrap on Linux. sandbox-exec becomes the process, bubblewrap stays as its parent.
 */
export function providerInvocation(command: string, args: readonly string[], { endWithGuard, limit }: GuardOptions = {}) {
  const fixed = limit?.readOnly.filter(p => existsSync(p)).map(p => realpathSync(p)) ?? [];
  const writable = fixed.length ? realpathSync(limit!.writable) : '';
  if (process.platform === 'linux') {
    return { command: onPath('bwrap') ?? '/usr/bin/bwrap',
      args: [...(endWithGuard ? ['--die-with-parent'] : []), '--unshare-user', '--dev-bind', '/', '/',
        ...fixed.flatMap(p => ['--ro-bind', p, p]), ...(writable && ['--dev-bind', writable, writable]),
        ...hiddenPaths(), ...sshIncludes(), command, ...args] };
  }
  if (process.platform !== 'darwin') return { command, args: [...args] };
  const subpaths = (paths: readonly string[]) => paths.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ');
  // The last rule that matches decides.
  const profile = '(version 1)(allow default)' +
    (fixed.length ? '(deny file-write* ' + subpaths(fixed) + ')(allow file-write* ' + subpaths([writable]) + ')' : '') +
    '(deny file-read-data file-write* ' + subpaths(protectedProviderPaths()) + ')';
  return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, command, ...args] };
}

/** The process that the guard `pid` runs. A signal to bubblewrap would end its program without notice. */
export function guardedProcess(pid: number): number {
  try { return parseInt(readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8'), 10) || pid; } catch { return pid; }
}

/**
 * An empty folder takes the place of Agora's home, and all but the protected names are mounted back into it. A cover for
 * each name would miss a file that is created, or replaced by a rename, while the process runs. In a user namespace of
 * its own the process can neither unmount this nor reach the files through another process in /proc.
 */
function hiddenPaths(): string[] {
  const home = agoraHome(), hidden = protectedProviderPaths(), args: string[] = [];
  if (existsSync(home)) {
    args.push('--tmpfs', home);
    // The Daemon may make its socket only after this. Any other entry may be gone again when the process starts.
    for (const name of new Set([...readdirSync(home), 'daemon.sock'])) {
      const path = join(home, name);
      if (!hidden.includes(path)) args.push('--dev-bind-try', path, path);
    }
    args.push('--remount-ro', home);
  }
  // Protected folders elsewhere, and what a protected name links to.
  for (const path of hidden) {
    const stat = dirname(path) === home ? undefined : statSync(path, { throwIfNoEntry: false });
    if (stat) args.push(...(stat.isDirectory() ? ['--tmpfs', path, '--remount-ro', path] : ['--ro-bind', '/dev/null', path]));
  }
  return args;
}

/**
 * OpenSSH refuses to run when a file that its settings include belongs to someone it cannot name, and in the user
 * namespace that is everybody else, root too. Newer systems include such files. Without them it uses its defaults.
 */
function sshIncludes(): string[] {
  const dir = '/etc/ssh/ssh_config.d', stat = statSync(dir, { throwIfNoEntry: false });
  return stat && stat.uid !== process.getuid?.() && readdirSync(dir).length ? ['--tmpfs', dir] : [];
}

/** An engine starts the guard from another directory. Only an absolute path names the same program there. */
function onPath(name: string): string | undefined {
  return (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, name)).find(file => {
    try {
      accessSync(file, constants.X_OK);
      return isAbsolute(file) && statSync(file).isFile();
    } catch { return false; }
  });
}

/** What a Linux system lacks to run the guard, and what to do about it. Undefined when nothing is missing. */
export function sandboxIssue(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  if (!onPath('bwrap')) return '缺少 bubblewrap。请安装 bubblewrap（Debian 和 Ubuntu 运行 sudo apt install bubblewrap，其他发行版使用各自的包管理器）。';
  // The guard itself: an old version may lack an option, and a container may forbid what the kernel settings allow.
  const guard = providerInvocation('true', []);
  const { status, stderr, error } = spawnSync(guard.command, guard.args, { encoding: 'utf8', timeout: 5000 });
  if (status !== 0) {
    const said = (error?.message ?? stderr ?? '').trim().split('\n')[0]!.slice(0, 200);
    return 'bubblewrap 无法启动' + (said && '（' + said + '）') + '。' + (namespaceIssue() ?? '请确认系统或容器允许普通用户创建用户命名空间。');
  }
  return undefined;
}

/** The kernel setting that keeps bubblewrap from making the user namespace it starts with. */
function namespaceIssue(): string | undefined {
  const setting = (name: string) => {
    try { return readFileSync('/proc/sys/' + name, 'utf8').trim(); } catch { return undefined; }
  };
  if (setting('user/max_user_namespaces') === '0') return '系统关闭了用户命名空间，请运行 sudo sysctl -w user.max_user_namespaces=15000。';
  if (setting('kernel/unprivileged_userns_clone') === '0')
    return '系统不允许普通用户创建用户命名空间，请运行 sudo sysctl -w kernel.unprivileged_userns_clone=1。';
  if (setting('kernel/apparmor_restrict_unprivileged_userns') === '1')
    return 'AppArmor 限制了用户命名空间，请为 bwrap 添加放行 userns 的 AppArmor 配置，或运行 sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0。';
  return undefined;
}
