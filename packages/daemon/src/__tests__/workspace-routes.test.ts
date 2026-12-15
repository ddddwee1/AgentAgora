import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgoraOrchestrator, ManualClock, UserWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { DaemonRpcRequestSchema, formatUserActorKey, type DaemonRpcRequest } from '@agora/protocol';
import { routeWorkspace } from '../workspace-routes.js';

describe('workspace RPC boundary', () => {
  let ws: AgoraOrchestrator;
  let user: UserWorkspace;
  let router: RoleScopedMcpRouter;
  let detach: (() => void) | undefined;
  const frames: unknown[] = [];

  async function request(method: DaemonRpcRequest['method'], params = {}, commandId: string = method) {
    const req = DaemonRpcRequestSchema.parse({ id: 1, method, params });
    return routeWorkspace(req, ws, user, formatUserActorKey('test'), commandId, null, router,
      frame => frames.push(frame), cleanup => { detach = cleanup; });
  }

  beforeEach(() => {
    frames.length = 0;
    ws = new AgoraOrchestrator({ workspaceId: 'ws', dbPath: ':memory:', providers: {}, clock: new ManualClock() });
    user = new UserWorkspace(ws);
    router = new RoleScopedMcpRouter(ws, new AgentTokenAuthority('local-test-issuer'));
    ws.boot();
  });

  afterEach(async () => {
    detach?.();
    detach = undefined;
    await ws.shutdown();
  });

  it('separates snapshot replay from live delivery and detaches cleanly', async () => {
    const fromSeq = ws.store.getLatestWorkspaceSeq();
    const first = ws.store.appendEvent('before', {});
    const receipt = await request('workspace.attach', { fromSeq, subscribe: false });
    expect(receipt).toMatchObject({ snapshot: { snapshotSeq: first.workspaceSeq }, missedEvents: [first] });
    expect(receipt).not.toHaveProperty('unsubscribe');
    expect(detach).toBeUndefined();

    await request('workspace.attach', { includeTransientDeltas: false });
    const live = ws.store.appendEvent('after', {});
    expect(detach).toBeTypeOf('function');
    detach!();
    ws.store.appendEvent('detached', {});
    expect(frames).toEqual([{ notification: 'workspace.event', event: live }]);
    expect(await request('workspace.events_page', { afterSeq: fromSeq, limit: 1 }))
      .toEqual({ events: [first], nextCursor: first.workspaceSeq, hasMore: true });
  });

  it('retains task command receipts and detects a changed payload', async () => {
    const { waveId } = ws.store.createWave({ goal: 'test', budget: ws.config.runtime.waveBudget });
    const { taskId } = ws.store.createTask({
      projectId: 'p', waveId, title: 'job', assignee: 'p/a', acceptor: 'p/pm', acceptanceCriteria: 'ok',
    });
    expect(await request('task.pause', { taskId })).toEqual({ paused: true, replayed: false });
    expect(await request('task.pause', { taskId })).toEqual({ paused: true, replayed: true });
    await expect(request('task.pause', { taskId: 'other' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(ws.store.getTask(taskId)?.status).toBe('paused');
  });

  it('distinguishes missing commons status, operational errors and MCP authorization', async () => {
    expect(await request('commons.status')).toBeNull();
    await expect(request('commons.reindex')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(request('mcp.tools_list')).rejects.toMatchObject({ code: 'POLICY_FORBIDDEN' });
    await expect(request('mcp.tools_call', { name: 'agora_context' })).rejects.toMatchObject({ code: 'POLICY_FORBIDDEN' });
  });
});
