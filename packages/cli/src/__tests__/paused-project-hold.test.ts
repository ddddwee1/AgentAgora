// A goal keeps the repository for a delivery that cannot merge (its project is paused) while the goal
// runs on with other work. Another goal's copy waits all that time.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('does not keep the repository from another goal for a delivery whose project is paused', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', [
    'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
    '    workers:', '      b: { adapter: codex-app-server }', '      c: { adapter: codex-app-server }',
    '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
  ].join('\n'));
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('.gitignore', 'node_modules/\ndist/\n');
  file('tests/check.mjs', 'process.exit(0);\n');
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
  let longTurnMayEnd = false;
  onTestFinished(async () => { longTurnMayEnd = true; await sleep(300); await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  org.store.setSetting('local.checks', allowedChecks(root));
  const { store } = org;
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    if (id === 'core/b') {
      // Goal A's long analysis (no repository writes), as a review or a research task may be.
      while (!longTurnMayEnd) await sleep(50);
    } else {
      const { cwd, principal } = opened(id);
      const path = id.replace('/', '-') + '.txt';
      writeFileSync(join(cwd, path), 'changed');
      await org.commitCurrentTask(principal, [path], 'save ' + path);
      // The user pauses the cli project as this member finishes.
      if (id === 'cli/a') store.updateProjectStatus('cli', 'paused');
    }
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const merges = () => git(root, 'log', '--merges', '--format=%s').split('\n').filter(Boolean).length;

  // Goal A: a change in core, a change in cli, and a long analysis.
  const ga = store.createWave({ goal: 'goal A' });
  const a1 = store.createTask({ projectId: 'core', waveId: ga.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  const a2 = store.createTask({ projectId: 'cli', waveId: ga.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  store.createTask({ projectId: 'core', waveId: ga.waveId, assignee: 'core/b', title: 'long analysis', acceptanceCriteria: 'report', repoWrite: false });
  org.parallel.isolate(a1);
  org.parallel.isolate(a2);
  const runA = org.runWave(ga.waveId);
  await vi.waitFor(() => expect(store.getTask(a1.taskId)!.status).toBe('succeeded'), { timeout: 20_000 });
  expect(store.getTask(a2.taskId)!.status).toBe('pending');
  expect(merges()).toBe(1);

  // Goal B: one change in core, in the same repository. Nothing of goal A is checked or can merge there now.
  const gb = store.createWave({ goal: 'goal B' });
  const b1 = store.createTask({ projectId: 'core', waveId: gb.waveId, assignee: 'core/c', title: 'another core change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(b1);
  const runB = org.runWave(gb.waveId);
  await vi.waitFor(() => expect(['pending', 'ready', 'succeeded']).toContain(store.getTask(b1.taskId)!.status), { timeout: 20_000 });
  await vi.waitFor(() => expect(org.parallel.state(b1.taskId)?.approved ?? org.parallel.state(b1.taskId)?.verify).toBeTruthy(), { timeout: 20_000 });
  await sleep(4000);
  const mergedMeanwhile = merges();
  longTurnMayEnd = true;
  await Promise.race([Promise.all([runA, runB]), sleep(15_000)]);
  expect(mergedMeanwhile).toBe(2);
}, 90_000);
