import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { EngineKind } from '@agora/protocol';

function agoraHome() {
  const home = resolve(process.env.AGORA_HOME || join(homedir(), '.agora'));
  return existsSync(home) ? realpathSync(home) : home;
}

// Use the same names and real paths for the MCP guard and all three native sandboxes.
export function protectedProviderPaths() {
  const base = agoraHome();
  const denied = [join(homedir(), '.config', 'agora-knowledge'),
    ...['tokens', 'contributors', 'libraries', 'operator', 'archives', 'libraries.yaml', 'remote.key'].map(n => join(base, n))];
  return [...new Set(denied.flatMap(p => existsSync(p) ? [p, realpathSync(p)] : [p]))];
}

/**
 * Starts a helper process, such as a stdio MCP server, without access to the protected paths: under Seatbelt on macOS,
 * under bubblewrap on Linux. sandbox-exec becomes the process, bubblewrap stays as its parent. With `endWithGuard` the
 * process ends when the guard does. The kernel ties that to the thread that started the guard, and an engine may use a
 * short-lived one, so only processes that Agora starts itself ask for it. The others end with their input.
 */
export function providerInvocation(command: string, args: readonly string[], endWithGuard = false) {
  if (process.platform === 'linux') {
    return { command: onPath('bwrap') ?? '/usr/bin/bwrap',
      args: [...(endWithGuard ? ['--die-with-parent'] : []), ...bubblewrapGuard(), command, ...args] };
  }
  if (process.platform !== 'darwin') return { command, args: [...args] };
  const rules = protectedProviderPaths().map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ');
  const profile = '(version 1)(allow default)(deny file-read-data file-write* ' + rules + ')';
  return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, command, ...args] };
}

/**
 * An empty folder takes the place of Agora's home, and all but the protected names are mounted back into it. A cover for
 * each name would miss a file that is created, or replaced by a rename, while the process runs. In a user namespace of
 * its own the process can neither unmount this nor reach the files through another process in /proc.
 */
function bubblewrapGuard(): string[] {
  const home = agoraHome(), hidden = protectedProviderPaths();
  const args = ['--unshare-user', '--dev-bind', '/', '/'];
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

/** An engine starts the guard from another directory. Only an absolute path names the same program there. */
function onPath(name: string): string | undefined {
  return (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, name)).find(file => {
    try {
      accessSync(file, constants.X_OK);
      return isAbsolute(file) && statSync(file).isFile();
    } catch { return false; }
  });
}

const install = (name: string) => `请安装 ${name}（Debian 和 Ubuntu 运行 sudo apt install ${name}，其他发行版使用各自的包管理器）。`;

/**
 * What a Linux system lacks to isolate members, and what to do about it. Undefined when nothing is missing. It is settled
 * before a session opens: an engine without its sandbox may ask for each command instead, and Agora, which takes such a
 * request for one exception, would allow it.
 */
export function sandboxIssue(engine?: EngineKind): string | undefined {
  if (process.platform !== 'linux') return undefined;
  if (!onPath('bwrap')) return '缺少 bubblewrap。' + install('bubblewrap');
  // The guard itself: an old version may lack an option, and a container may forbid what the kernel settings allow.
  const guard = providerInvocation('true', []);
  const { status, stderr, error } = spawnSync(guard.command, guard.args, { encoding: 'utf8', timeout: 5000 });
  if (status !== 0) {
    const said = (error?.message ?? stderr ?? '').trim().split('\n')[0]!.slice(0, 200);
    return 'bubblewrap 无法启动' + (said && '（' + said + '）') + '。' + (namespaceIssue() ?? '请确认系统或容器允许普通用户创建用户命名空间。');
  }
  if (engine === 'claude-code' && !onPath('socat')) return 'Claude Code 的沙箱还需要 socat。' + install('socat');
  return undefined;
}

/**
 * The kernel setting that keeps programs from making the user namespace every sandbox here starts with. AppArmor decides
 * for each program: bubblewrap can be allowed while AGY, which brings a sandbox of its own, is not.
 */
export function namespaceIssue(program = 'bwrap'): string | undefined {
  const setting = (name: string) => {
    try { return readFileSync('/proc/sys/' + name, 'utf8').trim(); } catch { return undefined; }
  };
  if (setting('user/max_user_namespaces') === '0') return '系统关闭了用户命名空间，请运行 sudo sysctl -w user.max_user_namespaces=15000。';
  if (setting('kernel/unprivileged_userns_clone') === '0')
    return '系统不允许普通用户创建用户命名空间，请运行 sudo sysctl -w kernel.unprivileged_userns_clone=1。';
  if (setting('kernel/apparmor_restrict_unprivileged_userns') === '1')
    return `AppArmor 限制了用户命名空间，请为 ${program} 添加放行 userns 的 AppArmor 配置，或运行 sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0。`;
  return undefined;
}
