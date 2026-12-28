import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace, UserWorkspace } from '../index.js';
import { completionLine } from '../runtime/turn-stream.js';
import { git, pinCheckout } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];

// Every turn runs until the test ends it, so that no result depends on how long something takes.
function workspace(execution = 12) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-goal-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'agora.config.yaml'), [
    'runtime: { concurrency: { interaction: 3, execution: ' + execution + ' } }',
    'projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
    ...['a', 'b', 'c', 'd'].map((name) => '      ' + name + ': { adapter: codex-app-server }'),
  ].join('\n') + '\n');
  git(root, 'init', '-b', 'dev'); git(root, 'add', '.'); git(root, 'commit', '-m', 'initial');
  const running = new Map<string, (end: 'done' | 'unknown') => void>();
  const started: string[] = [];
  const engine = new ScriptedMockAdapter({ onTurn: async (turn: Turn) => {
    const { taskId } = org.getActiveExecutionContextForAgent(turn.hostSessionId.split(':')[1]!)!;
    started.push(taskId);
    const end = await new Promise<'done' | 'unknown'>((resolve) => running.set(taskId, resolve));
    running.delete(taskId);
    const { hostSessionId, turnId } = turn;
    if (end === 'unknown') turn.emit({ type: 'turn.failed', hostSessionId, turnId, code: 'CODEX_PROCESS_EXITED', message: 'gone',
      retriable: true, executionOutcomeUnknown: true, timestamp: Date.now() });
    else turn.emit({ type: 'turn.completed', hostSessionId, turnId, finalText: 'ok\n' + completionLine(taskId), timestamp: Date.now() });
  } });
  const org = openWorkspace({ workspaceId: 'goal', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': engine } });
  onTestFinished(async () => {
    for (const end of running.values()) end('done');
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const { store } = org;
  const task = (taskId: string, waveId: string, member: string, extra = {}) => store.createTask({
    taskId, waveId, projectId: 'core', title: taskId, assignee: 'core/' + member, acceptanceCriteria: 'ok', ...extra });
  const runs = (taskId: string) => vi.waitFor(() => expect([...running.keys()]).toContain(taskId), { timeout: 1500, interval: 5 });
  const end = async (taskId: string, how: 'done' | 'unknown' = 'done') => { await runs(taskId); running.get(taskId)!(how); };
  const status = (taskId: string) => store.getTask(taskId)!.status;
  const uncertain = () => vi.waitFor(() => expect(store.listExecutionIntents({ status: 'needs_reconciliation' })).toHaveLength(1));
  const settle = async (action: 'retry-clean' | 'accept' | 'abort') => {
    const { intentId } = store.listExecutionIntents({ status: 'needs_reconciliation' })[0]!;
    await org.reconciliationManager.reconcileAsync('user:cli', 'stop', { intentId, action: 'request-stop' });
    return org.reconciliationManager.reconcileAsync('user:cli', 'verdict', { intentId, action });
  };
  // Any change of a model makes the driver look at all tasks. Afterwards it has decided about each of them.
  const look = async () => {
    store.appendEvent('model.changed', { agentId: 'core/pm', reason: 'look again' });
    await new Promise((resolve) => setTimeout(resolve, 150));
  };
  return { root, org, store, user: new UserWorkspace(org), task, runs, end, status, running, started, uncertain, settle, look };
}

describe('a queued task behind a long sibling', () => {
  it.each(['slot', 'directory', 'member', 'model'] as const)('starts once its %s is free', async (kind) => {
    const { org, store, task, runs, end, running } = workspace(kind === 'slot' ? 2 : 12);
    const own = { repoWrite: kind === 'directory' };
    store.createWave({ waveId: 'mine', goal: 'mine' });
    store.createWave({ waveId: 'other', goal: 'other' });
    task('long', 'mine', 'a', { repoWrite: false });
    task('queued', 'mine', 'c', own);
    if (kind === 'model') org.models.block('core/c', 'mine', 'quota');
    else {
      task('holder', 'other', kind === 'member' ? 'c' : 'b', own);
      void org.runWave('other');
      await runs('holder');
    }
    const mine = org.runWave('mine');
    await runs('long');
    expect([...running.keys()]).not.toContain('queued');
    // Each of them sends a signal. Without one the slow look comes after two seconds.
    const freed = Date.now();
    if (kind === 'model') org.models.select('core/c', { adapter: 'codex-app-server', model: 'next' });
    else await end('holder');
    await runs('queued');
    expect(Date.now() - freed).toBeLessThan(1000);
    expect([...running.keys()].sort()).toEqual(['long', 'queued']);
    await end('queued');
    await end('long');
    expect(await mine).toMatchObject({ status: 'succeeded' });
  });
});

describe('a goal with a task whose outcome is unknown', () => {
  it('finishes the independent tasks and then asks for the check', async () => {
    const { user, store, task, end, status, started, uncertain } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    for (const id of ['first', 'second']) task(id, 'w', 'b', { repoWrite: false });
    const run = user.run('w');
    await end('lost', 'unknown');
    await uncertain();
    await end('first');
    await end('second');
    expect(await run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation', exitCode: 2 });
    expect(started).toEqual(['lost', 'first', 'second']);
    expect(status('lost')).toBe('needs_reconciliation');
  });

  it('starts the task again as soon as it is cleared, while a sibling still runs', async () => {
    const { user, store, task, end, runs, uncertain, settle } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    task('long', 'w', 'b', { repoWrite: false });
    const run = user.run('w');
    await end('lost', 'unknown');
    await uncertain();
    await settle('retry-clean');
    // The user asks to continue and joins the run that is already going.
    const again = user.run('w');
    await runs('lost');
    await runs('long');
    await end('lost');
    await end('long');
    expect(await run).toMatchObject({ status: 'succeeded' });
    expect(await again).toMatchObject({ status: 'succeeded' });
  });

  it.each([['accept', 'directory'], ['abort', 'directory'], ['accept', 'member'], ['abort', 'member']] as const)(
    'starts the next task at once after %s, when both need the same %s', async (action, shared) => {
    const { user, store, task, end, runs, running, uncertain, settle, look } = workspace();
    const own = { repoWrite: shared === 'directory' };
    store.createWave({ waveId: 'w', goal: 'g' });
    task('long', 'w', 'd', { repoWrite: false });
    task('lost', 'w', 'a', own);
    const run = user.run('w') as Promise<{ status: string }>;
    await runs('long');
    await end('lost', 'unknown');
    await uncertain();
    task('next', 'w', shared === 'member' ? 'a' : 'b', own);
    await look();
    expect([...running.keys()]).toEqual(['long']);
    await settle(action);
    await runs('next');
    await end('next');
    await end('long');
    expect((await run).status).toBe(action === 'abort' ? 'failed' : 'awaiting_human');
  });

  it('starts a writer at once when another goal\'s merge of unknown outcome is settled', async () => {
    const { root, org, user, store, task, end, runs, running } = workspace();
    store.createWave({ waveId: 'other', goal: 'other' });
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/readme.md'), 'docs\n');
    git(root, 'add', '.'); git(root, 'commit', '-m', 'docs');
    const pm = store.getPrincipal('core/pm')!;
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task('copy', 'other', 'pm').taskId, agentId: 'core/pm' });
    writeFileSync(join(worktree.worktreePath, 'docs/clash.txt'), 'copy\n');
    git(worktree.worktreePath, 'add', '.'); git(worktree.worktreePath, 'commit', '-m', 'clash');
    pinCheckout(org, worktree);
    // Git cannot write the file, and leaves no state behind that tells whether the merge happened.
    const sealed = join(root, 'docs');
    chmodSync(sealed, 0o555);
    onTestFinished(() => chmodSync(sealed, 0o755));
    await expect(org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })).rejects.toThrow();
    const [unknown] = org.worktreeManager.listWorktreeOperations({ worktreeId: worktree.worktreeId }).filter((op) => op.phase === 'unknown');
    store.createWave({ waveId: 'w', goal: 'g' });
    task('long', 'w', 'd', { repoWrite: false });
    task('next', 'w', 'a');
    const run = user.run('w') as Promise<{ status: string }>;
    await runs('long');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([...running.keys()]).toEqual(['long']);
    chmodSync(sealed, 0o755);
    const settled = Date.now();
    org.worktreeManager.reconcileWorktreeOperation(pm, 'settle', { intentId: unknown!.intentId, action: 'confirm_aborted', expectedWriteGeneration: unknown!.writeGeneration });
    await runs('next');
    expect(Date.now() - settled).toBeLessThan(1000);
    await end('next');
    await end('long');
    expect((await run).status).toBe('succeeded');
  });

  it('stops for good when the user cancels it', async () => {
    const { org, user, store, task, end, started, uncertain, settle, look } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    task('next', 'w', 'a', { repoWrite: false });
    task('other', 'w', 'b', { repoWrite: false });
    const run = user.run('w') as Promise<{ status: string }>;
    await end('lost', 'unknown');
    await uncertain();
    org.cancelWave('user:cli', 'cancel', 'w');
    await end('other');
    expect(await run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
    // Not even a check brings it back.
    task('later', 'w', 'c', { repoWrite: false });
    await settle('abort');
    await look();
    expect(started).not.toContain('next');
    expect(started).not.toContain('later');
  });

  it.each(['accept', 'abort'] as const)('merges an approved copy after %s, although a sibling still runs', async (action) => {
    const { root, org, user, store, task, end, runs, status, uncertain, settle } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    org.parallel.isolate(task('copy', 'w', 'b'));
    task('lost', 'w', 'a');
    task('long', 'w', 'd', { repoWrite: false });
    void user.run('w').catch(() => undefined);
    await runs('long');
    await runs('copy');
    await end('lost', 'unknown');
    await uncertain();
    const { worktreePath, worktreeId } = store.listWorktreeRecords({ taskId: 'copy' })[0]!;
    writeFileSync(join(worktreePath, 'new.txt'), 'new\n');
    git(worktreePath, 'add', '.'); git(worktreePath, 'commit', '-m', 'new');
    await end('copy');
    await vi.waitFor(() => expect(status('copy')).toBe('pending'));
    await settle(action);
    await vi.waitFor(() => expect(store.getWorktreeRecord(worktreeId)?.status).toBe('merged'), 1500);
    expect(git(root, 'show', 'HEAD:new.txt')).toBe('new');
  });

  it('prepares a copy only after the checkout is cleared', async () => {
    const { org, user, store, task, end, runs, status, uncertain, settle, started, look } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a');
    task('long', 'w', 'd', { repoWrite: false });
    void user.run('w').catch(() => undefined);
    await runs('long');
    const copy = task('copy', 'w', 'b');
    org.parallel.isolate(copy, 'lost');
    await end('lost', 'unknown');
    await uncertain();
    await look();
    expect(started).not.toContain('copy');
    expect(status('copy')).toBe('ready');
    expect(org.parallel.state('copy')?.issue).toBeUndefined();
    await settle('accept');
    await runs('copy');
  });

  it('keeps an approved copy queued until the checkout is cleared, then merges it', async () => {
    const { root, org, user, store, task, end, runs, status, uncertain, settle } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    const copy = task('copy', 'w', 'b');
    org.parallel.isolate(copy);
    task('lost', 'w', 'a');
    const run = user.run('w');
    await runs('copy');
    await end('lost', 'unknown');
    await uncertain();
    const { worktreePath, worktreeId } = store.listWorktreeRecords({ taskId: 'copy' })[0]!;
    writeFileSync(join(worktreePath, 'new.txt'), 'new\n');
    git(worktreePath, 'add', '.'); git(worktreePath, 'commit', '-m', 'new');
    await end('copy');
    expect(await run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
    expect(status('copy')).toBe('pending');
    expect(org.parallel.state('copy')?.issue).toBeUndefined();
    expect(git(root, 'log', '--format=%s', '-1')).toBe('initial');

    await settle('accept');
    // The merged version waits for its verification when the test ends.
    void user.run('w').catch(() => undefined);
    await vi.waitFor(() => expect(store.getWorktreeRecord(worktreeId)?.status).toBe('merged'), 3000);
    expect(git(root, 'show', 'HEAD:new.txt')).toBe('new');
  });
});
