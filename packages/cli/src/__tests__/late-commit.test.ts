// A member's commit whose hook runs longer than the engine waits for the tool call.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

it('keeps the delivery of a private copy whose commit finishes after the turn has ended', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  mkdirSync(join(root, 'packages/core'), { recursive: true });
  writeFileSync(join(root, 'agora.config.yaml'), ['projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]'].join('\n'));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  // The project's pre-commit hook runs its tests: here 3 seconds, in a real project often minutes (the new limit is 10).
  const hook = join(root, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 3\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const { store } = org;
  const { waveId } = store.createWave({ goal: 'one change in a copy' });
  const task = store.createTask({ projectId: 'core', waveId, assignee: 'core/pm', title: 'change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(task);
  let commit: Promise<unknown> | undefined;
  turns.mockImplementation(async (c) => {
    if (commit) return c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
    const { cwd, principal } = opens.mock.calls.map((call) => call[0]).reverse().find((o) => o.principal.agentId === 'core/pm')!;
    writeFileSync(join(cwd, 'change.txt'), 'changed');
    // The engine stops waiting for the agora_commit tool call (as an MCP tool timeout does) and the member ends its turn;
    // the Daemon keeps running the commit.
    commit = org.commitCurrentTask(principal, ['change.txt'], 'save change.txt').then((r) => r, (e) => e);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const summary = await org.runWave(waveId, { maxTicks: 20 });
  // The member's commit landed. The save at the end of the turn found nothing left and did not pause the task.
  expect(await commit).toMatchObject({ files: ['change.txt'] });
  const wt = store.listWorktreeRecords({ taskId: task.taskId })[0]!;
  expect(git(wt.worktreePath, 'status', '--porcelain')).toBe('');
  expect(store.getTask(task.taskId)!.status).not.toBe('paused');
  expect(org.parallel.state(task.taskId)?.issue).toBeUndefined();
  expect(summary.status).not.toBe('paused');
}, 30_000);
