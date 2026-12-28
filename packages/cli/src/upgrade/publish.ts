import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { heldBySandbox } from '@agora/core';
import { findSecrets } from './secrets.js';
import { readBinding } from '../remote-pair.js';
import { homePath } from './state.js';
import type { Deployment } from './targets.js';

const identity = {
  GIT_AUTHOR_NAME: 'AgentAgora', GIT_COMMITTER_NAME: 'AgentAgora',
  GIT_AUTHOR_EMAIL: 'release@agora.invalid', GIT_COMMITTER_EMAIL: 'release@agora.invalid',
};

function git(root: string, args: string[], index?: string) {
  try {
    // No hook of the repository runs, as with every Git command Agora runs.
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...identity, GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch {
    throw new Error('Git ' + args[0] + ' 失败，请在本机检查仓库、分支和 Git 授权');
  }
}

/** All files of the checkout, without those that a sandbox only holds the place of. */
const everything = (root: string) => ['--', '.', ...git(root, ['ls-files', '-o', '--exclude-standard', '-z']).split('\0')
  .filter((file) => file && heldBySandbox(join(root, file))).map((file) => ':(exclude,literal)' + file)];

export interface Baseline { head: string; branch: string }

export function baseline(source: string, clean = false): Baseline {
  if (realpathSync(git(source, ['rev-parse', '--show-toplevel'])) !== realpathSync(source))
    throw new Error('完整升级需要在仓库根目录运行');
  const branch = git(source, ['symbolic-ref', '--quiet', 'HEAD']);
  const head = git(source, ['rev-parse', 'HEAD']);
  if (git(source, ['diff', '--cached', '--name-only']) || (clean && git(source, ['status', '--porcelain', '-uall', ...everything(source)])))
    throw new Error('已有本机改动，请先整理工作区再自动发布');
  return { head, branch };
}

const publishable = /^(?:packages\/|tests\/|docs\/|scripts\/|remote\/|(?:README\.md|LICENSE|\.gitignore|agora\.config\.yaml|package\.json|pnpm-(?:lock|workspace)\.yaml|tsconfig\.base\.json|vitest\.config\.ts)$)/;
const privateFile = /(?:^|\/)(?:\.env(?:\..*)?|\.agora|\.npmrc|\.netrc|node_modules|remote\.json|agora\.dev\.yaml|deploy\.json|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:sqlite|key|pem|p12|pfx|log))($|\/)/i;

/** What keeps a file from being published. Empty when nothing does. */
function problems(path: string, text: string, ssh: string): string[] {
  if (!publishable.test(path) || privateFile.test(path)) return ['不在发布范围内'];
  if (text.includes('\0')) return ['不是文本文件'];
  const host = ssh.split('@').at(-1)!;
  const keyFile = join(homePath(), 'remote.key'), key = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
  const keys = [key];
  const folder = join(homePath(), 'operator', 'remote');
  if (existsSync(folder)) for (const file of readdirSync(folder)) {
    if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
    const path = join(folder, file);
    if (!lstatSync(path).isFile()) throw Error('请检查设备凭证目录');
    const { origin } = JSON.parse(readFileSync(path, 'utf8'));
    const binding = readBinding(origin);
    if (!binding) throw Error('请检查设备凭证');
    keys.push(binding.key);
  }
  const own = ([[host.includes('.') && host, '部署服务器地址'], ...keys.map(value => [value.length > 20 && value, 'Remote 配对密钥'] as const)] as const).flatMap(([value, kind]) => {
    const line = value ? text.split('\n').findIndex((row) => row.includes(value)) + 1 : 0;
    return line ? [`第 ${line} 行（${kind}）`] : [];
  });
  return [...own, ...findSecrets(path, text)];
}

function refuse(found: string[]): void {
  if (found.length) throw new Error('检测到非发布文件或疑似私密内容，未推送。请在本机核对 ' + found.slice(0, 5).join('；') +
    (found.length > 5 ? `，另有 ${found.length - 5} 处` : '') +
    (found.some((where) => where.startsWith('提交')) ? '。推送会公开每个提交，请整理提交后再发布' : ''));
}

export function checkPublicFile(path: string, text: string, ssh: string) {
  refuse(problems(path, text, ssh).slice(0, 5).map((detail) => path + ' ' + detail));
}

// Check new history too: deleting a private file in a later commit doesn't remove it from the push.
function audit(root: string, target: Deployment, parent: string, tree: string) {
  const revisions = git(root, ['rev-list', parent + '..HEAD']).split('\n').filter(Boolean);
  const seen = new Set<string>();
  const found: string[] = [];
  const check = (label: string, path: string, text: string) => {
    const details = problems(path, text, target.ssh);
    if (details.length) found.push(label + ' ' + details.slice(0, 3).join('、'));
  };
  // The present state first, so a file is named without a commit unless only an earlier version is concerned.
  for (const rev of [tree, ...revisions]) {
    const commit = rev === tree ? '' : '提交 ' + rev.slice(0, 7) + ' ';
    if (commit) check(commit + '的说明', 'README.md', git(root, ['show', '-s', '--format=%B', rev]));
    const names = git(root, ['diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z', parent, rev]).split('\0').filter(Boolean);
    for (const file of names) {
      const digest = git(root, ['rev-parse', rev + ':' + file]);
      const key = digest + ' ' + file;
      if (seen.has(key)) continue;
      seen.add(key);
      check(commit + file, file, git(root, ['cat-file', 'blob', digest]));
    }
  }
  refuse(found);
}

function writeTree(root: string, head: string, index: string) {
  git(root, ['read-tree', head], index);
  git(root, ['add', '-A', ...everything(root)], index);
  return git(root, ['write-tree'], index);
}

/** Everything that would refuse the push later, found before the long build and tests. Pushes nothing. */
export function reviewPublication({ source: root, branch, ...rest }: Deployment, start: Baseline) {
  const previous = published(root, branch, start);
  const temp = mkdtempSync(join(tmpdir(), 'agora-index-'));
  try {
    audit(root, { source: root, branch, ...rest }, previous, writeTree(root, start.head, join(temp, 'index')));
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

function published(root: string, branch: string, start: Baseline) {
  const previous = git(root, ['ls-remote', '--refs', 'origin', 'refs/heads/' + branch]).split(/\s/)[0];
  if (!previous || !/^[a-f0-9]{40,64}$/.test(previous)) throw new Error('找不到已登记的远端分支');
  git(root, ['merge-base', '--is-ancestor', previous, start.head]);
  return previous;
}

export function publish(target: Deployment, start: Baseline, verify: () => void, version: string) {
  const { source: root, repository, branch } = target;
  const ref = 'refs/heads/' + branch;
  const run = (...args: string[]) => git(root, args);
  const correctRemote = () => run('remote', 'get-url', '--push', '--all', 'origin') === repository &&
    run('remote', 'get-url', 'origin') === repository;
  const check = () => {
    const current = baseline(root);
    if (current.branch !== start.branch || current.head !== start.head ||
        !correctRemote())
      throw new Error('发布分支、提交或远端已变化，已停止');
    verify();
  };
  check();
  const previous = published(root, branch, start);
  const temp = mkdtempSync(join(tmpdir(), 'agora-index-'));
  const staged = (...args: string[]) => git(root, args, join(temp, 'index'));
  try {
    const tree = writeTree(root, start.head, join(temp, 'index'));
    audit(root, target, previous, tree);
    check();
    if (tree !== run('rev-parse', 'HEAD^{tree}')) {
      staged('diff', '--cached', '--check');
      staged('commit', '-q', '-m', 'chore: publish verified Agora ' + version);
      const next = run('rev-parse', 'HEAD');
      if (run('rev-parse', 'HEAD^{tree}') !== tree) throw new Error('提交改变了发布内容，请在本机核对');
      // A two-tree read carries local index changes forward and refuses conflicting changes.
      run('read-tree', '-i', '-m', start.head, next);
    }
    const sha = run('rev-parse', 'HEAD');
    verify();
    if (!correctRemote() || run('rev-parse', 'HEAD^{tree}') !== tree ||
        run('symbolic-ref', 'HEAD') !== start.branch || baseline(root, true).head !== sha)
      throw new Error('发布前 Git 状态已变化');
    if (sha !== previous) run('push', '--no-follow-tags', 'origin', sha + ':' + ref);
    if (run('ls-remote', '--refs', 'origin', ref).split(/\s/)[0] !== sha) throw new Error('远端提交校验未通过');
    return sha;
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
