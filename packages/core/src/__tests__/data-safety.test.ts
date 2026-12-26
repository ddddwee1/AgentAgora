import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { describe, expect, it, vi } from 'vitest';
import { GlobalDirectoryLockCoordinator } from '../locks/directory-write-lock.js';
import { startAssignment } from '../org/staffing.js';
import { projectPath } from '../org/team.js';
import { updateYamlPath } from '../org/yaml-config.js';
import { narrowScope } from '../runtime/write-scope.js';
import { UserWorkspace } from '../workspace.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

type Env = ReturnType<typeof makeGitWorkspace>;
const put = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
// macOS by default: `package.json` opens under any spelling.
const anyCase = existsSync(join(process.cwd(), 'PACKAGE.JSON'));

describe('merging an isolated copy', () => {
  // Commits `files` in a copy of its own and merges them into the checkout that `prepare` has set up.
  async function deliver(prepare: (root: string) => void, write: (copy: string, root: string) => void) {
    const env: Env = makeGitWorkspace({ onTurn: async (turn) => {
      const task = env.org.store.listTasks().find((t) => t.status === 'running')!, copy = task.targetDir!;
      if (!turn.prompt.includes('[VERIFY_MERGE]')) write(copy, env.root);
      else env.org.submitArtifact(env.org.store.getPrincipal(task.assignee)!, 'verified', { taskId: task.taskId,
        attemptId: env.org.store.listAttempts(task.taskId).at(-1)!.attemptId, kind: 'git_commit', versionRef: git(copy, 'rev-parse', 'HEAD'), checksPassed: true, evidence: 'checked' });
      turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
        finalText: 'Done.\n[[agora:done:' + task.taskId + ']]', timestamp: 1 });
    } });
    prepare(env.root);
    const user = new UserWorkspace(env.org);
    const first = await user.submit('user:cli', 'go', { text: 'add it', projectId: 'core', worker: 'core/named', worktree: true }) as { status: string; waveId: string };
    const task = () => env.org.store.listTasks()[0]!;
    return { env, first, task, issue: () => env.org.parallel.state(task().taskId)?.issue,
      again: () => {
        env.org.waitGroupEngine.unpauseTask('user:cli', 'again', task().taskId);
        return user.run(first.waveId) as Promise<{ status: string }>;
      } };
  }
  const ignore = (...names: string[]) => (root: string) => {
    put(root, '.gitignore', names.join('\n') + '\n');
    git(root, 'add', '.'); git(root, 'commit', '-m', 'ignore');
  };

  const stopsThenContinues = async (mine: string, theirs: string, ignored: string) => {
    const { env, first, task, issue, again } = await deliver((root) => {
      ignore(ignored)(root);
    }, (copy, root) => {
      put(root, mine, 'never committed');
      put(copy, '.gitignore', 'node_modules\n');
      put(copy, theirs, 'from the member');
    });
    expect(first.status).not.toBe('succeeded');
    expect(read(env.root, mine)).toBe('never committed');
    expect(task().status).toBe('paused');
    expect(issue()).toContain(mine);
    // Nothing has started, so nothing needs a decision and the project stays usable.
    expect(env.org.worktreeManager.findUnsettledOperation({ targetDir: env.root })).toBeNull();
    expect(env.org.lockManager.inspect(env.root)).toBeNull();
    expect(git(env.root, 'status', '--porcelain', '--untracked-files=no')).toBe('');

    rmSync(join(env.root, mine.split('/')[0]!), { recursive: true });
    expect((await again()).status).toBe('succeeded');
    expect(read(env.root, theirs)).toBe('from the member');
  };
  it.each([
    ['an ignored file of the same name', 'config/local.json', 'config/local.json', 'config/local.json'],
    ['an ignored file where a directory has to go', 'config', 'config/local.json', 'config'],
    ['an ignored directory where a file has to go', 'cache/data.bin', 'cache', 'cache/'],
    ['a file with an unusual name', 'local [1] 设置.json', 'local [1] 设置.json', '*.json'],
  ])('stops before it replaces %s, and continues when the way is free', (_, mine, theirs, ignored) => stopsThenContinues(mine, theirs, ignored));
  // Where the disk ignores case, the member's `local.json` is the user's `Local.json`.
  it.skipIf(!anyCase).each([
    ['an ignored file under another spelling', 'Local.json', 'local.json', 'Local.json'],
    ['an ignored folder under another spelling where a file has to go', 'Data/rows.csv', 'data', 'Data/'],
  ])('stops before it replaces %s', (_, mine, theirs, ignored) => stopsThenContinues(mine, theirs, ignored));

  it('stops before a file that Git moves along with its renamed folder replaces one of the user', async () => {
    const { env, first, task, issue } = await deliver((root) => {
      put(root, 'src/a.ts', 'export const a = 1;\n');
      put(root, 'src/b.ts', 'export const b = 2;\n');
      git(root, 'add', '.'); git(root, 'commit', '-m', 'sources');
    }, (copy, root) => {
      put(copy, 'src/local.json', 'from the member');
      // Meanwhile the user renames the folder and keeps a local file of the same name in it.
      git(root, 'mv', 'src', 'lib');
      ignore('lib/local.json')(root);
      put(root, 'lib/local.json', 'never committed');
    });
    expect(first.status).not.toBe('succeeded');
    expect(task().status).toBe('paused');
    expect(issue()).toContain('lib/local.json');
    expect(read(env.root, 'lib/local.json')).toBe('never committed');
    expect(git(env.root, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  });

  it('stops before it replaces a file in a repository of its own inside an ignored folder', async () => {
    const { env, first, issue } = await deliver((root) => {
      ignore('tools/kit/')(root);
      put(root, 'tools/kit/run.sh', 'never committed here');
      git(join(root, 'tools/kit'), 'init', '-q');
    }, (copy) => {
      put(copy, '.gitignore', 'node_modules\n');
      put(copy, 'tools/kit/run.sh', 'from the member');
    });
    expect(first.status).not.toBe('succeeded');
    expect(issue()).toContain('tools/kit/run.sh');
    expect(read(env.root, 'tools/kit/run.sh')).toBe('never committed here');
  });

  it.skipIf(!anyCase).each([
    ['a file', 'src/button.tsx', 'src/Button.tsx'],
    ['a folder', 'config', 'Config'],
  ])('does not stop for %s that Git tracks under another spelling than the disk', async (_, before, after) => {
    const { env, first, issue } = await deliver((root) => {
      put(root, 'src/button.tsx', 'export {};\n');
      put(root, 'config/a.json', '1\n');
      git(root, 'add', '.'); git(root, 'commit', '-m', 'button');
    }, (copy, root) => {
      // The user renamed it in Finder, and Git still sees the same file. The member renames it in Git, in two steps as
      // Git needs them for a folder on such a disk.
      renameSync(join(root, before), join(root, before + '-x'));
      renameSync(join(root, before + '-x'), join(root, after));
      git(copy, 'mv', before, before + '-x'); git(copy, 'mv', before + '-x', after); git(copy, 'commit', '-m', 'capital');
    });
    expect(issue()).toBeUndefined();
    expect(first.status).toBe('succeeded');
    expect(git(env.root, 'ls-files', after)).toContain(after);
  });

  it('does not stop for a file whose tracked version Git applies to its new name', async () => {
    const { env, first, issue } = await deliver((root) => {
      put(root, 'config.json', '{ "port": 1 }\n');
      git(root, 'add', '.'); git(root, 'commit', '-m', 'config');
    }, (copy, root) => {
      put(copy, 'config.json', '{ "port": 2 }\n');
      // Meanwhile the user turns it into an example and keeps a local configuration under the old name.
      git(root, 'mv', 'config.json', 'config.example.json');
      ignore('config.json')(root);
      put(root, 'config.json', 'never committed');
    });
    expect(issue()).toBeUndefined();
    expect(first.status).toBe('succeeded');
    expect(read(env.root, 'config.json')).toBe('never committed');
    expect(read(env.root, 'config.example.json')).toBe('{ "port": 2 }\n');
  });

  it('does not stop for files that the merge leaves alone', async () => {
    const { env, first, issue } = await deliver((root) => {
      put(root, 'out/report.txt', 'tracked');
      git(root, 'add', '.'); git(root, 'commit', '-m', 'build output');
    }, (copy, root) => {
      put(root, 'unrelated.log', 'mine');
      mkdirSync(join(root, 'new-module'));
      put(copy, 'new-module/index.ts', 'export {};');
      git(copy, 'mv', 'README.md', 'ReadMe.md'); git(copy, 'commit', '-m', 'another spelling');
      // Meanwhile the user stops tracking the build output, which stays on the disk.
      git(root, 'rm', '-r', '--cached', '--quiet', 'out');
      ignore('out')(root);
    });
    expect(issue()).toBeUndefined();
    expect(first.status).toBe('succeeded');
    expect(read(env.root, 'out/report.txt')).toBe('tracked');
    expect(read(env.root, 'new-module/index.ts')).toBe('export {};');
  });
});

describe('a commit for the user that the daemon did not see through', () => {
  it('holds the directory while Git or its last hook still works there, and nobody has to release it', async () => {
    const env = makeGitWorkspace();
    const lock = env.org.lockManager.acquire({ targetDir: env.root, intentId: 'commit-1', taskId: 'commit-1', attemptId: 'commit-1', holderAgentId: 'user:cli' });
    // Git has written the commit and given up the index. Its post-commit hook still runs.
    put(env.root, 'hooks/post-commit', '#!/bin/sh\nsleep 2\n');
    chmodSync(join(env.root, 'hooks/post-commit'), 0o755);
    put(env.root, 'README.md', 'edited\n');
    const commit = spawn('git', ['-c', 'core.hooksPath=hooks', '-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
      'commit', '-q', '-m', 'docs', 'README.md'], { cwd: env.root, stdio: 'ignore' });
    const ended = new Promise((resolve) => commit.once('exit', resolve));
    await vi.waitFor(() => {
      if (existsSync(join(env.root, '.git/index.lock')) || git(env.root, 'log', '-1', '--format=%s') !== 'docs') throw new Error('Git still writes');
    }, { timeout: 5000 });
    let org = await env.restart();
    expect(org.lockManager.inspect(env.root)).toMatchObject({ intentId: 'commit-1', writeGeneration: lock.writeGeneration });
    await ended;
    await vi.waitFor(() => expect(org.lockManager.inspect(env.root)).toBeNull(), { timeout: 4000 });
    put(env.root, 'README.md', 'edited again\n');
    expect((await org.worktreeManager.commit('core', ['README.md'], 'docs: update', 'user:cli')).commit).toBe(git(env.root, 'rev-parse', 'HEAD'));

    // Git had already finished when the daemon came back.
    org.lockManager.acquire({ targetDir: env.root, intentId: 'commit-2', taskId: 'commit-2', attemptId: 'commit-2', holderAgentId: 'user:cli' });
    org = await env.restart();
    expect(org.lockManager.inspect(env.root)).toBeNull();

    // After a power cut no Git process is left, only its index.lock. Git itself names that file when it is next used.
    org.lockManager.acquire({ targetDir: env.root, intentId: 'commit-3', taskId: 'commit-3', attemptId: 'commit-3', holderAgentId: 'user:cli' });
    put(env.root, '.git/index.lock', '');
    org = await env.restart();
    expect(org.lockManager.inspect(env.root)).toBeNull();
    put(env.root, 'README.md', 'edited a third time\n');
    await expect(org.worktreeManager.commit('core', ['README.md'], 'docs: again', 'user:cli')).rejects.toThrow(/index\.lock/);
  }, 15_000);
});

it('ends the planning of a goal with the process that was planning it', async () => {
  const env = makeGitWorkspace();
  const { store } = env.org;
  const { waveId } = store.createWave({ goal: 'interrupted' });
  store.createTask({ taskId: 'only', waveId, projectId: 'core', title: 'only', assignee: 'core/named', acceptanceCriteria: 'ok' });
  store.setSetting('planning:' + waveId, true);
  store.updateTask('only', { status: 'succeeded' });
  expect(env.org.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ status: 'running' });
  const org = await env.restart();
  // What the conversation had not handed out yet is missing. The goal does not count as reached.
  expect(org.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ status: 'partial_success', reason: 'planning_interrupted' });
});

it('keeps projects out of .git through a link and before the directory exists', () => {
  const { org, root } = makeGitWorkspace();
  symlinkSync('.git', join(root, 'link'));
  rmSync(join(root, '.git/hooks'), { recursive: true, force: true });
  for (const path of ['link/new', 'link/hooks', '.git/hooks', 'packages/../.git/x/y'])
    expect(() => projectPath(root, path), path).toThrow(/\.git/);
  expect(() => org.team.configure(org.store.getPrincipal('chief')!, 'c', JSON.stringify({ projects: { hooks: { rootDir: 'link/hooks' } } }), false)).toThrow(/\.git/);
  expect(projectPath(root, 'packages/new/deeper')).toBe(join(root, 'packages/new/deeper'));
});

describe.runIf(anyCase)('a file system that ignores upper and lower case', () => {
  it('gives one directory one lock', () => {
    const { org, root } = makeGitWorkspace();
    org.lockManager.attachGlobalCoordinator(new GlobalDirectoryLockCoordinator());
    const roots = org.store.getPrincipal('core/pm')!.fileScope.writableRoots;
    const usual = narrowScope(roots, 'packages/core'), odd = narrowScope(roots, 'Packages/Core');
    expect(statSync(odd).ino).toBe(statSync(usual).ino);
    expect(odd).toBe(usual);
    const lock = (id: string, targetDir: string) => org.lockManager.acquire({ targetDir, intentId: id, taskId: id, attemptId: id, holderAgentId: 'core/pm' });
    const held = lock('one', usual);
    for (const other of [join(root, 'Packages/Core'), join(root, 'PACKAGES'), join(root, 'packages/CORE/not/there/yet')])
      expect(() => lock('two', other), other).toThrow(/currently held/);
    org.lockManager.release(usual, held.writeGeneration);
    lock('three', join(root, 'Packages/Core'));
    expect(() => lock('four', usual)).toThrow(/currently held/);
    // Neither exists yet, and they are one directory all the same. Made under a third spelling, it is still the same.
    const early = lock('five', join(root, 'packages/new'));
    expect(() => lock('six', join(root, 'packages/NEW')), 'before').toThrow(/currently held/);
    mkdirSync(join(root, 'packages/New'));
    expect(() => lock('six', join(root, 'packages/nEW')), 'after').toThrow(/currently held/);
    expect(org.lockManager.release(join(root, 'packages/new'), early.writeGeneration)).toBe(true);
    lock('six', join(root, 'packages/NEW'));
  });

  it('keeps members and projects out of .git however it is spelled', () => {
    const { org, root } = makeGitWorkspace();
    const pm = org.store.getPrincipal('core/pm')!;
    mkdirSync(join(root, '.git/hooks'), { recursive: true });
    for (const path of ['.git/hooks', '.GIT/hooks', '.Git', 'packages/../.gIt/hooks'])
      expect(() => narrowScope(pm.fileScope.writableRoots, path), path).toThrow(/授权目录内/);
    const { waveId } = org.store.createWave({ goal: 'g' });
    org.store.updateWave(waveId, { status: 'running' });
    expect(() => startAssignment(org, pm, 'd', { action: 'delegate', agent: 'core/named', text: 'tidy', scopeDir: '.GIT/hooks', waveId })).toThrow(/授权目录内/);
    expect(projectPath(root, 'Packages/CORE')).toBe(join(root, 'packages/core'));
    expect(() => org.team.configure(org.store.getPrincipal('chief')!, 'c', JSON.stringify({ projects: { hooks: { rootDir: '.GIT/hooks' } } }), false)).toThrow(/\.git/);
    // A repository without hooks yet: the directory would be made there, and Git would run what a member put in it.
    rmSync(join(root, '.git/hooks'), { recursive: true });
    for (const path of ['.GIT/hooks', '.Git/new/deeper'])
      expect(() => projectPath(root, path), path).toThrow(/\.git/);
    expect(() => org.team.configure(org.store.getPrincipal('chief')!, 'c', JSON.stringify({ projects: { hooks: { rootDir: '.GIT/hooks' } } }), false)).toThrow(/\.git/);
  });
});

describe('the configuration file', () => {
  const yaml = `# workspace notes
engines: # house defaults
  codex: { model: gpt-6.2-sol, effort: max }
projects:
  # Core is owned by the platform group. Ask before changing models.
  core:
    rootDir: .
    focusPaths: [packages/core] # keep in sync with CODEOWNERS
    pm: &lead { adapter: codex-app-server, model: lead, effort: high } # do NOT lower effort
    workers:
      named: { adapter: codex-app-server, model: specialist, effort: max } # billing: team A
      other: { adapter: codex-app-server } # on loan
  # The CLI team is temporary, delete after Q3.
  cli:
    rootDir: .
    focusPaths: [packages/cli]
    pm: *lead
    workers:
      a: { adapter: codex-app-server }
`;
  const cli = ['# The CLI team is temporary', 'cli:', 'rootDir: .', 'packages/cli', 'pm: *lead', 'workers:', 'a: {'];
  // The library lays the whole file out anew. Beyond that, only the named lines may go.
  const laidOut = YAML.parseDocument(yaml).toString({ lineWidth: 0 });

  it.each<[string, string[], (env: Env) => unknown]>([
    ['adding a member', [], ({ org }) => org.topologyManager.createWorker(org.store.getPrincipal('cli/pm')!, 'x', { agentId: 'cli/b', projectId: 'cli' })],
    ['retiring a member', ['other:'], ({ org }) => org.topologyManager.setWorkerActive(org.store.getPrincipal('core/pm')!, 'x', { agentId: 'core/other', projectId: 'core', active: false, retire: true })],
    ['adding a project', [], ({ org, root }) => { mkdirSync(join(root, 'docs')); return org.topologyManager.createProject(org.store.getPrincipal('chief')!, 'x', { projectId: 'docs', name: 'docs', rootDir: join(root, 'docs') }); }],
    ['archiving a project', cli, ({ org }) => org.topologyManager.setProjectStatus(org.store.getPrincipal('chief')!, 'x', { projectId: 'cli', status: 'archived' })],
    ['a reorganisation', cli, ({ org }) => org.evolution.commit((org.evolution.preview({ kind: 'archive', sources: ['cli'], targets: [] }) as { reorgId: string }).reorgId)],
  ])('keeps its comments and shared settings through %s', async (_, gone, act) => {
    const env = makeGitWorkspace({ yaml });
    await act(env);
    const after = readFileSync(env.configFile, 'utf8');
    const lost = [...laidOut.split('\n')];
    for (const line of after.split('\n')) if (lost.includes(line)) lost.splice(lost.indexOf(line), 1);
    expect(lost).toHaveLength(gone.length);
    gone.forEach((text, i) => expect(lost[i]).toContain(text));
    // The daemon reads the same team from it again.
    const projects = (await env.restart()).config.projects;
    expect(Object.keys(YAML.parse(after).projects).sort()).toEqual(Object.keys(projects).sort());
  });

  it('takes the comment of the first project along when that project goes', async () => {
    const env = makeGitWorkspace({ yaml });
    env.org.topologyManager.setProjectStatus(env.org.store.getPrincipal('chief')!, 'x', { projectId: 'core', status: 'archived' });
    const after = readFileSync(env.configFile, 'utf8');
    expect(after).not.toContain('Core is owned by the platform group');
    expect(after).toMatch(/^projects:\n {2}# The CLI team is temporary, delete after Q3\.\n {2}cli:/m);
  });

  it('keeps a comment about the whole list when the first project goes', async () => {
    const env = makeGitWorkspace({ yaml: yaml.replace('projects:\n', 'projects:\n  # Projects of the platform group\n\n') });
    env.org.topologyManager.setProjectStatus(env.org.store.getPrincipal('chief')!, 'x', { projectId: 'core', status: 'archived' });
    const after = readFileSync(env.configFile, 'utf8');
    expect(after).not.toContain('Core is owned by the platform group');
    expect(after).toMatch(/^projects:\n {2}# Projects of the platform group\n\n {2}# The CLI team is temporary/m);
  });

  it('keeps the line ends that most lines of the file have', async () => {
    const env = makeGitWorkspace({ yaml: yaml.replace('\n', '\r\n') });
    env.org.topologyManager.createWorker(env.org.store.getPrincipal('cli/pm')!, 'x', { agentId: 'cli/b', projectId: 'cli' });
    const after = readFileSync(env.configFile, 'utf8');
    expect(after).toContain('b:');
    expect(after.split('\r\n').length).toBeLessThanOrEqual(2);
  });

  it('keeps the line ends of a file written on Windows', async () => {
    const env = makeGitWorkspace({ yaml: yaml.replace(/\n/g, '\r\n') });
    env.org.topologyManager.createWorker(env.org.store.getPrincipal('cli/pm')!, 'x', { agentId: 'cli/b', projectId: 'cli' });
    const after = readFileSync(env.configFile, 'utf8');
    expect(after).toContain('b:');
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(Object.keys((await env.restart()).config.projects).sort()).toEqual(['cli', 'core']);
  });

  it('holds exactly the wanted values after any change', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const value = (depth: number): unknown => depth && random(3) ? Object.fromEntries(Array.from({ length: random(4) }, () => ['k' + random(5), value(depth - 1)]))
      : [random(9), 'text ' + random(9), null, true, [random(3), { a: random(3) }]][random(5)];
    const change = (from: unknown, depth: number): unknown => {
      if (!from || typeof from !== 'object' || Array.isArray(from) || !random(6)) return value(depth);
      const next: Record<string, unknown> = {};
      for (const [key, old] of Object.entries(from)) if (random(5)) next[key] = random(3) ? old : change(old, depth - 1);
      if (!random(3)) next['k' + random(5)] = value(depth - 1);
      return next;
    };
    for (let i = 0; i < 400; i++) {
      const shared = value(2), before = { projects: { k0: value(3), k1: { shared }, k2: { again: shared }, k3: value(3) }, other: { shared } };
      const doc = YAML.parseDocument(new YAML.Document(before).toString());
      const after = change(before.projects, 3);
      updateYamlPath(doc, ['projects'], before.projects, after);
      const result = YAML.parse(doc.toString());
      if (!isDeepStrictEqual(result, { ...before, projects: after })) expect(result, JSON.stringify(before)).toEqual({ ...before, projects: after });
    }
  });
});
