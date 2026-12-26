// Two tasks of one goal wait for the host check of their combined version. The user pauses the task that leads the
// check while it runs, and the check fails. The repair goes to the task that nobody paused.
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

it('gives the repair of a failed check to the task nobody paused, also when the leader is paused while the check runs', async () => {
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
  // The check takes 3 seconds, and fails until a repair adds repaired.txt.
  file('tests/check.mjs', "import {existsSync} from 'node:fs';\nsetTimeout(() => process.exit(existsSync('repaired.txt') ? 0 : 1), 3000);\n");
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
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  org.store.setSetting('local.checks', allowedChecks(root));
  const { store } = org;
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  const repairs: string[] = [];
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const own = id.replace('/', '-') + '.txt';
    const path = existsSync(join(cwd, own)) ? 'repaired.txt' : own;
    if (path === 'repaired.txt') repairs.push(id);
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const wave = store.createWave({ goal: 'two changes' });
  const a = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  const b = store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(a);
  org.parallel.isolate(b);
  const run = org.runWave(wave.waveId, { maxTicks: 200 });
  // Both copies merge; the check of the combined version starts with a leader nobody paused.
  let leader: string | undefined;
  await vi.waitFor(() => {
    leader = [a.taskId, b.taskId].find((id) => org.parallel.checking(id));
    expect(leader).toBeDefined();
  }, { timeout: 30_000, interval: 10 });
  const verifyA = org.parallel.state(a.taskId)?.verify, verifyB = org.parallel.state(b.taskId)?.verify;
  // The user pauses the leader while its check runs.
  expect(org.waitGroupEngine.pauseTask('user:test', 'pause-leader', leader!)).toMatchObject({ paused: true });
  const other = leader === a.taskId ? b.taskId : a.taskId;
  const summary = await run;
  const report = {
    sameVersion: !!verifyA && verifyA === verifyB, leader: leader === a.taskId ? 'a' : 'b', summary: summary.status,
    leaderStatus: store.getTask(leader!)!.status, otherStatus: store.getTask(other)!.status,
    feedbackOnLeader: !!store.getSetting('revisionFeedback:' + leader), feedbackOnOther: !!store.getSetting('revisionFeedback:' + other),
    otherTree: { prepared: org.parallel.state(other)?.prepared?.slice(0, 8), verify: org.parallel.state(other)?.verify?.slice(0, 8) },
    repairs, otherPhase: org.taskPhase(store.getTask(other)!), wave: store.getWave(wave.waveId)!.status,
  };
  expect(report.sameVersion).toBe(true);
  // README: 修复优先交给未被暂停的任务. The task nobody paused repairs the combined version, and is not left waiting for a
  // repair that waits for the user.
  expect(report.repairs).toEqual([store.getTask(other)!.assignee]);
}, 90_000);
