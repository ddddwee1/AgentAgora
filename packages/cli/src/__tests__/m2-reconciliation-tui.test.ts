import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { ManualClock, UserWorkspace, openWorkspace } from '@agora/core';
import { AgoraDaemonClient, routeWorkspace } from '@agora/daemon';
import { DaemonRpcRequestSchema, formatUserActorKey, type PersistentWorkspaceEvent, type WorkspaceSnapshot } from '@agora/protocol';
import { parseFlags, runCli } from '../commands.js';
import { help } from '../user-commands.js';
import { classifyTuiEventRefresh, TuiStreamStore } from '../tui/index.js';
import { commandReceipt } from '../tui/results.js';

function makeSnapshot(needsReconciliation = 0): WorkspaceSnapshot {
  return {
    workspaceId: 'ws-tui-m2',
    daemonEpoch: 1,
    snapshotSeq: 10,
    capturedAt: 1000,
    scheduler: {
      chief: { active: 0, limit: 1 },
      pm: { active: 0, limit: 2 },
      worker: { active: 0, limit: 4 },
      residentProcesses: 0,
      maxResidentProcesses: 10,
      waitingDependency: 0,
      pendingApprovals: 0,
      pendingUserInputs: 0,
      quotaWaiting: 0,
      needsReconciliation,
    },
    waves: [],
    tasks: [],
    waitGroups: [],
    dependencies: [],
    externalDependencies: [],
    artifacts: [],
    approvals: [],
    userInputs: [],
    executionIntents: [],
    contracts: [],
    messages: [],
    recentTurnOutputs: [],
    principals: [],
    projects: [],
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

describe('M2 TUI reconciliation.completed refresh & legacy reconciliation.resolved compatibility', () => {
  it('classifies reconciliation.completed, legacy reconciliation.resolved, and reconciliation.required for status refresh', () => {
    expect(classifyTuiEventRefresh('reconciliation.required')).toBe('status');
    expect(classifyTuiEventRefresh('reconciliation.completed')).toBe('status');
    expect(classifyTuiEventRefresh('reconciliation.resolved')).toBe('status');
    expect(classifyTuiEventRefresh('reconciliation.evidence_updated')).toBe('status');
    expect(classifyTuiEventRefresh('worktree.operation_unknown')).toBe('snapshot');
    expect(classifyTuiEventRefresh('worktree.operation_reconciled')).toBe('snapshot');
    expect(classifyTuiEventRefresh('channel.message')).toBe('none');
  });

  it('updates TuiStreamStore needsReconciliation counter and emits priority refresh on both reconciliation.completed and reconciliation.resolved', () => {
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

      // Legacy `reconciliation.resolved` remains backward-compatible
      store.ingestPersistentEvent(makeEvent(14, 'reconciliation.resolved', { intentId: 'ei-2' }));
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

describe('M2 R2 CLI boolean switches, worktree operations/reconcile & inbox reconcile entries (P2-1, P2-2)', () => {
  it('parses promote and reconcile boolean switches before or after positional arguments and documents them in help', () => {
    expect(help).toContain('--persist-runtime-model');
    expect(help).toContain('--pin-runtime-model');
    expect(help).toContain('operations|reconcile');
    expect(help).toContain('--write-gen');
    expect(help).toContain('--confirmed-stopped');
    expect(help).toContain('inbox list|reconcile');
    expect(help).toContain('--generation');

    const prePersist = parseFlags(['worker', 'promote', '--persist-runtime-model', 'core', 'core/helper']);
    expect(prePersist.positionals).toEqual(['worker', 'promote', 'core', 'core/helper']);
    expect(prePersist.flags['persist-runtime-model']).toBe(true);

    const postPersist = parseFlags(['worker', 'promote', 'core', 'core/helper', '--persist-runtime-model']);
    expect(postPersist.positionals).toEqual(['worker', 'promote', 'core', 'core/helper']);
    expect(postPersist.flags['persist-runtime-model']).toBe(true);

    const prePin = parseFlags(['worker', 'promote', '--pin-runtime-model', 'core', 'core/helper']);
    expect(prePin.positionals).toEqual(['worker', 'promote', 'core', 'core/helper']);
    expect(prePin.flags['pin-runtime-model']).toBe(true);

    const postPin = parseFlags(['worker', 'promote', 'core', 'core/helper', '--pin-runtime-model']);
    expect(postPin.positionals).toEqual(['worker', 'promote', 'core', 'core/helper']);
    expect(postPin.flags['pin-runtime-model']).toBe(true);

    const recFlags = parseFlags([
      'worktree', 'reconcile', '--confirmed-stopped', 'wt-intent-1', '--action', 'confirm_aborted', '--write-gen', '3',
    ]);
    expect(recFlags.positionals).toEqual(['worktree', 'reconcile', 'wt-intent-1']);
    expect(recFlags.flags['confirmed-stopped']).toBe(true);
    expect(recFlags.flags.action).toBe('confirm_aborted');
    expect(recFlags.flags['write-gen']).toBe('3');
  });

  it('routes worker promote (pre/post flags), worktree operations/reconcile, and inbox list/reconcile end-to-end via runCli', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-cli-')));
    const root = join(dir, 'repo');
    const configFile = join(dir, 'agora.config.yaml');
    mkdirSync(join(root, 'app'), { recursive: true });
    writeFileSync(
      configFile,
      ['projects:', '  p:', '    rootDir: ./repo', '    worker: { adapter: codex-app-server, model: declaredW, effort: max }'].join('\n') + '\n',
    );
    writeFileSync(join(root, 'app/init.txt'), 'init\n');
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'CliTest',
          GIT_AUTHOR_EMAIL: 'cli@example.invalid',
          GIT_COMMITTER_NAME: 'CliTest',
          GIT_COMMITTER_EMAIL: 'cli@example.invalid',
        },
      }).trim();
    git('init', '-b', 'dev');
    git('add', '.');
    git('commit', '-m', 'init');

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
      },
    });
    const ws = openWorkspace({
      workspaceId: 'ws-cli-m2',
      rootDir: root,
      dbPath: join(dir, 'state.sqlite'),
      configFile,
      clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    const user = new UserWorkspace(ws);

    const connectSpy = vi.spyOn(AgoraDaemonClient.prototype, 'connect').mockResolvedValue();
    const closeSpy = vi.spyOn(AgoraDaemonClient.prototype, 'close').mockImplementation(() => {});
    const requestSpy = vi
      .spyOn(AgoraDaemonClient.prototype, 'request')
      .mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
        const req = DaemonRpcRequestSchema.parse({ id: 1, method, params });
        const cmdId = typeof params.commandId === 'string' ? params.commandId : `cli-${Math.random().toString(36).slice(2)}`;
        return await routeWorkspace(req, ws, user, formatUserActorKey('cli'), cmdId, null, undefined, () => {}, () => {});
      });

    onTestFinished(async () => {
      connectSpy.mockRestore();
      closeSpy.mockRestore();
      requestSpy.mockRestore();
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const exec = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runCli([...argv, '--socket', '/tmp/mock.sock', '--workspace', 'ws-cli-m2'], {
        stdout: (t) => { stdout += t; },
        stderr: (t) => { stderr += t; },
      });
      return { code, stdout, stderr };
    };

    // 1) worker promote with --persist-runtime-model BEFORE <project> <agent> AND --pin-runtime-model AFTER <project> <agent>
    const pm = ws.store.getPrincipal('p/pm')!;
    const wave = ws.store.createWave({ goal: 'cli promote', budget: ws.config.runtime.waveBudget });
    ws.ensureRequestedWorkers(wave.waveId, pm, ['p/h-pre', 'p/h-post'], {
      'p/h-pre': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
      'p/h-post': { engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' },
    });

    const promPre = await exec(['worker', 'promote', '--persist-runtime-model', 'p', 'p/h-pre']);
    expect(promPre.code).toBe(0);
    const promPost = await exec(['worker', 'promote', 'p', 'p/h-post', '--pin-runtime-model']);
    expect(promPost.code).toBe(0);
    expect(ws.config.projects.p?.workers?.['h-pre']).toEqual({ adapter: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' });
    expect(ws.config.projects.p?.workers?.['h-post']).toEqual({ adapter: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' });

    // 2) worktree operations + worktree reconcile via CLI
    const task = ws.store.createTask({
      waveId: wave.waveId,
      projectId: 'p',
      title: 'CLI worktree reconcile',
      assignee: 'p/pm',
      acceptor: 'chief',
      acceptanceCriteria: 'ok',
    });
    const { worktree: wt } = ws.worktreeManager.createWorktree(pm, 'cli-wt-1', {
      projectId: 'p',
      taskId: task.taskId,
      agentId: 'p/pm',
    });
    writeFileSync(join(wt.worktreePath, 'clash.txt'), 'wt\n');
    execFileSync('git', ['add', 'clash.txt'], { cwd: wt.worktreePath });
    execFileSync('git', ['commit', '-m', 'clash'], {
      cwd: wt.worktreePath,
      env: { ...process.env, GIT_AUTHOR_NAME: 'CliTest', GIT_AUTHOR_EMAIL: 'cli@example.invalid', GIT_COMMITTER_NAME: 'CliTest', GIT_COMMITTER_EMAIL: 'cli@example.invalid' },
    });
    writeFileSync(join(root, 'clash.txt'), 'untracked\n');
    let mergeErr: unknown;
    try {
      ws.worktreeManager.mergeWorktree(pm, 'cli-merge-fail', { worktreeId: wt.worktreeId });
    } catch (err) {
      mergeErr = err;
    }
    expect(mergeErr).toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

    const opsCli = await exec(['worktree', 'operations', wt.worktreeId, '--phase', 'unknown']);
    expect(opsCli.code).toBe(0);
    const opsJson = JSON.parse(opsCli.stdout) as { operations: Array<{ intentId: string; writeGeneration: number }> };
    expect(opsJson.operations).toHaveLength(1);
    const { intentId, writeGeneration } = opsJson.operations[0]!;

    const obsCli = await exec(['worktree', 'reconcile', intentId, '--action', 'observe', '--caller', 'p/pm']);
    expect(obsCli.code).toBe(0);
    expect(JSON.parse(obsCli.stdout).lockReleased).toBe(false);

    // Invalid action or missing write-gen MUST fail cleanly through CLI -> RPC!
    const badCli = await exec(['worktree', 'reconcile', intentId, '--action', 'confirm_aborted', '--caller', 'p/pm']);
    expect(badCli.code).toBe(1);

    rmSync(join(root, 'clash.txt'));
    const abortCli = await exec([
      'worktree', 'reconcile', intentId, '--action', 'confirm_aborted', '--write-gen', String(writeGeneration), '--caller', 'p/pm',
    ]);
    expect(abortCli.code).toBe(0);
    expect(JSON.parse(abortCli.stdout).lockReleased).toBe(true);
    expect(ws.lockManager.inspect(root)).toBeNull();
    expect(ws.lockManager.inspect(wt.worktreePath)).toBeNull();

    // 3) inbox list + inbox reconcile via CLI
    const { message } = ws.sendChannelMessage({
      scopeId: 'project:p',
      fromActor: formatUserActorKey('cli'),
      toAgentId: 'p/pm',
      body: 'cli-unknown-note',
    });
    ws.store.leaseSpecificInboxDelivery({
      messageId: message.messageId,
      recipientAgentId: 'p/pm',
      generation: 1,
      scope: 'project:p',
      turnLease: 'turn-lost',
      leaseAttemptId: 'coord:turn-lost',
    });
    ws.store.markInboxLeasesUnknown('turn-lost', 'simulated crash');

    const inboxListCli = await exec(['inbox', 'list', '--agent', 'p/pm', '--status', 'unknown']);
    expect(inboxListCli.code).toBe(0);
    expect(JSON.parse(inboxListCli.stdout).deliveries).toHaveLength(1);

    const inboxRecCli = await exec(['inbox', 'reconcile', message.messageId, 'p/pm', '--action', 'requeue']);
    expect(inboxRecCli.code).toBe(0);
    expect(JSON.parse(inboxRecCli.stdout).delivery.status).toBe('queued');
  });

  it('[R3-NEW-P1-3] renders message unknown delivery status with pending-reconciliation semantics and messageId (never 已送达)', () => {
    const unknownOut = commandReceipt(
      ['message', 'p1/pm', 'late-override'],
      JSON.stringify({ agentId: 'p1/pm', status: 'unknown', messageId: 'msg-unk-42', managerNotified: 'chief' }),
    );
    expect(unknownOut).toContain('p1/pm');
    expect(unknownOut).toMatch(/未知|待核对/);
    expect(unknownOut).toContain('msg-unk-42');
    expect(unknownOut).toContain('已通知 chief');
    expect(unknownOut).not.toContain('已送达');

    const acceptedOut = commandReceipt(
      ['message', 'p1/pm', 'ok'],
      JSON.stringify({ agentId: 'p1/pm', status: 'accepted', messageId: 'msg-acc-1' }),
    );
    expect(acceptedOut).toContain('已送达');

    const nextTurnOut = commandReceipt(
      ['message', 'p1/pm', 'later'],
      JSON.stringify({ agentId: 'p1/pm', status: 'next_turn', messageId: 'msg-next-1' }),
    );
    expect(nextTurnOut).toContain('将在下一轮送达');
    expect(nextTurnOut).not.toContain('已送达');
  });
});
