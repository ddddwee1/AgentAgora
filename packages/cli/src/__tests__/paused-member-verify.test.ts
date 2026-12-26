// Without a registered check, a member verifies the combined version in a turn. A task that the user paused during its
// merge takes no turn, and leaves the verification to a task that nobody paused.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', [
    'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
    '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
  ].join('\n'));
  file('.gitignore', 'node_modules/\ndist/\n');
  file('README.md', 'demo\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const hook = join(root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  // No registered verify or test check: a member verifies each merged version.
  org.store.setSetting('local.checks', {});
  const auth = new AgentTokenAuthority('rev17-member-verify');
  const handoff = (id: string, args: Record<string, unknown>) =>
    new RoleScopedMcpRouter(org, auth).callTool(auth.issue(org.store.getPrincipal(id)!), 'agora_handoff', args);
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  const verifications: string[] = [];
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    if (c.prompt.includes('[VERIFY_MERGE]')) {
      verifications.push(id);
      handoff(id, { action: 'submit_artifact', versionRef: git(cwd, 'rev-parse', 'HEAD'), kind: 'git_commit', checksPassed: true, evidence: 'checked' });
    } else {
      const path = id.replace('/', '-') + '.txt';
      writeFileSync(join(cwd, path), 'changed');
      await org.commitCurrentTask(principal, [path], 'save ' + path);
    }
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  return { org, verifications };
}

async function scenario(pauseA: boolean) {
  const { org, verifications } = fixture();
  const { store } = org;
  const wave = store.createWave({ goal: 'two changes' });
  const a = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  const b = store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(a);
  org.parallel.isolate(b);
  // B starts after A has merged (here: held by the user, resumed later).
  org.waitGroupEngine.pauseTask('user:test', 'hold-b', b.taskId);
  const first = org.runWave(wave.waveId, { maxTicks: 100 });
  if (pauseA) {
    // The user pauses A while Git merges its copy.
    await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
      { timeout: 20_000, interval: 10 });
    org.waitGroupEngine.pauseTask('user:test', 'pause-a', a.taskId);
  }
  await first;
  org.waitGroupEngine.unpauseTask('user:test', 'resume-b', b.taskId);
  const summary = await org.runWave(wave.waveId, { maxTicks: 100 });
  const tree = org.parallel.state(b.taskId);
  const report = {
    pauseA, summary: summary.status, a: store.getTask(a.taskId)!.status, b: store.getTask(b.taskId)!.status,
    bVerify: tree?.verify?.slice(0, 8) ?? null, bPrepared: tree?.prepared?.slice(0, 8) ?? null,
    aVerify: org.parallel.state(a.taskId)?.verify?.slice(0, 8) ?? null, verifications,
  };
  return report;
}

it('control: nothing paused, a member verifies the combined version and the goal succeeds', async () => {
  const report = await scenario(false);
  expect(report.summary).toBe('succeeded');
}, 90_000);

it('a task the user paused during its merge does not keep another task from verifying the combined version', async () => {
  const report = await scenario(true);
  // B verifies the combined version. A's merge is part of it: A is done as well, without a turn of its own.
  expect(report.verifications).toEqual(['cli/a']);
  expect(report).toMatchObject({ summary: 'succeeded', a: 'succeeded', b: 'succeeded' });
}, 90_000);
