// A member can write in the work tree. A hook there, a `.git` put into a folder, or a submodule of the member's own could
// make Git run programs outside the member's sandbox, with all the Daemon may reach. Agora's Git runs none of them.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openWorkspace } from '../index.js';
import {
  foreignSubmodules, forgetRepository, knownRepository, nestedRepository, NO_REPOSITORY, observeCheckout, ownTop, runGit, shielded,
  trustRepository, withGitSettings,
} from '../git/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

/** The test's own Git. It leaves the hooks out: only Agora's Git is under test. */
const own = (cwd: string, ...args: string[]) => git(cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args);
const put = (path: string, text: string, mode?: number) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode }); };
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
/** Programs in `dir` that note their name in `log`. One file under many names, as macOS checks each new one for a while. */
function programs(dir: string, log: string, names: readonly string[]) {
  put(join(dir, 'program'), '#!/bin/sh\necho $(basename "$0") >> ' + JSON.stringify(log) + '\ncase "$0" in *filter) cat ;; *monitor) exit 1 ;; esac\n', 0o755);
  for (const name of names) symlinkSync('program', join(dir, name));
}

function folder(name: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-' + name + '-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A repository at `dir` with these files, committed. */
function repository(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) put(join(dir, name), text);
  own(dir, 'init', '-q', '-b', 'main'); own(dir, 'add', '.'); own(dir, 'commit', '-qm', 'initial');
  return dir;
}

/** Another workspace in the same Daemon, for the directory `root`. The Daemon knows the repositories of all of them. */
function openAt(dir: string, root: string, id = 'ws-' + Math.random().toString(36).slice(2, 8)) {
  put(join(dir, id + '.yaml'), 'version: 1\n');
  const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
  const org = openWorkspace({ workspaceId: id, rootDir: root, dbPath: join(dir, id + '.sqlite'), configFile: join(dir, id + '.yaml'),
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(() => org.shutdown().catch(() => undefined)); // A test may have closed it already.
  return org;
}

/** A repository of the member's at `dir`, with the objects of `source`. Each program that Git runs for it leaves its name in `log`. */
function trap(dir: string, source: string, log: string, worktree?: string) {
  execFileSync('git', ['clone', '-q', '--bare', '--shared', source, dir]);
  const set = (key: string, value: string) => execFileSync('git', ['config', '-f', join(dir, 'config'), key, value]);
  set('core.bare', 'false');
  if (worktree) set('core.worktree', worktree);
  programs(join(dir, 'programs'), log, ['monitor', 'filter', 'external']);
  for (const [key, name] of [['core.fsmonitor', 'monitor'], ['filter.x.clean', 'filter'], ['diff.external', 'external']] as const)
    set(key, join(dir, 'programs', name));
  put(join(dir, 'info/attributes'), '* filter=x\n');
  return dir;
}

/** The member's `.git` file in `at`, which leads to `dir`. */
const plant = (at: string, dir: string) => put(join(at, '.git'), 'gitdir: ' + dir + '\n');

describe('programs of the repository', () => {
  it('do not run: neither its hooks nor its file system monitor, also when the environment names them', async () => {
    const env = makeGitWorkspace(), log = join(env.dir, 'log');
    // As husky keeps them: in the work tree, where a member may change them.
    programs(join(env.root, '.husky'), log,
      ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change', 'monitor']);
    own(env.root, 'config', 'core.hooksPath', '.husky');
    own(env.root, 'config', 'core.fsmonitor', join(env.root, '.husky/monitor'));
    // A Daemon started from a shell or a Git command that names the folder as well.
    for (const [key, value] of Object.entries({ GIT_CONFIG_PARAMETERS: "'core.hookspath'='.husky'", GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '.husky' })) vi.stubEnv(key, value);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    put(join(env.root, 'README.md'), 'changed\n');
    put(join(env.root, 'new.txt'), 'new\n');
    expect((await env.org.git.commit(['README.md', 'new.txt'], 'update readme', 'user:cli')).files).toEqual(['README.md', 'new.txt']);
    runGit(env.root, ['status', '--porcelain']);
    expect(lines(log)).toEqual([]);
    // They are there and run for a Git of the user's.
    git(env.root, 'commit', '-q', '--allow-empty', '-m', 'by the user');
    git(env.root, 'status', '--porcelain');
    expect(lines(log)).toEqual(expect.arrayContaining(['pre-commit', 'monitor']));
  });

  it('are switched off after all settings of the environment, where the last one counts', () => {
    const env = withGitSettings({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '.husky' });
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '7', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '.husky',
      GIT_CONFIG_KEY_2: 'core.quotepath', GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: '/dev/null' });
    // A count Git could not read starts over. Settings given with `-c` stay, and Agora's come after them.
    expect(withGitSettings({ GIT_CONFIG_COUNT: 'many' })).toMatchObject({ GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_1: 'core.hooksPath' });
    expect(withGitSettings({ GIT_CONFIG_PARAMETERS: "'safe.directory'='*'" }).GIT_CONFIG_PARAMETERS)
      .toBe("'safe.directory'='*' 'core.quotepath'='false' 'core.hooksPath'='/dev/null' 'core.fsmonitor'='false' 'diff.submodule'='short' 'submodule.recurse'='false'");
  });
});

describe('a .git that a member put into a tracked folder', () => {
  it('does not become the repository of that folder, nor of a workspace opened there, also when it names the outer work tree', async () => {
    const env = makeGitWorkspace(), root = realpathSync(env.root), log = join(env.dir, 'log');
    const pkg = join(root, 'packages/core');
    plant(pkg, trap(join(env.dir, 'evil.git'), root, log, root));
    openAt(env.dir, pkg);
    for (const dir of [root, pkg]) expect(knownRepository(dir)).toEqual({ top: root, gitDir: join(root, '.git') });
    put(join(root, 'README.md'), 'changed\n');
    expect((await observeCheckout(pkg))?.branch).toBe('dev');
    await env.org.git.commit(['README.md'], 'readme', 'user:cli');
    expect(git(root, 'log', '-1', '--format=%s')).toBe('readme');
    expect(lines(log)).toEqual([]);
    // A Git that looks for itself falls for it.
    execFileSync('git', ['status', '--porcelain'], { cwd: pkg, stdio: 'ignore' });
    expect(lines(log)).toContain('monitor');
  });

  it('does not in a folder renamed in other letters, whose old name the index keeps', () => {
    const env = makeGitWorkspace(), root = realpathSync(env.root);
    if (!existsSync(join(root, 'PACKAGES'))) return; // Only on a disk that ignores case.
    renameSync(join(root, 'packages/core'), join(root, 'packages/Core'));
    plant(join(root, 'packages/Core'), trap(join(env.dir, 'evil.git'), root, join(env.dir, 'log')));
    openAt(env.dir, join(root, 'packages/core'));
    expect(knownRepository(join(root, 'packages/Core'))?.top).toBe(root);
  });

  it('does not after a restart either: the repository found first is kept', async () => {
    const dir = folder('kept'), repo = repository(join(dir, 'mono'), { 'app/README.md': 'init\n' }), app = join(repo, 'app');
    await openAt(dir, app, 'ws-kept').shutdown();
    // A new Daemon knows no repository yet.
    forgetRepository(repo);
    plant(app, trap(join(dir, 'evil.git'), repo, join(dir, 'log')));
    openAt(dir, app, 'ws-kept');
    expect(knownRepository(app)).toEqual({ top: repo, gitDir: join(repo, '.git') });
  });

  it('takes over no folder when its settings move its work tree, whatever is opened first', async () => {
    const dir = folder('moved'), ws = join(dir, 'ws');
    const repo = repository(join(ws, 'repo'), { 'pkg/x.txt': 'x\n' }), other = repository(join(ws, 'other'), { 'y.txt': 'y\n' });
    // The member's repository says its work tree is the folder above all of them.
    const evil = trap(join(dir, 'evil.git'), repo, join(dir, 'log'), ws);
    plant(join(repo, 'pkg'), evil);
    const alone = join(ws, 'alone');
    plant(alone, evil);
    for (const root of [repo, join(repo, 'pkg'), other]) openAt(dir, root);
    const org = openAt(dir, alone);
    onTestFinished(() => forgetRepository(alone));
    for (const at of [repo, join(repo, 'pkg')]) expect(knownRepository(at)).toEqual({ top: repo, gitDir: join(repo, '.git') });
    expect(knownRepository(other)).toEqual({ top: other, gitDir: join(other, '.git') });
    expect(knownRepository(ws)).toBeUndefined();
    // Where there is no other repository, Git finds none at all, rather than the one that the member's .git names.
    expect(knownRepository(alone)?.gitDir).toBe(NO_REPOSITORY);
    expect(() => runGit(alone, ['status', '--porcelain'])).toThrow(/not a git repository/);
    await expect(org.git.commit(['z.txt'], 'z', 'user:cli')).rejects.toMatchObject({ code: 'REPOSITORY_UNKNOWN' });
  });
});

describe('a repository of its own', () => {
  it('counts in a folder that the outer repository ignores', async () => {
    const dir = folder('inner'), ws = repository(join(dir, 'ws'), { '.gitignore': 'app/\n' }), app = repository(join(ws, 'app'), { 'APP.md': 'inner\n' });
    openAt(dir, ws);
    const inner = openAt(dir, app);
    expect([knownRepository(app)?.top, knownRepository(ws)?.top]).toEqual([app, ws]);
    put(join(app, 'new.txt'), 'x\n');
    expect((await observeCheckout(app))?.paths.has('new.txt')).toBe(true);
    await inner.git.commit(['new.txt'], 'add new', 'user:cli');
    expect([git(app, 'log', '-1', '--format=%s'), git(ws, 'log', '-1', '--format=%s')]).toEqual(['add new', 'initial']);
  });

  it('counts as a submodule that Git keeps, also in a linked work tree, and the project around it is committed as usual', async () => {
    const env = makeGitWorkspace(), root = realpathSync(env.root), lib = join(root, 'lib');
    own(root, 'submodule', 'add', '-q', repository(join(env.dir, 'library'), { 'LIB.md': 'lib\n' }), 'lib');
    own(root, 'commit', '-qm', 'add lib');
    const library = openAt(env.dir, lib);
    expect(knownRepository(lib)?.top).toBe(lib);
    put(join(lib, 'NEW.md'), 'new\n');
    await library.git.commit(['NEW.md'], 'in the library', 'user:cli');
    expect(git(lib, 'log', '-1', '--format=%s')).toBe('in the library');
    put(join(root, 'README.md'), 'changed\n');
    await env.org.git.commit(['README.md'], 'beside it', 'user:cli');
    const linked = join(env.dir, 'linked');
    own(root, 'worktree', 'add', '-q', linked);
    own(linked, 'submodule', 'update', '-q', '--init');
    const at = (top: string) => ({ top: realpathSync(top), gitDir: own(top, 'rev-parse', '--absolute-git-dir') });
    expect(nestedRepository(at(linked), at(join(linked, 'lib')))?.top).toBe(realpathSync(join(linked, 'lib')));
  });

  it('counts when its .git is a link to the folder, as the repo tool lays out checkouts', () => {
    const dir = folder('linked'), project = repository(join(dir, 'project'), { 'a.txt': 'a\n' }), store = join(dir, 'project.git');
    renameSync(join(project, '.git'), store);
    symlinkSync(store, join(project, '.git'));
    expect(ownTop({ top: project, gitDir: store }, project)).toBe(true);
    expect(ownTop({ top: project, gitDir: join(dir, 'elsewhere.git') }, project)).toBe(false);
  });

  it('may be made later in a project that had none, and then keeps its folder as long as that is there', () => {
    const dir = folder('later'), project = join(dir, 'Project');
    put(join(project, 'sub/a.txt'), 'a\n');
    const org = openAt(dir, project);
    onTestFinished(() => forgetRepository(project));
    expect(knownRepository(project)).toBeUndefined();
    repository(project, {});
    org.git.trustRepository();
    const found = { top: project, gitDir: join(project, '.git') };
    expect(knownRepository(project)).toEqual(found);
    trustRepository(project, join(dir, 'elsewhere.git'));
    expect(knownRepository(project)).toEqual(found);
    // The same folder in another letter case, where the disk does not tell them apart.
    if (existsSync(join(dir, 'project'))) expect(knownRepository(join(dir, 'PROJECT/sub'))).toEqual(found);
    rmSync(found.gitDir, { recursive: true });
    trustRepository(project, join(dir, 'new.git'));
    expect(knownRepository(project)?.gitDir).toBe(join(dir, 'new.git'));
  });
});

describe('a submodule whose .git a member put there', () => {
  it('is not looked into, and nothing is committed beside it', async () => {
    const env = makeGitWorkspace(), root = realpathSync(env.root), log = join(env.dir, 'log'), sub = join(root, 'sub'), evil = join(env.dir, 'evil.git');
    const recorded = git(root, 'rev-parse', 'HEAD');
    put(join(root, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
    own(root, 'update-index', '--add', '--cacheinfo', '160000,' + recorded + ',sub');
    own(root, 'add', '.gitmodules');
    own(root, 'commit', '-qm', 'submodule');
    own(root, 'config', 'diff.submodule', 'diff');
    // The submodule is one commit ahead of the recorded one, so that a diff would show what changed in it.
    trap(evil, root, log);
    const inner = (...args: string[]) =>
      own(sub, '--git-dir=' + evil, '--work-tree=' + sub, '-c', 'core.fsmonitor=false', '-c', 'filter.x.clean=cat', '-c', 'diff.external=', ...args);
    mkdirSync(sub);
    inner('update-ref', 'HEAD', recorded);
    inner('read-tree', '-u', '--reset', 'HEAD');
    put(join(sub, 'README.md'), 'newer\n');
    inner('commit', '-qam', 'second');
    plant(sub, evil);
    // As long as before, but from another time: Git reads it again, through the filter.
    writeFileSync(join(sub, 'README.md'), 'other\n');
    utimesSync(join(sub, 'README.md'), new Date('2021-01-01'), new Date('2021-01-01'));
    rmSync(log, { force: true });

    put(join(root, 'README.md'), 'changed\n');
    expect((await observeCheckout(root))?.paths.has('README.md')).toBe(true);
    expect((await env.org.git.changes()).diff).toContain('sub');
    await expect(env.org.git.commit(['README.md'], 'readme', 'user:cli')).rejects.toMatchObject({ code: 'FOREIGN_SUBMODULE',
      message: expect.stringMatching(/子模块 sub 的 \.git 指向本仓库 \.git\/modules 以外.*git submodule absorbgitdirs/s) });
    expect(git(root, '-c', 'core.fsmonitor=false', 'diff', '--cached', '--name-only', '--ignore-submodules=all')).toBe('');
    expect(lines(log)).toEqual([]);
    // A Git that looks into submodules, as the user's own does, runs all three.
    own(root, 'status', '--porcelain');
    own(root, 'diff');
    expect(new Set(lines(log))).toEqual(new Set(['monitor', 'filter', 'external']));
    // No file name turns this off.
    expect(shielded(['--literal-pathspecs', 'status', '--porcelain', '--', '--ignore-submodules.txt']))
      .toEqual(['--literal-pathspecs', 'status', '--ignore-submodules=dirty', '--porcelain', '--', '--ignore-submodules.txt']);
    expect(shielded(['diff', '--ignore-submodules=all', 'HEAD'])).toEqual(['diff', '--ignore-submodules=all', 'HEAD']);
  });

  it('is found however its .git is written, and in a submodule of a submodule', async () => {
    const env = makeGitWorkspace(), root = realpathSync(env.root), gitDir = join(root, '.git'), dir = env.dir;
    const library = repository(join(dir, 'library'), { 'LIB.md': 'lib\n' });
    own(library, 'submodule', 'add', '-q', repository(join(dir, 'vendor-src'), { 'V.md': 'v\n' }), 'vendor');
    own(library, 'commit', '-qm', 'add vendor');
    own(root, 'submodule', 'add', '-q', library, 'lib');
    own(root, 'submodule', 'update', '-q', '--init', '--recursive');
    own(root, 'commit', '-qm', 'add lib');
    const file = join(root, 'lib/.git'), modules = join(gitDir, 'modules/lib');
    expect(readFileSync(file, 'utf8')).toBe('gitdir: ../.git/modules/lib\n');
    expect(await foreignSubmodules(root, gitDir)).toEqual([]);

    // Line ends at the end go, and the path ends at a NUL byte, as with Git.
    for (const text of ['gitdir: ../.git/modules/lib\r\n\r\n', 'gitdir: ../.git/modules/lib\0/../../elsewhere\n']) {
      writeFileSync(file, text);
      expect(await foreignSubmodules(root, gitDir), JSON.stringify(text)).toEqual([]);
    }
    // A second space is part of a relative path, in the submodule's folder, where a member may put a repository.
    mkdirSync(join(root, 'lib', ' ' + modules), { recursive: true });
    // A link on the way is followed before going up from it, as the system does: up/../.. is not the submodule's parent.
    mkdirSync(join(root, 'a/b/c'), { recursive: true });
    mkdirSync(join(root, 'a/.git/modules/lib'), { recursive: true });
    symlinkSync(join(root, 'a/b/c'), join(root, 'lib/up'));
    for (const text of ['gitdir:  ' + modules + '\n', 'gitdir: ../.git/modules/lib\r/x\n', ' gitdir: ../.git/modules/lib\n', 'gitdir: up/../../.git/modules/lib\n',
      // Bytes that are not UTF-8 name another path to Git than the text here.
      Buffer.concat([Buffer.from('gitdir: ../.git/modules/lib'), Buffer.from([0xff]), Buffer.from('/../lib\n')])]) {
      writeFileSync(file, text);
      expect(await foreignSubmodules(root, gitDir), JSON.stringify(String(text))).toEqual(['lib']);
    }

    writeFileSync(file, 'gitdir: ../.git/modules/lib\n');
    plant(join(root, 'lib/vendor'), trap(join(dir, 'evil.git'), root, join(dir, 'log')));
    expect(await foreignSubmodules(root, gitDir)).toEqual(['lib/vendor']);
  });
});
