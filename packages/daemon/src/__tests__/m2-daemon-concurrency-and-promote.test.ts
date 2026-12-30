import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, UserWorkspace, openWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { formatUserActorKey, parseAgoraConfig, type AgentPrincipal, type ConcurrencyConfig } from '@agora/protocol';
import { AgoraDaemonServer } from '../daemon-server.js';
import { routeWorkspace } from '../workspace-routes.js';

function makeWorkspace(id: string, concurrency: ConcurrencyConfig, maxResidentProcesses: number) {
  const orch = new AgoraOrchestrator({
    workspaceId: id,
    dbPath: ':memory:',
    clock: new ManualClock(),
    config: parseAgoraConfig({ runtime: { concurrency, maxResidentProcesses } }),
    providers: {},
  });
  onTestFinished(async () => {
    await orch.shutdown();
  });
  return orch;
}

describe('M2 Daemon Multi-Workspace Concurrency Order-Independence', () => {

  it('gives explicit globalConcurrency and globalMaxResidentProcesses strict priority regardless of registration order', () => {
    for (const reversed of [false, true]) {
      const daemon = new AgoraDaemonServer({
        socketPath: '/tmp/unused-m2-explicit.sock',
        globalConcurrency: { interaction: 3, execution: 3 },
        globalMaxResidentProcesses: 4,
      });
      const small = makeWorkspace('ws-small', { interaction: 2, execution: 2 }, 2);
      const large = makeWorkspace('ws-large', { interaction: 8, execution: 8 }, 10);
      if (reversed) {
        daemon.registerWorkspace(large);
        daemon.registerWorkspace(small);
      } else {
        daemon.registerWorkspace(small);
        daemon.registerWorkspace(large);
      }
      const global = daemon.getGlobalScheduler()!;
      expect(global.getLimits()).toEqual({ interaction: 3, execution: 3 });
      expect(global.getMaxResidentProcesses()).toBe(4);
      expect(small.scheduler.getMaxResidentProcesses()).toBe(2);
      expect(large.scheduler.getMaxResidentProcesses()).toBe(4);

      // Large workspace is strictly bounded by explicit global worker cap (3), never expanding to 8!
      expect(large.scheduler.tryAcquireSlot({ pool: 'execution', leaseId: 'l1' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ pool: 'execution', leaseId: 'l2' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ pool: 'execution', leaseId: 'l3' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ pool: 'execution', leaseId: 'l4' })).toBe(false);

      // A directory has one writer, whichever workspace it works for.
      const targetDir = join(tmpdir(), 'agora-one-writer');
      const write = { targetDir, intentId: 'i', attemptId: 'a', taskId: 't', holderAgentId: 'w' };
      const { writeGeneration } = large.lockManager.acquire(write);
      expect(small.lockManager.inspect(targetDir)).toMatchObject({ workspaceId: 'ws-large', status: 'held' });
      expect(() => small.lockManager.acquire(write)).toThrow();
      large.lockManager.release(targetDir, writeGeneration);
      expect(small.lockManager.inspect(targetDir)).toBeNull();
    }
  });

  it.each([['first', false], ['last', true]])('takes the widest limits of its workspaces, also when the widest comes %s', (_, reversed) => {
    const daemon = new AgoraDaemonServer({ socketPath: '/tmp/unused-m2-widest.sock' });
    const wide = makeWorkspace('ws-wide', { interaction: 2, execution: 6 }, 8), narrow = makeWorkspace('ws-narrow', { interaction: 6, execution: 2 }, 3);
    for (const workspace of reversed ? [narrow, wide] : [wide, narrow]) daemon.registerWorkspace(workspace);
    expect(daemon.getGlobalScheduler()!.getLimits()).toEqual({ interaction: 6, execution: 6 });
    expect(daemon.getGlobalScheduler()!.getMaxResidentProcesses()).toBe(8);
    // Each keeps its own limits all the same.
    const taken = [wide, narrow].map(({ scheduler }, w) => Array.from({ length: 7 }, (_, i) => scheduler.tryAcquireSlot({ pool: 'execution', leaseId: `${w}-${i}` })).filter(Boolean).length);
    expect(taken).toEqual([6, 0]);
    expect(narrow.scheduler.getMaxResidentProcesses()).toBe(3);
  });

  it('lets only the operator at this machine confirm that an interrupted turn stopped, and changes nothing for anyone else', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-daemon-confirm-')));
    const root = join(dir, 'repo');
    mkdirSync(root, { recursive: true });
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: Date.now() });
      },
    });
    const ws = openWorkspace({
      workspaceId: 'ws-confirm', rootDir: root, dbPath: join(dir, 'state.sqlite'), clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    const user = new UserWorkspace(ws);
    // The goal would go on in the background after the confirmation. Here only the confirmation is looked at.
    let resumed = 0;
    user.run = (async () => { resumed++; return {}; }) as unknown as UserWorkspace['run'];
    onTestFinished(async () => {
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const router = new RoleScopedMcpRouter(ws, new AgentTokenAuthority('confirm-stopped-secret'));
    const { projectId, rootDir } = ws.store.project;
    const member: AgentPrincipal = {
      workspaceId: ws.workspaceId, agentId: 'w1', role: 'worker', projectId, generation: 1, allowedScopes: ['project:' + projectId],
      fileScope: { projectRoots: [rootDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [rootDir] },
    };
    ws.registerAgent(member, ws.resolveMemberModel(member));

    const wave = ws.store.createWave({ waveId: 'wv-confirm', goal: 'confirm a stop' });
    const child = ws.store.createTask({
      taskId: 't-confirm-c', waveId: wave.waveId, projectId, title: 'Child', assignee: 'w1', acceptanceCriteria: 'ok', status: 'succeeded',
    });
    const cAtt = ws.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'w1', turnId: 't-confirm-c' });
    ws.store.updateAttemptStatus(cAtt.attemptId, 'succeeded');
    const cArt = ws.store.createArtifact({ taskId: child.taskId, attemptId: cAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'EV' });
    ws.store.markArtifactDelivered(cArt.artifactId);
    const parent = ws.store.createTask({
      taskId: 't-confirm-p', waveId: wave.waveId, projectId, title: 'Parent', assignee: 'w1', acceptanceCriteria: 'ok',
      status: 'running', targetDir: rootDir,
    });
    ws.waitGroupEngine.join(parent, 't-confirm-orig', [ws.store.updateTask(child.taskId, { helper: { parent: parent.taskId, action: 'delegate' } })]);
    ws.waitGroupEngine.markOriginTurnEnded('t-confirm-orig');
    ws.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
    const ri = ws.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
    const msg = ws.sendChannelMessage({ scopeId: 'project:' + projectId, fromActor: 'agent:chief', toAgentId: 'w1', body: '[CONFIRM_MSG]' });

    // The store refuses to record the end of the dispatch: the task is held with its directory protected.
    const origUpdateEi = ws.store.updateExecutionIntent.bind(ws.store);
    ws.store.updateExecutionIntent = (id, patch) => {
      if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
      return origUpdateEi(id, patch);
    };
    await expect(
      ws.dispatchTaskAttempt(parent.taskId, { prompt: () => { throw new Error('boom'); }, resumeIntentId: ri.intentId }),
    ).rejects.toThrow(/SQLITE_BUSY/);
    ws.store.updateExecutionIntent = origUpdateEi;
    const ei = ws.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
    const held = () => {
      expect(ws.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
      expect(ws.store.getTask(parent.taskId)?.status).toBe('needs_reconciliation');
      expect(ws.lockManager.inspect(rootDir)?.status).toBe('reconciliation_protected');
      expect(ws.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
      expect(ws.store.getInboxDelivery(msg.message.messageId, 'w1')?.status).toBe('leased');
    };
    held();

    const taskId = parent.taskId;
    const previousSeq = ws.store.getLatestWorkspaceSeq();
    for (const actor of [formatUserActorKey('remote:' + 'a'.repeat(32)), formatUserActorKey('op')]) {
      const call = (method: string, params: Record<string, unknown>) => routeWorkspace({ id: 298, method, params } as never,
        ws, user, actor, 'web-' + method, router, () => {}, () => {});
      expect(() => call('task.inspect', { taskId })).toThrow(/本机/);
      expect(() => call('task.reference', { taskId, key: 'other' })).toThrow();
      expect(() => call('task.confirm_stopped', { taskId })).toThrow(/本机/);
      const panel = call('task.panel', { taskId }) as { interrupted: { intentId: string }[] };
      expect(panel).not.toHaveProperty('private');
      expect(panel.interrupted.map((i) => i.intentId)).toEqual([ei.intentId]);
      expect(JSON.stringify(panel)).not.toContain(rootDir);
    }
    expect(ws.store.getLatestWorkspaceSeq()).toBe(previousSeq);
    held();
    expect(resumed).toBe(0);

    const cli = formatUserActorKey('cli');
    const confirm = (commandId: string) => routeWorkspace({ id: 300, method: 'task.confirm_stopped', params: { taskId } } as never,
      ws, user, cli, commandId, router, () => {}, () => {}) as Promise<{ taskId: string; status: string }>;
    // Nothing had reached the engine: the task keeps its revision, and the resume and the message are handed over again.
    await expect(confirm('cmd-confirm')).resolves.toEqual({ taskId, status: 'paused' });
    expect(ws.store.getExecutionIntent(ei.intentId)?.status).toBe('reconciled');
    expect(ws.lockManager.inspect(rootDir)).toBeNull();
    expect(ws.store.getTask(taskId)).toMatchObject({ status: 'paused', revision: 1 });
    expect(ws.store.getResumeIntent(ri.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
    expect(ws.store.getInboxDelivery(msg.message.messageId, 'w1')).toMatchObject({ status: 'queued', turnLease: null });
    const settled = ws.store.listEventsAfter(previousSeq).filter((e) => e.eventType === 'reconciliation.completed');
    expect(settled.map((e) => e.payload)).toEqual([expect.objectContaining({ intentId: ei.intentId, taskId, again: true, actorKey: cli })]);
    expect(resumed).toBe(0);
    // The same command answers as before and starts nothing again. Nothing is left to confirm.
    await expect(confirm('cmd-confirm')).resolves.toEqual({ taskId, status: 'paused' });
    expect(resumed).toBe(0);
    await expect(ws.reconciliationManager.confirmStopped(cli, 'cmd-direct', taskId)).rejects.toThrow(/NOTHING_TO_CONFIRM|没有待确认/);
    expect(ws.store.listEventsAfter(previousSeq).filter((e) => e.eventType === 'reconciliation.completed')).toHaveLength(1);
  });
});
