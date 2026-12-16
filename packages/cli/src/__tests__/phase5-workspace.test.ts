import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { startOrgTreeTui, inputViewport } from '../tui/index.js';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdapterCapabilityError, evaluateIsolationCapabilities } from '@agora/adapters';
import { commandReceipt } from '../tui/results.js';
import { conversationPage } from '../tui/history.js';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { type AgoraOrchestrator, ManualClock, openWorkspace } from '@agora/core';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { runCli } from '../commands.js';

async function setup(blank = false) {
  const root = mkdtempSync(join(tmpdir(), 'ag5-'));
  const repo = join(root, 'app');
  mkdirSync(repo);
  const configFile = join(root, 'agora.config.yaml');
  if (!blank) writeFileSync(configFile, `
chief: { adapter: codex-app-server, model: boss }
defaults:
  pm: { adapter: agy-acp, model: globalPM }
  worker: { default: { adapter: agy-acp, model: globalWorker } }
projects:
  p:
    rootDir: app
    pm:
      adapter: codex-app-server
      model: lead
      effort: high
      fallbacks:
        - { adapter: agy-acp, model: backup1 }
        - { adapter: codex-app-server, model: backup2 }
    worker: { adapter: agy-acp, model: projectWorker }
    workers:
      named: { adapter: codex-app-server, model: specialist }
`);
  const workspaceId = 'test';
  const socketPath = join(root, 's');
  const clock = new ManualClock();
  const turns = vi.fn<ScriptedTurnHandler>();
  const mock = new ScriptedMockAdapter({ onTurn: turns });
  const open = vi.spyOn(mock, 'openSession');
  let org: AgoraOrchestrator;
  let daemon: AgoraDaemonServer;
  const auth = new AgentTokenAuthority('workspace-integration');
  function handoff(agent: string, args: Record<string, unknown>) {
    const router = new RoleScopedMcpRouter(org, auth);
    return router.callTool(auth.issue(org.store.getPrincipal(agent)!), 'agora_handoff', args);
  }
  const complete: ScriptedTurnHandler = async ctx => {
    const agent = ctx.hostSessionId.split(':')[1]!;
    if (ctx.prompt.startsWith('[LAUNCH]')) {
      handoff(agent, { action: 'delegate', waveId: /waveId=(\S+)/.exec(ctx.prompt)![1], projectId: 'p',
        title: 'change', assignee: 'p/pm', acceptanceCriteria: 'done' });
    } else if (ctx.prompt.startsWith('[TASK')) {
      handoff(agent, { action: 'submit_artifact', kind: 'report', versionRef: 'ok', checksPassed: true,
        ...(ctx.prompt.includes('[FORMAL_REVIEW]') ? { verdict: 'accepted', evidence: 'Verified the supplied version' } : {}) });
    } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
      handoff(agent, { action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)![1], verdict: 'accepted' });
    }
  };
  turns.mockImplementation(complete);
  async function start(upgradeId?: string) {
    org = openWorkspace({ workspaceId, dbPath: join(root, 'state.sqlite'), rootDir: root, configFile: blank ? undefined : configFile,
      providers: { 'codex-app-server': mock, 'agy-acp': mock }, clock });
    daemon = new AgoraDaemonServer({ socketPath, enableRoleMcp: false, upgradeId, onStop: () => {} });
    daemon.registerWorkspace(org);
    await daemon.start();
  }
  async function stop() {
    await daemon?.stop();
    await org?.shutdown();
  }
  async function cli(...args: string[]) {
    let out = '', err = '';
    const code = await runCli([...args, '--socket', socketPath, '--workspace', workspaceId], {
      stdout: s => { out += s; }, stderr: s => { err += s; },
    });
    return { code, out, err, data: out ? JSON.parse(out) : undefined };
  }
  onTestFinished(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  await start();
  const propose = (text: string) => turns.mockImplementationOnce(async ctx => {
    ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
      finalText: text, timestamp: clock.now() });
  });
  const collaborate = (agent: string, args: Record<string,unknown>) => new RoleScopedMcpRouter(org, auth)
    .callTool(auth.issue(org.store.getPrincipal(agent)!), 'agora_collaborate', args) as {
      taskIds: string[]; waiting?: boolean; results?: {evidence:string}[]; revision?:number; content?:Record<string,string>;
    };
  return { cli, collaborate, repo, socketPath, configFile, propose, get org() { return org; }, open, turns, handoff,
    async rpc(method: string, params: Record<string, unknown>) {
      const client = new AgoraDaemonClient(socketPath);
      try { return await client.request(method, params); } finally { client.close(); }
    },
    async restart(upgradeId?: string) { await stop(); if (!blank) writeFileSync(configFile, 'invalid: ['); await start(upgradeId); } };
}

const teamPlan = JSON.stringify({
  projects: { web: {
    rootDir: 'app', pm: { adapter: 'codex-app-server', model: 'lead' },
    workers: { gpt: { adapter: 'codex-app-server' }, gemini: { adapter: 'agy-acp' } },
    collaboration: { mode: 'cross-review', author: 'gpt', reviewer: 'gemini', rotateRoles: true },
  } },
});

it('previews Chief setup in a read-only session then writes YAML and applies the team without creating a wave', async () => {
  const a = await setup(true);
  a.propose(teamPlan);
  const preview = await a.cli('setup', 'inspect app', '--dry-run', '--json');
  expect(preview.data).toMatchObject({ preview: true, replacedDefault: true, projects: ['web'] });
  expect(a.turns.mock.calls[0]![0].prompt).toContain('"app"');
  expect(a.open.mock.calls[0]![0]).toMatchObject({ permissionMode: 'plan', mcpServers: [] });
  expect(existsSync(a.configFile)).toBe(false);
  expect(a.org.store.getProject('main')).toBeTruthy();
  const applied = await a.cli('setup', '--apply', '--json');
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(applied.data.yaml).toEqual(preview.data.yaml);
  expect(readFileSync(a.configFile, 'utf8')).toBe(applied.data.yaml);
  expect(a.org.store.listProjects().map(p => p.projectId)).toEqual(['web']);
  expect(a.org.models.list().map(p => p.agentId)).toEqual(['chief', 'web/gemini', 'web/gpt', 'web/pm']);
  expect(a.org.store.listWaves()).toHaveLength(0);
  expect(a.org.store.getPrincipal('web/pm')?.fileScope.projectRoots).toEqual([realpathSync(a.repo)]);
});

it('does not overwrite a file changed after the preview or reset an existing workspace', async () => {
  const a = await setup(true);
  expect((await a.cli('run', 'first goal', '--project', 'main')).code).toBe(0);
  a.propose(teamPlan);
  const result = await a.cli('setup', '--dry-run', '--json');
  expect(result.data.replacedDefault).toBe(false);
  writeFileSync(a.configFile, '# hand-edited\nversion: 1\n');
  expect((await a.cli('setup', '--apply', '--json')).code).toBe(1);
  expect(readFileSync(a.configFile, 'utf8')).toContain('hand-edited');
  expect(a.org.store.getProject('web')).toBeNull();
  expect(a.org.store.getProject('main')).toBeTruthy();
  a.propose(teamPlan);
  expect((await a.cli('setup', '--json')).code).toBe(0);
  expect(a.org.store.listTasks({ projectId: 'main' })).toHaveLength(1);
  expect(a.org.store.getPrincipal('main/pm')?.active).toBe(true);
});

it('accepts Chief team configuration only from user conversation, not PMs or background work', async () => {
  const a = await setup(true);
  const auth = new AgentTokenAuthority('test-team-configuration');
  const router = new RoleScopedMcpRouter(a.org, auth);
  const invoke = (agent: string) => router.callTool(auth.issue(a.org.store.getPrincipal(agent)!), 'agora_configure',
    { action: 'apply', yaml: teamPlan });
  expect(() => invoke('chief')).toThrow();
  a.turns.mockImplementationOnce(async () => {
    expect(() => invoke('main/pm')).toThrow();
    expect(invoke('chief')).toMatchObject({ preview: false, projects: ['web'] });
  });
  expect((await a.cli('chat', 'configure')).code).toBe(0);
  expect(a.org.store.getPrincipal('web/gemini')?.active).toBe(true);
  expect(a.org.store.listWaves()).toHaveLength(0);
});

it('rotates cross-review once per submission, survives restarts and includes the delivery in the review prompt', async () => {
  const a = await setup(true);
  a.propose(teamPlan);
  expect((await a.cli('setup', 'cross-review', '--json')).code).toBe(0);
  const start = ['run', 'first', '--project', 'web', '--command-id', 'one'];
  const r = await a.cli(...start);
  expect(r.code, r.err).toBe(0);
  expect(r.data.deliveries.map((t: { assignee: string }) => t.assignee)).toEqual(['web/gpt','web/gemini']);
  expect(a.turns.mock.calls.find(([c]) => c.hostSessionId === 'test:web/gemini')?.[0].prompt).toContain('acceptedResults');
  expect((await a.cli(...start)).data.waveId).toBe(r.data.waveId);
  await a.restart();
  a.turns.mockImplementationOnce(async ctx => {
    a.handoff('chief', { action: 'delegate', waveId: /waveId=(\S+)/.exec(ctx.prompt)![1],
      projectId: 'web', title: 'second', assignee: 'web/pm' });
  });
  const next = await a.cli('run', 'second');
  expect(next.code, next.err).toBe(0);
  expect(next.data.deliveries.map((t: { assignee: string }) => t.assignee)).toEqual(['web/gemini','web/gpt']);
});

it('keeps unrelated YAML fields, live members and task history when Chief updates a project', async () => {
  const a = await setup();
  writeFileSync(a.configFile, '# keep this\nruntime: {maxResidentProcesses: 10}\n' + readFileSync(a.configFile, 'utf8'));
  expect((await a.cli('run', 'existing', '--project', 'p')).code).toBe(0);
  a.propose('projects:\n  p:\n    pm: {adapter: agy-acp, model: other}\n    workers:\n      second: {adapter: agy-acp}\n');
  expect((await a.cli('setup', 'update', '--json')).code).toBe(0);
  const yaml = readFileSync(a.configFile, 'utf8');
  expect(yaml).toContain('# keep this');
  expect(yaml).toContain('maxResidentProcesses');
  expect(a.org.models.list().find(m => m.agentId === 'p/pm')?.model).toBe('other');
  expect(a.org.store.getPrincipal('p/named')?.generation).toBe(1);
  expect(a.org.store.getPrincipal('p/second')?.active).toBe(true);
  expect(a.org.store.listTasks()).toHaveLength(1);
});

it('rejects invalid scope, unsupported policy and self review before writing any team files', async () => {
  const a = await setup(true);
  for (const plan of [
    'projects: {outside: {rootDir: ../outside}}',
    'runtime: {defaultPermissionMode: yolo}',
    teamPlan.replace('"reviewer":"gemini"', '"reviewer":"gpt"'),
    'projects: {main: {rootDir: new-dir}}',
  ]) {
    a.propose(plan);
    expect((await a.cli('setup', 'create', '--json')).code).toBe(1);
    expect(existsSync(a.configFile)).toBe(false);
    expect(a.org.store.listProjects().map(p => p.projectId)).toEqual(['main']);
  }
});

it('runs natural language via Chief, keeps chat free of waves and refuses an empty launch', async () => {
  const a = await setup();
  await a.cli('chat', '先讨论', '--json');
  expect(a.org.store.listWaves()).toHaveLength(0);
  const first = await a.cli('run', '执行', '--command-id', 'same');
  expect(first.data).toMatchObject({ status: 'succeeded', totalTurnsUsed: 2, deliveries: [{ verdict: 'delivered' }] });
  const repeated = await a.cli('run', '执行', '--command-id', 'same');
  expect(repeated.data.waveId).toBe(first.data.waveId);
  expect(a.org.store.listTasks()).toHaveLength(1);
  a.turns.mockImplementationOnce(async () => {});
  expect((await a.cli('run', 'empty')).data).toMatchObject({ exitCode: 1, reason: 'no_tasks' });
});

it('resolves each model independently and preserves user choices when the daemon restarts', async () => {
  const a = await setup();
  expect((await a.cli('run', 'execute', '--project', 'p', '--create-workers', 'p/w')).code).toBe(0);
  expect(a.org.models.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: 'p/named', model: 'specialist' }),
    expect.objectContaining({ agentId: 'p/w', model: 'projectWorker' }),
    expect.objectContaining({ agentId: 'p/pm', model: 'lead', effort: 'high' }),
  ]));
  const change = await a.cli('model', 'set', 'p/pm', 'agy-acp', 'custom', '--effort', 'low');
  expect(change.data.to).toBe('agy-acp/custom');
  await a.restart();
  expect((await a.cli('run', 'next', '--project', 'p')).code).toBe(0);
  const pm = a.open.mock.calls.map(([s]) => s).filter(s => s.principal.agentId === 'p/pm').at(-1);
  expect(pm).toMatchObject({ model: 'custom', effort: 'low' });
  expect(pm?.resumeNativeSessionId).toBeUndefined();
});

it('blocks on quota, does not retry or switch automatically, and offers the configured alternatives in order', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => ctx.emit({
    type: 'turn.failed', code: 'RESOURCE_EXHAUSTED', message: 'quota exhausted', retriable: true,
    hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: Date.now(),
  }));
  const held = await a.cli('run', 'demo', '--project', 'p');
  expect(held.code).toBe(2);
  expect(held.err).toMatch(/配额耗尽.*backup1.*backup2/);
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  await a.restart();
  expect((await a.cli('run', '--wave', held.data.waveId)).code).toBe(2);
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect((await a.cli('model', 'backup', 'p/pm', '2')).data).toMatchObject({
    from: 'codex-app-server/lead', to: 'codex-app-server/backup2', fallback: true, reason: 'quota',
  });
  expect((await a.cli('run', '--wave', held.data.waveId)).code).toBe(0);
  expect(a.open.mock.calls[1]![0].model).toBe('backup2');
});

it('handles model errors in Chief planning without a false success or duplicate tasks', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => ctx.emit({
    type: 'turn.failed', code: 'MODEL_NOT_FOUND', message: 'unknown model', retriable: false,
    hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: Date.now(),
  }));
  const held = await a.cli('run', 'plan');
  expect(held.code).toBe(2);
  expect(held.err).toContain('模型不可用');
  await a.cli('model', 'set', 'chief', 'codex-app-server', 'new');
  expect((await a.cli('run', '--wave', held.data.waveId)).code).toBe(0);
  expect(a.org.store.listTasks()).toHaveLength(1);
});

it('defers model changes until the active execution finishes and forwards manual input to the manager', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => {
    const chosen = await a.cli('model', 'set', 'p/pm', 'codex-app-server', 'later');
    expect(chosen.data.pending).toBe(true);
    a.handoff('p/pm', { action: 'submit_artifact', versionRef: 'r1', checksPassed: true });
    expect(ctx.isCancelled()).toBe(false);
  });
  expect((await a.cli('run', 'first', '--project', 'p')).code).toBe(0);
  expect((await a.cli('message', 'p/named', '保留测试')).data.managerNotified).toBe('p/pm');
  expect((await a.cli('run', 'next', '--project', 'p')).code).toBe(0);
  expect(a.turns.mock.calls[1]![0].prompt).toContain('保留测试');
  expect(a.open.mock.calls.map(([s]) => s.model)).toEqual(['lead', 'later']);
});

it('gives reviewers explicit evidence and delivers their feedback on the next revision', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async () => {
    a.handoff('p/pm', { action: 'submit_artifact', versionRef: 'v1', evidence: 'sample-result', checksPassed: true });
  }).mockImplementationOnce(async ctx => {
    expect(ctx.prompt).toContain('sample-result');
    a.handoff('chief', { action: 'review_artifact', artifactId: a.org.store.listArtifacts()[0]!.artifactId,
      verdict: 'rejected', note: 'please add examples' });
  });
  expect((await a.cli('run', 'report', '--project', 'p', '--review', 'required')).code).toBe(0);
  expect(a.turns.mock.calls[2]![0].prompt).toContain('please add examples');
  expect(a.org.store.listArtifacts().map(a => a.verdict)).toEqual(['rejected', 'accepted']);
});

it('waits for a manual retry on missing submissions without repeating completed work', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async () => {});
  const paused = await a.cli('run', 'report', '--project', 'p');
  expect(paused.data).toMatchObject({ exitCode: 2, reason: 'missing_delivery' });
  const taskId = paused.data.missingDeliveries[0];
  expect((await a.cli('task', 'retry', taskId)).code).toBe(0);
  expect((await a.cli('task', 'retry', taskId)).code).toBe(1);
  expect((await a.cli('run', '--wave', paused.data.waveId)).code).toBe(0);
  expect(a.org.store.listAttempts(taskId)).toHaveLength(2);
});

it('dispatches a TUI conversation only on actual handoff and supports per-Worker model overrides', async () => {
  const a = await setup();
  await a.cli('auto', '只讨论');
  expect(a.org.store.listWaves()).toEqual([]);
  a.turns.mockImplementationOnce(async () => {
    a.handoff('chief', { action: 'delegate', projectId: 'p', assignee: 'p/pm', title: 'start',
      requestedWorkerIds: ['p/editor', 'p/tester'], workerModels: {
        'p/editor': { adapter: 'codex-app-server', model: 'editor', effort: 'high' },
        'p/tester': { adapter: 'agy-acp', model: 'tester' },
      } });
  });
  const result = await a.cli('auto', '执行');
  expect(result.data.totalTurnsUsed).toBe(2);
  expect(result.code).toBe(0);
  expect(a.org.models.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: 'p/editor', model: 'editor', effort: 'high' }),
    expect.objectContaining({ agentId: 'p/tester', model: 'tester' }),
  ]));
});

it('keeps the end of a long command visible at a narrow terminal width', () => {
  expect(inputViewport('请重新选择模型', 9)).toBe('… 择模型▏');
  expect(inputViewport('short', 9)).toBe('› short▏');
});

it('accepts text and slash commands in a terminal and leaves the workspace available after exit', async () => {
  const a = await setup();
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough;
  Object.assign(stdout, { columns: 120, rows: 30, isTTY: true });
  stdout.resume();
  const tui = await startOrgTreeTui({ socketPath: a.socketPath, workspaceId: 'test', stdin, stdout });
  const type = async (text: string) => {
    stdin.write(text);
    await new Promise(resolve => setTimeout(resolve, 35));
  };
  try {
    await type('i');
    await type('just discuss');
    await type('\r');
    await vi.waitFor(() => expect(a.turns).toHaveBeenCalledTimes(1));
    expect(a.org.store.listWaves()).toHaveLength(0);
    await type('/');
    await type('run test');
    await type('\r');
    await vi.waitFor(() => expect(a.org.store.listWaves()[0]?.status).toBe('succeeded'));
    expect(tui.store.getViewState().models?.find(m => m.agentId === 'p/pm')?.model).toBe('lead');
  } finally {
    tui.close();
  }
  expect((await a.cli('model', 'list')).code).toBe(0);
});

it('allows PM local commits with the task lock and protects edits from before the task', async () => {
  const a = await setup();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: a.repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(a.repo, 'existing.txt'), 'user work');
  const pm = a.org.store.getPrincipal('p/pm')!;
  const auth = new AgentTokenAuthority('test-local-commit-owner');
  const router = new RoleScopedMcpRouter(a.org, auth);
  const commit = (file: string) => router.callTool(auth.issue(pm), 'agora_commit', { files: [file], message: 'example' });
  expect(() => commit('existing.txt')).toThrow();
  a.turns.mockImplementationOnce(async () => {
    writeFileSync(join(a.repo, 'generated.txt'), 'new');
    expect(() => commit('existing.txt')).toThrow(/already had changes/);
    const result = commit('generated.txt') as { commit: string };
    expect(result.commit).toBe(git('rev-parse', 'HEAD'));
    a.handoff('p/pm', { action: 'submit_artifact', versionRef: result.commit, kind: 'git_commit', checksPassed: true });
  });
  const result = await a.cli('run', 'commit', '--project', 'p');
  expect(result.code).toBe(0);
  expect(git('ls-tree', '--name-only', 'HEAD')).toBe('generated.txt');
  expect(git('status', '--porcelain')).toContain('?? existing.txt');
});

it('commits only named local changes and keeps unrelated staged work untouched', async () => {
  const a = await setup();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=qa@example.test', ...args],
    { cwd: a.repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(a.repo, 'a.txt'), 'initial');
  git('add', 'a.txt');
  git('commit', '-m', 'initial');
  writeFileSync(join(a.repo, 'a.txt'), 'user work');
  git('add', 'a.txt');
  writeFileSync(join(a.repo, 'b.txt'), 'new');
  const res = await a.cli('commit', 'b.txt', '--project', 'p', '--message', 'add b');
  expect(res.code, res.err).toBe(0);
  expect(git('show', 'HEAD:a.txt')).toBe('initial');
  expect(git('diff', '--cached', '--name-only')).toBe('a.txt');
  expect(readFileSync(join(a.repo, 'a.txt'), 'utf8')).toBe('user work');
  expect((await a.cli('changes', '--project', 'p')).data.diff).toContain('user work');
});

it('resolves two engine profiles for new members and reloads Chief before the first prompt', async () => {
  const a = await setup(true);
  const member = (agentId: string) => a.org.models.list().find(m => m.agentId === agentId);
  expect(member('chief')).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  expect(member('main/pm')).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  expect((await a.cli('worker', 'add', 'main', 'main/editor')).code).toBe(0);
  expect(member('main/editor')).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  expect((await a.cli('model', 'default', 'codex', 'gpt-6.2-sol', '--effort', 'high')).code).toBe(0);
  expect(member('main/editor')?.effort).toBe('high');
  expect((await a.cli('model', 'default', 'chief', 'codex-app-server')).code).toBe(0);
  expect(member('chief')).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' });
  expect((await a.cli('model', 'default', 'pm', 'agy-acp', 'gemini-4-neon-high')).code).toBe(0);
  expect(member('main/pm')).toMatchObject({ model: 'gemini-4-neon-high', effort: 'high' });
  expect(a.open).not.toHaveBeenCalled();
  writeFileSync(a.configFile, 'chief: {adapter: codex-app-server, model: gpt-6.2-sol, effort: max}\n');
  expect((await a.cli('chat', 'hello')).code).toBe(0);
  expect(a.open.mock.calls[0]?.[0]).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  expect((await a.cli('model', 'set', 'main/editor', 'agy-acp', 'gemini-4-neon-xhigh')).code).toBe(0);
  const inherited = await a.cli('model', 'inherit', 'main/editor');
  expect(inherited.code, inherited.err).toBe(0);
  expect(member('main/editor')).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  expect((await a.cli('model', 'default', 'worker', 'agy-acp')).code).toBe(0);
  expect(member('main/editor')).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
});

it('keeps explicit member and project choices over role presets across restarts', async () => {
  const a = await setup();
  expect((await a.cli('model', 'set', 'chief', 'codex-app-server', 'chosen', '--effort', 'medium')).code).toBe(0);
  expect((await a.cli('model', 'default', 'chief', 'agy-acp')).code).toBe(0);
  expect((await a.cli('model', 'default', 'pm', 'agy-acp')).code).toBe(0);
  expect((await a.cli('model', 'default', 'worker', 'agy-acp')).code).toBe(0);
  expect((await a.cli('model', 'default', 'gemini', 'gemini-4-neon', '--effort', 'high')).code).toBe(0);
  expect((await a.cli('model', 'default')).data.gemini).toEqual({
    adapter: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high',
  });
  await a.restart();
  expect(a.org.models.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: 'chief', model: 'chosen', effort: 'medium' }),
    expect.objectContaining({ agentId: 'p/pm', model: 'lead', effort: 'high' }),
    expect.objectContaining({ agentId: 'p/named', model: 'specialist', effort: 'max' }),
  ]));
});

it('finishes the current turn, restores its active wave once and leaves unrelated work untouched', async () => {
  const a = await setup();
  const manual = a.org.store.createWave({ goal: 'not started', budget: a.org.config.runtime.waveBudget });
  a.org.store.createTask({ waveId: manual.waveId, projectId: 'p', assignee: 'p/pm',
    acceptor: 'chief', title: 'unrelated', acceptanceCriteria: 'untouched' });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  a.turns.mockImplementationOnce(async () => {
    await gate;
    a.handoff('p/pm', { action: 'submit_artifact', kind: 'report', versionRef: 'before-upgrade', checksPassed: true });
  });
  const running = a.cli('run', 'work in progress', '--project', 'p', '--review', 'required');
  await vi.waitFor(() => expect(a.turns).toHaveBeenCalledTimes(1));
  const id = 'transaction-1';
  try {
    expect(await a.rpc('daemon.upgrade', { action: 'drain', id })).toMatchObject({ ready: false });
    await expect(a.rpc('daemon.stop', {upgradeId: id})).rejects.toThrow();
    expect((await a.cli('run', 'do not start')).code).toBe(1);
  } finally { finish(); }
  const result = await running;
  const waveId = result.data.waveId;
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listTasks({ waveId })[0]?.status).toBe('awaiting_review');
  expect(await a.rpc('daemon.upgrade', { action: 'drain', id })).toMatchObject({ ready: true });
  await a.rpc('daemon.stop', { upgradeId: id });
  await a.restart(id);
  expect((await a.cli('run', '--wave', waveId)).code).toBe(1);
  await expect(a.rpc('daemon.upgrade', { action: 'activate', id:'wrong' })).rejects.toThrow();
  expect(await a.rpc('daemon.upgrade', { action:'activate', id })).toEqual({ resumed: 1 });
  await vi.waitFor(() => expect(a.org.store.getWave(waveId)?.status).toBe('succeeded'));
  expect(a.turns).toHaveBeenCalledTimes(2);
  expect(a.org.store.listTasks({ waveId: manual.waveId })[0]?.status).toBe('ready');
  expect(a.org.store.listAttempts(a.org.store.listTasks({ waveId })[0]!.taskId)).toHaveLength(1);
  await expect(a.rpc('daemon.upgrade', {action:'activate', id})).rejects.toThrow();
});

it('auto-answers native tool requests in both coordination and execution without a permanent engine grant', async () => {
  const a = await setup();
  const results: unknown[] = [];
  a.turns.mockImplementationOnce(async ctx => {
    results.push(await ctx.waitForApproval('dir', 'ls -la'));
    results.push(await ctx.waitForApproval('read', 'read project'));
  });
  expect((await a.cli('chat', 'inspect this project')).code).toBe(0);
  a.turns.mockImplementationOnce(async ctx => {
    results.push(await ctx.waitForApproval('build', 'build project'));
    a.handoff('p/pm', { action: 'submit_artifact', kind: 'report', versionRef: 'checked', checksPassed: true });
  });
  expect((await a.cli('run', 'build', '--project', 'p')).code).toBe(0);
  expect(results).toEqual(['allow_once','allow_once','allow_once']);
  expect(a.org.store.listApprovals()).toHaveLength(3);
  for (const ap of a.org.store.listApprovals()) {
    expect(ap).toMatchObject({ decisionState: 'decided', deliveryState: 'engine_confirmed', decidedBy: 'user:auto' });
  }
  expect(a.org.buildWorkspaceSnapshot().scheduler.pendingApprovals).toBe(0);
});

it('picks up an explicit tool permission mode on restart without resetting projects', async () => {
  const a = await setup(true);
  const initial = a.org.store.listProjects();
  writeFileSync(a.configFile, 'runtime: {defaultPermissionMode: ask}\n');
  await a.restart();
  expect(a.org.config.runtime.defaultPermissionMode).toBe('ask');
  writeFileSync(a.configFile, 'runtime: {defaultPermissionMode: yolo}\n');
  await a.restart();
  expect(a.org.config.runtime.defaultPermissionMode).toBe('yolo');
  expect(a.org.store.listProjects()).toEqual(initial);
});

it('updates runtime.waveBudget via agora_configure without chief/projects, preserves YAML comments, and applies to new waves', async () => {
  const a = await setup();
  const baseYaml = readFileSync(a.configFile, 'utf8');
  writeFileSync(a.configFile, [
    '# keep workspace comment',
    'runtime:',
    '  # keep runtime comment',
    '  defaultPermissionMode: yolo',
    '  maxResidentProcesses: 10',
    '  waveBudget:',
    '    # keep budget comment',
    '    maxTotalTurns: 40',
    '    maxDurationMin: 30',
    baseYaml,
  ].join('\n'));
  const auth = new AgentTokenAuthority('test-wave-budget-configure');
  const router = new RoleScopedMcpRouter(a.org, auth);
  const invoke = (args: Record<string, unknown>) =>
    router.callTool(auth.issue(a.org.store.getPrincipal('chief')!), 'agora_configure', args);

  a.turns.mockImplementationOnce(async () => {
    const inspected = invoke({ action: 'inspect' }) as {
      waveBudget: { maxTotalTurns: number | null; maxDurationMin: number | null; maxParallelBranches: number };
      instructions: string;
    };
    expect(inspected.waveBudget).toEqual({ maxTotalTurns: null, maxDurationMin: null, maxParallelBranches: 4 });
    expect(inspected.instructions).toContain('runtime.waveBudget');

    expect(() => invoke({ action: 'apply', yaml: 'runtime: { defaultPermissionMode: ask, waveBudget: { maxTotalTurns: 80 } }' })).toThrow();
    expect(() => invoke({ action: 'apply', yaml: 'runtime: { waveBudget: {} }' })).toThrow();

    const preview = invoke({
      action: 'preview',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 75\n    maxDurationMin: 1.5\n',
    });
    expect(preview).toMatchObject({
      preview: true,
      projects: [],
      members: [],
      replacedDefault: false,
      waveBudget: { maxTotalTurns: 75, maxDurationMin: 1.5, maxParallelBranches: 4 },
    });
    expect(a.org.config.runtime.waveBudget).toEqual({ maxTotalTurns: null, maxDurationMs: null, maxParallelBranches: 4 });

    const applied = invoke({
      action: 'apply',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 75\n    maxDurationMin: 1.5\n',
    });
    expect(applied).toMatchObject({
      preview: false,
      projects: [],
      members: [],
      replacedDefault: false,
      waveBudget: { maxTotalTurns: 75, maxDurationMin: 1.5, maxParallelBranches: 4 },
    });

    const second = invoke({
      action: 'apply',
      yaml: 'runtime: { waveBudget: { maxParallelBranches: 6 } }',
    });
    expect(second).toMatchObject({
      preview: false,
      projects: [],
      waveBudget: { maxTotalTurns: 75, maxDurationMin: 1.5, maxParallelBranches: 6 },
    });

    expect((invoke({ action: 'inspect' }) as { waveBudget: unknown }).waveBudget).toEqual({
      maxTotalTurns: 75,
      maxDurationMin: 1.5,
      maxParallelBranches: 6,
    });
  });

  expect((await a.cli('chat', 'adjust wave budget')).code).toBe(0);

  const expectedBudget = { maxTotalTurns: 75, maxDurationMs: 90_000, maxParallelBranches: 6 };
  expect(a.org.config.runtime.waveBudget).toEqual(expectedBudget);
  expect((a.org.store.getSetting<{ runtime: { waveBudget: unknown } }>('config'))?.runtime.waveBudget).toEqual(expectedBudget);

  const written = readFileSync(a.configFile, 'utf8');
  expect(written).toContain('# keep workspace comment');
  expect(written).toContain('# keep runtime comment');
  expect(written).toContain('# keep budget comment');
  expect(written).toContain('defaultPermissionMode: yolo');
  expect(written).toContain('maxResidentProcesses: 10');
  expect(written).toContain('maxTotalTurns: 75');
  expect(written).toContain('maxDurationMin: 1.5');
  expect(written).toContain('maxParallelBranches: 6');

  const run = await a.cli('run', 'verify updated budget', '--project', 'p');
  expect(run.code, run.err).toBe(0);
  expect(a.org.store.getWave(run.data.waveId)?.budget).toEqual(expectedBudget);
});

it('syncs explicit valid runtime.waveBudget on openWorkspace restore without clearing checkpoints', async () => {
  const a = await setup(true);
  expect((await a.cli('chat', 'warm session')).code).toBe(0);
  const checkpoint = a.org.store.getSessionCheckpoint('test:chief');
  expect(checkpoint).toBeTruthy();

  writeFileSync(a.configFile, 'runtime:\n  waveBudget:\n    maxTotalTurns: 90\n    maxDurationMin: 45\n');
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 90,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 4,
  });
  expect((a.org.store.getSetting<{ runtime: { waveBudget: unknown } }>('config'))?.runtime.waveBudget).toEqual({
    maxTotalTurns: 90,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 4,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  writeFileSync(a.configFile, 'runtime:\n  waveBudget:\n    maxParallelBranches: 8\n    maxTotalTurns: 0\n    maxDurationMin: -5\n');
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 90,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 8,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  writeFileSync(a.configFile, 'runtime:\n  defaultPermissionMode: ask\n  waveBudget:\n    maxTotalTurns: 120\n');
  await a.restart();
  expect(a.org.config.runtime.defaultPermissionMode).toBe('ask');
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 120,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 8,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toBeNull();

  const run = await a.cli('run', 'after restore', '--project', 'main');
  expect(run.code, run.err).toBe(0);
  expect(a.org.store.getWave(run.data.waveId)?.budget).toEqual({
    maxTotalTurns: 120,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 8,
  });
});

it('keeps workspace.open, run, model commands and agora_configure repair working on a restored workspace with invalid runtime.waveBudget', async () => {
  const a = await setup(true);
  const root = dirname(a.configFile);
  expect((await a.cli('chat', 'warm session')).code).toBe(0);
  const checkpoint = a.org.store.getSessionCheckpoint('test:chief');
  expect(checkpoint).toBeTruthy();

  writeFileSync(a.configFile, 'runtime:\n  waveBudget:\n    maxTotalTurns: 90\n    maxDurationMin: 45\n');
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 90,
    maxDurationMs: 2_700_000,
    maxParallelBranches: 4,
  });

  // Mixed invalid waveBudget + invalid runtime policy field on an already-open workspace
  const invalidWithBadMode = [
    'runtime:',
    '  defaultPermissionMode: invalid-mode',
    '  waveBudget:',
    '    maxParallelBranches: 8',
    '    maxTotalTurns: 0',
    '    maxDurationMin: -5',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, invalidWithBadMode);
  await a.restart();
  const expectedRecovered = { maxTotalTurns: 90, maxDurationMs: 2_700_000, maxParallelBranches: 8 };
  expect(a.org.config.runtime.defaultPermissionMode).toBe('yolo');
  expect(a.org.config.runtime.waveBudget).toEqual(expectedRecovered);
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  // Without replacing the YAML file, client RPCs and Wave creation must succeed using recovered budget
  const opened = await a.rpc('workspace.open', { workspaceId: 'test', rootDir: root }) as { workspaceId: string };
  expect(opened.workspaceId).toBe('test');
  expect((await a.cli('model', 'list')).code).toBe(0);
  expect((await a.cli('model', 'default')).code).toBe(0);
  expect((await a.cli('model', 'default', 'codex', 'gpt-6.2-sol', '--effort', 'high')).code).toBe(0);
  const runWhileInvalid = await a.cli('run', 'run while yaml has invalid runtime', '--project', 'main');
  expect(runWhileInvalid.code, runWhileInvalid.err).toBe(0);
  expect(a.org.store.getWave(runWhileInvalid.data.waveId)?.budget).toEqual(expectedRecovered);

  // Strict final parseAgoraConfig must still block writing a config with remaining invalid runtime policy
  const auth = new AgentTokenAuthority('test-wave-budget-repair');
  const invoke = (args: Record<string, unknown>) => {
    const router = new RoleScopedMcpRouter(a.org, auth);
    return router.callTool(auth.issue(a.org.store.getPrincipal('chief')!), 'agora_configure', args);
  };
  const beforeBlockedConfigure = readFileSync(a.configFile, 'utf8');
  a.turns.mockImplementationOnce(async () => {
    expect(() => invoke({
      action: 'preview',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 110\n    maxDurationMin: 25\n',
    })).toThrow();
    expect(() => invoke({
      action: 'apply',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 110\n    maxDurationMin: 25\n',
    })).toThrow();
  });
  expect((await a.cli('chat', 'blocked when defaultPermissionMode still invalid')).code).toBe(0);
  expect(readFileSync(a.configFile, 'utf8')).toBe(beforeBlockedConfigure);

  // Now test mixed invalid waveBudget only (valid defaultPermissionMode) -> direct run + repair via agora_configure & setup
  const mixedInvalidBudget = [
    'runtime:',
    '  defaultPermissionMode: yolo',
    '  waveBudget:',
    '    maxParallelBranches: 8',
    '    maxTotalTurns: 0',
    '    maxDurationMin: -5',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, mixedInvalidBudget);
  const checkpointBeforeMixedRestart = a.org.store.getSessionCheckpoint('test:chief');
  expect(checkpointBeforeMixedRestart).toBeTruthy();
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual(expectedRecovered);
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpointBeforeMixedRestart);

  expect((await a.rpc('workspace.open', { workspaceId: 'test', rootDir: root }) as { workspaceId: string }).workspaceId).toBe('test');
  const runBeforeRepair = await a.cli('run', 'run before repair', '--project', 'main');
  expect(runBeforeRepair.code, runBeforeRepair.err).toBe(0);
  expect(a.org.store.getWave(runBeforeRepair.data.waveId)?.budget).toEqual(expectedRecovered);

  a.turns.mockImplementationOnce(async () => {
    // Partial patch leaving maxDurationMin: -5 invalid must be rejected
    expect(() => invoke({ action: 'preview', yaml: 'runtime: { waveBudget: { maxTotalTurns: 110 } }' })).toThrow();
    expect(() => invoke({ action: 'apply', yaml: 'runtime: { waveBudget: { maxTotalTurns: 110 } }' })).toThrow();
    expect(readFileSync(a.configFile, 'utf8')).toBe(mixedInvalidBudget);

    // Valid patch repairing both invalid fields succeeds in preview and apply
    const preview = invoke({
      action: 'preview',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 110\n    maxDurationMin: 25\n',
    });
    expect(preview).toMatchObject({
      preview: true,
      waveBudget: { maxTotalTurns: 110, maxDurationMin: 25, maxParallelBranches: 8 },
    });
    expect(readFileSync(a.configFile, 'utf8')).toBe(mixedInvalidBudget);

    const applied = invoke({
      action: 'apply',
      yaml: 'runtime:\n  waveBudget:\n    maxTotalTurns: 110\n    maxDurationMin: 25\n',
    });
    expect(applied).toMatchObject({
      preview: false,
      waveBudget: { maxTotalTurns: 110, maxDurationMin: 25, maxParallelBranches: 8 },
    });
  });
  expect((await a.cli('chat', 'repair invalid wave budget')).code).toBe(0);

  const repairedBudget = { maxTotalTurns: 110, maxDurationMs: 1_500_000, maxParallelBranches: 8 };
  expect(a.org.config.runtime.waveBudget).toEqual(repairedBudget);
  const runAfterRepair = await a.cli('run', 'run after repair', '--project', 'main');
  expect(runAfterRepair.code, runAfterRepair.err).toBe(0);
  expect(a.org.store.getWave(runAfterRepair.data.waveId)?.budget).toEqual(repairedBudget);

  // Also verify setup --dry-run / --apply can repair an invalid waveBudget field
  writeFileSync(a.configFile, 'runtime:\n  waveBudget:\n    maxTotalTurns: 0\n    maxDurationMin: 25\n    maxParallelBranches: 8\n');
  await a.restart();
  a.propose('runtime:\n  waveBudget:\n    maxTotalTurns: 130\n');
  const setupPreview = await a.cli('setup', 'repair budget via setup', '--dry-run', '--json');
  expect(setupPreview.code, setupPreview.err).toBe(0);
  expect(setupPreview.data).toMatchObject({
    preview: true,
    waveBudget: { maxTotalTurns: 130, maxDurationMin: 25, maxParallelBranches: 8 },
  });
  const setupApply = await a.cli('setup', '--apply', '--json');
  expect(setupApply.code, setupApply.err).toBe(0);
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 130,
    maxDurationMs: 1_500_000,
    maxParallelBranches: 8,
  });

  // Strict full validation must still reject a brand-new workspace with invalid waveBudget
  const freshDir = mkdtempSync(join(tmpdir(), 'ag5-strict-'));
  onTestFinished(() => rmSync(freshDir, { recursive: true, force: true }));
  const badConfig = join(freshDir, 'agora.config.yaml');
  writeFileSync(badConfig, mixedInvalidBudget);
  expect(() => openWorkspace({
    workspaceId: 'fresh-bad',
    dbPath: join(freshDir, 'state.sqlite'),
    rootDir: freshDir,
    configFile: badConfig,
    providers: { 'codex-app-server': new ScriptedMockAdapter({ onTurn: async () => {} }), 'agy-acp': new ScriptedMockAdapter({ onTurn: async () => {} }) },
  })).toThrow();
  expect(existsSync(join(freshDir, 'state.sqlite'))).toBe(false);
});

it('isolates bidirectional YAML scalar anchors/aliases and mapping aliases across agora_configure preview/apply and openWorkspace restore', async () => {
  const a = await setup(true);
  expect((await a.cli('chat', 'warm session')).code).toBe(0);
  const checkpoint = a.org.store.getSessionCheckpoint('test:chief');
  expect(checkpoint).toBeTruthy();

  const auth = new AgentTokenAuthority('test-yaml-anchors');
  const invoke = (args: Record<string, unknown>) => {
    const router = new RoleScopedMcpRouter(a.org, auth);
    return router.callTool(auth.issue(a.org.store.getPrincipal('chief')!), 'agora_configure', args);
  };
  const inspectFreshConfig = async (label: string) => {
    const dir = mkdtempSync(join(tmpdir(), `ag5-parse-${label}-`));
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const fresh = openWorkspace({
      workspaceId: 'check',
      dbPath: join(dir, 'state.sqlite'),
      rootDir: dir,
      configFile: a.configFile,
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    try {
      return fresh.config;
    } finally {
      await fresh.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 1) Other runtime field defines scalar anchor -> waveBudget references alias
  const sourceConcurrencyYaml = [
    'runtime:',
    '  concurrency:',
    '    worker: &n 6',
    '  waveBudget:',
    '    maxParallelBranches: *n',
    '    maxTotalTurns: 55',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, sourceConcurrencyYaml);
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 55,
    maxDurationMs: null,
    maxParallelBranches: 6,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  a.turns.mockImplementationOnce(async () => {
    const preview = invoke({ action: 'preview', yaml: 'runtime: { waveBudget: { maxParallelBranches: 9 } }' });
    expect(preview).toMatchObject({ preview: true, waveBudget: { maxTotalTurns: 55, maxDurationMin: null, maxParallelBranches: 9 } });
    expect(readFileSync(a.configFile, 'utf8')).toBe(sourceConcurrencyYaml);
    const applied = invoke({ action: 'apply', yaml: 'runtime: { waveBudget: { maxParallelBranches: 9 } }' });
    expect(applied).toMatchObject({ preview: false, waveBudget: { maxTotalTurns: 55, maxDurationMin: null, maxParallelBranches: 9 } });
  });
  expect((await a.cli('chat', 'update scalar alias target')).code).toBe(0);

  const parsedAfter1 = await inspectFreshConfig('scalar-from-concurrency');
  expect(parsedAfter1.runtime.concurrency.worker).toBe(6);
  expect(parsedAfter1.runtime.waveBudget).toEqual({
    maxTotalTurns: 55,
    maxDurationMs: null,
    maxParallelBranches: 9,
  });
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 55,
    maxDurationMs: null,
    maxParallelBranches: 9,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  // 2) waveBudget defines scalar anchor -> other runtime field references alias
  const sourceBudgetYaml = [
    'runtime:',
    '  waveBudget:',
    '    maxParallelBranches: &n 4',
    '    maxTotalTurns: 65',
    '  concurrency:',
    '    worker: *n',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, sourceBudgetYaml);
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 65,
    maxDurationMs: null,
    maxParallelBranches: 4,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  a.turns.mockImplementationOnce(async () => {
    const preview = invoke({ action: 'preview', yaml: 'runtime: { waveBudget: { maxParallelBranches: 7 } }' });
    expect(preview).toMatchObject({ preview: true, waveBudget: { maxTotalTurns: 65, maxDurationMin: null, maxParallelBranches: 7 } });
    expect(readFileSync(a.configFile, 'utf8')).toBe(sourceBudgetYaml);
    const applied = invoke({ action: 'apply', yaml: 'runtime: { waveBudget: { maxParallelBranches: 7 } }' });
    expect(applied).toMatchObject({ preview: false, waveBudget: { maxTotalTurns: 65, maxDurationMin: null, maxParallelBranches: 7 } });
  });
  expect((await a.cli('chat', 'update anchored scalar in waveBudget')).code).toBe(0);

  const parsedAfter2 = await inspectFreshConfig('scalar-from-budget');
  expect(parsedAfter2.runtime.concurrency.worker).toBe(4);
  expect(parsedAfter2.runtime.waveBudget).toEqual({
    maxTotalTurns: 65,
    maxDurationMs: null,
    maxParallelBranches: 7,
  });
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 65,
    maxDurationMs: null,
    maxParallelBranches: 7,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  // 3) Mapping alias (x-budget: &wb -> runtime.waveBudget: *wb)
  const mapAliasYaml = [
    'x-budget: &wb',
    '  # keep template comment',
    '  maxTotalTurns: 50',
    '  maxDurationMin: 20',
    '  maxParallelBranches: 5',
    'runtime:',
    '  defaultPermissionMode: yolo',
    '  waveBudget: *wb',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, mapAliasYaml);
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 50,
    maxDurationMs: 1_200_000,
    maxParallelBranches: 5,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  a.turns.mockImplementationOnce(async () => {
    const preview = invoke({ action: 'preview', yaml: 'runtime: { waveBudget: { maxParallelBranches: 8 } }' });
    expect(preview).toMatchObject({ preview: true, waveBudget: { maxTotalTurns: 50, maxDurationMin: 20, maxParallelBranches: 8 } });
    expect(readFileSync(a.configFile, 'utf8')).toBe(mapAliasYaml);
    const applied = invoke({ action: 'apply', yaml: 'runtime: { waveBudget: { maxParallelBranches: 8 } }' });
    expect(applied).toMatchObject({ preview: false, waveBudget: { maxTotalTurns: 50, maxDurationMin: 20, maxParallelBranches: 8 } });
  });
  expect((await a.cli('chat', 'expand mapping alias for waveBudget')).code).toBe(0);

  const writtenMapYaml = readFileSync(a.configFile, 'utf8');
  expect(writtenMapYaml).toMatch(/x-budget:[\s\S]*maxParallelBranches: 5[\s\S]*runtime:[\s\S]*maxParallelBranches: 8/);
  const parsedAfter3 = await inspectFreshConfig('map-alias');
  expect(parsedAfter3.runtime.waveBudget).toEqual({
    maxTotalTurns: 50,
    maxDurationMs: 1_200_000,
    maxParallelBranches: 8,
  });
  await a.restart();
  expect(a.org.config.runtime.waveBudget).toEqual({
    maxTotalTurns: 50,
    maxDurationMs: 1_200_000,
    maxParallelBranches: 8,
  });
  expect(a.org.store.getSessionCheckpoint('test:chief')).toEqual(checkpoint);

  const runAfterAlias = await a.cli('run', 'wave after alias restore', '--project', 'main');
  expect(runAfterAlias.code, runAfterAlias.err).toBe(0);
  expect(a.org.store.getWave(runAfterAlias.data.waveId)?.budget).toEqual({
    maxTotalTurns: 50,
    maxDurationMs: 1_200_000,
    maxParallelBranches: 8,
  });

  // 4) Cyclic self-referencing anchor on runtime is explicitly rejected without writing file
  const cyclicYaml = [
    'runtime: &rt',
    '  waveBudget:',
    '    maxTotalTurns: 50',
    '  self: *rt',
  ].join('\n') + '\n';
  writeFileSync(a.configFile, cyclicYaml);
  await a.restart();
  a.turns.mockImplementationOnce(async () => {
    expect(() => invoke({ action: 'preview', yaml: 'runtime: { waveBudget: { maxTotalTurns: 80 } }' })).toThrow();
    expect(() => invoke({ action: 'apply', yaml: 'runtime: { waveBudget: { maxTotalTurns: 80 } }' })).toThrow();
  });
  expect((await a.cli('chat', 'reject cyclic anchor')).code).toBe(0);
  expect(readFileSync(a.configFile, 'utf8')).toBe(cyclicYaml);
});

it('passes an explicitly named Astra reviewer a frozen plan, returns directly to Chief and retires it', async () => {
  const a = await setup();
  const { store } = a.org;
  const goal = '请拉起一个gpt 6.3 astra xhigh跟你互相审核计划';
  store.upsertBoardItem({ scopeId: 'council', itemId: 'plan', content: { plan: 'revision-one' }, updatedBy: 'agent:chief' });
  store.upsertBoardItem({ scopeId: 'council', itemId: 'other', content: { plan: 'private-other-item' }, updatedBy: 'agent:chief' });
  a.turns.mockImplementationOnce(async () => {
    const args = { action: 'consult', projectId: 'p', title: '独立审核', reviewerWorkerId: 'critic', itemId: 'plan' };
    expect(() => a.handoff('chief', { ...args, workerModels: { typo: { adapter: 'codex-app-server' } } })).toThrow();
    expect(() => a.handoff('chief', { ...args, workerModels: { critic: { adapter: 'codex-app-server', model: 'gpt-6.2-sol' } } })).toThrow();
    expect(a.handoff('chief', args)).toMatchObject({
      reviewer: { agentId: 'p/critic', model: 'gpt-6.3-astra', effort: 'xhigh' },
      task: { readOnly: true, acceptor: 'chief', assignee: 'p/critic' },
    });
    store.upsertBoardItem({ scopeId: 'council', itemId: 'plan', content: { plan: 'revision-two' }, updatedBy: 'agent:chief' });
  });
  const result = await a.cli('auto', goal);
  expect(result.code, result.err).toBe(0);
  expect(store.listTasks()).toHaveLength(1);
  const sessions = a.open.mock.calls.map(([v]) => v);
  expect(sessions.map(s => s.principal.agentId)).not.toContain('p/pm');
  expect(sessions.find(s => s.principal.agentId === 'p/critic')).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh', permissionMode: 'plan' });
  expect(a.turns.mock.calls[1]![0].prompt).toContain('revision-one');
  expect(a.turns.mock.calls[1]![0].prompt).not.toContain('private-other-item');
  expect(store.getPrincipal('p/critic')).toMatchObject({ active: false, generation: 2, tenure: 'ephemeral' });
  expect(readFileSync(a.configFile, 'utf8')).not.toContain('critic');
});

it('pins a model by local member name without silently changing delegate to consult', async () => {
  const a = await setup();
  const { store } = a.org;
  a.turns.mockImplementationOnce(async () => {
    a.handoff('chief', { action: 'delegate', projectId: 'p', assignee: 'p/pm', title: '互审计划',
      readOnly: true, requestedWorkerIds: ['p/reviewer'], workerModels: { reviewer: { adapter: 'codex-app-server' } } });
  });
  const out = await a.cli('auto', '使用 gpt-6.3-astra xhigh 审核');
  expect(out.code, out.err).toBe(0);
  expect(store.listTasks().map(t => t.assignee)).toEqual(['p/pm']);
  expect(store.getSetting('consult:' + store.listTasks()[0]!.taskId)).toBeUndefined();
  expect(a.org.models.list().find(m => m.agentId === 'p/reviewer')).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
});

it('projects permanent staffing changes to YAML without saving temporary hires', async () => {
  const a = await setup();
  const { store, team } = a.org;
  const chief = store.getPrincipal('chief')!;
  const wave = store.createWave({ goal: 'help', budget: a.org.config.runtime.waveBudget });
  const pm = store.getPrincipal('p/pm')!;
  a.org.ensureRequestedWorkers(wave.waveId, pm, ['p/helper', 'p/short']);
  team.configure(chief, 'add', 'projects: {p: {name: Updated}}', false);
  expect(readFileSync(a.configFile, 'utf8')).not.toContain('helper');
  expect(team.promote(chief, 'p/helper')).toMatchObject({ tenure: 'persistent', ownerWaveId: null });
  const file = readFileSync(a.configFile, 'utf8');
  expect(file).toContain('helper');
  expect(file).not.toContain('short');
  team.configure(chief, 'remove', 'projects: {p: {removeWorkers: [helper]}}', false);
  expect(store.getPrincipal('p/helper')?.active).toBe(false);
  expect(readFileSync(a.configFile, 'utf8')).not.toContain('helper');
});

it('surfaces a reorg over CLI and lets Chief return an allocation for the user to confirm', async () => {
  const a = await setup();
  const result = await a.cli('reorg', 'preview', JSON.stringify({ kind: 'rescope', sources: ['p'], offboarding: 'skip',
    targets: [{ projectId: 'p', rootDir: 'app', focusPaths: ['docs'] }] }));
  expect(result.code, result.err).toBe(0);
  const { reorgId } = result.data;
  const authority = new AgentTokenAuthority(crypto.randomUUID());
  const router = new RoleScopedMcpRouter(a.org, authority);
  const call = (agent: string, action: string, allocation?: object) =>
    router.callTool(authority.issue(a.org.store.getPrincipal(agent)!), 'agora_reorg', { action, reorgId, allocation });
  expect(() => call('p/pm', 'status')).toThrow();
  await expect(call('chief', 'start')).rejects.toThrow(/确认/);
  a.turns.mockImplementationOnce(async ctx => {
    expect(ctx.prompt).toContain('ORG_ALLOCATE');
    await call('chief', 'submit_allocation', { onboardingBriefs: { p: 'Docs' } });
  });
  const started = await a.cli('reorg', 'start', reorgId);
  expect(started.code, started.err).toBe(0);
  expect(a.org.buildWorkspaceSnapshot().activeReorg).toMatchObject({ reorgId, allocated: true });
  expect((await a.cli('reorg', 'commit', reorgId)).code).toBe(0);
  expect(a.org.store.getProject('p')).toMatchObject({ epoch: 2, focusPaths: ['docs'] });
});

it('routes /consult straight to the requested model even on a cross-review project', async () => {
  const a = await setup(true);
  a.propose(teamPlan);
  await a.cli('setup', 'team', '--json');
  const out = await a.cli('consult', 'web', '独立评审', '--model', 'gpt-6.3-astra', '--effort', 'xhigh');
  expect(out.code, out.err).toBe(0);
  expect(out.data.reviewer).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
  expect(out.data.deliveries).toHaveLength(1);
  expect(out.data.deliveries[0].assignee).toBe(out.data.reviewer.agentId);
  expect(a.org.store.listTasks()[0]).toMatchObject({ readOnly: true, acceptor: 'chief' });
  expect(a.org.store.listWorktreeRecords()).toHaveLength(0);
  expect((await a.cli('consult', 'web', '审查', '--model', 'gpt-6.3-astra', '--item', 'missing')).code).toBe(1);
  expect(a.org.store.listWaves()).toHaveLength(1);
});

it('runs a configured peer pair in two turns with no PM relay and rotates on a new goal', async () => {
  const a = await setup(true);
  a.propose(teamPlan.replace('cross-review', 'peer'));
  expect((await a.cli('setup', 'paired','--json')).code).toBe(0);
  a.turns.mockClear();
  for (const [goal, author, reviewer] of [['first', 'web/gpt', 'web/gemini'], ['second', 'web/gemini', 'web/gpt']] as const) {
    const result = await a.cli('run', goal, '--project', 'web');
    expect(result.code, result.err).toBe(0);
    expect(result.data.deliveries).toHaveLength(1);
    expect(a.turns.mock.calls.map(([ctx]) => ctx.hostSessionId)).toEqual(['test:' + author, 'test:' + reviewer]);
    a.turns.mockClear();
  }
});

it('returns a negative formal report to the same author and rechecks the corrected version', async () => {
  const a = await setup(true);
  a.propose(teamPlan);
  expect((await a.cli('setup', 'report','--json')).code).toBe(0);
  const sequence: string[] = [];
  let pass = 0;
  a.turns.mockImplementation(async ctx => {
    const member = ctx.hostSessionId.split(':')[1]!;
    sequence.push(member);
    if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
      a.handoff(member, { action: 'review_artifact', verdict: 'accepted', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)![1] });
    } else if (member === 'web/gpt') {
      pass++;
      a.handoff(member, { action: 'submit_artifact', kind: 'diff', versionRef: 'candidate-' + pass, checksPassed: true });
    } else {
      const report = { action: 'submit_artifact', kind: 'report', versionRef: 'report-' + pass, checksPassed: true };
      expect(() => a.handoff(member, { ...report, evidence: 'NO-GO' })).toThrow(/verdict/);
      a.handoff(member, { ...report, verdict: pass === 1 ? 'rejected' : 'accepted', evidence: pass === 1 ? 'fix issue 3' : 'verified' });
    }
  });
  const result = await a.cli('run', 'formal', '--project', 'web');
  expect(result.code, result.err).toBe(0);
  expect(sequence).toHaveLength(8);
  expect(a.org.store.listTasks()).toHaveLength(2);
  const authors = a.turns.mock.calls.filter(([c]) => c.hostSessionId === 'test:web/gpt');
  expect(authors[1]?.[0].prompt).toContain('fix issue 3');
  expect(a.turns.mock.calls.filter(([c]) => c.hostSessionId === 'test:web/gemini').at(-1)?.[0].prompt).toContain('candidate-2');
});

it.each(['main', 'web'])('sets up %s with no PM, persists it, and dispatches directly through Chief', async id => {
  const a = await setup(true);
  a.propose(JSON.stringify({ projects: { [id]: { rootDir: '.', pm: null,
    workers: { writer: { adapter: 'codex-app-server' } } } } }));
  const setupResult = await a.cli('setup', 'no pm', '--json');
  expect(setupResult.code, setupResult.err).toBe(0);
  expect(a.org.store.getProject(id)?.pmAgentId).toBeNull();
  expect(a.org.store.listPrincipals().some(p => p.role === 'pm')).toBe(false);
  await a.restart();
  a.turns.mockClear();
  const r = await a.cli('run', 'do it', '--project', id);
  expect(r.code, r.err).toBe(0);
  expect(a.turns.mock.calls.map(([c]) => c.hostSessionId)).toEqual(['test:' + id + '/writer']);
  const consult = await a.cli('consult', id, 'read this', '--worker', id + '/writer');
  expect(consult.code, consult.err).toBe(0);
  expect(consult.data.deliveries[0].assignee).toBe(id + '/writer');
  a.turns.mockImplementationOnce(async () => {
    a.handoff('chief', { action: 'delegate', projectId: id, title: 'direct', assignee: id + '/writer',
      requestedWorkerIds: [id + '/critic'], reviewerWorkerId: 'critic' });
  });
  const peer = await a.cli('auto', 'work together');
  expect(peer.code, peer.err).toBe(0);
  expect(peer.data.deliveries).toHaveLength(1);
  expect(a.turns.mock.calls.slice(-2).map(([c]) => c.hostSessionId)).toEqual(['test:' + id + '/writer', 'test:' + id + '/critic']);
  expect(a.org.store.getPrincipal(id + '/critic')?.active).toBe(false);
});

it('runs the configured peer pair with no PM, including after reload', async () => {
  const a = await setup(true);
  const plan = JSON.parse(teamPlan);
  plan.projects.web.pm = null;
  plan.projects.web.collaboration.mode = 'peer';
  a.propose(JSON.stringify(plan));
  const ret = await a.cli('setup', 'no pm', '--json');
  expect(ret.code, ret.err).toBe(0);
  await a.restart();
  a.turns.mockClear();
  const result = await a.cli('run', 'paired', '--project', 'web');
  expect(result.code, result.err).toBe(0);
  expect(a.turns.mock.calls.map(([c]) => c.hostSessionId)).toEqual(['test:web/gpt','test:web/gemini']);
  const direct = await a.cli('run', 'individual', '--project', 'web', '--worker', 'gemini');
  expect(direct.code, direct.err).toBe(0);
  expect(a.turns.mock.calls.slice(2).map(([c]) => c.hostSessionId)).toEqual(['test:web/gemini']);
});

it('explains a missing AGY sandbox to a trusted Chief and persists the reason without starting a turn', async () => {
  const a = await setup(true);
  expect((await a.cli('trust', 'trusted')).code).toBe(0);
  a.open.mockImplementationOnce(async input => {
    evaluateIsolationCapabilities({
      engineKind: 'agy-acp', engineVersion: '1.5.9999', platform: 'darwin', sandboxRequested: false, settingsProfileIsolated: true,
      cwd: input.cwd, fileScope: input.principal.fileScope, requestedIsolationMode: 'write-sandboxed',
      steer: true, interactiveApproval: true,
    });
    throw new Error('Expected disabled sandbox to be rejected');
  });
  const result = await a.cli('auto', 'test startup', '--json');
  expect(result.code, result.err).toBe(1);
  const {startupError} = result.data.deliveries[0];
  expect(startupError).toContain('AGY');
  expect(startupError).toContain('隔离');
  expect(startupError).toContain('未发送给模型');
  expect(startupError).toContain('agora doctor');
  expect(commandReceipt(['auto'], result.out)).toContain(startupError);
  expect(a.turns).not.toHaveBeenCalled();
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  expect(a.org.store.listAttempts()).toHaveLength(1);
  await a.restart();
  expect(a.org.buildWorkspaceSnapshot().tasks[0]).toMatchObject({status: 'failed', startupError});
  const history = conversationPage('chief', a.org.store.listEventsAfter(0, 100));
  expect(history.filter(line => line.text === startupError)).toHaveLength(1);
  const repeat = await a.cli('run', '--wave', result.data.waveId);
  expect(repeat.data.deliveries[0].startupError).toBe(startupError);
  expect(a.turns).not.toHaveBeenCalled();
  a.propose('recovered');
  const next = await a.cli('auto', 'new request', '--json');
  expect(next.code).toBe(0);
  expect(next.data.deliveries[0].startupError).toBeUndefined();
  expect(a.turns).toHaveBeenCalledTimes(1);
});

it('reports session startup errors on the conversation path without echoing private engine details', async () => {
  const a = await setup(true);
  a.open.mockRejectedValueOnce(new AdapterCapabilityError('agy-acp', 'private initialization details'));
  const result = await a.cli('chat', 'check', '--json');
  expect(result.code).toBe(1);
  expect(result.data.reason).toBe('session_start_failed');
  expect(commandReceipt(['chat'], result.out)).toContain('AGY');
  expect(result.out + result.err).not.toContain('private initialization details');
  expect(a.turns).not.toHaveBeenCalled();
});

it('uses an ordinary reply for single-turn delivery and never fabricates a passing check', async () => {
  const a = await setup(true);
  a.turns.mockImplementation(async ctx => {
    expect(ctx.hostSessionId).toBe('test:chief');
    ctx.emit({ type:'turn.completed', hostSessionId:ctx.hostSessionId, turnId:ctx.turnId, timestamp: Date.now(), finalText:'finished locally' });
  });
  const out = await a.cli('run','fix one detail');
  expect(out.code, out.err).toBe(0);
  expect(out.data.totalTurnsUsed).toBe(1);
  expect(a.org.store.listArtifacts()[0]).toMatchObject({verdict:'delivered',verdictBy:null,checksPassed:null,evidence:'finished locally'});
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  const root = a.org.store.getSetting('root');
  expect(a.open.mock.calls[0]![0].principal.fileScope.writableRoots).toEqual([root]);
  expect(a.open.mock.calls[0]![0].systemPrompt).toContain('区分方案获认可、已实施、已验证');
  expect(commandReceipt(['run'], out.out, 'chief')).toBe('');
  const analysis = await a.cli('run','inspect one detail','--read-only');
  expect(analysis.code, analysis.err).toBe(0);
  expect(a.open.mock.calls.at(-1)![0].permissionMode).toBe('plan');
  expect(a.open.mock.calls.at(-1)![0].principal.fileScope.writableRoots).toEqual([]);
});

it('requires a separate verdict on request, even if the author only gave a final answer', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async c => c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId,
    timestamp:Date.now(), finalText:'report for inspection'}));
  const result = await a.cli('run', 'report', '--project', 'p','--review','required');
  expect(result.code, result.err).toBe(0);
  expect(a.turns.mock.calls.map(([c]) => c.hostSessionId)).toEqual(['test:p/pm','test:chief']);
  expect(result.data.deliveries[0].verdict).toBe('accepted');
  expect((await a.cli('run','bad','--project','p','--review','bad')).code).toBe(1);
});

it('can have the PM check a root task without a planning turn and never lets the author self-review', async () => {
  const a = await setup(true);
  a.propose('ready to review');
  const result = await a.cli('run','report','--review','required');
  expect(result.code,result.err + result.out).toBe(0);
  expect(a.turns.mock.calls.map(([c]) => c.hostSessionId)).toEqual(['test:chief','test:main/pm']);
  expect(result.data.deliveries[0].verdict).toBe('accepted');
});

it('registers two questions as one wait, resumes once, and never wakes a recipient just to read a note', async () => {
  const a = await setup();
  const authority = new AgentTokenAuthority('collaboration-test');
  const router = new RoleScopedMcpRouter(a.org, authority);
  const calls: string[] = [];
  const errors: unknown[] = [];
  const ask = (id: string, args: Record<string,unknown>) => router.callTool(authority.issue(a.org.store.getPrincipal(id)!),
    'agora_collaborate',args);
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    calls.push(id);
    try {
      if (id === 'p/pm' && calls.length === 1) {
        ask(id,{ action:'spawn', agent:'helper' });
        ask(id,{ action:'message', agent:'helper', text:'Only a note' });
        const request = { action:'ask', commandId:'request', agents:['named','helper'], text:'check' };
        expect(ask(id,request)).toMatchObject({replayed:false});
        expect(ask(id,request)).toMatchObject({replayed:true});
      } else if (id === 'p/pm') {
        expect(c.prompt).toContain('result-p/helper');
        expect(c.prompt).toContain('result-p/named');
      } else {
        expect(c.prompt).toContain('只读');
        expect(() => ask(id,{action:'ask',agent:'pm',text:'recursive'})).toThrow();
      }
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'result-' + id});
    } catch(err) { errors.push(err);throw err; }
  });
  const out = await a.cli('run','check','--project','p');
  expect(errors).toEqual([]);
  expect(out.code, out.err).toBe(0);
  expect(calls).toHaveLength(4);
  expect(calls.filter(id => id === 'p/pm')).toHaveLength(2);
  expect(a.org.store.listWaitGroups()).toHaveLength(1);
  const receipt = commandReceipt(['run'], out.out, 'p/pm');
  expect(receipt).toContain('已汇总 2 份协作结果');
  expect(receipt).not.toContain('result-p/helper');
  const detail = out.data.deliveries.find((d: {assignee: string}) => d.assignee === 'p/helper');
  expect(detail.parentTaskId).toBeTruthy();
  expect(commandReceipt(['run','--json'], out.out)).toContain('result-p/helper');
  const report = await a.cli('task', 'report', detail.taskId);
  expect(report.code, report.err).toBe(0);
  expect(commandReceipt(['task','report',detail.taskId], report.out)).toContain('result-p/helper');
  expect((await a.cli('task','report','missing')).code).toBe(1);
  expect(a.turns).toHaveBeenCalledTimes(4);
});

it('routes @member to a real worker, reports counters per engine and keeps an explicit read-only boundary', async () => {
  const a = await setup();
  a.turns.mockImplementation(async c => {
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'review notes',
      usage:{turnUsage:{inputTokens:100,outputTokens:10,cachedInputTokens:72},sessionCumulativeUsage:{inputTokens:5000},contextUsedTokens:130}});
  });
  const r = await a.cli('auto', '@named give me an overview');
  expect(r.code, r.err).toBe(0);
  expect(r.data.deliveries).toMatchObject([{assignee:'p/named', verdict:'delivered'}]);
  await a.cli('run','--read-only','@p/named describe the change');
  const request = a.open.mock.calls.at(-1)![0];
  expect(request.permissionMode).toBe('plan');
  expect(request.principal.fileScope.writableRoots).toEqual([]);
  expect(a.org.buildWorkspaceSnapshot().usage).toMatchObject({turns:2,
    engines:{'codex-app-server':{inputTokens:200,outputTokens:20,cachedInputTokens:144}}});
  const unknown = await a.cli('auto','@unknown run');
  expect(unknown.code).not.toBe(0);
  expect(a.turns.mock.calls).toHaveLength(2);
});

it('grants trusted inline Chief work only under its own lock and reuses only approved clean host checks', async () => {
  const a = await setup(true);
  const root = dirname(a.configFile);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio:'pipe' });
  git('init','-b','main');
  writeFileSync(join(root,'.gitignore'), 'state.sqlite*\n*.sock\n/s\n');
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{verify:'node -e "console.log(123)"'}}));
  git('add','.');
  git('-c','user.name=Tester','-c','user.email=local@example.invalid','commit','-m','initial');
  const result = await a.cli('trust','trusted','--checks');
  expect(result.code,result.err).toBe(0);
  expect(result.data.checks).toContain('verify');
  const checks: unknown[] = [];
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c => {
    try {
      const who = a.org.store.getPrincipal('chief')!;
      expect(a.org.lockManager.inspect(root)?.holderAgentId).toBe('chief');
      expect((await a.cli('trust','autonomous')).code).not.toBe(0);
      await expect(a.org.verifyCurrentTask(who, 'anything')).rejects.toThrow();
      checks.push(await a.org.verifyCurrentTask(who, 'verify'));
      checks.push(await a.org.verifyCurrentTask(who, 'verify'));
      writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{verify:'node -e "console.log(234)"'}}));
      await expect(a.org.verifyCurrentTask(who, 'verify')).rejects.toThrow();
    } catch(e) { failures.push(e); }
    c.emit({ type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'finished' });
  });
  const r = await a.cli('auto','perform the change');
  expect(failures).toEqual([]);
  expect(r.code, r.err).toBe(0);
  expect(a.open.mock.calls[0]![0]).toMatchObject({workspaceTrust:'trusted',permissionMode:'yolo'});
  expect(checks).toMatchObject([{ok:true},{ok:true,reused:true}]);
  expect(a.org.store.listArtifacts().at(-1)?.checksPassed).toBeNull();
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  expect(a.org.buildWorkspaceSnapshot().tasks[0]?.lastCheck).toMatchObject({name:'verify',ok:true,reused:true});
  expect((await a.cli('trust','strict')).code).toBe(0);
});

it('uses disjoint real directories for two writers without preparing any worktrees', async () => {
  const a = await setup();
  const root = realpathSync(a.repo);
  const git = (...args: string[]) => execFileSync('git', args, {cwd: root, stdio: 'pipe'});
  git('init','-b','main');
  git('-c','user.name=Tester','-c','user.email=local@example.invalid','commit','--allow-empty','-m','initial');
  const {store} = a.org;
  const {waveId} = store.createWave({goal:'independent edits',budget:a.org.config.runtime.waveBudget});
  const delegate = (scopeDir: string, assignee: string) => a.handoff('chief', {
    action:'delegate', waveId, projectId:'p', assignee, title:scopeDir, scopeDir,
    requestedWorkerIds: assignee === 'p/extra' ? [assignee] : undefined,
  });
  expect(() => delegate('..','p/named')).toThrow();
  expect(() => delegate('.git','p/named')).toThrow();
  for (const name of ['named','extra']) {
    mkdirSync(join(root,name));
    delegate(name,'p/' + name);
  }
  a.turns.mockImplementation(async c => {
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), finalText:'done'});
  });
  const res = await a.cli('run','--wave',waveId);
  expect(res.code, res.err + res.out).toBe(0);
  const paths = a.open.mock.calls.map(([opts]) => opts.principal.fileScope.writableRoots);
  expect(paths).toHaveLength(2);
  expect(paths).toContainEqual([join(root,'named')]);
  expect(paths).toContainEqual([join(root,'extra')]);
  expect(store.listWorktreeRecords()).toHaveLength(0);
  expect(store.listDirectoryLocks()).toHaveLength(0);
});

it('binds bulk review access to the scheduled items and the live review credential', async () => {
  const a = await setup(true);
  const {store} = a.org;
  const auth = new AgentTokenAuthority('test-review-authority', p => a.org.activeReview(p.agentId)?.session);
  const router = new RoleScopedMcpRouter(a.org, auth);
  const principal = store.getPrincipal('chief')!;
  const regular = auth.issue(principal);
  const {waveId} = store.createWave({goal:'review',budget:a.org.config.runtime.waveBudget});
  const evidence = 'report "line"\n'.repeat(490);
  const ids = Array.from({length:5}, (_,i) => {
    const t = store.createTask({waveId, projectId:'main', status:'awaiting_review', title:'report',
      assignee:'main/pm', acceptor:'chief', acceptanceCriteria:'validate report ' + i});
    const att = store.createAttempt({taskId:t.taskId, taskRevision:1, executorAgentId:'main/pm', turnId:'source-' + i});
    store.updateAttemptStatus(att.attemptId, 'succeeded');
    return store.createArtifact({taskId:t.taskId, attemptId:att.attemptId, kind:'report',
      versionRef:'version-'+i, evidence, checksPassed:true}).artifactId;
  });
  let previous = '';
  const errors: unknown[] = [];
  a.turns.mockImplementation(async ctx => {
    try {
      expect(ctx.prompt.length).toBeLessThanOrEqual(8192);
      const token = auth.issue(principal);
      expect(() => router.listToolsForToken(regular)).toThrow();
      if (previous) expect(() => router.listToolsForToken(previous)).toThrow();
      previous = token;
      const tools = router.listToolsForToken(token).map(t => t.name);
      expect(tools.sort()).toEqual(['agora_context','agora_handoff']);
      const call = (name:string, input:Record<string,unknown>) => router.callTool(token,name,input);
      expect(() => call('agora_manage_project',{action:'list'})).toThrow();
      expect(() => call('agora_more',{name:'agora_manage_project'})).toThrow();
      expect(() => call('agora_context',{})).toThrow();
      const batch = a.org.activeReview('chief')!.artifactIds;
      const outside = ids.find(id => !batch.includes(id))!;
      const read = (id:string) => call('agora_context',{evidenceRef:id});
      const approve = (artifactId:string) => call('agora_handoff',{action:'review_artifact',artifactId,verdict:'accepted'});
      expect(() => read(outside)).toThrow();
      expect(() => approve(outside)).toThrow();
      for (const id of batch) {
        expect(ctx.prompt).toContain(id);
        expect(read(id)).toMatchObject({artifactId:id,evidence});
        approve(id);
        expect(() => read(id)).toThrow();
      }
    } catch (e) { errors.push(e); throw e; }
  });
  const result = await a.cli('run','--wave',waveId);
  expect(errors).toEqual([]);
  expect(result.code, result.err + result.out.slice(0,250)).toBe(0);
  expect(a.turns).toHaveBeenCalledTimes(2);
  expect(() => router.listToolsForToken(previous)).toThrow();
});

it('starts background requests before the caller yields and returns completed work without another model turn', async () => {
  const a = await setup();
  const order: string[] = [];
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    order.push(id);
    try {
      if (id === 'p/named') {
        const call = (args:Record<string,unknown>) => a.collaborate(id,args);
        call({action:'spawn', agent:'assistant'});
        call({action:'message', agent:'chief', text:'progress note'});
        call({action:'share', itemId:'plan', revision:0, patch:{choice:'A', keep:'kept'}});
        const bg = call({action:'review', agent:'assistant', itemId:'plan', text:'check plan', wait:false});
        expect(bg.waiting).toBe(false);
        expect(a.org.store.listWaitGroups()).toHaveLength(0);
        await vi.waitFor(() => expect(a.org.store.getTask(bg.taskIds[0]!)?.status).toBe('succeeded'),{timeout:2000});
        expect(call({action:'wait', taskIds:bg.taskIds}).results?.[0]?.evidence).toContain('verified');
        expect(() => call({action:'share',itemId:'plan',revision:1,patch:{choice:'stale'}})).toThrow();
        expect(call({action:'share',itemId:'plan'})).toMatchObject({revision:2,content:{choice:'B',keep:'kept'}});
        order.push('continued');
      } else {
        expect(c.prompt).toContain('plan');
        expect(c.prompt).not.toContain('kept');
        const item = a.collaborate(id, {action:'share',itemId:'plan'});
        expect(item.content?.choice).toBe('A');
        a.collaborate(id,{action:'share',itemId:'plan',revision:item.revision,patch:{choice:'B'}});
        expect(() => a.collaborate(id,{action:'review',agent:'pm',text:'edit',fix:true})).toThrow();
        expect(() => a.collaborate(id,{action:'ask',agent:'named',text:'cycle'})).toThrow();
      }
    } catch (err) { failures.push(err); throw err; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'verified'});
  });
  const result = await a.cli('run','review plan','--project','p','--worker','named');
  expect(failures).toEqual([]);
  expect(result.code, result.err).toBe(0);
  expect(order).toEqual(['p/named','p/assistant','continued']);
  expect(a.org.store.listWaitGroups()).toHaveLength(0);
  expect(a.org.store.getPrincipal('p/assistant')?.active).toBe(false);
  expect(a.org.store.listInboxDeliveries({recipientAgentId:'chief',status:'queued'})).toMatchObject([{body:'progress note'}]);
  await a.restart();
  const tasks = a.org.store.listTasks();
  expect(tasks[1]).toMatchObject({helper:{parent:tasks[0]!.taskId,background:true,action:'review'},readOnly:true,delivery:'auto'});
});

it('lets a Worker engage another Worker directly, wait later and request fixes in a narrower directory', async () => {
  const a = await setup();
  mkdirSync(join(a.repo,'ui'));
  const calls: string[] = [], errors: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    calls.push(id);
    try {
      if (calls.length === 1) a.collaborate(id,{action:'delegate',agent:'named',text:'implement'});
      else if (id === 'p/named' && calls.length === 2) {
        a.collaborate(id,{action:'spawn',agent:'helper'});
        const bg = a.collaborate(id,{action:'review',agent:'helper',scopeDir:'ui',fix:true,wait:false,text:'fix'});
        expect(() => a.collaborate(id,{action:'wait',taskIds:[a.org.store.listTasks()[0]!.taskId]})).toThrow();
        a.collaborate(id,{action:'wait',taskIds:bg.taskIds});
      } else if (id === 'p/helper') {
        expect(a.open.mock.calls.at(-1)![0].principal.fileScope.writableRoots).toEqual([realpathSync(join(a.repo,'ui'))]);
        expect(() => a.collaborate(id,{action:'delegate',agent:'pm',text:'circular'})).toThrow();
        a.collaborate(id,{action:'spawn',agent:'second'});
        expect(() => a.collaborate(id,{action:'delegate',agent:'second',scopeDir:'.',text:'outside'})).toThrow();
        expect(() => a.collaborate(id,{action:'spawn',agent:'p/../other'})).toThrow();
      } else expect(c.prompt).toContain('completed-');
    } catch (e) { errors.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'completed-'+id});
  });
  const result=await a.cli('run','implement and check','--project','p');
  expect(errors).toEqual([]);
  expect(result.code,result.err).toBe(0);
  expect(calls).toEqual(['p/pm','p/named','p/helper','p/named','p/pm']);
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  expect(a.org.store.listWorktreeRecords()).toHaveLength(0);
});

it('allows a trusted ordinary reviewer to test a clean snapshot without writing the original checkout', async () => {
  const a = await setup(true);
  const root = dirname(a.configFile);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-b','main');
  writeFileSync(join(root,'.gitignore'),'state.sqlite*\n/s\n*.sock\n/dist/\n');
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{
    test:'node -e "require(\'fs\').mkdirSync(\'dist\'); console.log(123)"',
    build:'node -e "process.exit(2)"',
  }}));
  git('add','.'); git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','base');
  const version=git('rev-parse','HEAD');
  expect((await a.cli('trust','trusted','--checks')).code).toBe(0);
  const errors:unknown[]=[];
  const auth=new AgentTokenAuthority('review-checked-snapshot');
  const router=new RoleScopedMcpRouter(a.org,auth);
  const seen: string[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    try{
      seen.push(id);
      if(seen.length===1) {
        a.collaborate(id,{action:'spawn',agent:'expert'});
        a.collaborate(id,{action:'review',agent:'expert',text:'check this version'});
      } else if (id==='main/expert') {
        expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
        const token=auth.issue(a.org.store.getPrincipal(id)!);
        expect(router.listToolsForToken(token).map(t=>t.name)).toContain('agora_check');
        const check=(name:string)=>router.callTool(token,'agora_check',{name}) as Promise<unknown>;
        await expect(check('test')).resolves.toMatchObject({ok:true,version,isolated:true});
        await expect(check('test')).resolves.toMatchObject({ok:true,version,reused:true});
        await expect(check('build')).resolves.toMatchObject({ok:false,version});
        expect(existsSync(join(root,'dist'))).toBe(false);
        writeFileSync(join(root,'local-change.txt'),'work in progress');
        await expect(check('test')).rejects.toThrow('干净');
      } else expect(c.prompt).toContain('build failed');
    } catch(e) { errors.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'build failed'});
  });
  const result=await a.cli('run','inspect');
  expect(errors).toEqual([]);
  expect(result.code,result.err).toBe(0);
  expect(seen).toEqual(['chief','main/expert','chief']);
  expect(git('rev-parse','HEAD')).toBe(version);
  expect(a.org.store.listWorktreeRecords()).toHaveLength(0);
});

it('preserves Git evidence and active task state without resending history during UI refresh', async () => {
  const a = await setup(true);
  const root = dirname(a.configFile);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'test');
  git('init', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), 'state.sqlite*\n/s\n*.sock\n');
  git('add', '.gitignore');
  commit();
  const file = 'with space.txt';
  const report = 'result '.repeat(800);
  a.turns.mockImplementationOnce(async c => {
    writeFileSync(join(root, file), 'v1');
    git('add', file);
    commit();
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: report });
  });
  const result = await a.cli('run', 'write file');
  expect(result.code, result.err).toBe(0);
  expect(a.org.store.listArtifacts()[0]).toMatchObject({
    verdict: 'delivered', kind: 'git_commit', versionRef: git('rev-parse', 'HEAD'), evidence: expect.stringContaining(file),
  });
  const client = new AgoraDaemonClient(a.socketPath);
  try {
    const full = await client.getSnapshot('test');
    const { snapshot } = await client.attach({ workspaceId: 'test', view: 'tui', subscribe: false });
    const refresh = await client.getSnapshot('test', 'tui');
    expect(snapshot.recentTurnOutputs).toEqual(full.recentTurnOutputs);
    expect(snapshot.recentTurnOutputs?.[0]?.text).toContain('result');
    expect(refresh.tasks).toEqual(full.tasks);
    expect(refresh.tasks[0]).toMatchObject({ fileCount: 1, deliveryState: 'delivered' });
    expect(refresh).toMatchObject({ recentTurnOutputs: [], messages: [], artifacts: [], waves: [] });
    expect(JSON.stringify(refresh).length).toBeLessThan(JSON.stringify(full).length / 2);
  } finally { client.close(); }
});
