// A task blocked after its check (the user committed in the repository during the check) meets the next
// merge of its goal into the same repository, which asks it to verify the combined version again.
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

it('a blocked task asked to verify the next merged version is not left paused with its reason erased', async () => {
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
  const { store } = org;
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const path = id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });

  const { waveId } = store.createWave({ goal: 'two changes' });
  const first = store.createTask({ projectId: 'core', waveId, assignee: 'core/pm', title: 'first change', acceptanceCriteria: 'checked' });
  const second = store.createTask({ projectId: 'cli', waveId, assignee: 'cli/a', title: 'second change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(first);
  org.parallel.isolate(second);
  // The second change starts once the first one is being checked (here: paused, and resumed by the user).
  org.waitGroupEngine.pauseTask('user:test', 'hold-second', second.taskId);
  const run = org.runWave(waveId, { maxTicks: 200 });
  await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000 });
  org.waitGroupEngine.unpauseTask('user:test', 'resume-second', second.taskId);
  await vi.waitFor(() => expect(store.getTask(second.taskId)!.status).toBe('pending'), { timeout: 20_000 });
  // Meanwhile the user commits in the repository, as people do while a goal runs.
  writeFileSync(join(root, 'NOTES.md'), 'user notes\n');
  git(root, 'add', 'NOTES.md');
  git(root, 'commit', '-qm', 'user: notes');
  writeFileSync(done, 'end');
  const summary = await run;
  // The next merged version supersedes what blocked it: both are verified together, and the goal succeeds.
  expect(summary.status).toBe('succeeded');
  expect(store.getTask(first.taskId)!.status).toBe('succeeded');
  expect(store.getTask(second.taskId)!.status).toBe('succeeded');
}, 90_000);
