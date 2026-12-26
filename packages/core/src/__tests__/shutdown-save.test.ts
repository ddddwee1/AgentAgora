// The Daemon stops just as a turn in a private copy ends: the save at the end of the turn still runs.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:',
  '  concurrency:',
  '    execution: 1',
  'projects:',
  '  core:',
  '    rootDir: .',
  '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
  '    workers:',
  '      named: { adapter: codex-app-server, model: specialist, effort: max }',
  '  cli:',
  '    rootDir: .',
  '    focusPaths: [packages/cli]',
  '    workers:',
  '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('a turn that has just ended when the Daemon stops still saves its private copy, and leaves nothing to reconcile', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const gb = store.createWave({ goal: 'change in a copy' });
  const b = store.createTask({ waveId: gb.waveId, projectId: 'cli', assignee: 'cli/a', title: 'change', acceptanceCriteria: 'ok' });
  org.parallel.isolate(b);
  // The store closes once; the fixture closes the workspace again on restart.
  const close = org.store.close.bind(org.store);
  let closed = false;
  org.store.close = () => { if (!closed) { closed = true; close(); } };
  let stopping: Promise<void> | undefined;
  env.setTurnHandler(async (turn) => {
    // cli/a works in its private copy and ends its turn. The Daemon stops at that moment, before the turn is settled.
    const cwd = store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
    writeFileSync(join(cwd, 'cli-work.txt'), 'work of cli/a\n');
    const marker = turn.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1) ?? '';
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done\n' + marker, timestamp: Date.now() });
    stopping = org.shutdown();
  });
  void org.runWave(gb.waveId).catch(() => undefined);
  await vi.waitFor(() => expect(stopping).toBeDefined(), { timeout: 10_000 });
  await stopping;
  await sleep(300);
  const again = await env.restart();
  // The save at the end of the turn committed the member's work in its copy before the store closed.
  const copy = again.store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
  expect(git(copy, 'log', '-1', '--format=%s')).toContain('agora: save isolated task');
  expect(git(copy, 'status', '--porcelain')).toBe('');
  expect(again.store.getTask(b.taskId)!.status).not.toBe('paused');
  expect(again.store.getTask(b.taskId)!.status).not.toBe('needs_reconciliation');
}, 30_000);
