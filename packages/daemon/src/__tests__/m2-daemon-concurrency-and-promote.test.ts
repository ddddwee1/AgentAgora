import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, SimulatedCrashError, UserWorkspace, WorktreeSimulatedCrashError, openWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { DaemonRpcRequestSchema, formatUserActorKey, parseAgoraConfig, type ConcurrencyConfig } from '@agora/protocol';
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

describe('M2 Daemon Multi-Workspace Concurrency Order-Independence & Promote Routes', () => {
  it('aggregates global concurrency and resident process caps identically across all registration permutations', () => {
    const specs: Array<{ id: string; concurrency: ConcurrencyConfig; maxResident: number }> = [
      { id: 'ws-a', concurrency: { chief: 1, pm: 1, worker: 2 }, maxResident: 3 },
      { id: 'ws-b', concurrency: { chief: 2, pm: 4, worker: 3 }, maxResident: 8 },
      { id: 'ws-c', concurrency: { chief: 1, pm: 2, worker: 6 }, maxResident: 5 },
    ];
    const perms = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];

    for (const order of perms) {
      const daemon = new AgoraDaemonServer({ socketPath: '/tmp/unused-m2-perm.sock' });
      const instances = order.map((idx) => {
        const s = specs[idx]!;
        const ws = makeWorkspace(s.id, s.concurrency, s.maxResident);
        daemon.registerWorkspace(ws);
        return { spec: s, ws };
      });
      const global = daemon.getGlobalScheduler()!;
      expect(global.getLimits()).toEqual({ chief: 2, pm: 4, worker: 6 });
      expect(global.getMaxResidentProcesses()).toBe(8);

      // Each workspace still enforces its own tighter local limits while global allows up to aggregated max!
      const wsA = instances.find((x) => x.spec.id === 'ws-a')!.ws;
      const wsC = instances.find((x) => x.spec.id === 'ws-c')!.ws;
      expect(wsA.scheduler.getMaxResidentProcesses()).toBe(3);
      expect(wsC.scheduler.getMaxResidentProcesses()).toBe(5);
      // ws-c can acquire up to 6 worker slots regardless of whether ws-a registered first!
      for (let i = 0; i < 6; i++) {
        expect(wsC.scheduler.tryAcquireSlot({ role: 'worker', leaseId: `w-${i}` })).toBe(true);
      }
      expect(wsC.scheduler.tryAcquireSlot({ role: 'worker', leaseId: 'w-over' })).toBe(false);
    }
  });

  it('gives explicit globalConcurrency and globalMaxResidentProcesses strict priority regardless of registration order', () => {
    for (const reversed of [false, true]) {
      const daemon = new AgoraDaemonServer({
        socketPath: '/tmp/unused-m2-explicit.sock',
        globalConcurrency: { chief: 1, pm: 2, worker: 3 },
        globalMaxResidentProcesses: 4,
      });
      const small = makeWorkspace('ws-small', { chief: 1, pm: 1, worker: 2 }, 2);
      const large = makeWorkspace('ws-large', { chief: 3, pm: 5, worker: 8 }, 10);
      if (reversed) {
        daemon.registerWorkspace(large);
        daemon.registerWorkspace(small);
      } else {
        daemon.registerWorkspace(small);
        daemon.registerWorkspace(large);
      }
      const global = daemon.getGlobalScheduler()!;
      expect(global.getLimits()).toEqual({ chief: 1, pm: 2, worker: 3 });
      expect(global.getMaxResidentProcesses()).toBe(4);
      expect(small.scheduler.getMaxResidentProcesses()).toBe(2);
      expect(large.scheduler.getMaxResidentProcesses()).toBe(4);

      // Large workspace is strictly bounded by explicit global worker cap (3), never expanding to 8!
      expect(large.scheduler.tryAcquireSlot({ role: 'worker', leaseId: 'l1' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ role: 'worker', leaseId: 'l2' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ role: 'worker', leaseId: 'l3' })).toBe(true);
      expect(large.scheduler.tryAcquireSlot({ role: 'worker', leaseId: 'l4' })).toBe(false);
    }
  });

  it('supports default inherit vs explicit persistRuntimeModel/pinRuntimeModel via org.update_worker and agora_configure(promote)', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-promote-')));
    const root = join(dir, 'repo');
    const configFile = join(root, 'agora.config.yaml');
    mkdirSync(join(root, 'app'), { recursive: true });
    writeFileSync(
      configFile,
      [
        'projects:',
        '  p:',
        '    rootDir: app',
        '    worker: { adapter: codex-app-server, model: declaredWorker, effort: max }',
      ].join('\n') + '\n',
    );
    let turnHandler: ScriptedTurnHandler = async (ctx) => {
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
    };
    const mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
    const ws = openWorkspace({
      workspaceId: 'ws-prom',
      rootDir: root,
      dbPath: join(dir, 'state.sqlite'),
      configFile,
      clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    onTestFinished(async () => {
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const user = new UserWorkspace(ws);
    const auth = new AgentTokenAuthority('m2-promote-secret');
    const router = new RoleScopedMcpRouter(ws, auth);
    const chief = ws.store.getPrincipal('chief')!;
    const pm = ws.store.getPrincipal('p/pm')!;
    const wave = ws.store.createWave({ goal: 'promote via routes' });
    ws.ensureRequestedWorkers(wave.waveId, pm, ['p/r-def', 'p/r-pin', 'p/m-def', 'p/m-pin'], {
      'p/r-def': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
      'p/r-pin': { engineKind: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' },
      'p/m-def': { engineKind: 'agy-acp', model: 'gemini-4-carbon-low', effort: 'low' },
      'p/m-pin': { engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' },
    });

    const rpc = (method: string, params: Record<string, unknown>, commandId: string) => {
      const req = DaemonRpcRequestSchema.parse({ id: 1, method, params });
      return routeWorkspace(req, ws, user, formatUserActorKey('op'), commandId, router, () => {}, () => {});
    };

    // 1) org.update_worker(promote) default -> inherits declarative config
    await rpc('org.update_worker', { projectId: 'p', agentId: 'p/r-def', promote: true }, 'cmd-r-def');
    // 2) org.update_worker(promote, persistRuntimeModel: true) -> pins runtime model to YAML
    await rpc(
      'org.update_worker',
      { projectId: 'p', agentId: 'p/r-pin', promote: true, persistRuntimeModel: true },
      'cmd-r-pin',
    );

    // 3) agora_configure(promote) during direct Chief conversation: default vs pinRuntimeModel: true
    turnHandler = async () => {
      const token = auth.issue(chief);
      router.callTool(token, 'agora_configure', { action: 'promote', agent: 'p/m-def' });
      router.callTool(token, 'agora_configure', { action: 'promote', agent: 'p/m-pin', pinRuntimeModel: true });
    };
    await ws.converse('chief', 'promote helpers', false);

    const yamlText = readFileSync(configFile, 'utf8');
    expect(yamlText).not.toContain('gemini-4-neon-low');
    expect(yamlText).not.toContain('gemini-4-carbon-low');
    expect(yamlText).toContain('gemini-4-neon-high');
    expect(yamlText).toContain('gemini-4-carbon-medium');

    const workers = ws.config.projects.p?.workers ?? {};
    expect(workers['r-def']).toEqual({ adapter: 'codex-app-server' });
    expect(workers['m-def']).toEqual({ adapter: 'codex-app-server' });
    expect(workers['r-pin']).toEqual({
      adapter: 'agy-acp',
      model: 'gemini-4-neon-high',
      effort: 'high',
    });
    expect(workers['m-pin']).toEqual({
      adapter: 'agy-acp',
      model: 'gemini-4-carbon-medium',
      effort: 'medium',
    });

    expect(ws.models.list().find((m) => m.agentId === 'p/r-def')).toMatchObject({
      engineKind: 'codex-app-server',
      model: 'declaredWorker',
    });
    expect(ws.models.list().find((m) => m.agentId === 'p/m-def')).toMatchObject({
      engineKind: 'codex-app-server',
      model: 'declaredWorker',
    });
    expect(ws.models.list().find((m) => m.agentId === 'p/r-pin')?.model).toBe('gemini-4-neon-high');
    expect(ws.models.list().find((m) => m.agentId === 'p/m-pin')?.model).toBe('gemini-4-carbon-medium');
  });

  it('validates worktree.reconcile params strictly at RPC schema and route layers and enforces approval SHA on direct manager/RPC merge (P1-1, P1-3)', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-rpc-wt-')));
    const root = join(dir, 'repo');
    const configFile = join(root, 'agora.config.yaml');
    mkdirSync(join(root, 'a'), { recursive: true });
    mkdirSync(join(root, 'b'), { recursive: true });
    writeFileSync(
      configFile,
      ['projects:', '  a: { rootDir: ., focusPaths: [a] }', '  b: { rootDir: ., focusPaths: [b] }'].join('\n') + '\n',
    );
    writeFileSync(join(root, 'a/f.txt'), 'a\n');
    writeFileSync(join(root, 'b/f.txt'), 'b\n');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.invalid',
        },
      }).trim();
    git(root, 'init', '-b', 'dev');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'init');

    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const ws = openWorkspace({
      workspaceId: 'ws-rpc-wt',
      rootDir: root,
      dbPath: join(dir, 'state.sqlite'),
      configFile,
      clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    onTestFinished(async () => {
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const user = new UserWorkspace(ws);
    const auth = new AgentTokenAuthority('rpc-wt-secret-0123456789');
    const router = new RoleScopedMcpRouter(ws, auth);
    const pmA = ws.store.getPrincipal('a/pm')!;
    const pmATok = auth.issue(pmA);
    const wave = ws.store.createWave({ goal: 'wt rpc checks' });
    const tA = ws.store.createTask({
      waveId: wave.waveId, projectId: 'a', title: 'A', assignee: 'a/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
    });
    const tB = ws.store.createTask({
      waveId: wave.waveId, projectId: 'b', title: 'B', assignee: 'b/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
    });
    ws.parallel.isolate(tA);
    ws.parallel.isolate(tB);
    await ws.parallel.advance(wave);
    ws.cancelTask('user:op', 'stop-b', tB.taskId);

    const autoA = ws.parallel.state(tA.taskId)!;
    const wtA = ws.store.getWorktreeRecord(autoA.id)!;
    writeFileSync(join(wtA.worktreePath, 'a/x.txt'), 'commit A\n');
    git(wtA.worktreePath, 'add', 'a/x.txt');
    git(wtA.worktreePath, 'commit', '-m', 'commit A');
    const shaA = git(wtA.worktreePath, 'rev-parse', 'HEAD');

    // Direct MCP & RPC merge BEFORE approval -> rejected!
    const catchErr = (fn: () => unknown): unknown => {
      try {
        fn();
        return undefined;
      } catch (err) {
        return err;
      }
    };
    expect(catchErr(() =>
      ws.worktreeManager.mergeWorktree(auth.verify(pmATok),'direct-merge-'+wtA.worktreeId,{worktreeId:wtA.worktreeId}),
    )).toMatchObject({ code: 'WORKTREE_NOT_APPROVED' });
    expect(catchErr(() =>
      routeWorkspace(
        DaemonRpcRequestSchema.parse({ id: 1, method: 'worktree.merge', params: { worktreeId: wtA.worktreeId, callerAgentId: 'a/pm' } }),
        ws, user, formatUserActorKey('op'), 'rpc-unapproved', router, () => {}, () => {},
      ),
    )).toMatchObject({ code: 'WORKTREE_NOT_APPROVED' });

    // Approve A, then advance worktree to B -> direct MCP & RPC merge MUST reject APPROVED_SHA_MISMATCH!
    ws.store.setSetting('autoTree:' + tA.taskId, { ...autoA, approved: shaA });
    writeFileSync(join(wtA.worktreePath, 'a/y.txt'), 'commit B\n');
    git(wtA.worktreePath, 'add', 'a/y.txt');
    git(wtA.worktreePath, 'commit', '-m', 'commit B');
    const shaB = git(wtA.worktreePath, 'rev-parse', 'HEAD');
    const rootHeadBefore = git(root, 'rev-parse', 'HEAD');

    expect(catchErr(() =>
      ws.worktreeManager.mergeWorktree(auth.verify(pmATok),'direct-merge-'+wtA.worktreeId,{worktreeId:wtA.worktreeId}),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
    expect(catchErr(() =>
      routeWorkspace(
        DaemonRpcRequestSchema.parse({ id: 2, method: 'worktree.merge', params: { worktreeId: wtA.worktreeId, callerAgentId: 'a/pm' } }),
        ws, user, formatUserActorKey('op'), 'rpc-sha-mismatch', router, () => {}, () => {},
      ),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
    // P1-3 Defect A: Passing caller-supplied `approvedSha: shaB` via RPC or direct merge MUST NOT override `autoTree.approved = shaA`!
    expect(catchErr(() =>
      routeWorkspace(
        DaemonRpcRequestSchema.parse({
          id: 21,
          method: 'worktree.merge',
          params: { worktreeId: wtA.worktreeId, callerAgentId: 'a/pm', approvedSha: shaB },
        }),
        ws, user, formatUserActorKey('op'), 'rpc-sha-override-b', router, () => {}, () => {},
      ),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
    expect(catchErr(() =>
      ws.worktreeManager.mergeWorktree(pmA, 'direct-sha-override-b', {
        worktreeId: wtA.worktreeId,
        approvedSha: shaB,
      }),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
    expect(git(root, 'rev-parse', 'HEAD')).toBe(rootHeadBefore);

    // After resetting back to approved shaA and merging cleanly, reacceptance clears `autoTree.approved`:
    // both cleared-approval AND populated-approval `alreadyMerged` early-exit MUST reject mismatched `approvedSha`!
    git(wtA.worktreePath, 'reset', '--hard', shaA);
    const mergedRes = ws.worktreeManager.mergeWorktree(pmA, 'merge-approved-a', {
      worktreeId: wtA.worktreeId,
      approvedSha: shaA,
    });
    expect(mergedRes.merged).toBe(true);
    expect(catchErr(() =>
      routeWorkspace(
        DaemonRpcRequestSchema.parse({
          id: 22,
          method: 'worktree.merge',
          params: { worktreeId: wtA.worktreeId, callerAgentId: 'a/pm', approvedSha: shaB },
        }),
        ws, user, formatUserActorKey('op'), 'rpc-already-merged-unapproved', router, () => {}, () => {},
      ),
    )).toMatchObject({ code: 'WORKTREE_NOT_APPROVED' });

    // Even when `autoTree.approved` is still `shaA` on an already-merged worktree, passing `approvedSha: shaB` MUST throw `APPROVED_SHA_MISMATCH`!
    const afterMergeAuto = ws.store.getSetting<{ id: string; branch: string; approved?: string }>('autoTree:' + tA.taskId)!;
    ws.store.setSetting('autoTree:' + tA.taskId, { ...afterMergeAuto, approved: shaA });
    expect(catchErr(() =>
      routeWorkspace(
        DaemonRpcRequestSchema.parse({
          id: 23,
          method: 'worktree.merge',
          params: { worktreeId: wtA.worktreeId, callerAgentId: 'a/pm', approvedSha: shaB },
        }),
        ws, user, formatUserActorKey('op'), 'rpc-already-merged-override-b', router, () => {}, () => {},
      ),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
    expect(catchErr(() =>
      ws.worktreeManager.mergeWorktree(pmA, 'direct-already-merged-override-b', {
        worktreeId: wtA.worktreeId,
        approvedSha: shaB,
      }),
    )).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });

    // P1-1: Protocol RPC schema & route layer MUST reject missing/invalid action and missing/non-numeric expectedWriteGeneration!
    for (const badParams of [
      { intentId: 'wt-1' },
      { intentId: 'wt-1', action: 'typo', expectedWriteGeneration: 1 },
      { intentId: 'wt-1', action: 'confirm_aborted' },
      { intentId: 'wt-1', action: 'confirm_completed', expectedWriteGeneration: '1' },
      { intentId: 'wt-1', action: 'confirm_aborted', expectedWriteGeneration: 0 },
      { intentId: 'wt-1', action: 'confirm_aborted', expectedWriteGeneration: -2 },
      { intentId: 'wt-1', action: 'confirm_aborted', expectedWriteGeneration: 1.5 },
      { intentId: 'wt-1', action: 'observe', expectedWriteGeneration: 'bad' },
    ]) {
      expect(DaemonRpcRequestSchema.safeParse({ id: 3, method: 'worktree.reconcile', params: badParams }).success).toBe(false);
      expect(() =>
        routeWorkspace(
          { id: 3, method: 'worktree.reconcile', params: badParams } as unknown as ReturnType<typeof DaemonRpcRequestSchema.parse>,
          ws, user, formatUserActorKey('op'), `cmd-bad-${Math.random()}`, router, () => {}, () => {},
        ),
      ).toThrow();
    }
  });

  it('delivers real MCP channel directed messages via inbox atomically, preserves pure broadcasts, rolls back on 2nd write failure, and reconciles unknown deliveries via public RPC across restart (P1-5, P2-1)', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-mcp-inbox-')));
    const root = join(dir, 'repo');
    const dbPath = join(dir, 'state.sqlite');
    const configFile = join(root, 'agora.config.yaml');
    mkdirSync(join(root, 'p1'), { recursive: true });
    mkdirSync(join(root, 'p2'), { recursive: true });
    writeFileSync(
      configFile,
      [
        'projects:',
        '  p1: { rootDir: p1, workers: { w1: { adapter: codex-app-server } } }',
        '  p2: { rootDir: p2 }',
      ].join('\n') + '\n',
    );

    const seenPrompts: Array<{ turnId: string; prompt: string }> = [];
    let turnHandler: ScriptedTurnHandler = async (ctx) => {
      seenPrompts.push({ turnId: ctx.turnId, prompt: ctx.prompt });
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
    };
    const open = () => {
      const mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
      const ws = openWorkspace({
        workspaceId: 'ws-mcp-inbox',
        rootDir: root,
        dbPath,
        configFile,
        clock: new ManualClock(),
        providers: { 'codex-app-server': mock, 'agy-acp': mock },
      });
      return { mock, ws, user: new UserWorkspace(ws) };
    };

    let cur = open();
    onTestFinished(async () => {
      await cur.ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const auth = new AgentTokenAuthority('mcp-inbox-secret');
    let router = new RoleScopedMcpRouter(cur.ws, auth);
    const chief = cur.ws.store.getPrincipal('chief')!;
    const p1Pm = cur.ws.store.getPrincipal('p1/pm')!;
    const p1W1 = cur.ws.store.getPrincipal('p1/w1')!;
    const p1PmTok = auth.issue(p1Pm);
    const chiefTok = auth.issue(chief);

    // 1) Real MCP message directed to p1/w1 -> atomically writes event + channel_messages + inbox_deliveries!
    const sent = router.callTool(p1PmTok, 'agora_collaborate', {action:'message',
      scopeId: 'project:p1',
      agent: 'p1/w1',
      text: 'mcp-directed-hello',
    }) as { message: { messageId: string }; delivery: { status: string; recipientAgentId: string; generation: number; scope: string } };
    expect(sent.delivery).toMatchObject({
      recipientAgentId: 'p1/w1',
      generation: p1W1.generation,
      scope: 'project:p1',
      status: 'queued',
    });

    // 2) Pure broadcast (no toAgentId) -> writes channel_messages ONLY, zero inbox_deliveries!
    const inboxCountBeforeBroadcast = cur.ws.listInboxDeliveries().length;
    const bcast = router.callTool(p1PmTok, 'agora_collaborate', {action:'message',
      scopeId: 'project:p1',
      text: 'mcp-broadcast-only',
    }) as { message: { messageId: string }; delivery?: unknown };
    expect(bcast.delivery).toBeUndefined();
    expect(cur.ws.listInboxDeliveries().length).toBe(inboxCountBeforeBroadcast);
    expect(cur.ws.store.listChannelMessages('project:p1').some((m) => m.messageId === bcast.message.messageId)).toBe(true);

    // 3) Directed send into a scope the recipient CANNOT read -> rejected, zero rows written!
    const eventsBeforeDeny = cur.ws.store.listEventsAfter(0).length;
    const msgsBeforeDeny = cur.ws.store.listChannelMessages().length;
    const inboxBeforeDeny = cur.ws.listInboxDeliveries().length;
    expect(() =>
      router.callTool(p1PmTok, 'agora_collaborate', {action:'message', scopeId: 'project:p1', agent: 'p2/pm', text: 'cross-scope' }),
    ).toThrow();
    expect(() =>
      router.callTool(chiefTok, 'agora_collaborate', {action:'message', scopeId: 'root', agent: 'p1/pm', text: 'root-to-pm' }),
    ).toThrow();
    expect(cur.ws.store.listEventsAfter(0).length).toBe(eventsBeforeDeny);
    expect(cur.ws.store.listChannelMessages().length).toBe(msgsBeforeDeny);
    expect(cur.ws.listInboxDeliveries().length).toBe(inboxBeforeDeny);

    // 4) Fault injection on 2nd write (`enqueueInboxDelivery`) inside real MCP channel -> ALL writes (event/channel/inbox) roll back!
    const eventsBeforeFault = cur.ws.store.listEventsAfter(0).length;
    const msgsBeforeFault = cur.ws.store.listChannelMessages().length;
    const inboxBeforeFault = cur.ws.listInboxDeliveries().length;
    const origEnqueue = cur.ws.store.enqueueInboxDelivery.bind(cur.ws.store);
    cur.ws.store.enqueueInboxDelivery = () => {
      throw new Error('injected 2nd write sqlite failure');
    };
    expect(() =>
      router.callTool(p1PmTok, 'agora_collaborate', {action:'message', scopeId: 'project:p1', agent: 'p1/w1', text: 'should-rollback' }),
    ).toThrow('injected 2nd write sqlite failure');
    cur.ws.store.enqueueInboxDelivery = origEnqueue;
    expect(cur.ws.store.listEventsAfter(0).length).toBe(eventsBeforeFault);
    expect(cur.ws.store.listChannelMessages().length).toBe(msgsBeforeFault);
    expect(cur.ws.listInboxDeliveries().length).toBe(inboxBeforeFault);

    // 5) Next turn of p1/w1 leases & confirms the directed MCP message!
    const wave = cur.ws.store.createWave({ goal: 'mcp inbox delivery' });
    const tW1 = cur.ws.store.createTask({
      waveId: wave.waveId, projectId: 'p1', title: 'W1 work', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    await cur.ws.dispatchTaskAttempt(tW1.taskId, { prompt: 'do work' });
    expect(seenPrompts.at(-1)?.prompt).toContain('mcp-directed-hello');
    expect(seenPrompts.at(-1)?.prompt).not.toContain('mcp-broadcast-only');
    expect(cur.ws.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');

    // 6) P2-1: Unknown inbox deliveries from (A) crashed coordination turn AND (B) deterministically failed regular turn ->
    //    public RPC `inbox.list` & `inbox.reconcile` safely handle both after restart!
    const coordMsg = router.callTool(chiefTok, 'agora_collaborate', {action:'message',
      scopeId: 'council',
      agent: 'p1/pm',
      text: 'coord-crash-msg',
    }) as { message: { messageId: string } };
    await expect(
      cur.ws.dispatchCoordinationTurn('p1/pm', {
        waveId: wave.waveId,
        scope: 'council',
        prompt: '[COORD:TEST] crash',
        crashPoint: 'after_dispatch_before_result',
      }),
    ).rejects.toBeInstanceOf(SimulatedCrashError);

    const failTask = cur.ws.store.createTask({
      waveId: wave.waveId, projectId: 'p1', title: 'Failed turn', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    const failMsg = router.callTool(p1PmTok, 'agora_collaborate', {action:'message',
      scopeId: 'project:p1',
      agent: 'p1/w1',
      text: 'failed-turn-msg',
    }) as { message: { messageId: string } };
    turnHandler = async (ctx) => {
      ctx.emit({
        type: 'turn.failed',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        code: 'DETERMINISTIC_FAIL',
        message: 'non-retriable failure',
        retriable: false,
        timestamp: 2,
      });
    };
    const failedRes = await cur.ws.dispatchTaskAttempt(failTask.taskId, { prompt: 'fail deterministically' });
    expect(failedRes.executionIntent.status).toBe('completed');
    expect(cur.ws.store.getInboxDelivery(failMsg.message.messageId, 'p1/w1')?.status).toBe('unknown');

    // Restart daemon/workspace!
    await cur.ws.shutdown();
    turnHandler = async (ctx) => {
      seenPrompts.push({ turnId: ctx.turnId, prompt: ctx.prompt });
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'recovered', timestamp: 3 });
    };
    cur = open();
    router = new RoleScopedMcpRouter(cur.ws, auth);

    const rpc = (method: string, params: Record<string, unknown>, commandId: string) => {
      const req = DaemonRpcRequestSchema.parse({ id: 9, method, params });
      return routeWorkspace(req, cur.ws, cur.user, formatUserActorKey('op'), commandId, router, () => {}, () => {});
    };

    // Public RPC lists BOTH unknown deliveries across restart!
    const listed = rpc('inbox.list', { status: 'unknown' }, 'list-unk') as {
      deliveries: Array<{ messageId: string; recipientAgentId: string; status: string }>;
    };
    expect(listed.deliveries.map((d) => d.messageId).sort()).toEqual(
      [coordMsg.message.messageId, failMsg.message.messageId].sort(),
    );

    // Requeue crashed coordination message via public RPC -> next council turn delivers & confirms it!
    const reqRes = rpc(
      'inbox.reconcile',
      { messageId: coordMsg.message.messageId, recipientAgentId: 'p1/pm', action: 'requeue' },
      'rec-coord-req',
    ) as { replayed: boolean; delivery: { status: string } };
    expect(reqRes.delivery.status).toBe('queued');
    await cur.ws.dispatchCoordinationTurn('p1/pm', { waveId: wave.waveId, scope: 'council', prompt: '[COORD:RECOVERED]' });
    expect(seenPrompts.at(-1)?.prompt).toContain('coord-crash-msg');
    expect(cur.ws.store.getInboxDelivery(coordMsg.message.messageId, 'p1/pm')?.status).toBe('confirmed');

    // Confirm failed regular turn message via public RPC -> becomes confirmed, idempotent replay works, second new cmd rejects!
    const confRes = rpc(
      'inbox.reconcile',
      { messageId: failMsg.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm', note: 'verified out-of-band' },
      'rec-fail-conf',
    ) as { replayed: boolean; delivery: { status: string } };
    expect(confRes.replayed).toBe(false);
    expect(confRes.delivery.status).toBe('confirmed');
    const confReplay = rpc(
      'inbox.reconcile',
      { messageId: failMsg.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm', note: 'verified out-of-band' },
      'rec-fail-conf',
    ) as { replayed: boolean; delivery: { status: string } };
    expect(confReplay.replayed).toBe(true);
    expect(() =>
      rpc(
        'inbox.reconcile',
        { messageId: failMsg.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue' },
        'rec-fail-already-confirmed',
      ),
    ).toThrow(/INBOX_DELIVERY_NOT_UNKNOWN|expected "unknown"/i);
  });

  it('[R3: R1-P1-1, R1-P1-3, R1-P1-5, R1-P2-1] enforces read-only observe, detached HEAD drift rejection, pm-dm MCP production delivery, and explicit generation on requeue via daemon RPC', async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.invalid',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.invalid',
        },
      }).trim();

    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-r3-daemon-')));
    const root = join(dir, 'repo');
    const dbPath = join(dir, 'state.sqlite');
    const configFile = join(root, 'agora.config.yaml');
    mkdirSync(join(root, 'p1'), { recursive: true });
    mkdirSync(join(root, 'p2'), { recursive: true });
    writeFileSync(
      configFile,
      [
        'projects:',
        '  p1: { rootDir: ., focusPaths: [p1], workers: { w1: { adapter: codex-app-server } } }',
        '  p2: { rootDir: ., focusPaths: [p2] }',
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'p1/a.txt'), 'a\n');
    writeFileSync(join(root, 'p2/b.txt'), 'b\n');
    git(root, 'init', '-b', 'dev');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'init');

    const promptsByAgent: Array<{ agent: string; prompt: string }> = [];
    let turnHandler: ScriptedTurnHandler = async (ctx) => {
      const agent = ctx.hostSessionId.split(':').slice(1).join(':');
      promptsByAgent.push({ agent, prompt: ctx.prompt });
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
    };
    const open = () => {
      const mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
      const ws = openWorkspace({
        workspaceId: 'ws-r3-daemon',
        rootDir: root,
        dbPath,
        configFile,
        clock: new ManualClock(),
        providers: { 'codex-app-server': mock, 'agy-acp': mock },
      });
      return { mock, ws, user: new UserWorkspace(ws) };
    };

    let cur = open();
    onTestFinished(async () => {
      await cur.ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });

    const auth = new AgentTokenAuthority('r3-daemon-secret');
    let router = new RoleScopedMcpRouter(cur.ws, auth);
    const rpc = (method: string, params: Record<string, unknown>, commandId: string) => {
      const req = DaemonRpcRequestSchema.parse({ id: 99, method, params });
      return routeWorkspace(req, cur.ws, cur.user, formatUserActorKey('op'), commandId, router, () => {}, () => {});
    };

    // 1) R1-P1-1: Daemon RPC schema + route MUST reject `observe + confirmedStopped: true` and never mutate `processStopped`
    const wave = cur.ws.store.createWave({ goal: 'r3 daemon tests' });
    const tWt = cur.ws.store.createTask({
      waveId: wave.waveId, projectId: 'p1', title: 'Detached merge', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    const p1Pm = cur.ws.store.getPrincipal('p1/pm')!;
    // Detach root HEAD for R1-P1-3 detached branch drift test as well!
    git(root, 'checkout', '--detach', 'HEAD');
    const { worktree: wt } = cur.ws.worktreeManager.createWorktree(p1Pm, 'r3-wt-create', {
      projectId: 'p1', taskId: tWt.taskId, agentId: 'p1/w1',
    });
    writeFileSync(join(wt.worktreePath, 'p1/feat.txt'), 'detached feature\n');
    git(wt.worktreePath, 'add', 'p1/feat.txt');
    git(wt.worktreePath, 'commit', '-m', 'detached feat');
    let detachedIntentId = '';
    try {
      cur.ws.worktreeManager.mergeWorktree(p1Pm, 'r3-detach-merge', {
        worktreeId: wt.worktreeId,
        crashPoint: 'after_git_before_commit',
      });
      expect.unreachable();
    } catch (err) {
      detachedIntentId = (err as { intentId: string }).intentId;
    }

    // Restart to put intent into unknown
    await cur.ws.shutdown();
    cur = open();
    router = new RoleScopedMcpRouter(cur.ws, auth);
    cur.ws.store.updateWorktreeOperationIntent(detachedIntentId, { processStopped: false });
    const opUnknown = cur.ws.store.getWorktreeOperationIntent(detachedIntentId)!;
    expect(opUnknown.originalBranch).toBeNull();
    expect(opUnknown.processStopped).toBe(false);

    // Schema rejects observe + confirmedStopped: true (without lock or gen, and even WITH gen!)
    expect(
      DaemonRpcRequestSchema.safeParse({
        id: 1,
        method: 'worktree.reconcile',
        params: { intentId: detachedIntentId, action: 'observe', confirmedStopped: true },
      }).success,
    ).toBe(false);
    expect(
      DaemonRpcRequestSchema.safeParse({
        id: 2,
        method: 'worktree.reconcile',
        params: {
          intentId: detachedIntentId,
          action: 'observe',
          expectedWriteGeneration: opUnknown.writeGeneration,
          confirmedStopped: true,
        },
      }).success,
    ).toBe(false);
    // Direct route call bypassing DaemonRpcRequestSchema also rejects via WorktreeReconcileParamsSchema.parse!
    expect(() =>
      routeWorkspace(
        { id: 3, method: 'worktree.reconcile', params: { intentId: detachedIntentId, action: 'observe', confirmedStopped: true } } as never,
        cur.ws,
        cur.user,
        formatUserActorKey('op'),
        'r3-obs-route-reject',
        router,
        () => {},
        () => {},
      ),
    ).toThrow();
    expect(cur.ws.store.getWorktreeOperationIntent(detachedIntentId)?.processStopped).toBe(false);

    // 2) R1-P1-3: Target repo was detached HEAD; switch it onto a branch at the same merged commit M -> RPC confirm_completed MUST reject!
    const mergedSha = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-b', 'unexpected-branch');
    expect(() =>
      rpc(
        'worktree.reconcile',
        { intentId: detachedIntentId, action: 'confirm_completed', expectedWriteGeneration: opUnknown.writeGeneration },
        'r3-detach-drift-reject',
      ),
    ).toThrow(/WORKTREE_RECONCILE_MISMATCH|un-drifted/i);
    expect(cur.ws.lockManager.inspect(root)?.status).toBe('reconciliation_protected');
    // Detach back to M -> confirm_completed now succeeds!
    git(root, 'checkout', '--detach', mergedSha);
    const recDone = rpc(
      'worktree.reconcile',
      { intentId: detachedIntentId, action: 'confirm_completed', expectedWriteGeneration: opUnknown.writeGeneration },
      'r3-detach-ok',
    ) as { lockReleased: boolean };
    expect(recDone.lockReleased).toBe(true);
    expect(cur.ws.lockManager.inspect(root)).toBeNull();
    git(root, 'checkout', 'dev');

    // 3) R1-P2-1: Recipient generation 1 -> 2, RPC requeue omitting targetGeneration MUST fail & keep unknown; explicit targetGeneration=2 succeeds!
    const p1PmLive = cur.ws.store.getPrincipal('p1/pm')!;
    const p1PmTok = auth.issue(p1PmLive);
    const genMsg = router.callTool(p1PmTok, 'agora_collaborate', {action:'message',
      scopeId: 'project:p1',
      agent: 'p1/w1',
      text: 'gen-upgrade-msg',
    }) as { message: { messageId: string } };
    const tFail = cur.ws.store.createTask({
      waveId: wave.waveId, projectId: 'p1', title: 'Gen fail', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    turnHandler = async (ctx) => {
      ctx.emit({ type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, code: 'FAIL', message: 'fail', retriable: false, timestamp: 1 });
    };
    await cur.ws.dispatchTaskAttempt(tFail.taskId, { prompt: 'fail once' });
    expect(cur.ws.store.getInboxDelivery(genMsg.message.messageId, 'p1/w1')?.status).toBe('unknown');

    // Bump p1/w1 generation from 1 -> 2
    const w1Before = cur.ws.store.getPrincipal('p1/w1')!;
    cur.ws.store.upsertPrincipal({ ...w1Before, generation: w1Before.generation + 1 }, true);
    const nextGen = w1Before.generation + 1;

    // Omitting targetGeneration MUST reject and keep delivery in unknown!
    expect(() =>
      rpc('inbox.reconcile', { messageId: genMsg.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue' }, 'r3-req-omit'),
    ).toThrow(/generation/i);
    expect(cur.ws.store.getInboxDelivery(genMsg.message.messageId, 'p1/w1')?.status).toBe('unknown');
    expect(cur.ws.store.getInboxDelivery(genMsg.message.messageId, 'p1/w1')?.generation).toBe(w1Before.generation);

    // Explicit targetGeneration=nextGen succeeds and 2nd-gen recipient consumes it!
    const reqGen = rpc(
      'inbox.reconcile',
      { messageId: genMsg.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: nextGen },
      'r3-req-explicit',
    ) as { delivery: { status: string; generation: number } };
    expect(reqGen.delivery).toMatchObject({ status: 'queued', generation: nextGen });

    turnHandler = async (ctx) => {
      const agent = ctx.hostSessionId.split(':').slice(1).join(':');
      promptsByAgent.push({ agent, prompt: ctx.prompt });
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 2 });
    };
    const tGen2 = cur.ws.store.createTask({
      waveId: wave.waveId, projectId: 'p1', title: 'Gen 2 consume', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    await cur.ws.dispatchTaskAttempt(tGen2.taskId, { prompt: 'gen2 run' });
    expect(promptsByAgent.at(-1)?.prompt).toContain('gen-upgrade-msg');
    expect(cur.ws.store.getInboxDelivery(genMsg.message.messageId, 'p1/w1')?.status).toBe('confirmed');

    // 4) R1-P1-5: Real MCP channel message on `pm-dm:p1__p2` -> NOT consumed by project:p2 or council, consumed by production WaveDriver isolated `pm-dm:p1__p2` turn!
    const pmDmSent = router.callTool(p1PmTok, 'agora_collaborate', {action:'message',
      scopeId: 'pm-dm:p1__p2',
      agent: 'p2/pm',
      text: '[PM_DM_DAEMON_MSG]',
    }) as { message: { messageId: string }; delivery: { status: string; scope: string } };
    expect(pmDmSent.delivery).toMatchObject({ status: 'queued', scope: 'pm-dm:p1__p2' });

    await cur.ws.dispatchCoordinationTurn('p2/pm', { scope: 'project:p2', prompt: 'p2 proj turn' });
    await cur.ws.dispatchCoordinationTurn('p2/pm', { scope: 'council', prompt: 'p2 council turn' });
    expect(cur.ws.store.getInboxDelivery(pmDmSent.message.messageId, 'p2/pm')?.status).toBe('queued');

    const dmWave = cur.ws.store.createWave({ goal: 'pm-dm wave' });
    const dmTask = cur.ws.store.createTask({
      waveId: dmWave.waveId, projectId: 'p1', title: 'Waiter', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    cur.ws.store.updateTask(dmTask.taskId, { status: 'waiting_dependency' });
    await cur.ws.runWave(dmWave.waveId, { maxTicks: 3 });

    const dmPrompt = promptsByAgent.find((p) => p.agent === 'p2/pm' && p.prompt.startsWith('[COORD:PM_DM]'));
    expect(dmPrompt?.prompt).toContain('[PM_DM_DAEMON_MSG]');
    expect(cur.ws.store.getInboxDelivery(pmDmSent.message.messageId, 'p2/pm')?.status).toBe('confirmed');

    // 5) R1-P1-5 (R4): Real MCP channel message rejects illegal pm-dm:p1__p1, pm-dm:p1__nonexistent, and self-targeted pm-dm:p1__p2!
    const beforeIllegalCount = cur.ws.store.listInboxDeliveries().length;
    expect(() =>
      router.callTool(p1PmTok, 'agora_collaborate', {action:'message', scopeId: 'pm-dm:p1__p1', agent: 'p1/pm', text: 'self' }),
    ).toThrow();
    expect(() =>
      router.callTool(p1PmTok, 'agora_collaborate', {action:'message', scopeId: 'pm-dm:p1__nonexistent', agent: 'p1/pm', text: 'ghost' }),
    ).toThrow();
    expect(() =>
      router.callTool(p1PmTok, 'agora_collaborate', {action:'message', scopeId: 'pm-dm:p1__p2', agent: 'p1/pm', text: 'self-in-pair' }),
    ).toThrow();
    expect(cur.ws.store.listInboxDeliveries()).toHaveLength(beforeIllegalCount);

    // 6) R2-NEW-P0 (R4): Real MCP `agora_handoff(submit_artifact)` cannot hijack merge reacceptance attempt with old version A,
    // AND real MCP `agora_handoff(resolve_internal, adopted)` is rejected while targetTaskId has unknown merge or pending reacceptance!
    const r4Wave = cur.ws.store.createWave({ goal: 'r4 mcp reacceptance guard' });
    const p1Up = cur.ws.store.createTask({
      waveId: r4Wave.waveId, projectId: 'p1', title: 'P1 manual merge', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'merged ok',
    });
    const p2Down = cur.ws.store.createTask({
      waveId: r4Wave.waveId, projectId: 'p2', title: 'P2 waiting on P1', assignee: 'p2/pm', acceptor: 'chief', acceptanceCriteria: 'after p1',
      status: 'running',
    });
    const p2PmLive = cur.ws.store.getPrincipal('p2/pm')!;
    const p2PmTok = auth.issue(p2PmLive);
    const p1W1Live = cur.ws.store.getPrincipal('p1/w1')!;
    const p1W1Tok = auth.issue(p1W1Live);

    const wgMcp = cur.ws.waitGroupEngine.requestInternalDependencies(p2PmLive, 'r4-mcp-wg', {
      taskId: p2Down.taskId,
      originTurnId: 'turn-p2-down',
      quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p2/pm', targetTaskId: p1Up.taskId }],
    });
    cur.ws.waitGroupEngine.markOriginTurnEnded('turn-p2-down');
    const mcpDepId = wgMcp.dependencies[0]!.requestId;

    const { worktree: r4Wt } = cur.ws.worktreeManager.createWorktree(p1PmLive, 'r4-mcp-wt', {
      projectId: 'p1', taskId: p1Up.taskId, agentId: 'p1/w1',
    });
    writeFileSync(join(r4Wt.worktreePath, 'r4-mcp.txt'), 'vA\n');
    git(r4Wt.worktreePath, 'add', 'r4-mcp.txt');
    git(r4Wt.worktreePath, 'commit', '-m', 'r4 mcp commit A');
    const r4ShaA = git(r4Wt.worktreePath, 'rev-parse', 'HEAD');
    const r4AttA = cur.ws.store.createAttempt({ taskId: p1Up.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 'r4-t-a' });
    cur.ws.store.updateAttemptStatus(r4AttA.attemptId, 'succeeded');
    router.callTool(p1W1Tok, 'agora_handoff', {
      action: 'submit_artifact', taskId: p1Up.taskId, attemptId: r4AttA.attemptId, kind: 'git_commit', versionRef: r4ShaA, checksPassed: true, evidence: 'A ok',
    });

    expect(() =>
      cur.ws.worktreeManager.mergeWorktree(p1PmLive, 'r4-mcp-merge', {
        worktreeId: r4Wt.worktreeId, approvedSha: r4ShaA, crashPoint: 'after_git_before_commit',
      }),
    ).toThrow(WorktreeSimulatedCrashError);
    // Restart via boot recovery to enter unknown + dual protected locks
    await cur.ws.shutdown();
    cur = open();
    const routerR4 = new RoleScopedMcpRouter(cur.ws, auth);
    const p1PmR4 = cur.ws.store.getPrincipal('p1/pm')!;
    const p1W1R4 = cur.ws.store.getPrincipal('p1/w1')!;
    const p2PmR4 = cur.ws.store.getPrincipal('p2/pm')!;
    const p1PmTokR4 = auth.issue(p1PmR4);
    const p1W1TokR4 = auth.issue(p1W1R4);
    const p2PmTokR4 = auth.issue(p2PmR4);
    const r4Op = cur.ws.worktreeManager.listWorktreeOperations({ worktreeId: r4Wt.worktreeId })[0]!;
    expect(r4Op.phase).toBe('unknown');

    // An unassigned PM cannot force adoption. Independently, the engine must
    // reject even an internal adoption while the merge state is unknown.
    const directAdoption = { requestId: mcpDepId, stage: 'adopted' as const };
    const tryAdoption = () => routerR4.callTool(p2PmTokR4, 'agora_handoff', {action:'resolve_internal', ...directAdoption});
    expect(tryAdoption).toThrow(/当前处理契约/);
    expect(() => cur.ws.waitGroupEngine.resolveInternalDependency('agent:p2/pm','unknown',directAdoption))
      .toThrow(/WORKTREE_OPERATION_UNKNOWN|unsettled/i);
    expect(cur.ws.store.getWaitGroup(wgMcp.waitGroup.waitGroupId)?.status).toBe('collecting');
    expect(cur.ws.store.listResumeIntents('queued').filter((r) => r.taskId === p2Down.taskId)).toHaveLength(0);

    // Confirm completed -> creates reacceptance artifact M
    const r4Confirmed = cur.ws.worktreeManager.reconcileWorktreeOperation(p1PmR4, 'r4-mcp-confirm', {
      intentId: r4Op.intentId, action: 'confirm_completed', expectedWriteGeneration: r4Op.writeGeneration,
    });
    const r4ArtM = r4Confirmed.reacceptanceArtifacts![0]!;

    // Real MCP submit_artifact trying to resubmit old version A on M's attemptId -> REJECTED!
    expect(() =>
      routerR4.callTool(p1W1TokR4, 'agora_handoff', {
        action: 'submit_artifact',
        taskId: p1Up.taskId,
        attemptId: r4ArtM.attemptId,
        kind: 'git_commit',
        versionRef: r4ShaA,
        checksPassed: true,
        evidence: 'hijack with old A',
      }),
    ).toThrow(/MERGE_REACCEPTANCE_LOCKED|merge reacceptance/i);

    expect(tryAdoption).toThrow(/当前处理契约/);
    expect(() => cur.ws.waitGroupEngine.resolveInternalDependency('agent:p2/pm','pending',directAdoption))
      .toThrow(/MERGE_REACCEPTANCE_REQUIRED|reacceptance/i);

    // Real MCP review_artifact accepting M -> succeeds upstream AND releases downstream WaitGroup!
    const r4RevM = routerR4.callTool(p1PmTokR4, 'agora_handoff', {
      action: 'review_artifact', artifactId: r4ArtM.artifactId, verdict: 'accepted',
    }) as { taskStatus: string };
    expect(r4RevM.taskStatus).toBe('succeeded');
    expect(cur.ws.store.getWaitGroup(wgMcp.waitGroup.waitGroupId)?.status).toBe('satisfied');
    expect(cur.ws.store.getTask(p2Down.taskId)?.status).toBe('ready');
    expect(cur.ws.store.listResumeIntents('queued').filter((r) => r.taskId === p2Down.taskId)).toHaveLength(1);
    expect(p2PmTok).toBeTruthy();

    // [R5: R1-P2-1-EXT] Stale-generation queued/1 delivery is discoverable via inbox.list(staleOnly/generation)
    // and explicitly reconcilable via inbox.reconcile RPC without breaking active current-generation queued guards!
    const gen1Before = cur.ws.store.getPrincipal('p1/w1')!.generation;
    const staleQueued = cur.ws.sendChannelMessage({
      scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: 'rpc-stale-queued-msg',
    });
    expect(staleQueued.delivery).toMatchObject({ status: 'queued', generation: gen1Before });
    const r5NextGen = cur.ws.store.bumpPrincipalGeneration('p1/w1');
    expect(r5NextGen).toBe(gen1Before + 1);

    const listedStale = routeWorkspace(
      { id: 80, method: 'inbox.list', params: { recipientAgentId: 'p1/w1', staleOnly: true, generation: gen1Before } },
      cur.ws, cur.user, formatUserActorKey('op'), 'cmd-r5-list-stale', routerR4, () => {}, () => {},
    ) as { deliveries: Array<{ messageId: string; status: string; generation: number }> };
    expect(listedStale.deliveries.some((d) => d.messageId === staleQueued.message.messageId && d.status === 'queued' && d.generation === gen1Before)).toBe(true);

    // Omitting targetGeneration via RPC rejects with STALE_GENERATION
    expect(() =>
      routeWorkspace(
        { id: 81, method: 'inbox.reconcile', params: { messageId: staleQueued.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue' } },
        cur.ws, cur.user, formatUserActorKey('op'), 'cmd-r5-stale-omit', routerR4, () => {}, () => {},
      ),
    ).toThrow(/generation/i);

    // Explicit targetGeneration=r5NextGen via RPC succeeds & migrates to queued/r5NextGen
    const migrated = routeWorkspace(
      { id: 82, method: 'inbox.reconcile', params: { messageId: staleQueued.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: r5NextGen } },
      cur.ws, cur.user, formatUserActorKey('op'), 'cmd-r5-stale-migrate', routerR4, () => {}, () => {},
    ) as { delivery: { status: string; generation: number } };
    expect(migrated.delivery).toMatchObject({ status: 'queued', generation: r5NextGen });

    // Once migrated to active current generation, inbox.reconcile rejects with INBOX_DELIVERY_NOT_UNKNOWN
    expect(() =>
      routeWorkspace(
        { id: 83, method: 'inbox.reconcile', params: { messageId: staleQueued.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm' } },
        cur.ws, cur.user, formatUserActorKey('op'), 'cmd-r5-active-reject', routerR4, () => {}, () => {},
      ),
    ).toThrow(/INBOX_DELIVERY_NOT_UNKNOWN|expected "unknown"/i);
  });

  it('[R7: R6-NEW-P1-1] rejects invalid reconcile.execute params across DaemonRpcRequestSchema and routeWorkspace with zero state/lock/metadata mutation, then recovers on valid retry-clean', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-daemon-r7-rec-')));
    const root = join(dir, 'repo');
    const p1Dir = join(root, 'p1');
    mkdirSync(p1Dir, { recursive: true });
    const configFile = join(root, 'agora.config.yaml');
    writeFileSync(
      configFile,
      [
        'projects:',
        '  p1:',
        '    rootDir: p1',
        '    pm: { adapter: codex-app-server, model: lead }',
        '    worker: { adapter: codex-app-server, model: dev }',
        '    workers:',
        '      w1: {}',
      ].join('\n') + '\n',
      'utf8',
    );
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: Date.now() });
      },
    });
    const ws = openWorkspace({
      workspaceId: 'ws-r7-rec',
      rootDir: root,
      dbPath: join(dir, 'state.sqlite'),
      configFile,
      clock: new ManualClock(),
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
    });
    const user = new UserWorkspace(ws);
    onTestFinished(async () => {
      await ws.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const router = new RoleScopedMcpRouter(ws, new AgentTokenAuthority('r7-reconcile-validation-secret'));

    const wave = ws.store.createWave({ waveId: 'wv-r7-rec', goal: 'r7 rpc reconcile validation' });
    const child = ws.store.createTask({
      taskId: 't-r7-rpc-c', waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
    });
    const cAtt = ws.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-rpc-c' });
    ws.store.updateAttemptStatus(cAtt.attemptId, 'succeeded');
    const cArt = ws.store.createArtifact({ taskId: child.taskId, attemptId: cAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'RPC_EV', checksPassed: true });
    ws.store.recordArtifactVerdict(cArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

    const parent = ws.store.createTask({
      taskId: 't-r7-rpc-p', waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      status: 'running', targetDir: p1Dir,
    });
    const w1 = ws.store.getPrincipal('p1/w1')!;
    ws.waitGroupEngine.requestInternalDependencies(w1, 'r7-rpc-wg', {
      taskId: parent.taskId, originTurnId: 't-rpc-orig', quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
    });
    ws.waitGroupEngine.markOriginTurnEnded('t-rpc-orig');
    ws.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
    const ri = ws.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
    const msg = ws.sendChannelMessage({
      scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R7_RPC_MSG]',
    });

    // Trigger 3x SQLITE_BUSY pre-dispatch rollback -> needs_reconciliation(stopped_clean) with protected lock + metadata!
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

    const invalidCases: Array<Record<string, unknown>> = [
      { intentId: ei.intentId, action: 'retry_clean', expectedWriteGeneration: ei.writeGeneration },
      { intentId: ei.intentId, action: 'observe', confirmedStopEvidence: 'bogus_evidence' },
      { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: 1.5 },
      { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: 0 },
      { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: '1' },
    ];
    for (const [idx, params] of invalidCases.entries()) {
      expect(DaemonRpcRequestSchema.safeParse({ id: 200 + idx, method: 'reconcile.execute', params }).success).toBe(false);
      expect(() =>
        routeWorkspace(
          { id: 200 + idx, method: 'reconcile.execute', params },
          ws, user, formatUserActorKey('op'), `cmd-r7-bad-${idx}`, router, () => {}, () => {},
        ),
      ).toThrow();
    }

    // Assert ZERO state mutation after all invalid routeWorkspace calls!
    expect(ws.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
    expect(ws.store.getTask(parent.taskId)?.status).toBe('needs_reconciliation');
    expect(ws.lockManager.inspect(p1Dir)?.status).toBe('reconciliation_protected');
    expect(ws.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
    expect(ws.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');

    // Now invoke routeWorkspace with valid action='retry-clean' -> succeeds & preserves revision=1!
    const okParams = { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration };
    expect(DaemonRpcRequestSchema.safeParse({ id: 300, method: 'reconcile.execute', params: okParams }).success).toBe(true);
    const res = await routeWorkspace(
      { id: 300, method: 'reconcile.execute', params: okParams },
      ws, user, formatUserActorKey('op'), 'cmd-r7-ok', router, () => {}, () => {},
    ) as { lockReleased: boolean; resultingTaskStatus: string };
    expect(res.lockReleased).toBe(true);
    expect(res.resultingTaskStatus).toBe('ready');
    expect(ws.lockManager.inspect(p1Dir)).toBeNull();
    expect(ws.store.getTask(parent.taskId)?.revision).toBe(1);
    expect(ws.store.getResumeIntent(ri.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
    expect(ws.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });
  });
});
