// Two goals deliver copies into the same repository, which has a registered check of each merged version.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', [
    'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
    '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
  ].join('\n'));
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('.gitignore', 'node_modules/\ndist/\n');
  const started = join(dir, 'check-started'), done = join(dir, 'check-done');
  file('tests/check.mjs', [
    "import {existsSync, appendFileSync} from 'node:fs';",
    "import {setTimeout as delay} from 'node:timers/promises';",
    'appendFileSync(' + JSON.stringify(started) + ', "x");',
    'while (!existsSync(' + JSON.stringify(done) + ')) await delay(25);',
  ].join('\n'));
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(async () => { writeFileSync(done, 'end'); await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  org.store.setSetting('local.checks', allowedChecks(root));
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  return { root, dir, org, turns, opened, started, done };
}

it('does not merge into the repository while a check of another goal runs there', async () => {
  const a = fixture();
  const { org } = a, { store } = org;
  const goals = (['core/pm', 'cli/a'] as const).map((id) => {
    const { waveId } = store.createWave({ goal: 'change by ' + id });
    const task = store.createTask({ projectId: id.split('/')[0]!, waveId, assignee: id, title: 'change ' + id, acceptanceCriteria: 'checked' });
    org.parallel.isolate(task);
    return { id, waveId, taskId: task.taskId };
  });
  a.turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = a.opened(id);
    const path = id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const merges = () => git(a.root, 'log', '--merges', '--format=%h').split('\n').filter(Boolean).length;
  const runs = goals.map((g) => org.runWave(g.waveId, { maxTicks: 60 }));
  try {
    // The first merged version is being checked.
    await vi.waitFor(() => expect(existsSync(a.started)).toBe(true), { timeout: 15000 });
    // The other goal's copy waits while the check runs.
    expect(merges()).toBe(1);
    await new Promise((r) => setTimeout(r, 3000));
    expect(merges()).toBe(1);
  } finally {
    writeFileSync(a.done, 'end');
  }
  const summaries = await Promise.all(runs);
  // Then it merges, and each goal's check passes on its own version.
  expect(merges()).toBe(2);
  expect(summaries.map((s) => s.status)).toEqual(['succeeded', 'succeeded']);
  expect(goals.map((g) => store.getTask(g.taskId)!.status)).toEqual(['succeeded', 'succeeded']);
}, 60_000);
