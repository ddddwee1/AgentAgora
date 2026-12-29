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
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';
import { serve } from '../stdio-rpc.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  const allowedScopes = role === 'chief' ? ['root', 'council'] : [`project:${projectId}`];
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

/** What the bridge says on stdio, with the router at hand instead of a Daemon behind it. */
const speak = (router: RoleScopedMcpRouter, token: string, input: PassThrough, output: PassThrough) => serve(input, output,
  { list: () => router.listToolsForToken(token), call: (name, args) => router.invoke(token, name, args) });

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

  it('offers status to an active Chief only and leaves the full confirmation request on the host',async()=>{
    const org=new AgoraOrchestrator({workspaceId:'inventory',dbPath,clock:new ManualClock(),
      providers:{'scripted-mock':new ScriptedMockAdapter({onTurn:async()=>{}})}});
    try {
      for(const m of [makePrincipal('inventory','chief','chief',null,tempDir),makePrincipal('inventory','runner','worker','main',tempDir)])
        org.registerAgent(m,{engineKind:'scripted-mock'});
      org.boot();
      org.store.upsertProject({projectId:'main',name:'Main',rootDir:tempDir});
      const auth=new AgentTokenAuthority('test-knowledge-inventory'),router=new RoleScopedMcpRouter(org,auth);
      const chief=auth.issue(org.store.getPrincipal('chief')!),worker=auth.issue(org.store.getPrincipal('runner')!);
      const actions=(token:string)=>{
        const schema=router.listToolsForToken(token).find(t=>t.name==='agora_library')!.inputSchema;
        return (schema.properties as Record<string,{enum?:string[]}>).action!.enum;
      };
      const call=(args:Record<string,unknown>)=>router.invoke(chief,'agora_library',args);
      const captures=(token:string,limit=3)=>router.invoke(token,'agora_context',{view:'knowledge',limit});
      await expect(captures(chief)).rejects.toMatchObject({statusCode:403});
      expect(actions(chief)).not.toContain('status');
      await expect(call({action:'status'})).rejects.toMatchObject({statusCode:403});
      const chat=vi.spyOn(org,'inChiefChat','get').mockReturnValue(true);
      expect(actions(chief)).toContain('status');
      await expect(captures(chief)).resolves.toEqual({captures:[]});
      await expect(captures(chief,21)).rejects.toMatchObject({statusCode:403});
      await expect(call({action:'status'})).resolves.toMatchObject({configured:false,personalCount:0});
      const {waveId}=org.store.createWave({goal:'test'});
      const {taskId}=org.store.createTask({waveId,projectId:'main',assignee:'runner',title:'check',acceptanceCriteria:'test'});
      org.store.updateTask(taskId,{status:'running'});
      vi.spyOn(org,'getActiveExecutionContextForAgent').mockImplementation(agentId=>
        agentId==='runner'?{waveId,taskId,attemptId:'working',turnId:'turn'}:null);
      expect(actions(worker)).not.toContain('status');
      await expect(captures(worker)).rejects.toMatchObject({statusCode:403});
      await expect(router.invoke(worker,'agora_library',{action:'status'})).rejects.toMatchObject({statusCode:403});
      const dir=join(tempDir,'home','operator');
      mkdirSync(dir,{recursive:true});
      const token=randomBytes(32).toString('base64url');
      writeFileSync(join(dir,'exchange.json'),JSON.stringify({origin:'http://127.0.0.1:1',account:'fixture',
        token,policy:'ask'}),{mode:0o600});
      const network=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected network'));
      expect(actions(chief)).toContain('status');
      expect(actions(worker)).not.toContain('status');
      const draft=await call({action:'write',title:'Example',content:'private example body',expected:0}) as {id:string};
      const pending=await call({action:'push',id:draft.id,expected:1}) as {op:string};
      const info=await call({action:'status'});
      expect(info).toMatchObject({configured:true,draftCount:1,drafts:[{id:draft.id,title:'Example',rev:1,state:'preview'}],
        requests:[{action:'push',phase:'preview',count:1}]});
      for(const value of ['private example body','confirm',pending.op,token,'127.0.0.1']) expect(JSON.stringify(info)).not.toContain(value);
      expect(network).not.toHaveBeenCalled();
      chat.mockReturnValue(false);
      await expect(call({action:'status'})).rejects.toMatchObject({statusCode:403});
    } finally {await org.shutdown();}
  });

  it('lets a member at work write and push through the service, and keeps confirmation on the host',async()=>{
    const orch=new AgoraOrchestrator({workspaceId:'library',dbPath,clock:new ManualClock(),
      providers:{'scripted-mock':new ScriptedMockAdapter({onTurn:async()=>{}})}});
    const store=new ExchangeStore(':memory:');
    const server=exchangeServer(store,tempDir);
    try {
      const worker=makePrincipal('library','w1','worker','main',tempDir);
      orch.registerAgent(makePrincipal('library','chief','chief',null,tempDir),{engineKind:'scripted-mock'});
      orch.registerAgent(worker,{engineKind:'scripted-mock'});
      orch.boot();
      orch.store.upsertProject({projectId:'main',name:'Main',rootDir:tempDir});
      const {waveId}=orch.store.createWave({goal:'measure'});
      const {taskId}=orch.store.createTask({waveId,projectId:'main',assignee:'w1',title:'measure',acceptanceCriteria:'ok',repoWrite:false});
      orch.store.updateTask(taskId,{status:'running'});
      vi.spyOn(orch,'getActiveExecutionContextForAgent').mockReturnValue({taskId,waveId,attemptId:'writing',turnId:'turn'});
      const auth=new AgentTokenAuthority('exchange-menu-fixture');
      const router=new RoleScopedMcpRouter(orch,auth);
      const token=auth.issue(worker);
      const actions=()=> {
        const schema=router.listToolsForToken(token).find(t=>t.name==='agora_library')!.inputSchema;
        return (schema.properties as Record<string,{enum?:string[]}>).action!.enum;
      };
      // Without a knowledge service a member has the notes of this machine.
      expect(actions()).toEqual(['search','read','write']);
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
      expect(actions()).toEqual(['search','read','write','push','feedback','withdraw']);
      const libTool=router.listToolsForToken(token).find(t=>t.name==='agora_library')!;
      expect(libTool.description).toMatch(/vote=tested.*hardware/);
      expect((libTool.inputSchema.properties as Record<string,{description?:string}>).hardware?.description).toMatch(/feedback.*write 勿传/);
      const call=(args:Record<string,unknown>)=>router.callTool(token,'agora_library',args);
      await expect(call({action:'write',title:'sample',expected:0,content:'sample draft',hardware:'ascend950'})).rejects.toMatchObject({
        code:'INVALID_LIBRARY_ARGS',statusCode:400,message:expect.stringContaining('hardware'),
      });
      const {id,rev}=await call({action:'write',title:'sample',expected:0,content:'sample draft',tags:['test']}) as {id:string,rev:number};
      expect(await call({action:'read',id})).toMatchObject({content:'sample draft'});
      expect(()=>call({action:'push',id,expected:rev,confirm:'forbidden'})).toThrow(/confirm/);
      expect(()=>call({action:'withdraw',id,base:1,confirm:'forbidden'})).toThrow(/confirm/);
      await expect(call({action:'withdraw',id,base:1})).rejects.toMatchObject({statusCode:404});
      const published=await call({action:'push',id,expected:rev}) as {id:string,version:number};
      const withdraw={action:'withdraw',id:published.id,base:published.version};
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
    const orch = new AgoraOrchestrator({ workspaceId: 'ws-mcp', dbPath, clock, providers: { 'scripted-mock': mock } });

    const chief = makePrincipal('ws-mcp', 'chief', 'chief', null, tempDir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: tempDir });
    const w1 = makePrincipal('ws-mcp', 'w1', 'worker', 'main', tempDir);
    const w2 = makePrincipal('ws-mcp', 'w2', 'worker', 'main', tempDir);
    // A temporary member of another goal is not among the people this goal can work with.
    const w3 = { ...makePrincipal('ws-mcp', 'w3', 'worker', 'main', tempDir), tenure: 'ephemeral' as const, ownerWaveId: 'other-goal' };
    for (const p of [w1, w2, w3]) orch.registerAgent(p, { engineKind: 'scripted-mock' });

    const auth = new AgentTokenAuthority('test-secret-key-phase2');
    const router = new RoleScopedMcpRouter(orch, auth);
    const chiefTok = auth.issue(chief);
    const w1Tok = auth.issue(w1);

    const fields = (token:string, name:string) => router.listToolsForToken(token).find(t=>t.name===name)!
      .inputSchema.properties as Record<string,{enum?:string[]}>;
    expect(fields(chiefTok,'agora_collaborate').action?.enum).toEqual(['review','delegate','message']);
    expect(fields(chiefTok,'agora_collaborate')).not.toHaveProperty('evidence');
    expect(fields(chiefTok,'agora_board').action?.enum).toEqual(['read','write']);
    expect(() => router.callTool(chiefTok,'agora_board',{action:'publish_contract'})).toThrow();
    // Outside a task only Chief hands out work.
    expect(() => router.callTool(w1Tok,'agora_collaborate',{action:'review',agent:'w2',text:'look'})).toThrow(PolicyForbiddenError);
    expect(() => router.callTool(chiefTok,'agora_board',{action:'typo',itemId:'accidental'})).toThrow();
    expect(orch.store.getBoardItem('council','accidental')).toBeNull();
    expect(() => router.authenticate(`${w1Tok}tampered`)).toThrow();

    const chiefTools = router.listToolsForToken(chiefTok).map((t) => t.name);
    const w1Tools = router.listToolsForToken(w1Tok).map((t) => t.name);
    expect(chiefTools).toEqual(['agora_context','agora_board','agora_library','agora_collaborate']);
    expect(w1Tools).toEqual(['agora_context']);
    // Models are set in the conversation with the user, and nowhere else.
    for (const token of [chiefTok, w1Tok])
      expect(() => router.callTool(token,'agora_configure',{action:'list'})).toThrow(PolicyForbiddenError);
    expect(() => router.callTool(w1Tok,'agora_context',{view:'goals'})).toThrow(PolicyForbiddenError);
    for (const removed of ['agora_more','agora_manage_project','agora_manage_worker','agora_read_channel',
      'agora_reorg','agora_dependency','agora_send','agora_handoff'])
      expect(() => router.callTool(w1Tok,removed,{})).toThrow(PolicyForbiddenError);
    const roster = router.callTool(w1Tok,'agora_context',{view:'roster'}) as {agents:{agentId:string}[]};
    expect(roster.agents.map(a=>a.agentId).sort()).toEqual(['chief','w1','w2']);
    expect(JSON.stringify(roster)).not.toContain('fileScope');
    expect(()=>router.callTool(w1Tok,'agora_context',{view:'roster',evidenceRef:'x'})).toThrow();
    expect(()=>router.callTool(w1Tok,'agora_context',{view:'everything'})).toThrow();

    // Board writes return only a receipt and reject stale revisions. A member reads and writes the board of the directory.
    expect(router.callTool(w1Tok,'agora_board',{action:'read'})).toMatchObject({indexOnly:true});
    const write1 = router.callTool(w1Tok, 'agora_board', { action: 'write', itemId: 'item-1', content: { note: 'v1' }, revision:0, commandId: 'cmd-b1' });
    expect(write1).toEqual({replayed:false,itemId:'item-1',revision:1,changed:['note']});
    expect(orch.store.getBoardItem('project:main','item-1')).toMatchObject({revision:1});
    const read = (itemId?: string) => router.callTool(w1Tok, 'agora_board', { action: 'read', itemId }) as { items: unknown[] };
    router.callTool(w1Tok, 'agora_board', { action: 'write', itemId: 'other', revision:0, content: { old: 'x'.repeat(20000) } });
    expect(read().items).toHaveLength(2);
    expect(JSON.stringify(read()).length).toBeLessThan(500);
    expect(read('item-1')).toMatchObject({content:{note:'v1'}});
    expect(read('unknown').items).toEqual([]);
    for (const action of ['read', 'write'])
      expect(() => router.callTool(w1Tok, 'agora_board', { action, itemId: 'item-1', revision: 0, ...(action === 'write' && { content: { note: 'stale' } }) }))
        .toThrow(/Revision conflict/i);
    // A board is chosen by who asks, never named by the caller.
    expect(() => router.callTool(w1Tok, 'agora_board', { action: 'read', scopeId: 'council' })).toThrow(/不支持参数 scopeId/);

    const update = (args:Record<string,unknown>)=>router.callTool(w1Tok,'agora_board',{action:'write',itemId:'item-1',...args});
    expect(()=>update({text:'missing revision'})).toThrow();
    expect(()=>update({revision:1,text:'mixed',content:{note:'x'}})).toThrow();
    expect(()=>update({revision:1,patch:{note:'x'}})).toThrow(/不支持参数 patch/);
    expect(update({revision:1,text:'draft'})).toMatchObject({revision:2,changed:['text']});
    expect(read('item-1')).toMatchObject({content:{note:'v1',text:'draft'}});
    expect(update({revision:2,content:{body:'structured'}})).toMatchObject({revision:3});
    expect(read('item-1')).not.toHaveProperty('content.text');
    expect(read('item-1')).not.toHaveProperty('content.note');

    const before = orch.store.listChannelMessages().length;
    for (const args of [{agent:''},{agent:null},{agent:'nonexistent'},{agents:['w1']},{agentId:'w1'},{agent:'chief'}])
      expect(()=>router.callTool(chiefTok,'agora_collaborate', {action:'message',text:'private',...args})).toThrow();
    expect(orch.store.listChannelMessages()).toHaveLength(before);

    // A misspelled parameter could be a restriction, so the call is refused instead of running without it.
    const delegate = (args:Record<string,unknown>)=>()=>router.callTool(chiefTok,'agora_collaborate',{action:'delegate',agent:'w1',text:'look',...args});
    expect(delegate({repo_write:false})).toThrow(/不支持参数 repo_write，是否想用 repoWrite。本次调用未执行/);
    expect(delegate({repowrite:false})).toThrow(/是否想用 repoWrite/);
    expect(delegate({sandbox:'read-only'})).toThrow(/不支持参数 sandbox，可用参数 .*repoWrite/);
    expect(delegate({repoWrite:'false'})).toThrow(/repoWrite 应为 true 或 false/);
    // A conversation from before an upgrade may still pass these. What they meant must not get lost.
    expect(delegate({readOnly:true})).toThrow(/readOnly 已移除/);
    expect(delegate({itemId:'plan'})).toThrow(/itemId 已移除。待审材料直接写进 text，或写明文件路径。本次调用未执行/);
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

    const server = speak(router, w1Tok, input, output);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agora_context', arguments: {view:'roster'} } })}\n`,
    );
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agora_context', arguments: { view:'goals' } } })}\n`,
    );

    for (let i = 0; i < 30 && responses.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    expect(responses).toHaveLength(4);
    expect(responses[0]?.result).toMatchObject({instructions: expect.stringContaining('members')});
    expect((responses[0]?.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe('agora-mcp-bridge');
    const listedNames = ((responses[1]?.result as { tools: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedNames).toEqual(['agora_context']);
    expect((responses[2]?.result as { isError: boolean })?.isError).toBe(false);
    const errPayload = JSON.parse(
      ((responses[3]?.result as { content: Array<{ text: string }> })?.content[0]?.text) ?? '{}',
    ) as { statusCode: number; error: string };
    expect((responses[3]?.result as { isError: boolean })?.isError).toBe(true);
    expect(errPayload.statusCode).toBe(403);
    expect(errPayload.error).toBe('POLICY_FORBIDDEN');

    // A new generation of the member -> the old token fails at once with 403 StaleGenerationError.
    orch.store.bumpPrincipalGeneration('w1');
    expect(() => router.callTool(w1Tok, 'agora_context', {view:'roster'})).toThrow(StaleGenerationError);

    await orch.shutdown();
  });

  it('searches the knowledge of this machine over stdio MCP and refuses a parameter it does not know', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-kb-mcp', dbPath, clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
    const chief = makePrincipal('ws-kb-mcp', 'chief', 'chief', null, tempDir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: tempDir });
    const auth = new AgentTokenAuthority('phase3-mcp-secret');
    const router = new RoleScopedMcpRouter(orch, auth);
    const chiefTok = auth.issue(chief);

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
    const server = speak(router, chiefTok, input, output);
    // Sessions opened before the upgrade still name a project. That is ignored, not refused.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'agora_library', arguments: { action: 'search', query: 'anything', projectId: 'p1' } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'agora_library', arguments: { action: 'read', path: '../outside' } } })}\n`);
    for (let i = 0; i < 40 && responses.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    server.close();

    const byId = new Map(responses.map((r) => [r.id, r]));
    expect(byId.get(10)?.result).toMatchObject({isError:false});
    expect(byId.get(11)?.result).toMatchObject({isError:true});
    expect(JSON.stringify(byId.get(11))).toContain('不支持参数 path');
    await orch.shutdown();
  });
});

it('derives the execution menu of a member from the rights of its task', () => {
  for (const [profile,opinion] of [['task',false],['task',true],['consult',true]] as const) {
    const menu=sessionCatalog('worker',profile,{configure:true,opinion});
    expect(menu.map(t=>t.name)).not.toContain('agora_configure');
    if (profile==='consult') {
      expect(menu.map(t=>t.name)).toEqual(['agora_context']);
      continue;
    }
    const properties=menu.find(t=>t.name==='agora_collaborate')!.inputSchema.properties!;
    // Everybody can name a focus directory and an independently authored reference. A reviewer has no lock to share.
    expect(properties).toMatchObject({scopeDir:{type:'string'},reviewOf:{type:'string'}});
    expect(Object.hasOwn(properties,'repoWrite')).toBe(!opinion);
    for (const field of ['worktree','fix','readOnly','waveId','required','wait']) expect(properties).not.toHaveProperty(field);
  }
});
