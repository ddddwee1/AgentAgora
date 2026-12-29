import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { ManualClock, UserWorkspace, openWorkspace } from '@agora/core';
import { AgoraDaemonClient, routeWorkspace } from '@agora/daemon';
import { DaemonRpcRequestSchema, formatUserActorKey, type PersistentWorkspaceEvent, type WorkspaceSnapshot } from '@agora/protocol';
import { runCli } from '../commands.js';
import { classifyTuiEventRefresh, TuiStreamStore } from '../tui/index.js';
import { commandReceipt } from '../tui/results.js';

function makeSnapshot(needsReconciliation = 0): WorkspaceSnapshot {
  return {
    workspaceId: 'ws-tui-m2',
    daemonEpoch: 1,
    snapshotSeq: 10,
    capturedAt: 1000,
    scheduler: {
      interaction: { active: 0, limit: 3 },
      execution: { active: 0, limit: 4 },
      residentProcesses: 0,
      maxResidentProcesses: 10,
      waitingDependency: 0,
      pendingUserInputs: 0,
      quotaWaiting: 0,
      needsReconciliation,
    },
    waves: [],
    tasks: [],
    waitGroups: [],
    dependencies: [],
    artifacts: [],
    userInputs: [],
    executionIntents: [],
    messages: [],
    recentTurnOutputs: [],
    principals: [],
    residentAgentIds: [],
  };
}

function makeEvent(seq: number, eventType: string, payload: Record<string, unknown> = {}): PersistentWorkspaceEvent {
  return {
    workspaceSeq: seq,
    daemonEpoch: 1,
    workspaceId: 'ws-tui-m2',
    eventType,
    payload,
    createdAt: seq * 1000,
  };
}

describe('M2 TUI reconciliation.completed refresh', () => {
  it('refreshes snapshot evidence, actions and pending counts when control events arrive', () => {
    for (const event of ['reconciliation.required','reconciliation.completed','reconciliation.evidence_updated',
      'reconciliation.conflict','reconciliation.stopping','approval.answered','task.source_read'])
      expect(classifyTuiEventRefresh(event)).toBe('snapshot');
    expect(classifyTuiEventRefresh('channel.message')).toBe('none');
  });

  it('updates TuiStreamStore needsReconciliation counter and emits priority refresh on reconciliation.completed', () => {
    const store = new TuiStreamStore(makeSnapshot(0));
    let renders = 0;
    const unsub = store.subscribe(() => {
      renders++;
    });
    try {
      store.ingestPersistentEvent(makeEvent(11, 'reconciliation.required', { intentId: 'ei-1' }));
      store.ingestPersistentEvent(makeEvent(12, 'reconciliation.required', { intentId: 'ei-2' }));
      expect(store.getViewState().scheduler.needsReconciliation).toBe(2);
      expect(renders).toBe(2);

      // Canonical `reconciliation.completed` decrements counter and triggers priority flush
      store.ingestPersistentEvent(makeEvent(13, 'reconciliation.completed', { intentId: 'ei-1' }));
      expect(store.getViewState().scheduler.needsReconciliation).toBe(1);
      expect(renders).toBe(3);

      store.ingestPersistentEvent(makeEvent(14, 'reconciliation.completed', { intentId: 'ei-2' }));
      expect(store.getViewState().scheduler.needsReconciliation).toBe(0);
      expect(renders).toBe(4);

      // Never underflows below 0
      store.ingestPersistentEvent(makeEvent(15, 'reconciliation.completed', { intentId: 'ei-extra' }));
      expect(store.getViewState().scheduler.needsReconciliation).toBe(0);
    } finally {
      unsub();
      store.stop();
    }
  });
});

describe('pause, resume, cancel and status in the command line', () => {
  it('routes each by the prefix of the number, end to end', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-cli-')));
    const root = join(dir, 'repo');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'init.txt'), 'init\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'CliTest', GIT_AUTHOR_EMAIL: 'cli@example.invalid',
        GIT_COMMITTER_NAME: 'CliTest', GIT_COMMITTER_EMAIL: 'cli@example.invalid' } }).trim();
    git('init', '-b', 'dev');
    git('add', '.');
    git('commit', '-m', 'init');
    const turns: string[] = [];
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        turns.push(ctx.hostSessionId.split(':')[1]!);
        const marker = /\[\[agora:done:[^\]]+\]\]/.exec(ctx.prompt)?.[0] ?? '';
        ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, finalText: 'ok\n' + marker, timestamp: 1 });
      },
    });
    const ws = openWorkspace({
      workspaceId: 'ws-cli-m2', rootDir: root, dbPath: join(dir, 'state.sqlite'), clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock, 'claude-code': mock },
    });
    const user = new UserWorkspace(ws);
    const methods: string[] = [];
    const connectSpy = vi.spyOn(AgoraDaemonClient.prototype, 'connect').mockResolvedValue();
    const closeSpy = vi.spyOn(AgoraDaemonClient.prototype, 'close').mockImplementation(() => {});
    const requestSpy = vi.spyOn(AgoraDaemonClient.prototype, 'request')
      .mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
        methods.push(method);
        const req = DaemonRpcRequestSchema.parse({ id: 1, method, params });
        const cmdId = typeof params.commandId === 'string' ? params.commandId : `cli-${Math.random().toString(36).slice(2)}`;
        return await routeWorkspace(req, ws, user, formatUserActorKey('cli'), cmdId, undefined, () => {}, () => {});
      });
    onTestFinished(async () => {
      connectSpy.mockRestore();
      closeSpy.mockRestore();
      requestSpy.mockRestore();
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const exec = async (...argv: string[]) => {
      let stdout = '', stderr = '';
      methods.length = 0;
      const code = await runCli([...argv, '--socket', '/tmp/mock.sock', '--workspace', 'ws-cli-m2'], {
        stdout: (t) => { stdout += t; },
        stderr: (t) => { stderr += t; },
      });
      return { code, stdout, stderr, methods: [...methods] };
    };
    const goal = (title: string) => {
      const wave = ws.store.createWave({ goal: title });
      const task = ws.store.createTask({ waveId: wave.waveId, projectId: 'main', title, assignee: 'chief', acceptanceCriteria: 'ok' });
      return { waveId: wave.waveId, taskId: task.taskId };
    };

    // A task: paused, then resumed and followed to the end of its goal.
    const one = goal('one');
    expect(await exec('pause', one.taskId)).toMatchObject({ code: 0, methods: ['task.pause'] });
    expect(ws.store.getTask(one.taskId)?.status).toBe('paused');
    const resumed = await exec('resume', one.taskId);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.methods).toEqual(['task.unpause']);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ waveId: one.waveId, status: 'succeeded', exitCode: 0 });
    expect(turns).toEqual(['chief']);
    expect(await exec('status', one.taskId)).toMatchObject({ code: 0, methods: ['task.report'] });
    const summary = await exec('status', one.waveId);
    expect(summary.methods).toEqual(['wave.summary']);
    expect(JSON.parse(summary.stdout)).toMatchObject({ waveId: one.waveId, status: 'succeeded' });

    // A goal: paused as a whole, then resumed and followed.
    const two = goal('two');
    expect(await exec('pause', two.waveId, '--seen', '0')).toMatchObject({ code: 0, methods: ['wave.control'] });
    expect(await exec('resume', two.waveId, '--seen', '0')).toMatchObject({ code: 1, methods: ['wave.control'] });
    expect(await exec('resume', two.waveId, '--seen', '-1')).toMatchObject({ code: 1, methods: [] });
    expect(await exec('resume', two.taskId, '--seen', '1')).toMatchObject({ code: 1, methods: [] });
    expect(ws.store.goalControl(two.waveId).paused).toBe(true);
    const going = await exec('resume', two.waveId, '--seen', '1');
    expect(going.code, going.stderr).toBe(0);
    expect(going.methods).toEqual(['wave.control', 'wave.run']);
    expect(ws.store.goalControl(two.waveId).paused).toBe(false);
    expect(JSON.parse(going.stdout)).toMatchObject({ waveId: two.waveId, status: 'succeeded' });
    expect(turns).toEqual(['chief', 'chief']);

    // Cancelling a task, then a goal.
    const three = goal('three');
    expect(await exec('cancel', three.taskId)).toMatchObject({ code: 0, methods: ['task.cancel'] });
    expect(ws.store.getTask(three.taskId)?.status).toBe('cancelled');
    const four = goal('four');
    expect(await exec('cancel', four.waveId)).toMatchObject({ code: 0, methods: ['wave.cancel'] });
    expect(ws.store.getWave(four.waveId)?.status).toBe('cancelled');
    expect(turns).toHaveLength(2);

    // Anything but one number of either kind is refused before a request goes out.
    for (const args of [['pause', 'abc'], ['resume', one.waveId, one.taskId], ['cancel'], ['status', 'goal-1'], ['resume', 'wave-']]) {
      const refused = await exec(...args);
      expect(refused).toMatchObject({ code: 1, methods: [] });
      expect(refused.stderr).toContain('<目标编号 wave-…|任务编号 task-…>');
    }
  });

  it('[R3-NEW-P1-3] renders an unknown delivery to a member with pending-reconciliation semantics and messageId (never 已送达)', () => {
    const unknownOut = commandReceipt(
      ['auto', '@p1/lead late-override'],
      JSON.stringify({ agentId: 'p1/lead', status: 'unknown', messageId: 'msg-unk-42' }),
    );
    expect(unknownOut).toContain('p1/lead');
    expect(unknownOut).toMatch(/未知|待核对/);
    expect(unknownOut).toContain('msg-unk-42');
    expect(unknownOut).not.toContain('已通知');
    expect(unknownOut).not.toContain('已送达');

    const acceptedOut = commandReceipt(
      ['auto', '@p1/lead ok'],
      JSON.stringify({ agentId: 'p1/lead', status: 'accepted', messageId: 'msg-acc-1' }),
    );
    expect(acceptedOut).toContain('已送达');

    const nextTurnOut = commandReceipt(
      ['auto', '@p1/lead later'],
      JSON.stringify({ agentId: 'p1/lead', status: 'next_turn', messageId: 'msg-next-1' }),
    );
    expect(nextTurnOut).toContain('将在下一轮送达');
    expect(nextTurnOut).not.toContain('已送达');
  });
});
