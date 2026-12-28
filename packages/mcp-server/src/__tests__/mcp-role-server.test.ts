import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { ExchangeStore, exchangeServer } from '@agora/core/knowledge';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError, StaleGenerationError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionCatalog } from '../catalog.js';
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
    vi.stubEnv('AGORA_HOME', join(tempDir,'home'));
    dbPath = join(tempDir, 'state.sqlite');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('switches an existing Chief to the exchange menu and keeps confirmation on the host',async()=>{
    const orch=new AgoraOrchestrator({workspaceId:'library',dbPath,clock:new ManualClock(),
      providers:{'scripted-mock':new ScriptedMockAdapter({onTurn:async()=>{}})}});
    const store=new ExchangeStore(':memory:');
    const server=exchangeServer(store,tempDir);
    try {
      const chief=makePrincipal('library','chief','chief',null,tempDir);
      orch.registerAgent(chief,{engineKind:'scripted-mock'});
      orch.boot();
      const auth=new AgentTokenAuthority('exchange-menu-fixture');
      const router=new RoleScopedMcpRouter(orch,auth);
      const token=auth.issue(chief);
      const actions=()=> {
        const schema=router.listToolsForToken(token).find(t=>t.name==='agora_library')!.inputSchema;
        return (schema.properties as Record<string,{enum?:string[]}>).action!.enum;
      };
      expect(actions()).toContain('sources');
      const key=randomBytes(32).toString('base64url');
      store.grant('test','member',key);
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const address=server.address();
      if (!address || typeof address==='string') throw new Error('Missing HTTP test server');
      const dir=join(tempDir,'home','operator');
      mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,'exchange.json'),JSON.stringify({origin:'http://127.0.0.1:'+address.port,
        account:'test',token:key,policy:'allow'}),{mode:0o600});
      expect(actions()).toEqual(['search','read']);
      orch.topologyManager.createProject(chief,'create-main',{projectId:'main',name:'Main',rootDir:tempDir,pmAgentId:null});
      const {waveId}=orch.store.createWave({goal:'save'});
      const {taskId}=orch.store.createTask({waveId,projectId:'main',assignee:'chief',title:'save',acceptanceCriteria:'ok'});
      orch.store.updateTask(taskId,{status:'running'});
      vi.spyOn(orch,'getActiveExecutionContextForAgent').mockReturnValue({taskId,waveId,attemptId:'writing',turnId:'turn'});
      expect(actions()).toEqual(['search','read','write','push','feedback','withdraw']);
      const call=(args:Record<string,unknown>)=>router.callTool(token,'agora_library',args);
      const {id,rev}=await call({action:'write',title:'sample',expected:0,content:'sample draft',tags:['test']}) as {id:string,rev:number};
      expect(await call({action:'read',id})).toMatchObject({content:'sample draft'});
      expect(()=>call({action:'push',id,expected:rev,confirm:'forbidden'})).toThrow(/confirm/);
      expect(()=>call({action:'withdraw',id,base:1,confirm:'forbidden'})).toThrow(/confirm/);
      await expect(call({action:'withdraw',id,base:1})).rejects.toMatchObject({statusCode:404});
      const published=await call({action:'push',id,expected:rev}) as {id:string,version:number};
      const withdraw={action:'withdraw',id:published.id,base:published.version};
      orch.store.setSetting('org.frozen',['main']);
      expect(actions()).toEqual(['search','read']);
      await expect(call({action:'push',id,expected:rev})).rejects.toMatchObject({statusCode:403});
      await expect(call(withdraw)).rejects.toMatchObject({statusCode:403});
      orch.store.setSetting('org.frozen',[]);
      expect(await call(withdraw)).toMatchObject({id:published.id,agent:true,status:'withdrawn'});
      await expect(call({action:'read',id:published.id})).rejects.toMatchObject({statusCode:404});
      expect(store.stats()).toMatchObject({entries:0,versions:1});
    } finally {
      if(server.listening) await new Promise<void>(resolve=>server.close(()=>resolve()));
      store.close();
      await orch.shutdown();
    }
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
    expect(fields(pm1Tok,'agora_collaborate').action?.enum).toEqual(['delegate','message']);
    expect(fields(chiefTok,'agora_collaborate').action?.enum).toContain('review');
    expect(fields(chiefTok,'agora_collaborate')).not.toHaveProperty('evidence');
    expect(fields(chiefTok,'agora_board').action?.enum).not.toContain('publish_contract');
    expect(() => router.callTool(chiefTok,'agora_board',{action:'publish_contract'})).toThrow();
    expect(() => router.callTool(pm1Tok,'agora_collaborate',{action:'review'})).toThrow();
    expect(() => router.callTool(chiefTok,'agora_board',{action:'typo',itemId:'accidental'})).toThrow();
    expect(orch.store.getBoardItem('council','accidental')).toBeNull();
    const initial = router.catalogDigest(pm1);
    orch.store.setSetting('org.frozen',['p1']);
    expect(router.catalogDigest(pm1)).not.toBe(initial);
    expect(router.listToolsForToken(pm1Tok).map(t=>t.name)).not.toContain('agora_handoff');
    expect(fields(pm1Tok,'agora_board').action?.enum).toEqual(['read']);
    expect(()=>router.callTool(pm1Tok,'agora_board',{action:'write',itemId:'frozen',revision:0,text:'x'})).toThrow();
    orch.store.setSetting('org.frozen',[]);
    expect(router.catalogDigest(pm1)).toBe(initial);
    // Tampered token rejected
    expect(() => router.authenticate(`${w1Tok}tampered`)).toThrow();

    // Role-trimmed tool catalogs (Rev 2.3 §7.3)
    const chiefTools = router.listToolsForToken(chiefTok).map((t) => t.name);
    const pm1Tools = router.listToolsForToken(pm1Tok).map((t) => t.name);
    const w1Tools = router.listToolsForToken(w1Tok).map((t) => t.name);

    expect(chiefTools).toEqual(['agora_context','agora_board','agora_library','agora_collaborate']);
    expect(pm1Tools).toContain('agora_configure');
    expect(w1Tools).not.toContain('agora_configure');
    expect(router.callTool(w1Tok,'agora_board',{action:'read',scopeId:'project:p1'})).toMatchObject({indexOnly:true});
    expect(() => router.callTool(w1Tok,'agora_configure',{action:'create'})).toThrow(PolicyForbiddenError);
    expect(() => router.callTool(w1Tok,'agora_context',{view:'channel',scopeId:'project:p2'})).toThrow(PolicyForbiddenError);
    for (const removed of ['agora_more','agora_manage_project','agora_manage_worker','agora_read_channel',
      'agora_reorg','agora_dependency','agora_send'])
      expect(() => router.callTool(w1Tok,removed,{})).toThrow(PolicyForbiddenError);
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
    expect(read('item-1')).toMatchObject({content:{note:'v1'}});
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
    expect(read('item-1')).toMatchObject({content:{note:'v1',text:'draft'}});
    const patch = {revision:2,patch:{note:null},commandId:'remove-note'};
    expect(update(patch)).toMatchObject({revision:3,changed:['note']});
    expect(update(patch)).toMatchObject({replayed:true,revision:3});
    expect(read('item-1')).not.toHaveProperty('content.note');
    expect(update({revision:3,content:{body:'structured'}})).toMatchObject({revision:4});
    expect(read('item-1')).not.toHaveProperty('content.text');
    const before = orch.store.listChannelMessages().length;
    for (const args of [{agent:''},{agent:null},{agent:'nonexistent'},{agents:['p1/w1']},{agentId:'p1/w1'}])
      expect(()=>router.callTool(pm1Tok,'agora_collaborate', {action:'message',scopeId:'project:p1',text:'private',...args})).toThrow();
    expect(orch.store.listChannelMessages()).toHaveLength(before);

    // A misspelled parameter could be a restriction, so the call is refused instead of running without it.
    const delegate = (args:Record<string,unknown>)=>()=>router.callTool(chiefTok,'agora_collaborate',{action:'delegate',agent:'p1/w1',text:'look',...args});
    expect(delegate({repo_write:false})).toThrow(/不支持参数 repo_write，是否想用 repoWrite。本次调用未执行/);
    expect(delegate({repowrite:false})).toThrow(/是否想用 repoWrite/);
    expect(delegate({sandbox:'read-only'})).toThrow(/不支持参数 sandbox，可用参数 .*repoWrite/);
    expect(delegate({repoWrite:'false'})).toThrow(/repoWrite 应为 true 或 false/);
    expect(delegate({readOnly:true})).toThrow(/readOnly 已移除/);
    expect(orch.store.listTasks()).toEqual([]);
    expect(router.callTool(w1Tok,'agora_context',{view:'roster',evidenceRef:undefined})).toMatchObject(roster);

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
        params: { name: 'agora_context', arguments: { view:'channel', scopeId: 'project:p2' } },
      })}\n`,
    );

    for (let i = 0; i < 30 && responses.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    expect(responses).toHaveLength(4);
    expect(responses[0]?.result).toMatchObject({instructions: expect.stringContaining('members')});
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
    orch.store.bumpPrincipalGeneration('p1/w1');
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

    const createdProj = orch.topologyManager.createProject(chief,'create-p1',{
      projectId:'p1',name:'Auth Service',rootDir:join(tempDir,'p1'),engineKind:'scripted-mock',
    });
    const pmTok = auth.issue(createdProj.pmPrincipal);
    const createdW = router.callTool(pmTok,'agora_configure',{action:'create',agent:'p1/w1'}) as {worker:AgentPrincipal};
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

it('only advertises exchange writes to an authorized Chief in an active writing task',()=>{
  const menu=(role:'chief'|'pm'|'worker',profile:'normal'|'task',opts={})=>{
    const fields=sessionCatalog(role,profile,{library:true,exchange:true,saveDocument:true,...opts})
      .find(x=>x.name==='agora_library')!.inputSchema.properties as Record<string,{enum?:string[]}>;
    expect(fields).not.toHaveProperty('op');
    expect(fields).not.toHaveProperty('confirm');
    return fields.action!.enum;
  };
  expect(menu('chief','task')).toEqual(['search','read','write','push','feedback','withdraw']);
  for (const role of ['worker','pm','chief'] as const) {
    expect(menu(role,'task',{repoWrite:false})).toEqual(['search','read']);
    expect(menu(role,'task',{frozen:true})).toEqual(['search','read']);
    expect(menu(role,'task',{verify:true})).toEqual(['search','read']);
  }
  expect(menu('worker','task')).toEqual(['search','read']);
  expect(menu('chief','normal')).toEqual(['search','read']);
});

it('derives the PM and Worker execution menus from the same task rights', () => {
  for (const [profile,opinion] of [['task',false],['task',true],['consult',true]] as const) {
    const pm=sessionCatalog('pm',profile,{configure:true,opinion});
    expect(pm).toEqual(sessionCatalog('worker',profile,{configure:true,opinion}));
    expect(pm.map(t=>t.name)).not.toContain('agora_configure');
    if (profile==='consult') {
      expect(pm.map(t=>t.name)).toEqual(['agora_context']);
      continue;
    }
    const properties=pm.find(t=>t.name==='agora_collaborate')!.inputSchema.properties!;
    // Everybody can name a focus directory and an independently authored reference. A reviewer has no lock to share.
    expect(properties).toMatchObject({scopeDir:{type:'string'},reviewOf:{type:'string'}});
    for (const field of ['repoWrite','worktree','fix']) expect(Object.hasOwn(properties,field)).toBe(!opinion);
    expect(properties).not.toHaveProperty('readOnly');
  }
});
