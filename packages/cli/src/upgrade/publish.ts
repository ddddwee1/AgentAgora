import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Deployment } from './targets.js';

const identity = {
  GIT_AUTHOR_NAME: 'AgentAgora', GIT_COMMITTER_NAME: 'AgentAgora',
  GIT_AUTHOR_EMAIL: 'release@agora.invalid', GIT_COMMITTER_EMAIL: 'release@agora.invalid',
};

function git(root: string, args: string[], index?: string) {
  try {
    return execFileSync('git', args, {
      cwd: root, encoding: 'utf8', timeout: 90000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...identity, GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch {
    throw new Error('Git ' + args[0] + ' 失败，请在本机检查仓库、分支和 Git 授权');
  }
}

export interface Baseline { head: string; branch: string }

export function baseline(source: string, clean = false): Baseline {
  if (realpathSync(git(source, ['rev-parse', '--show-toplevel'])) !== realpathSync(source))
    throw new Error('完整升级需要在仓库根目录运行');
  const branch = git(source, ['symbolic-ref', '--quiet', 'HEAD']);
  const head = git(source, ['rev-parse', 'HEAD']);
  if (git(source, ['diff', '--cached', '--name-only']) || (clean && git(source, ['status', '--porcelain'])))
    throw new Error('已有本机改动，请先整理工作区再自动发布');
  return { head, branch };
}

// Check new history too: deleting a private file in a later commit doesn't remove it from the push.
export function checkPublicFile(path: string, text: string, ssh: string) {
  const host = ssh.split('@').at(-1)!;
  if (!/^(?:packages\/|tests\/|docs\/|scripts\/|remote\/|(?:README\.md|LICENSE|\.gitignore|agora\.config\.yaml|package\.json|pnpm-(?:lock|workspace)\.yaml|tsconfig\.base\.json|vitest\.config\.ts)$)/.test(path) ||
      /(?:^|\/)(?:\.env(?:\..*)?|\.agora|\.npmrc|node_modules|remote\.json|agora\.dev\.yaml|deploy\.json|[^/]+\.(?:sqlite|key|pem|p12|log))($|\/)/i.test(path) ||
      text.includes('\0') || (host.includes('.') && text.includes(host)) ||
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|github_pat_[\w]{24,}|\bgh[pousr]_[\w]{25,}|\bsk-[\w-]{24,}|https?:\/\/[^/\s:@]+:[^/\s@]+@|\/Users\/[^/\s]+\/|(?:password|token|secret)\s*[:=]\s*['"][^'"\n]{10,}['"])/i.test(text))
    throw new Error('检测到非发布文件或疑似私密内容，未推送。请在本机核对 ' + path);
}

function audit(root: string, target: Deployment, parent: string, tree: string) {
  const revisions = git(root, ['rev-list', parent + '..HEAD']).split('\n').filter(Boolean);
  const seen = new Set<string>();
  for (const rev of [...revisions, tree]) {
    if (rev !== tree) checkPublicFile('README.md', git(root, ['show', '-s', '--format=%B', rev]), target.ssh);
    const names = git(root, ['diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z', parent, rev]).split('\0').filter(Boolean);
    for (const file of names) {
      const digest = git(root, ['rev-parse', rev + ':' + file]);
      const key = digest + ' ' + file;
      if (seen.has(key)) continue;
      seen.add(key);
      checkPublicFile(file, git(root, ['cat-file', 'blob', digest]), target.ssh);
    }
  }
}

export function publish(target: Deployment, start: Baseline, verify: () => void, version: string, automatic?: Baseline) {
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
  const previous = run('ls-remote', '--refs', 'origin', ref).split(/\s/)[0];
  if (!previous || !/^[a-f0-9]{40,64}$/.test(previous)) throw new Error('找不到已登记的远端分支');
  if (automatic && (automatic.head !== previous || automatic.branch !== start.branch))
    throw new Error('任务开始时存在未发布的提交或分支已变化，请核对后手动完整升级');
  run('merge-base', '--is-ancestor', previous, start.head);
  const temp = mkdtempSync(join(tmpdir(), 'agora-index-'));
  const staged = (...args: string[]) => git(root, args, join(temp, 'index'));
  try {
    staged('read-tree', start.head);
    staged('add', '-A', '--', '.');
    const tree = staged('write-tree');
    audit(root, target, previous, tree);
    check();
    if (tree !== run('rev-parse', 'HEAD^{tree}')) {
      staged('diff', '--cached', '--check');
      staged('commit', '-q', '-m', 'chore: publish verified Agora ' + version);
      const next = run('rev-parse', 'HEAD');
      if (run('rev-parse', 'HEAD^{tree}') !== tree) throw new Error('提交钩子改变了发布内容，请在本机核对');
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
