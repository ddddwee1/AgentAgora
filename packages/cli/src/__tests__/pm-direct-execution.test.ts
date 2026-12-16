import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError, type StoredTask } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../commands.js';
import { TuiStreamStore } from '../tui/stream-store.js';

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  const socketPath = join(dir, 'a.sock');
  const rootDir = join(dir, 'p');
  const engineKind = 'scripted-mock';
  const clock = new ManualClock();
  const onTurn = vi.fn<ScriptedTurnHandler>(async () => {});
  const adapter = new ScriptedMockAdapter({ onTurn });
  const sessions = vi.spyOn(adapter, 'openSession');
  const orch = new AgoraOrchestrator({
    workspaceId: 'a', dbPath: join(dir, 'state.sqlite'), clock, providers: { [engineKind]: adapter },
    config: parseAgoraConfig({ runtime: { concurrency: { worker: 1 } } }),
  });
  const daemon = new AgoraDaemonServer({ socketPath });
  onTestFinished(async () => {
    await daemon.stop();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const chief: AgentPrincipal = {
    workspaceId: 'a', agentId: 'chief-1', role: 'chief', projectId: null, generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.registerAgent(chief, { engineKind });
  daemon.registerWorkspace(orch);
  await daemon.start();
  const pm = orch.topologyManager.createProject(chief, 'project', {
    projectId: 'p', name: 'P', rootDir, engineKind, systemPrompt: 'Project P',
  }).pmPrincipal;
  const { store } = orch;
  store.createWave({ waveId: 'w', goal: 'Fix one typo', budget: orch.config.runtime.waveBudget });
  const auth = new AgentTokenAuthority('pm-execution-test');
  const router = new RoleScopedMcpRouter(orch, auth);
  const call = (principal: AgentPrincipal, tool: string, args: Record<string, unknown>) =>
    router.callTool(auth.issue(principal), tool, args);
  const handoff = (principal: AgentPrincipal, args: Record<string, unknown>) => call(principal, 'agora_handoff', args);
  function delegate(overrides: Record<string, unknown> = {}, caller = chief) {
    return handoff(caller, {
      action: 'delegate', review: 'required', commandId: 'give', waveId: 'w', projectId: 'p',
      assignee: pm.agentId, title: 'Fix one typo', acceptanceCriteria: 'Correct spelling', ...overrides,
    }) as { replayed: boolean; task: StoredTask };
  }
  const run = (...args: string[]) => runCli(['run', '--wave', 'w', '--socket', socketPath, ...args], {
    stdout: () => {}, stderr: () => {},
  });
  const workers = () => store.listPrincipals().filter(p => p.role === 'worker');
  const stats = () => orch.scheduler.getStatusSnapshot(store);
  const tui = new TuiStreamStore(orch.buildWorkspaceSnapshot());
  onTestFinished(orch.subscribe({ onPersistentEvent: event => tui.ingestPersistentEvent(event) }));
  return { orch, store, rootDir, clock, onTurn, sessions, pm, chief, call, handoff, delegate, run, workers, stats, tui };
}

describe('PM execution and explicit Worker requests', () => {
  it('delivers through the CLI with zero Workers, one locked execution and independent Chief review', async () => {
    const a = await setup();
    const { task } = a.delegate();
    expect(task.acceptor).toBe(a.chief.agentId);
    a.onTurn.mockImplementation(async ctx => {
      if (ctx.hostSessionId === 'a:p/pm') {
        expect(ctx.prompt).toContain('currentWorkers=[]');
        expect(a.stats()).toMatchObject({ pm: { active: 0 }, worker: { active: 1 } });
        expect(a.orch.budgetTracker.getActiveBranchCount('w')).toBe(1);
        const open = a.sessions.mock.calls[0]![0];
        expect(open.principal.role).toBe('pm');
        expect(open.principal.fileScope.writableRoots).toEqual([a.rootDir]);
        expect(open.systemPrompt).toContain('Project P');
        expect(open.systemPrompt).toContain('用户明确要求创建 Worker');
        expect(a.orch.lockManager.inspect(open.cwd)?.taskId).toBe(task.taskId);
        writeFileSync(join(open.cwd, 'note.txt'), 'corrected');
        a.clock.advance(37);
        a.handoff(a.pm, { action: 'submit_artifact', commandId: 'submit', kind: 'file_snapshot',
          versionRef: 'note-v1', checksPassed: true });
      } else {
        expect(ctx.hostSessionId).toBe('a:chief-1');
        expect(ctx.prompt).toContain('REVIEW_ARTIFACT');
        const artifactId = a.store.listArtifacts(task.taskId)[0]!.artifactId;
        expect(ctx.prompt).toContain(artifactId);
        const verdict = { action: 'review_artifact', commandId: 'accept', artifactId, verdict: 'accepted' };
        expect(() => a.handoff(a.pm, verdict)).toThrow(PolicyForbiddenError);
        a.clock.advance(50);
        a.handoff(a.chief, verdict);
      }
    });
    expect(await a.run()).toBe(0);
    expect(readFileSync(join(a.rootDir, 'note.txt'), 'utf8')).toBe('corrected');
    expect(a.workers()).toHaveLength(0);
    expect(a.store.getWave('w')).toMatchObject({ status: 'succeeded', totalTurnsUsed: 2, activeDurationMs: 37 });
    expect(a.store.listDirectoryLocks()).toEqual([]);
    expect(a.stats().worker.active).toBe(0);
    expect(a.sessions.mock.calls[1]![0].systemPrompt).toContain('requestedWorkerIds');
  });

  it('honours explicit creation on simple tasks before dispatch and on retries without replacing members', async () => {
    const a = await setup();
    const request = { requestedWorkerIds: ['p/w1', 'p/w2'] };
    a.delegate(request);
    expect(a.delegate(request).replayed).toBe(true);
    expect(a.workers().map(p => p.agentId).sort()).toEqual(request.requestedWorkerIds);
    a.onTurn.mockImplementation(async ctx => {
      if (ctx.hostSessionId === 'a:p/pm') {
        expect(ctx.prompt).toContain('p/w3');
        a.handoff(a.pm, { action: 'submit_artifact', commandId: 'submit', versionRef: 'r1', checksPassed: true });
      } else {
        a.handoff(a.chief, { action: 'review_artifact', commandId: 'review',
          artifactId: a.store.listArtifacts()[0]!.artifactId, verdict: 'accepted' });
      }
    });
    expect(await a.run('--create-workers', 'p/w3')).toBe(1);
    expect(await a.run('--project', 'other', '--create-workers', 'p/w3')).toBe(1);
    expect(a.onTurn).not.toHaveBeenCalled();
    expect(await a.run('--project', 'p', '--create-workers', 'p/w2,p/w3')).toBe(0);
    expect(a.workers().map(p => [p.agentId, p.generation, p.active]).sort()).toEqual([
      ['p/w1', 2, false], ['p/w2', 2, false], ['p/w3', 2, false],
    ]);
    expect(a.workers().every(p => p.tenure === 'ephemeral' && p.ownerWaveId === 'w')).toBe(true);
    expect(a.store.listTasks()).toHaveLength(1);
  });

  it('lets a PM delegate, review and resume with the accepted Worker version using a single execution slot', async () => {
    const a = await setup();
    const { task } = a.delegate({ requestedWorkerIds: ['p/editor'] });
    const worker = a.store.getPrincipal('p/editor')!;
    a.onTurn.mockImplementation(async ctx => {
      const caller = a.store.getPrincipal(ctx.hostSessionId.slice(2))!;
      if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
        const artifactId = /artifactId=(\S+)/.exec(ctx.prompt)![1];
        a.handoff(caller, { action: 'review_artifact', artifactId, verdict: 'accepted' });
      } else if (caller.role === 'worker') {
        expect(a.store.getTask(task.taskId)?.status).toBe('waiting_dependency');
        a.handoff(worker, { action: 'submit_artifact', versionRef: 'draft-v1', checksPassed: true });
      } else if (ctx.prompt.includes('mode=initial')) {
        const child = a.delegate({ commandId: 'edit', assignee: worker.agentId }, a.pm).task;
        a.call(caller, 'agora_dependency', {
          action: 'request', targetTaskId: child.taskId, handlerAgentId: worker.agentId,
        });
      } else {
        expect(ctx.prompt).toContain('mode=resume');
        expect(ctx.prompt).toContain('draft-v1');
        a.handoff(caller, { action: 'submit_artifact', versionRef: 'final-v1', checksPassed: true });
      }
    });
    expect(await a.run()).toBe(0);
    expect(a.onTurn.mock.calls.map(([c]) => c.hostSessionId)).toEqual([
      'a:p/pm', 'a:p/editor', 'a:p/pm', 'a:p/pm', 'a:chief-1',
    ]);
    expect(a.store.listArtifacts(task.taskId)[0]).toMatchObject({ versionRef: 'final-v1', verdict: 'accepted' });
    expect(a.store.listDirectoryLocks()).toEqual([]);
  });

  it('rejects invalid requests before creating any members or tasks and defaults a self-assigned PM task to Chief', async () => {
    const a = await setup();
    for (const requestedWorkerIds of [[], [''], ['p/bad id'], ['p/w', 'p/w'], ['p/w', 'p/pm'], 'p/w']) {
      expect(() => a.delegate({ requestedWorkerIds })).toThrow();
    }
    expect(() => a.delegate({ acceptor: a.pm.agentId })).toThrow(PolicyForbiddenError);
    expect(() => a.delegate({ projectId: 'other' })).toThrow(PolicyForbiddenError);
    expect(() => a.delegate({ targetDir: join(a.rootDir, '..') })).toThrow(PolicyForbiddenError);
    expect(a.store.listTasks()).toHaveLength(0);
    expect(a.workers()).toHaveLength(0);
    expect(a.delegate({}, a.pm).task.acceptor).toBe(a.chief.agentId);
  });

  it('allows a project write tool only during the PM task with the directory lock held', async () => {
    const a = await setup();
    const { task } = a.delegate({ requestedWorkerIds: ['p/helper'] });
    const tool = { name: 'write-note', version: '1.0.0' };
    const service = a.orch.toolService;
    await service.registerL1(a.store.getPrincipal('p/helper')!, 'register', {
      manifest: {
        ...tool, summary: 'Write note', runtime: 'node', entry: 'write.mjs', testEntry: 'test.mjs',
        permissions: { filesystem: 'workspace-write', network: false }, inputSchema: { type: 'object' }, timeoutSec: 5,
      },
      files: {
        'write.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync('result.txt', 'ok'); console.log(process.env.AGORA_TOOL_ALLOWED_ROOTS)",
        'test.mjs': "import './write.mjs'",
      },
    });
    service.reviewL1(a.pm, 'verify', { ...tool, verdict: 'verified' });
    const write = () => service.run(a.pm, { ...tool, input: {} });
    a.onTurn.mockImplementation(async ctx => {
      if (ctx.prompt === 'coordinate') {
        await expect(write()).rejects.toThrow(PolicyForbiddenError);
      } else {
        expect(a.orch.lockManager.inspect(a.rootDir)?.taskId).toBe(task.taskId);
        expect((await write()).output).toEqual([a.rootDir]);
      }
    });
    const edit = await a.orch.dispatchTaskAttempt(task.taskId, { prompt: 'edit' });
    expect(edit.terminalEvent.type).toBe('turn.completed');
    expect(readFileSync(join(a.rootDir, 'result.txt'), 'utf8')).toBe('ok');
    await expect(write()).rejects.toThrow(PolicyForbiddenError);
    const coordinate = await a.orch.dispatchCoordinationTurn(a.pm.agentId, { prompt: 'coordinate' });
    expect(coordinate.terminalEvent.type).toBe('turn.completed');
  });

  it('shares Worker capacity and directory locks, leaving the coordination pool available and read-only', async () => {
    const a = await setup();
    const { task } = a.delegate({ requestedWorkerIds: ['p/w'] });
    const same = a.delegate({ commandId: 'worker', assignee: 'p/w' }, a.pm).task;
    const otherPm = a.orch.topologyManager.createProject(a.chief, 'q', {
      projectId: 'q', name: 'Q', rootDir: join(a.rootDir, '..', 'q'), engineKind: 'scripted-mock',
    }).pmPrincipal;
    const other = a.delegate({ commandId: 'other', projectId: 'q', assignee: otherPm.agentId }).task;
    const prompt = 'coordinate';
    a.onTurn.mockImplementation(async ctx => {
      if (ctx.prompt !== 'execute') return;
      await expect(a.orch.dispatchTaskAttempt(same.taskId, { prompt })).rejects.toMatchObject({ code: 'LOCK_HELD' });
      await expect(a.orch.dispatchTaskAttempt(other.taskId, { prompt })).rejects.toMatchObject({ code: 'POOL_CAPACITY_EXHAUSTED' });
      await expect(a.orch.dispatchCoordinationTurn(a.pm.agentId, { prompt })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      await a.orch.dispatchCoordinationTurn(otherPm.agentId, { prompt });
      expect(a.orch.scheduler.canAcquireSlot('pm')).toBe(true);
    });
    await a.orch.dispatchCoordinationTurn(a.pm.agentId, { prompt });
    const result = await a.orch.dispatchTaskAttempt(task.taskId, { prompt: 'execute' });
    expect(result.terminalEvent.type).toBe('turn.completed');
    await a.orch.dispatchCoordinationTurn(a.pm.agentId, { prompt });
    const opens = a.sessions.mock.calls.map(([s]) => s).filter(s => s.principal.agentId === a.pm.agentId);
    expect(opens.map(s => s.permissionMode)).toEqual(['plan', 'yolo', 'plan']);
    expect(opens.map(s => s.principal.fileScope.writableRoots)).toEqual([[], [a.rootDir], []]);
    expect(a.store.listExecutionIntents()).toHaveLength(1);
    expect(a.stats()).toMatchObject({ pm: { active: 0 }, worker: { active: 0 } });
    expect(a.tui.getViewState().scheduler.worker).toEqual(a.stats().worker);
  });

  it('reserves execution capacity until an unconfirmed PM stop is reconciled', async () => {
    const a = await setup();
    const { task } = a.delegate();
    a.onTurn.mockImplementation(async ctx => ctx.emit({
      type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: a.clock.now(),
      code: 'UNKNOWN', message: 'unconfirmed stop', retriable: false, executionOutcomeUnknown: true,
    }));
    await a.orch.dispatchTaskAttempt(task.taskId, { prompt: 'edit' });
    expect(a.orch.scheduler.getReconcilingSlotCount()).toBe(1);
    expect(a.orch.lockManager.inspect(a.rootDir)?.status).toBe('reconciliation_protected');
    expect(a.orch.budgetTracker.getActiveBranchCount('w')).toBe(0);
    expect(a.stats()).toMatchObject({ pm: { active: 0 }, worker: { active: 1 } });
    expect(a.tui.getViewState().scheduler.worker).toEqual(a.stats().worker);
  });
});
