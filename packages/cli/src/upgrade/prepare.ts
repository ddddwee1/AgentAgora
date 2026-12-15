import type { Deployment, UpgradeMode } from './targets.js';
import type { Baseline } from './publish.js';
import { bundleRemote, type RelayBundle } from './relay.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { homePath, releaseRoot, versionOf, type UpgradeProgress } from './state.js';

export type Report = (phase: UpgradeProgress['phase'], message: string, to?: string) => void;
export type UpgradeInput = {
  source: string;
  mode?: UpgradeMode;
  baseline?: Baseline;
  automatic?: boolean;
  expected?: string;
  workspace?: string;
  targetKey?: string;
} | { archive: string };

export function isAgoraSource(root: string): boolean {
  try {
    return (
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name === 'agent-agora' &&
      existsSync(join(root, 'scripts/release.mjs')) &&
      existsSync(join(root, 'packages/cli/src/bin.ts'))
    );
  } catch {
    return false;
  }
}

// Build the user's current edits, including new files. Never modify the checkout
// whose tasks we will resume, or include its ignored local configuration.
export function snapshot(source: string, target?: string) {
  if (!isAgoraSource(source)) throw new Error('请在 AgentAgora 源码根目录发起升级');
  const files = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
    cwd: source,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .sort();
  const hash = createHash('sha256');
  for (const file of files) {
    const from = join(source, file);
    if (!existsSync(from)) continue;
    if (!lstatSync(from).isFile() || !realpathSync(from).startsWith(realpathSync(source) + '/')) {
      throw new Error('源码快照不支持外部文件或链接 ' + file);
    }
    const dest = target && join(target, file);
    if (dest) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(from, dest);
    }
    hash
      .update(file)
      .update('\0')
      .update(String(lstatSync(from).mode & 0o111))
      .update(createHash('sha256').update(readFileSync(dest || from)).digest())
      .update('\0');
  }
  return hash.digest('hex');
}

function manifest(root: string) {
  const meta = JSON.parse(readFileSync(join(root, 'agora-release.json'), 'utf8'));
  if (
    meta.platform !== process.platform ||
    meta.arch !== process.arch ||
    !/^[a-f0-9]{64}$/.test(meta.build) ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(meta.version) ||
    versionOf(root) !== meta.version
  ) {
    throw new Error('发布包的平台、版本或构建标识不匹配');
  }
  for (const entry of ['bin.js', 'local-daemon.js', 'terminal.js', 'upgrade/probe.js', 'upgrade/worker.js']) {
    if (!existsSync(join(root, 'dist', entry))) throw new Error('发布包缺少 ' + entry);
  }
  return meta as { version: string; build: string };
}

export function prepare(input: UpgradeInput, report: Report, deployment?: Deployment) {
  const versions = join(homePath(), 'versions');
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'agora-build-')));
  const extract = mkdtempSync(join(versions, '.staging-'));
  const log = openSync(join(homePath(), 'upgrade.log'), 'w', 0o600);
  const env = {
    ...process.env,
    AGORA_HOME: join(scratch, 'home'),
    AGORA_COMMONS_DIR: join(scratch, 'commons'),
    AGORA_RUN_LIVE_PROBES: '0',
    CI: 'true',
    NODE_NO_WARNINGS: '1',
  };
  const run = (file: string, ...args: string[]) => {
    try {
      execFileSync(file, args, { cwd: scratch, env, stdio: ['ignore', log, log], timeout: 20 * 60_000 });
    } catch {
      throw new Error(
        [file, ...args.slice(0, 3).filter((arg) => !arg.includes('/'))].join(' ') + ' 失败，详见本机 upgrade.log',
      );
    }
  };
  try {
    let archive: string;
    let bundle: RelayBundle | undefined;
    let verify = () => {};
    if ('source' in input) {
      const root = join(scratch, 'source');
      const fingerprint = snapshot(input.source, root);
      if (input.expected && fingerprint !== input.expected) throw new Error('任务交付后源码已改变，请重新核对');
      if (deployment) bundle = bundleRemote(root, deployment);
      verify = () => {
        if (snapshot(input.source) !== fingerprint)
          throw new Error('测试期间源码发生变化，请基于最新修改重新升级');
      };
      const version = versionOf(root);
      if (bundle && input.mode === 'full' && bundle.version !== version) throw new Error('本机和 Remote 的源码版本号不一致');
      report('build', '正在独立目录安装依赖并构建', version);
      const pnpm = (...args: string[]) => run('pnpm', '--dir', root, ...args);
      pnpm('install', '--frozen-lockfile');
      run('npm', '--prefix', join(root, 'remote'), 'ci', '--ignore-scripts', '--no-audit', '--no-fund');
      if (bundle) {
        const marked = createRequire(join(root, 'remote/package.json')).resolve('marked');
        bundle.assets['marked.js'] = createHash('sha256').update(readFileSync(marked)).digest('hex');
      }
      pnpm('typecheck');
      report('test', '正在运行单元测试、回归测试和远程联调测试');
      pnpm('test');
      pnpm('test:regression');
      run('npm', '--prefix', join(root, 'remote'), 'test');
      if (input.mode === 'remote') return { root: releaseRoot, version, verify, bundle, local: false };
      report('package', '测试通过，正在生成发布包');
      pnpm('release:local');
      archive = join(
        root,
        'dist',
        'agent-agora-' + version + '-' + process.platform + '-' + process.arch + '.tar.gz',
      );
    } else archive = input.archive;
    // Only the local CLI accepts an explicitly supplied, trusted offline package.
    run('tar', '-xzf', archive, '-C', extract);
    const entries = readdirSync(extract);
    if (entries.length !== 1 || !entries[0]?.startsWith('agent-agora-')) throw new Error('发布包格式无效');
    const root = join(extract, entries[0]);
    const { version, build } = manifest(root);
    report('package', '正在检查启动器和运行依赖', version);
    run(process.execPath, join(root, 'dist/bin.js'), 'help');
    const same = existsSync(join(releaseRoot, 'agora-release.json')) && manifest(releaseRoot).build === build;
    if (same) return { root: releaseRoot, version, verify, bundle, local: false };
    const dest = join(versions, version + '-' + build.slice(0, 12) + '-' + Date.now());
    renameSync(root, dest);
    return { root: dest, version, verify, bundle, local: true };
  } finally {
    closeSync(log);
    rmSync(scratch, { recursive: true, force: true });
    rmSync(extract, { recursive: true, force: true });
  }
}
