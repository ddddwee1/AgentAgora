import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, CommonsCoordinator, ManualClock, PolicyForbiddenError, StaleGenerationError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter, startStdioMcpServer } from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  const allowedScopes =
    role === 'chief'
      ? ['root', 'council']
      : role === 'pm'
        ? ['council', `project:${projectId}`]
        : [`project:${projectId}`];
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes,
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

describe('Phase 2 @agora/mcp-server Role-Trimmed Catalog, Token Auth & Stdio JSON-RPC 2.0', () => {
  let tempDir = '';
  let dbPath = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-mcp-'));
    dbPath = join(tempDir, 'state.sqlite');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('trims tools per role, enforces ACLs on tool calls, and revokes stale tokens immediately after generation bump', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-mcp',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-mcp', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-mcp', 'p1/pm', 'pm', 'p1', join(tempDir, 'p1'));
    const pm2 = makePrincipal('ws-mcp', 'p2/pm', 'pm', 'p2', join(tempDir, 'p2'));
    const w1 = makePrincipal('ws-mcp', 'p1/w1', 'worker', 'p1', join(tempDir, 'p1'));
    const w2 = makePrincipal('ws-mcp', 'p2/w2', 'worker', 'p2', join(tempDir, 'p2'));
    for (const p of [chief, pm1, pm2, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const auth = new AgentTokenAuthority('test-secret-key-phase2');
    const router = new RoleScopedMcpRouter(orch, auth);

    const chiefTok = auth.issue(chief);
    const pm1Tok = auth.issue(pm1);
    const w1Tok = auth.issue(w1);

    // Tampered token rejected
    expect(() => router.authenticate(`${w1Tok}tampered`)).toThrow();

    // Role-trimmed tool catalogs (Rev 2.3 §7.3)
    const chiefTools = router.listToolsForToken(chiefTok).map((t) => t.name);
    const pm1Tools = router.listToolsForToken(pm1Tok).map((t) => t.name);
    const w1Tools = router.listToolsForToken(w1Tok).map((t) => t.name);

    expect(router.callTool(chiefTok, 'agora_more', { name: 'agora_manage_project' })).toHaveProperty('inputSchema');
    expect(chiefTools).not.toContain('agora_manage_worker');
    expect(router.callTool(pm1Tok, 'agora_more', { name: 'agora_manage_worker' })).toHaveProperty('inputSchema');
    expect(pm1Tools).not.toContain('agora_manage_project');
    expect(w1Tools).not.toContain('agora_manage_project');
    expect(w1Tools).not.toContain('agora_manage_worker');
    expect(w1Tools).toContain('agora_more');
    expect(router.callTool(w1Tok, 'agora_more', { name: 'agora_board' })).toHaveProperty('inputSchema');
    expect(() => router.callTool(w1Tok, 'agora_more', { name: 'agora_manage_project', arguments: {} })).toThrow();
    expect(() => router.callTool(w1Tok, 'agora_more', { name: 'agora_more' })).toThrow();
    expect(router.callTool(w1Tok, 'agora_more', {
      name: 'agora_board', arguments: { action: 'read', scopeId: 'project:p1' },
    })).toMatchObject({ indexOnly: true });

    // Worker cannot call Chief/PM tools or read project:p2 channel
    expect(() => router.callTool(w1Tok, 'agora_manage_project', { action: 'create' })).toThrow(PolicyForbiddenError);
    expect(() => router.callTool(w1Tok, 'agora_read_channel', { scopeId: 'project:p2' })).toThrow(PolicyForbiddenError);

    // Happy-path board write with optimistic expectedRevision + conflict rejection
    const write1 = router.callTool(w1Tok, 'agora_board', {
      action: 'write',
      scopeId: 'project:p1',
      itemId: 'item-1',
      content: { note: 'v1' },
      commandId: 'cmd-b1',
    }) as { item: { revision: number } };
    expect(write1.item.revision).toBe(1);
    expect(write1.item).not.toHaveProperty('content');
    const read = (itemId?: string) => router.callTool(w1Tok, 'agora_board', {
      action: 'read', scopeId: 'project:p1', itemId,
    }) as { items: unknown[] };
    router.callTool(w1Tok, 'agora_board', { action: 'write', itemId: 'other', content: { old: 'x'.repeat(20000) } });
    expect(read().items).toHaveLength(2);
    expect(JSON.stringify(read()).length).toBeLessThan(500);
    expect(read('item-1').items).toMatchObject([{ content: { note: 'v1' } }]);
    expect(read('unknown').items).toEqual([]);
    expect(() => router.callTool(w1Tok, 'agora_board', {
      action: 'read', scopeId: 'project:p2', itemId: 'item-1',
    })).toThrow(PolicyForbiddenError);

    expect(() =>
      router.callTool(w1Tok, 'agora_board', {
        action: 'write',
        scopeId: 'project:p1',
        itemId: 'item-1',
        content: { note: 'stale' },
        expectedRevision: 0,
        commandId: 'cmd-b-stale',
      }),
    ).toThrow(/Revision conflict/i);

    // Stdio JSON-RPC 2.0 round-trip (`initialize`, `tools/list`, `tools/call` OK + 403 error payload)
    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let buffer = '';
    output.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        responses.push(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    });

    const server = startStdioMcpServer({ router, token: w1Tok, input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agora_roster', arguments: {} } })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'agora_read_channel', arguments: { scopeId: 'project:p2' } },
      })}\n`,
    );

    for (let i = 0; i < 30 && responses.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    expect(responses).toHaveLength(4);
    expect((responses[0]?.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe('agora-mcp-server');
    const listedNames = ((responses[1]?.result as { tools: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedNames).not.toContain('agora_manage_project');
    expect((responses[2]?.result as { isError: boolean })?.isError).toBe(false);
    const errPayload = JSON.parse(
      ((responses[3]?.result as { content: Array<{ text: string }> })?.content[0]?.text) ?? '{}',
    ) as { statusCode: number; error: string };
    expect((responses[3]?.result as { isError: boolean })?.isError).toBe(true);
    expect(errPayload.statusCode).toBe(403);
    expect(errPayload.error).toBe('POLICY_FORBIDDEN');

    // PM bumps worker generation -> old worker token immediately fails with 403 StaleGenerationError!
    router.callTool(pm1Tok, 'agora_manage_worker', { action: 'bump_generation', agentId: 'p1/w1' });
    expect(() => router.callTool(w1Tok, 'agora_roster', {})).toThrow(StaleGenerationError);

    await orch.shutdown();
  });

  it('supports Phase 3 agora_kb (L1 -> L2 promotion & Chief L1 403) and dynamic org tools over stdio MCP', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const commonsDir = join(tempDir, 'commons');
    const commons = new CommonsCoordinator({ commonsDir, clock });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-kb-mcp',
      dbPath,
      vaultBaseDir: join(tempDir, 'vault'),
      commonsCoordinator: commons,
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });

    const chief = makePrincipal('ws-kb-mcp', 'chief', 'chief', null, tempDir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();

    const auth = new AgentTokenAuthority('phase3-mcp-secret');
    const router = new RoleScopedMcpRouter(orch, auth);
    const chiefTok = auth.issue(chief);

    // 1. Chief creates project p1 & PM p1/pm via `agora_manage_project`
    const createdProj = router.callTool(chiefTok, 'agora_manage_project', {
      action: 'create',
      projectId: 'p1',
      name: 'Auth Service',
      rootDir: join(tempDir, 'p1'),
      engineKind: 'scripted-mock',
    }) as { pmPrincipal: AgentPrincipal };
    const pmTok = auth.issue(createdProj.pmPrincipal);

    // 2. PM creates Worker p1/w1 via `agora_manage_worker`
    const createdW = router.callTool(pmTok, 'agora_manage_worker', {
      action: 'create',
      agentId: 'p1/w1',
      engineKind: 'scripted-mock',
    }) as { worker: AgentPrincipal };
    const wTok = auth.issue(createdW.worker);

    // 3. Worker proposes L1 -> PM verifies & nominates -> Chief promotes via stdio JSON-RPC 2.0 `agora_kb`!
    const prop = router.callTool(wTok, 'agora_kb', {
      action: 'propose_l1',
      id: 'mcp-kb-note',
      title: 'MCP KB Guideline',
      kind: 'pattern',
      body: 'Always sign AGORA_AGENT_TOKEN with HMAC-SHA256.',
      tags: ['mcp', 'security'],
    }) as { entry: { entry: { id: string } } };
    expect(prop.entry.entry.id).toBe('mcp-kb-note');

    router.callTool(pmTok, 'agora_kb', { action: 'review_l1', entryId: 'mcp-kb-note', verdict: 'verified' });
    const nom = router.callTool(pmTok, 'agora_kb', { action: 'nominate_l2', entryId: 'mcp-kb-note' }) as {
      proposal: { proposalId: string };
    };

    // Chief invokes async `agora_kb(promote_l2)` over real stdio JSON-RPC 2.0!
    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let buffer = '';
    output.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        responses.push(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    });
    const server = startStdioMcpServer({ router, token: chiefTok, input, output });
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'agora_kb',
          arguments: { action: 'promote_l2', proposalId: nom.proposal.proposalId, verdict: 'approve' },
        },
      })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'agora_kb', arguments: { action: 'search', scope: 'project:p1', query: 'HMAC' } },
      })}\n`,
    );
    for (let i = 0; i < 40 && responses.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    const byId = new Map(responses.map((r) => [r.id, r]));
    const promoteRes = byId.get(10)?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(promoteRes.isError).toBe(false);
    expect(JSON.parse(promoteRes.content[0]!.text).proposal.status).toBe('published');

    // Chief reading project:p1 L1 vault directly MUST fail with 403!
    const forbiddenRes = byId.get(11)?.result as { isError: boolean; content: Array<{ text: string }> };
    expect(forbiddenRes.isError).toBe(true);
    expect(JSON.parse(forbiddenRes.content[0]!.text).statusCode).toBe(403);

    // Search L2 returns the promoted entry
    const found = router.callTool(wTok, 'agora_kb', { action: 'search', scope: 'L2', query: 'HMAC' }) as {
      entries: Array<{ id: string }>;
    };
    expect(found.entries.map((e) => e.id)).toContain('mcp-kb-note');

    commons.close();
    await orch.shutdown();
  });
});
