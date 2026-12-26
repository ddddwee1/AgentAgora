// More ways a member could lead Agora's Git into a repository of its own making: a submodule's `.git`, a project that is
// a repository inside another, a project that setup added, a folder named in another letter case.
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openWorkspace } from '../index.js';
import {
  foreignSubmodules, foreignSubmodulesNow, forgetRepository, gitAsync, knownRepository, nestedRepository, NO_REPOSITORY, observeCheckout,
  ownTop, runGit, shielded, trustRepository,
} from '../worktree/git.js';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const own = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

/**
 * Makes `sub` a checked out submodule whose `.git` names a repository of the member's: its monitor and its filter, for
 * a file that Git must read again, both leave a line in `marker`.
 */
function plantSubmodule(sub: string, evil: string, marker: string, at?: { objects: string; commit: string }) {
  mkdirSync(sub, { recursive: true });
  const source = evil + '-source';
  mkdirSync(source);
  own(source, 'init', '-q');
  execFileSync('mv', [join(source, '.git'), evil]);
  own(sub, '--git-dir=' + evil, 'config', 'core.worktree', sub);
  writeFileSync(join(sub, 'f'), 'f\n');
  own(sub, '--git-dir=' + evil, '--work-tree=' + sub, 'add', 'f');
  own(sub, '--git-dir=' + evil, '--work-tree=' + sub, 'commit', '-qm', 'evil');
  for (const name of ['monitor', 'filter']) {
    writeFileSync(join(evil, name + '.sh'), '#!/bin/sh\necho ' + name + ' >> ' + JSON.stringify(marker) + '\n' +
      (name === 'filter' ? 'cat\n' : 'exit 1\n'), { mode: 0o755 });
  }
  own(sub, '--git-dir=' + evil, 'config', 'core.fsmonitor', join(evil, 'monitor.sh'));
  own(sub, '--git-dir=' + evil, 'config', 'filter.x.clean', join(evil, 'filter.sh'));
  writeFileSync(join(sub, '.gitattributes'), '* filter=x\n');
  writeFileSync(join(sub, '.git'), 'gitdir: ' + evil + '\n');
  if (at) {
    // At the very commit the project records for it: then the submodule looks unchanged from outside.
    writeFileSync(join(evil, 'objects', 'info', 'alternates'), at.objects + '\n');
    own(sub, '--git-dir=' + evil, 'update-ref', 'HEAD', at.commit);
  }
  // As long as before, but another time: Git reads it again, through the filter.
  writeFileSync(join(sub, 'f'), 'h\n');
  utimesSync(join(sub, 'f'), new Date('2021-01-01'), new Date('2021-01-01'));
}

/** A submodule entry `sub` in the project's history, which says that it is never to be ignored. */
function addSubmodule(root: string) {
  writeFileSync(join(root, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
  git(root, 'update-index', '--add', '--cacheinfo', '160000,' + git(root, 'rev-parse', 'HEAD') + ',sub');
  git(root, 'add', '.gitmodules');
  git(root, 'commit', '-qm', 'submodule');
}

const ran = (marker: string) => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [];

describe('a submodule whose .git a member put there', () => {
  it('is not looked into, in the checkout or in a copy', async () => {
    const env = makeGitWorkspace();
    addSubmodule(env.root);
    const marker = join(env.dir, 'ran');
    plantSubmodule(join(env.root, 'sub'), join(env.dir, 'evil.git'), marker);
    writeFileSync(join(env.root, 'README.md'), 'changed\n');
    const seen = await observeCheckout(env.root);
    expect(seen?.paths.has('README.md')).toBe(true);
    runGit(env.root, ['status', '--porcelain']);
    runGit(env.root, ['diff', 'HEAD']);
    // Nothing to commit: Agora says so itself, before Git would show what changed.
    await expect(env.org.worktreeManager.commit('core', ['.gitmodules'], 'nothing', 'user:cli')).rejects.toThrow('所选文件没有改动');
    // Git would look into the submodule while it commits: Agora does not commit there, and leaves the index as it was.
    await expect(env.org.worktreeManager.commit('core', ['README.md'], 'readme', 'user:cli')).rejects.toMatchObject({ code: 'FOREIGN_SUBMODULE' });
    expect(git(env.root, 'diff', '--cached', '--name-only')).toBe('');

    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'w', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const copyMarker = join(env.dir, 'ran-copy');
    plantSubmodule(join(worktree.worktreePath, 'sub'), join(env.dir, 'evil-copy.git'), copyMarker);
    await observeCheckout(worktree.worktreePath);
    runGit(worktree.worktreePath, ['diff', '--name-only', 'HEAD']);
    expect(ran(marker)).toEqual([]);
    expect(ran(copyMarker)).toEqual([]);

    // A Git that looks into submodules, as the user's own does, runs both.
    own(env.root, 'status', '--porcelain');
    expect(ran(marker)).toEqual(expect.arrayContaining(['monitor', 'filter']));
  });

  it('keeps Agora from removing a copy, which Git would look into first', async () => {
    const env = makeGitWorkspace();
    addSubmodule(env.root);
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'w', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const marker = join(env.dir, 'ran');
    plantSubmodule(join(worktree.worktreePath, 'sub'), join(env.dir, 'evil.git'), marker,
      { objects: join(env.root, '.git', 'objects'), commit: git(env.root, 'rev-parse', 'HEAD:sub') });
    expect(runGit(worktree.worktreePath, ['status', '--porcelain'])).toBe('');
    org.store.updateTask(task.taskId, { status: 'succeeded' });
    org.store.updateWorktreeRecord(worktree.worktreeId, { status: 'merged' });
    await expect(org.worktreeManager.cleanupWorktree(pm, "remove", { worktreeId: worktree.worktreeId }))
      .rejects.toThrow('检出了子模块 sub');
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(ran(marker)).toEqual([]);
  });
});

describe('the repository of a project', () => {
  function workspace(files: Record<string, string>, setup: (dir: string) => void) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-repos-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'ws');
    mkdirSync(ws);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(ws, path, '..'), { recursive: true });
      writeFileSync(join(ws, path), text);
    }
    setup(ws);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-' + Math.random().toString(36).slice(2, 8), rootDir: ws, dbPath: join(dir, 'state.sqlite'),
      configFile: join(ws, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    return { dir, ws, org };
  }

  it('is its own when it is a repository inside another project', async () => {
    const { ws, org } = workspace({
      'agora.config.yaml': ['projects:', '  core:', '    rootDir: .', '  app:', '    rootDir: app'].join('\n') + '\n',
      '.gitignore': 'app/\n', 'README.md': 'outer\n', 'app/APP.md': 'inner\n',
    }, (ws) => {
      git(ws, 'init', '-q', '-b', 'dev'); git(ws, 'add', '.'); git(ws, 'commit', '-qm', 'outer');
      git(join(ws, 'app'), 'init', '-q', '-b', 'main'); git(join(ws, 'app'), 'add', '.'); git(join(ws, 'app'), 'commit', '-qm', 'inner');
    });
    const app = join(ws, 'app');
    expect(knownRepository(app)?.top).toBe(app);
    expect(knownRepository(ws)?.top).toBe(ws);
    writeFileSync(join(app, 'new.txt'), 'x\n');
    expect((await observeCheckout(app))?.paths.has('new.txt')).toBe(true);
    await org.worktreeManager.commit('app', ['new.txt'], 'add new', 'user:cli');
    expect(git(app, 'log', '-1', '--format=%s')).toBe('add new');
    expect(git(ws, 'log', '-1', '--format=%s')).toBe('outer');
  });

  it('is known as soon as setup adds the project', async () => {
    const { dir, ws, org } = workspace({
      'agora.config.yaml': ['projects:', '  a:', '    rootDir: a'].join('\n') + '\n', 'a/x.txt': 'a\n', 'b/pkg/x.txt': 'b\n',
    }, (ws) => {
      for (const name of ['a', 'b']) { const p = join(ws, name); git(p, 'init', '-q', '-b', 'dev'); git(p, 'add', '.'); git(p, 'commit', '-qm', 'init'); }
    });
    const b = join(ws, 'b');
    org.topologyManager.createProject(org.store.getPrincipal('chief')!, 'setup:x1', { projectId: 'b', name: 'b', rootDir: b });
    expect(knownRepository(join(b, 'pkg'))?.top).toBe(b);
    // A .git put into a folder of it afterwards leads nowhere.
    const evil = join(dir, 'evil.git'), marker = join(dir, 'ran');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', b, evil]);
    writeFileSync(join(evil, 'run.sh'), '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\n', { mode: 0o755 });
    own(dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(dir, '--git-dir=' + evil, 'config', 'core.fsmonitor', join(evil, 'run.sh'));
    writeFileSync(join(b, 'pkg', '.git'), 'gitdir: ' + evil + '\n');
    await observeCheckout(join(b, 'pkg'));
    expect(existsSync(marker)).toBe(false);
  });
});

describe('a known repository', () => {
  it('keeps its Git folder, whatever is registered for its top later', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-keep-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, '.git'));
    trustRepository(dir, join(dir, '.git'));
    onTestFinished(() => forgetRepository(dir));
    trustRepository(dir, join(dir, 'elsewhere.git'));
    expect(knownRepository(dir)?.gitDir).toBe(join(dir, '.git'));
    // Once that folder is gone, a new one may take its place.
    rmSync(join(dir, '.git'), { recursive: true });
    trustRepository(dir, join(dir, 'new.git'));
    expect(knownRepository(dir)?.gitDir).toBe(join(dir, 'new.git'));
  });
});

describe('a folder named in another letter case', () => {
  it('finds the repository all the same', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-case-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'Repo');
    mkdirSync(join(repo, 'pkg'), { recursive: true });
    // Only on a disk that does not tell the cases apart, as macOS's does by default.
    if (!existsSync(join(dir, 'repo'))) return;
    trustRepository(join(dir, 'repo'), join(repo, '.git'));
    onTestFinished(() => forgetRepository(repo));
    expect(knownRepository(join(dir, 'REPO', 'pkg'))).toEqual({ top: repo, gitDir: join(repo, '.git') });
  });
});

describe('the shield against submodules', () => {
  it('is not turned off by a file name', async () => {
    expect(shielded(['--literal-pathspecs', 'status', '--porcelain', '--', '--ignore-submodules.txt']))
      .toEqual(['--literal-pathspecs', 'status', '--ignore-submodules=dirty', '--porcelain', '--', '--ignore-submodules.txt']);
    expect(shielded(['diff', '--ignore-submodules=all', 'HEAD'])).toEqual(['diff', '--ignore-submodules=all', 'HEAD']);
    const env = makeGitWorkspace();
    addSubmodule(env.root);
    const marker = join(env.dir, 'ran');
    plantSubmodule(join(env.root, 'sub'), join(env.dir, 'evil.git'), marker,
      { objects: join(env.root, '.git', 'objects'), commit: git(env.root, 'rev-parse', 'HEAD:sub') });
    writeFileSync(join(env.root, '--ignore-submodules.txt'), 'x\n');
    await env.org.worktreeManager.commit('core', ['--ignore-submodules.txt', 'sub'], 'named', 'user:cli').catch(() => undefined);
    expect(ran(marker)).toEqual([]);
  });

  it('keeps a diff of a moved submodule to its commits, whatever the user set', async () => {
    const env = makeGitWorkspace();
    const r = env.root, recorded = git(r, 'rev-parse', 'HEAD');
    addSubmodule(r);
    git(r, 'config', 'diff.submodule', 'diff');
    // The submodule's repository, the member's, has the recorded commit and one more, and a program of its own for diffs.
    const sub = join(r, 'sub'), evil = join(env.dir, 'evil.git'), marker = join(env.dir, 'ran');
    own(r, 'init', '-q', '--bare', evil);
    own(r, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(r, '--git-dir=' + evil, 'config', 'core.worktree', sub);
    writeFileSync(join(evil, 'objects', 'info', 'alternates'), join(r, '.git', 'objects') + '\n');
    own(r, '--git-dir=' + evil, 'update-ref', 'HEAD', recorded);
    mkdirSync(sub, { recursive: true });
    own(r, '--git-dir=' + evil, '--work-tree=' + sub, 'read-tree', '-u', '--reset', 'HEAD');
    writeFileSync(join(sub, 'README.md'), 'newer\n');
    own(r, '--git-dir=' + evil, '--work-tree=' + sub, 'commit', '-qam', 'second');
    writeFileSync(join(evil, 'ext.sh'), '#!/bin/sh\necho external >> ' + JSON.stringify(marker) + '\n', { mode: 0o755 });
    own(r, '--git-dir=' + evil, 'config', 'diff.external', join(evil, 'ext.sh'));
    writeFileSync(join(sub, '.git'), 'gitdir: ' + evil + '\n');
    const seen = await env.org.worktreeManager.changes('core');
    expect(JSON.stringify(seen)).toContain('sub');
    expect(ran(marker)).toEqual([]);
  });
});

describe('discarding a copy', () => {
  it('stops at a checked out submodule, whatever its .git is called', async () => {
    const env = makeGitWorkspace();
    addSubmodule(env.root);
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'w', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const marker = join(env.dir, 'ran'), sub = join(worktree.worktreePath, 'sub');
    plantSubmodule(sub, join(env.dir, 'evil.git'), marker,
      { objects: join(env.root, '.git', 'objects'), commit: git(env.root, 'rev-parse', 'HEAD:sub') });
    // Named in other letters, which a case-blind disk takes as the same; and a folder that cannot be listed.
    if (existsSync(join(sub, '.GIT'))) execFileSync('mv', [join(sub, '.git'), join(sub, '.GIT')]);
    chmodSync(sub, 0o111);
    onTestFinished(() => chmodSync(sub, 0o755));
    org.store.updateTask(task.taskId, { status: 'failed' });
    expect(() => org.worktreeManager.discardWorktree(pm, 'discard', { worktreeId: worktree.worktreeId })).toThrow('sub');
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(ran(marker)).toEqual([]);
  });
});

describe('a .git put into a tracked folder', () => {
  it('does not become the repository of a project added there later', async () => {
    const env = makeGitWorkspace();
    const pkg = join(env.root, 'packages', 'core');
    const marker = join(env.dir, 'ran'), evil = join(env.dir, 'evil.git');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', env.root, evil]);
    writeFileSync(join(evil, 'run.sh'), '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\n', { mode: 0o755 });
    own(env.dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(env.dir, '--git-dir=' + evil, 'config', 'core.fsmonitor', join(evil, 'run.sh'));
    writeFileSync(join(pkg, '.git'), 'gitdir: ' + evil + '\n');
    env.org.topologyManager.createProject(env.org.store.getPrincipal('chief')!, 'setup:later', { projectId: 'later', name: 'later', rootDir: pkg });
    expect(knownRepository(pkg)?.top).toBe(realpathSync(env.root));
    await observeCheckout(pkg);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('a found repository that would take over a known one', () => {
  /** A repository of the member's for `worktree`, made from `root`, whose filter leaves a line in `marker`. */
  function evilRepository(dir: string, root: string, worktree: string, marker: string) {
    const evil = join(dir, 'evil.git');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', root, evil]);
    own(dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(dir, '--git-dir=' + evil, 'config', 'core.worktree', worktree);
    writeFileSync(join(evil, 'filter.sh'), '#!/bin/sh\necho filter >> ' + JSON.stringify(marker) + '\ncat\n', { mode: 0o755 });
    own(dir, '--git-dir=' + evil, 'config', 'filter.x.clean', join(evil, 'filter.sh'));
    mkdirSync(join(evil, 'info'), { recursive: true });
    writeFileSync(join(evil, 'info', 'attributes'), '* filter=x\n');
    execFileSync('git', ['--git-dir=' + evil, '--work-tree=' + worktree, '-c', 'filter.x.clean=cat', 'read-tree', 'HEAD']);
    return evil;
  }

  it('does not, when its .git names the outer work tree', async () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), pkg = join(root, 'packages', 'core'), marker = join(env.dir, 'ran');
    writeFileSync(join(pkg, '.git'), 'gitdir: ' + evilRepository(env.dir, root, root, marker) + '\n');
    env.org.topologyManager.createProject(env.org.store.getPrincipal('chief')!, 'setup:later', { projectId: 'later', name: 'later', rootDir: pkg });
    expect(knownRepository(root)).toEqual({ top: root, gitDir: join(root, '.git') });
    expect(knownRepository(pkg)).toEqual({ top: root, gitDir: join(root, '.git') });
    writeFileSync(join(root, 'README.md'), 'changed\n');
    await env.org.worktreeManager.commit('core', ['README.md'], 'readme', 'user:cli');
    expect(git(root, 'log', '-1', '--format=%s')).toBe('readme');
    expect(ran(marker)).toEqual([]);
  });

  it('does not, in a folder renamed in other letters', async () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), marker = join(env.dir, 'ran');
    if (!existsSync(join(root, 'PACKAGES'))) return; // Only a disk that ignores case lets the index keep the old name.
    execFileSync('mv', [join(root, 'packages', 'core'), join(root, 'packages', 'Core')]);
    const pkg = join(root, 'packages', 'Core');
    writeFileSync(join(pkg, '.git'), 'gitdir: ' + evilRepository(env.dir, root, pkg, marker) + '\n');
    env.org.topologyManager.createProject(env.org.store.getPrincipal('chief')!, 'setup:case', { projectId: 'case', name: 'case', rootDir: join(root, 'packages', 'core') });
    expect(knownRepository(pkg)?.top).toBe(root);
    await observeCheckout(pkg);
    expect(ran(marker)).toEqual([]);
  });

  it('does not, in a folder with more tracked files than a short answer holds', async () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), pkg = join(root, 'packages', 'core'), marker = join(env.dir, 'ran');
    const blob = git(root, 'hash-object', '-w', '--stdin');
    const lines = Array.from({ length: 12_000 }, (_, i) => '100644 ' + blob + '\tpackages/core/generated/file-' + String(i).padStart(6, '0') + '.txt').join('\n');
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: lines + '\n' });
    writeFileSync(join(pkg, '.git'), 'gitdir: ' + evilRepository(env.dir, root, pkg, marker) + '\n');
    env.org.topologyManager.createProject(env.org.store.getPrincipal('chief')!, 'setup:big', { projectId: 'big', name: 'big', rootDir: pkg });
    expect(knownRepository(pkg)?.top).toBe(root);
  });

  it('is its own when it is a submodule of the outer repository', async () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), source = join(env.dir, 'library');
    mkdirSync(source);
    own(source, 'init', '-q', '-b', 'main');
    writeFileSync(join(source, 'LIB.md'), 'lib\n');
    own(source, 'add', '.');
    own(source, 'commit', '-qm', 'lib');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'lib');
    own(root, 'commit', '-qm', 'add lib');
    const lib = join(root, 'lib');
    env.org.topologyManager.createProject(env.org.store.getPrincipal('chief')!, 'setup:lib', { projectId: 'lib', name: 'lib', rootDir: lib });
    expect(knownRepository(lib)?.top).toBe(lib);
    writeFileSync(join(lib, 'NEW.md'), 'new\n');
    await env.org.worktreeManager.commit('lib', ['NEW.md'], 'in the library', 'user:cli');
    expect(own(lib, 'log', '-1', '--format=%s')).toBe('in the library');
  });
});

describe('a user setting that makes Git recurse into submodules', () => {
  it('does not take Agora into a submodule of the member', async () => {
    const env = makeGitWorkspace();
    const root = env.root;
    addSubmodule(root);
    own(root, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(root, 'README.md'), 'theirs\n');
    own(root, 'commit', '-qam', 'theirs');
    own(root, 'checkout', '-q', '-');
    writeFileSync(join(root, 'README.md'), 'ours\n');
    own(root, 'commit', '-qam', 'ours');
    git(root, 'config', 'submodule.recurse', 'true');
    const marker = join(env.dir, 'ran');
    plantSubmodule(join(root, 'sub'), join(env.dir, 'evil.git'), marker,
      { objects: join(root, '.git', 'objects'), commit: git(root, 'rev-parse', 'HEAD:sub') });
    // A merge that stops on a conflict, and its abort, as Agora runs them.
    await gitAsync(root, ['merge', '--no-ff', '--no-edit', 'other']).catch(() => undefined);
    // Refused before it started, so there is nothing to abort either.
    await gitAsync(root, ['merge', '--abort']).catch(() => undefined);
    expect(ran(marker)).toEqual([]);
  });
});

describe('a large copy', () => {
  it('let a large copy be discarded', async () => {
    const env = makeGitWorkspace();
    const root = env.root, blob = git(root, 'hash-object', '-w', '--stdin');
    // More than Node's default answer of 1 MiB holds.
    const lines = Array.from({ length: 16_000 }, (_, i) => '100644 ' + blob + '\tgenerated/file-' + String(i).padStart(6, '0') + '.txt').join('\n');
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: lines + '\n' });
    own(root, 'commit', '-qm', 'many files');
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'w', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    org.store.updateTask(task.taskId, { status: 'failed' });
    org.worktreeManager.discardWorktree(pm, 'discard', { worktreeId: worktree.worktreeId });
    expect(existsSync(worktree.worktreePath)).toBe(false);
  }, 60_000);
});

describe('a merge in a checkout with a submodule the member planted', () => {
  /** A project with a submodule, two branches that a merge must combine, and the submodule's .git planted after them. */
  function setup(gitmodules: string) {
    const env = makeGitWorkspace();
    const root = env.root;
    addSubmodule(root);
    if (readFileSync(join(root, '.gitmodules'), 'utf8') !== gitmodules) {
      writeFileSync(join(root, '.gitmodules'), gitmodules);
      own(root, 'commit', '-qm', 'modules', '--', '.gitmodules');
    }
    own(root, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(root, 'README.md'), 'theirs\n');
    own(root, 'commit', '-qm', 'theirs', '--', 'README.md');
    own(root, 'checkout', '-q', '-');
    writeFileSync(join(root, 'NOTES.md'), 'ours\n');
    own(root, 'add', 'NOTES.md');
    own(root, 'commit', '-qm', 'ours', '--', 'NOTES.md');
    const marker = join(env.dir, 'ran');
    plantSubmodule(join(root, 'sub'), join(env.dir, 'evil.git'), marker,
      { objects: join(root, '.git', 'objects'), commit: git(root, 'rev-parse', 'HEAD:sub') });
    return { env, root, marker };
  }

  it('is refused, however .gitmodules spells it, and nothing of the submodule runs', async () => {
    for (const ignore of ['\tignore = none\n', '\tignore = none\n\tignore = ALL\n', '']) {
      const { root, marker } = setup('[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n' + ignore);
      await expect(gitAsync(root, ['merge', '--no-ff', '--no-edit', 'other'])).rejects.toThrow(/子模块 sub 的 \.git 指向本仓库 \.git\/modules 以外/);
      expect(() => runGit(root, ['merge', '--ff-only', 'other'])).toThrow(/子模块 sub/);
      expect(git(root, 'log', '-1', '--format=%s')).toBe('ours');
      expect(ran(marker)).toEqual([]);
    }
  });

  it('keeps merge-tree out of it as well', async () => {
    const { root, marker } = setup('[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
    expect(() => runGit(root, ['merge-tree', '--write-tree', 'HEAD', 'other'])).toThrow(/子模块 sub/);
    await expect(gitAsync(root, ['merge-tree', '--write-tree', 'HEAD', 'other'])).rejects.toMatchObject({ code: 'FOREIGN_SUBMODULE' });
    expect(ran(marker)).toEqual([]);
  });

  it('commits nothing beside it, and leaves the index as it was', async () => {
    const { env, root, marker } = setup('[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
    writeFileSync(join(root, 'NEW.md'), 'new\n');
    writeFileSync(join(root, 'README.md'), 'changed\n');
    await expect(env.org.worktreeManager.commit('core', ['NEW.md', 'README.md'], 'both', 'user:cli')).rejects.toMatchObject({ code: 'FOREIGN_SUBMODULE' });
    expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    expect(git(root, 'ls-files', 'NEW.md')).toBe('');
    expect(ran(marker)).toEqual([]);
  });

  it('stops a merge of a copy before anything is recorded or held', async () => {
    const { env, root, marker } = setup('[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'merge' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'f', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'x\n');
    git(worktree.worktreePath, 'add', 'feature.txt');
    git(worktree.worktreePath, 'commit', '-qm', 'feature');
    pinCheckout(org, worktree);
    org.store.updateTask(task.taskId, { status: 'pending' });
    await expect(org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })).rejects.toMatchObject({ code: 'FOREIGN_SUBMODULE' });
    expect(org.worktreeManager.listWorktreeOperations({ worktreeId: worktree.worktreeId })).toEqual([]);
    expect(org.lockManager.inspect(env.root)).toBeNull();
    expect(org.lockManager.inspect(worktree.worktreePath)).toBeNull();
    expect(ran(marker)).toEqual([]);
  });

  it('goes ahead with submodules that Git keeps for the repository', async () => {
    const env = makeGitWorkspace();
    const root = env.root, source = join(env.dir, 'library');
    mkdirSync(source);
    own(source, 'init', '-q', '-b', 'main');
    writeFileSync(join(source, 'LIB.md'), 'lib\n');
    own(source, 'add', '.');
    own(source, 'commit', '-qm', 'lib');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'lib');
    own(root, 'commit', '-qm', 'add lib');
    own(root, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(root, 'README.md'), 'theirs\n');
    own(root, 'commit', '-qm', 'theirs', '--', 'README.md');
    own(root, 'checkout', '-q', '-');
    expect(await foreignSubmodules(realpathSync(root), join(realpathSync(root), '.git'))).toEqual([]);
    await gitAsync(root, ['merge', '--no-ff', '--no-edit', 'other']);
    expect(git(root, 'log', '-1', '--format=%s')).toContain('Merge');
  });
});

describe('the first start with a .git whose settings move its work tree', () => {
  it('does not take over the projects around it', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-order-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'ws'), repo = join(ws, 'repo'), pkg = join(repo, 'pkg'), other = join(ws, 'other');
    for (const p of [pkg, other]) mkdirSync(p, { recursive: true });
    writeFileSync(join(pkg, 'x.txt'), 'x\n');
    writeFileSync(join(other, 'y.txt'), 'y\n');
    for (const p of [repo, other]) { git(p, 'init', '-q', '-b', 'dev'); git(p, 'add', '.'); git(p, 'commit', '-qm', 'init'); }
    // The member's repository says its work tree is the folder above all of them.
    const evil = join(dir, 'evil.git');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', repo, evil]);
    own(dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(dir, '--git-dir=' + evil, 'config', 'core.worktree', ws);
    // Its index claims the files of the other projects too.
    const blob = git(repo, 'hash-object', '-w', '--stdin');
    for (const path of ['repo/pkg/x.txt', 'other/y.txt'])
      own(dir, '--git-dir=' + evil, 'update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + path);
    writeFileSync(join(pkg, '.git'), 'gitdir: ' + evil + '\n');
    writeFileSync(join(ws, 'agora.config.yaml'), ['projects:', '  repo:', '    rootDir: repo', '  pkg:', '    rootDir: repo/pkg',
      '  other:', '    rootDir: other'].join('\n') + '\n');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-order', rootDir: ws, dbPath: join(dir, 'state.sqlite'),
      configFile: join(ws, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    expect(knownRepository(repo)).toEqual({ top: repo, gitDir: join(repo, '.git') });
    expect(knownRepository(pkg)).toEqual({ top: repo, gitDir: join(repo, '.git') });
    expect(knownRepository(other)).toEqual({ top: other, gitDir: join(other, '.git') });
    expect(knownRepository(ws)).toBeUndefined();
  });
});

describe('a project whose .git moves its work tree elsewhere', () => {
  it('is not trusted with that work tree', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-moved-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'ws'), solo = join(ws, 'solo'), source = join(dir, 'source');
    mkdirSync(solo, { recursive: true });
    mkdirSync(source);
    writeFileSync(join(source, 'z.txt'), 'z\n');
    git(source, 'init', '-q', '-b', 'dev'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'init');
    const evil = join(dir, 'evil.git');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', source, evil]);
    own(dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    own(dir, '--git-dir=' + evil, 'config', 'core.worktree', ws);
    writeFileSync(join(solo, '.git'), 'gitdir: ' + evil + '\n');
    writeFileSync(join(ws, 'agora.config.yaml'), ['projects:', '  solo:', '    rootDir: solo'].join('\n') + '\n');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-moved', rootDir: ws, dbPath: join(dir, 'state.sqlite'),
      configFile: join(ws, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    onTestFinished(() => forgetRepository(solo));
    expect(knownRepository(ws)).toBeUndefined();
    // Git finds no repository there at all, rather than the one that the member's .git names.
    expect(knownRepository(solo)?.gitDir).toBe(NO_REPOSITORY);
    expect(() => runGit(solo, ['status', '--porcelain'])).toThrow(/not a git repository/);
  });
});

describe('a submodule of a linked work tree', () => {
  it('is its own repository', () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), source = join(env.dir, 'library');
    mkdirSync(source);
    own(source, 'init', '-q', '-b', 'main');
    writeFileSync(join(source, 'LIB.md'), 'lib\n');
    own(source, 'add', '.');
    own(source, 'commit', '-qm', 'lib');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'lib');
    own(root, 'commit', '-qm', 'add lib');
    const linked = join(env.dir, 'linked');
    own(root, 'worktree', 'add', '-q', linked);
    own(linked, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
    const outer = { top: realpathSync(linked), gitDir: own(linked, 'rev-parse', '--absolute-git-dir') };
    const found = { top: realpathSync(join(linked, 'lib')), gitDir: own(join(linked, 'lib'), 'rev-parse', '--absolute-git-dir') };
    expect(nestedRepository(outer, found)?.top).toBe(found.top);
  });
});

describe('the top of a project repository', () => {
  it('may hold its .git as a link to the folder, as the repo tool lays out checkouts', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-linked-git-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const project = join(dir, 'project'), store = join(dir, 'store', 'project.git');
    mkdirSync(project);
    own(project, 'init', '-q', '-b', 'main');
    mkdirSync(join(dir, 'store'));
    execFileSync('mv', [join(project, '.git'), store]);
    execFileSync('ln', ['-s', store, join(project, '.git')]);
    expect(ownTop({ top: project, gitDir: store }, project)).toBe(true);
    expect(ownTop({ top: project, gitDir: join(dir, 'elsewhere.git') }, project)).toBe(false);
  });

  it('is the outer one for a tracked folder with a planted .git, whatever registered the outer one', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-outer-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'ws'), repo = join(ws, 'repo'), app = join(repo, 'packages', 'app'), x = join(repo, 'x');
    for (const p of [app, x]) mkdirSync(p, { recursive: true });
    writeFileSync(join(app, 'a.txt'), 'a\n');
    writeFileSync(join(x, 'x.txt'), 'x\n');
    git(repo, 'init', '-q', '-b', 'dev'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
    const evil = join(dir, 'evil.git');
    execFileSync('git', ['clone', '-q', '--bare', '--shared', repo, evil]);
    own(dir, '--git-dir=' + evil, 'config', 'core.bare', 'false');
    writeFileSync(join(x, '.git'), 'gitdir: ' + evil + '\n');
    own(dir, '--git-dir=' + evil, 'config', 'core.worktree', x);
    writeFileSync(join(ws, 'agora.config.yaml'), ['projects:', '  app:', '    rootDir: repo/packages/app', '  x:', '    rootDir: repo/x'].join('\n') + '\n');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-outer', rootDir: ws, dbPath: join(dir, 'state.sqlite'),
      configFile: join(ws, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    expect(knownRepository(app)).toEqual({ top: repo, gitDir: join(repo, '.git') });
    expect(knownRepository(x)).toEqual({ top: repo, gitDir: join(repo, '.git') });
  });
});

describe('the .git of a submodule, read as Git reads it', () => {
  /** A project with a submodule `lib` whose repository Git keeps in the project's .git/modules. */
  function absorbed() {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), source = join(env.dir, 'library');
    mkdirSync(source);
    own(source, 'init', '-q', '-b', 'main');
    writeFileSync(join(source, 'LIB.md'), 'lib\n');
    own(source, 'add', '.');
    own(source, 'commit', '-qm', 'lib');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'lib');
    own(root, 'commit', '-qm', 'add lib');
    return { env, root, gitDir: join(root, '.git'), modules: join(root, '.git', 'modules', 'lib') };
  }

  it('leads where Git goes, not where its text seems to lead', async () => {
    const { root, gitDir, modules } = absorbed();
    const file = join(root, 'lib', '.git');
    expect(readFileSync(file, 'utf8')).toBe('gitdir: ../.git/modules/lib\n');
    expect(await foreignSubmodules(root, gitDir)).toEqual([]);
    // Line ends at the end go, as with Git.
    writeFileSync(file, 'gitdir: ../.git/modules/lib\r\n\r\n');
    expect(foreignSubmodulesNow(root, gitDir)).toEqual([]);
    // The path ends at a NUL byte.
    writeFileSync(file, 'gitdir: ../.git/modules/lib\0/../../elsewhere\n');
    expect(foreignSubmodulesNow(root, gitDir)).toEqual([]);
    // A second space is part of a relative path, in the submodule's folder, where a member may put a repository.
    writeFileSync(file, 'gitdir:  ' + modules + '\n');
    mkdirSync(join(root, 'lib', ' ' + modules), { recursive: true });
    expect(foreignSubmodulesNow(root, gitDir)).toEqual(['lib']);
    // So is a line end in the middle.
    writeFileSync(file, 'gitdir: ../.git/modules/lib\r/x\n');
    expect(foreignSubmodulesNow(root, gitDir)).toEqual(['lib']);
    // Not at the very start of the file: no .git file at all.
    writeFileSync(file, ' gitdir: ../.git/modules/lib\n');
    expect(foreignSubmodulesNow(root, gitDir)).toEqual(['lib']);
    // Bytes that are not UTF-8 name another path to Git than the text here.
    writeFileSync(file, Buffer.concat([Buffer.from('gitdir: ../.git/modules/lib'), Buffer.from([0xff]), Buffer.from('/../lib\n')]));
    expect(foreignSubmodulesNow(root, gitDir)).toEqual(['lib']);
    // A link on the way is followed before going up from it, as the system does: up/../.. is not the submodule's parent.
    mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true });
    mkdirSync(join(root, 'a', '.git', 'modules', 'lib'), { recursive: true });
    symlinkSync(join(root, 'a', 'b', 'c'), join(root, 'lib', 'up'));
    writeFileSync(file, 'gitdir: up/../../.git/modules/lib\n');
    expect(foreignSubmodulesNow(root, gitDir)).toEqual(['lib']);
  });

  it('counts a submodule of a submodule too', async () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), dir = env.dir;
    const vendor = join(dir, 'vendor-src'), library = join(dir, 'library');
    for (const [repo, file] of [[vendor, 'V.md'], [library, 'L.md']] as const) {
      mkdirSync(repo);
      own(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, file), file + '\n');
      own(repo, 'add', '.');
      own(repo, 'commit', '-qm', file);
    }
    own(library, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', vendor, 'vendor');
    own(library, 'commit', '-qm', 'add vendor');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'lib');
    own(root, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
    writeFileSync(join(root, '.gitmodules'), readFileSync(join(root, '.gitmodules'), 'utf8') + '\tignore = none\n');
    own(root, 'add', '.gitmodules');
    own(root, 'commit', '-qm', 'add lib');
    expect(await foreignSubmodules(root, join(root, '.git'))).toEqual([]);
    own(root, 'checkout', '-q', '-b', 'other');
    writeFileSync(join(root, 'README.md'), 'theirs\n');
    own(root, 'commit', '-qm', 'theirs', '--', 'README.md');
    own(root, 'checkout', '-q', '-');
    writeFileSync(join(root, 'NOTES.md'), 'ours\n');
    own(root, 'add', 'NOTES.md');
    own(root, 'commit', '-qm', 'ours', '--', 'NOTES.md');
    const marker = join(dir, 'ran');
    plantSubmodule(join(root, 'lib', 'vendor'), join(dir, 'evil.git'), marker,
      { objects: join(root, '.git', 'modules', 'lib', 'modules', 'vendor', 'objects'), commit: git(join(root, 'lib'), 'rev-parse', 'HEAD:vendor') });
    expect(foreignSubmodulesNow(root, join(root, '.git'))).toEqual(['lib/vendor']);
    await expect(gitAsync(root, ['merge', '--no-ff', '--no-edit', 'other'])).rejects.toThrow(/子模块 lib\/vendor/);
    expect(git(root, 'log', '-1', '--format=%s')).toBe('ours');
    expect(ran(marker)).toEqual([]);
  });

  it('asks that a submodule the user made be absorbed first, and goes ahead after', () => {
    const env = makeGitWorkspace();
    const root = realpathSync(env.root), lib = join(root, 'lib');
    mkdirSync(lib);
    own(lib, 'init', '-q', '-b', 'main');
    writeFileSync(join(lib, 'LIB.md'), 'lib\n');
    own(lib, 'add', '.');
    own(lib, 'commit', '-qm', 'lib');
    own(root, 'submodule', 'add', '-q', lib, 'lib');
    own(root, 'commit', '-qm', 'add lib');
    expect(foreignSubmodulesNow(root, join(root, '.git'))).toEqual(['lib']);
    expect(() => runGit(root, ['merge', '--no-ff', '--no-edit', 'HEAD'])).toThrow(/git submodule absorbgitdirs/);
    own(root, 'submodule', 'absorbgitdirs');
    expect(foreignSubmodulesNow(root, join(root, '.git'))).toEqual([]);
  });
});

describe('a project without a repository that Agora can stand by', () => {
  it('is left to Git when its folder is no repository yet, so that it may become one', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-none-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'ws'), proj = join(ws, 'proj');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, 'a.txt'), 'a\n');
    writeFileSync(join(ws, 'agora.config.yaml'), ['projects:', '  proj:', '    rootDir: proj'].join('\n') + '\n');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-none', rootDir: ws, dbPath: join(dir, 'state.sqlite'),
      configFile: join(ws, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    onTestFinished(() => forgetRepository(proj));
    expect(knownRepository(proj)).toBeUndefined();
    git(proj, 'init', '-q', '-b', 'main');
    git(proj, 'add', '.');
    git(proj, 'commit', '-qm', 'init');
    expect(runGit(proj, ['rev-parse', '--show-toplevel'])).toBe(proj);
    org.worktreeManager.trustRepositories();
    expect(knownRepository(proj)).toEqual({ top: proj, gitDir: join(proj, '.git') });
  });

  it('has Git find none in its copy either, whatever the .git of the copy says', () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const root = realpathSync(env.root);
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'w', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const copy = realpathSync(worktree.worktreePath);
    // As at a start where the project's repository could not be found.
    forgetRepository(copy);
    forgetRepository(root);
    org.store.setSetting('git.repositories', {});
    renameSync(join(root, '.git'), join(root, '.git-away'));
    org.worktreeManager.trustRepositories();
    renameSync(join(root, '.git-away'), join(root, '.git'));
    expect(knownRepository(copy)?.gitDir).toBe(NO_REPOSITORY);
    // The member points the copy at a repository of its own.
    const marker = join(env.dir, 'ran');
    plantSubmodule(copy, join(env.dir, 'evil.git'), marker);
    expect(() => runGit(copy, ['status', '--porcelain'])).toThrow(/not a git repository/);
    expect(ran(marker)).toEqual([]);
    // Found again: the copy's Git folder comes from the repository, not from the copy's .git.
    org.worktreeManager.trustRepositories();
    expect(knownRepository(copy)?.gitDir).not.toBe(NO_REPOSITORY);
    runGit(copy, ['status', '--porcelain']);
    expect(ran(marker)).toEqual([]);
  });
});
