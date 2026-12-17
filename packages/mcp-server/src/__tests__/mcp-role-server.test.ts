import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError, StaleGenerationError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    const fields = (token:string, name:string) => router.listToolsForToken(token).find(t=>t.name===name)!
      .inputSchema.properties as Record<string,{enum?:string[]}>;
    const pm = fields(pm1Tok,'agora_handoff');
    expect(pm.action?.enum).toEqual(['delegate']);
    expect(pm).not.toHaveProperty('returnToChief');
    expect(fields(chiefTok,'agora_handoff').action?.enum).toEqual(['consult','delegate']);
    expect(fields(chiefTok,'agora_handoff')).not.toHaveProperty('evidence');
    expect(fields(chiefTok,'agora_board').action?.enum).not.toContain('publish_contract');
    expect(() => router.callTool(chiefTok,'agora_board',{action:'publish_contract'})).toThrow();
    expect(() => router.callTool(pm1Tok,'agora_handoff',{action:'consult'})).toThrow();
    expect(() => router.callTool(chiefTok,'agora_board',{action:'typo',itemId:'accidental'})).toThrow();
    expect(orch.store.getBoardItem('council','accidental')).toBeNull();
    expect(router.callTool(w1Tok,'agora_more',{name:'agora_dependency'})).toMatchObject({
      inputSchema:{properties:{action:{enum:['list','resolve_internal']}}}});
    const initial = router.catalogDigest(pm1);
    orch.store.setSetting('org.frozen',['p1']);
    expect(router.catalogDigest(pm1)).not.toBe(initial);
    expect(router.listToolsForToken(pm1Tok).map(t=>t.name)).not.toContain('agora_handoff');
    expect(router.callTool(pm1Tok,'agora_more',{name:'agora_board'})).toMatchObject({
      inputSchema:{properties:{action:{enum:['read']}}}});
    orch.store.setSetting('org.frozen',[]);
    expect(router.catalogDigest(pm1)).toBe(initial);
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

    const roster = router.callTool(w1Tok,'agora_context',{view:'roster'}) as {agents:AgentPrincipal[]};
    expect(roster.agents.map(a=>a.agentId)).toContain(w1.agentId);
    expect(roster.agents.map(a=>a.agentId)).not.toContain(w2.agentId);
    expect(JSON.stringify(roster)).not.toContain('fileScope');
    expect(()=>router.callTool(w1Tok,'agora_context',{view:'roster',evidenceRef:'x'})).toThrow();
    expect(()=>router.callTool(w1Tok,'agora_context',{view:'everything'})).toThrow();

    // Board writes return only a receipt and reject stale revisions.
    const write1 = router.callTool(w1Tok, 'agora_board', {
      action: 'write',
      scopeId: 'project:p1',
      itemId: 'item-1',
      content: { note: 'v1' }, revision:0,
      commandId: 'cmd-b1',
    });
    expect(write1).toEqual({replayed:false,itemId:'item-1',revision:1,changed:['note']});
    const read = (itemId?: string) => router.callTool(w1Tok, 'agora_board', {
      action: 'read', scopeId: 'project:p1', itemId,
    }) as { items: unknown[] };
    router.callTool(w1Tok, 'agora_board', { action: 'write', itemId: 'other', revision:0, content: { old: 'x'.repeat(20000) } });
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
        revision: 0,
        commandId: 'cmd-b-stale',
      }),
    ).toThrow(/Revision conflict/i);

    const update = (args:Record<string,unknown>)=>router.callTool(w1Tok,'agora_board',
      {action:'write',itemId:'item-1',...args});
    expect(()=>update({text:'missing revision'})).toThrow();
    expect(()=>update({revision:1,text:'mixed',patch:{note:'x'}})).toThrow();
    expect(update({revision:1,text:'draft'})).toMatchObject({revision:2,changed:['text']});
    expect(read('item-1').items).toMatchObject([{content:{note:'v1',text:'draft'}}]);
    const patch = {revision:2,patch:{note:null},commandId:'remove-note'};
    expect(update(patch)).toMatchObject({revision:3,changed:['note']});
    expect(update(patch)).toMatchObject({replayed:true,revision:3});
    expect(read('item-1').items).not.toHaveProperty('0.content.note');
    expect(update({revision:3,content:{body:'structured'}})).toMatchObject({revision:4});
    expect(read('item-1').items).not.toHaveProperty('0.content.text');
    const before = orch.store.listChannelMessages().length;
    for (const args of [{agent:''},{agent:null},{agent:'nonexistent'},{agents:['p1/w1']},{agentId:'p1/w1'}])
      expect(()=>router.callTool(pm1Tok,'agora_send',{scopeId:'project:p1',text:'private',...args})).toThrow();
    expect(orch.store.listChannelMessages()).toHaveLength(before);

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
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agora_context', arguments: {view:'roster'} } })}\n`,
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
    expect(responses[0]?.result).toMatchObject({instructions: expect.stringContaining('workerModels')});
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
    expect(() => router.callTool(w1Tok, 'agora_context', {view:'roster'})).toThrow(StaleGenerationError);

    await orch.shutdown();
  });

  it('creates a project and lists its library over stdio MCP', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-kb-mcp',
      dbPath,
      worktreeBaseDir: join(tempDir, 'vault'),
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

    expect(await router.callTool(wTok,'agora_library',{})).toMatchObject({files:[]});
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
          name: 'agora_library',
          arguments: { projectId:'p1' },
        },
      })}\n`,
    );
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'agora_library', arguments: { projectId:'p1', path:'../outside' } },
      })}\n`,
    );
    for (let i = 0; i < 40 && responses.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    const byId = new Map(responses.map((r) => [r.id, r]));
    expect(JSON.stringify(byId.get(10))).toContain('files');
    expect(byId.get(11)?.result).toMatchObject({isError:true});
    await orch.shutdown();
  });
});

it.each(['all','any','count'] as const)('registers and replays one %s group through the current task', async mode=>{
  const root = mkdtempSync(join(tmpdir(),'agora-group-'));
  const org = new AgoraOrchestrator({workspaceId:'test',dbPath:':memory:',providers:{}});
  try {
    const {store} = org;
    const auth = new AgentTokenAuthority('wait-group-mcp-fixture');
    const router = new RoleScopedMcpRouter(org,auth);
    const principals = ['author','one','two','three'].map(id=>makePrincipal('test','p/'+id,'worker','p',root));
    for(const p of principals) org.registerAgent(p,{engineKind:'scripted-mock'});
    store.upsertProject({projectId:'p',name:'test',rootDir:root,pmAgentId:'p/pm',status:'active'});
    const {waveId} = store.createWave({goal:'test group'});
    const [parent,...targets] = principals.map(({agentId})=>store.createTask({assignee:agentId,waveId,
      projectId:'p',acceptor:'p/pm',title:'test',acceptanceCriteria:'test',delivery:'auto'}));
    const token = auth.issue(principals[0]!);
    const context = (args={})=>router.callTool(token,'agora_context',args);
    expect(context()).toMatchObject({tasks:[]});
    expect((context({view:'history'}) as {tasks:unknown[]}).tasks).toHaveLength(4);
    const items = targets.map(t=>({targetTaskId:t.taskId,handlerAgentId:t.assignee}));
    const call = (args={})=>router.callTool(token,'agora_more',{name:'agora_dependency',arguments:{
      action:'request',commandId:'group',items,partialPolicy:'use_partial',deadlineMs:2000,...args,
    }});
    expect(()=>call()).toThrow();
    vi.spyOn(org,'getActiveExecutionContextForAgent').mockReturnValue({
      taskId:parent!.taskId,attemptId:'att',turnId:'turn',waveId,
    });
    for (const invalid of [{items:[]},{items:[items[0],items[0]]},{items:[{...items[0],handlerAgentId:'p/two'}]},
      {taskId:'override'},{quorum:{mode:'count',threshold:4}},{quorum:{mode:'all',threshold:1}}])
      expect(()=>call(invalid)).toThrow();
    expect(store.listWaitGroups()).toHaveLength(0);
    const quorum = {mode,threshold: mode==='all'?3:mode==='any'?1:2};
    const input = mode==='all'?{}:{quorum};
    expect(call(input)).toMatchObject({replayed:false,waitGroup:{quorum,originTurnId:'turn',partialPolicy:'use_partial'}});
    expect(call(input)).toMatchObject({replayed:true});
    expect(store.listWaitGroups()).toHaveLength(1);
    expect(store.listDependencies()).toHaveLength(3);
  } finally { await org.shutdown();rmSync(root,{recursive:true,force:true}); }
});
