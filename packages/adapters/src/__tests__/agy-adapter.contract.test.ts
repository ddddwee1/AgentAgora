import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it, vi } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { createAgyUpdateTracker, mapAcpSessionUpdateToEvents } from '../agy/agy-event-mapper.js';
import { AdapterCapabilityError, IsolationRequirementError } from '../contract.js';
import { createFakeSpawn, guarded } from './fake-stdio-process.js';

function makePrincipal(cwd = '/tmp/proj-b'): AgentPrincipal {
  return {
    workspaceId: 'ws-1',
    agentId: 'p2/w1-gemini',
    role: 'worker',
    projectId: 'p2',
    generation: 1,
    allowedScopes: ['project:p2'],
    fileScope: {
      projectRoots: [cwd],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: [cwd],
    },
  };
}

const VALID_AGY_INIT = {
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
};

/** What commands may read, and write besides the project, only by rule on Linux. */
const shown = process.platform !== 'linux' ? [] : ['read_file(*)', 'write_file(' + (process.env.XDG_CACHE_HOME || join(homedir(), '.cache')) + ')'];

describe('AgyAcpAdapter contract tests', () => {
  it('distinguishes ACP completion from the command outcome and ignores output that resembles metadata',()=>{
    const tracker=createAgyUpdateTracker();
    const send=(update:Record<string,unknown>)=>mapAcpSessionUpdateToEvents({update},
      {hostSessionId:'host',turnId:'turn',tracker});
    const finish=(id:string,rawOutput:unknown,kind='execute',status='completed')=>{
      send({sessionUpdate:'tool_call',kind,toolCallId:id,title:'command',status:'in_progress'});
      return send({sessionUpdate:'tool_call_update',status,toolCallId:id,rawOutput}).at(-1);
    };
    expect(finish('a',{exit_code:71,output:'sandbox-exec: sandbox_apply: Operation not permitted'}))
      .toMatchObject({status:'error',exitCode:71,providerStatus:'ok'});
    expect(finish('b','Duration: 15m14s\nCommand exited with code 134.\n\nCommand output:\n…'))
      .toMatchObject({status:'error',exitCode:134});
    expect(finish('c',{exitCode:0,output:'Command exited with code 2.'})).toMatchObject({status:'ok',exitCode:0});
    expect(finish('d','Command exited with code 1.','read')).toMatchObject({status:'ok'});
    expect(finish('e','Command output:\nCommand exited with code 1.')).toMatchObject({status:'ok'});
    expect(finish('f',{exit_code:1},'execute','cancelled')).toMatchObject({status:'cancelled'});
    expect(send({sessionUpdate:'tool_call_update',toolCallId:'a',status:'completed'})).toEqual([]);
  });
  it('disables tools in the isolated profile for knowledge review',async()=>{
    const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
      const send=(result:object)=>conn.send({jsonrpc:'2.0',id:msg.id,result});
      if(msg.method==='initialize') send(VALID_AGY_INIT);
      if(msg.method==='session/new') send({sessionId:'review',modes:{currentModeId:'auto'}});
      if(msg.method==='session/close') send({});
    });
    const adapter=new AgyAcpAdapter({spawnFn,isolateSettingsProfile:true});
    const principal=makePrincipal();
    principal.fileScope.writableRoots.length=0;
    await adapter.openSession({hostSessionId:'review',principal,cwd:'/tmp/proj-b',systemPrompt:'',mcpServers:[],knowledgeReview:true});
    try {
      const profile=connections[0]!.args.find(a=>a.startsWith('--cli_dir_name='))!.split('=')[1]!;
      const settings=JSON.parse(readFileSync(join(homedir(),'.gemini','antigravity-cli',profile,'settings.json'),'utf8'));
      expect(settings.permissions).toEqual({allow:[],deny:expect.arrayContaining([
        'run_command(*)','read_file(*)','write_file(*)','read_url(*)','mcp(*)'])});
    } finally {await adapter.closeSession('review');}
  });

  it.each(['8.1.0-preview', undefined])('opens and resumes a compatible AGY session with version %s', async version => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      const send = (result: object) => conn.send({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') send({ ...VALID_AGY_INIT, agentInfo: { version } });
      if (msg.method === 'session/new' || msg.method === 'session/resume')
        send({sessionId: 'session', modes: { currentModeId: 'auto' }});
      if (msg.method === 'session/close') send({});
    });
    const adapter = new AgyAcpAdapter({spawnFn,isolateSettingsProfile:true});
    const principal = makePrincipal();
    principal.fileScope.sharedReadOnlyDeps.push('/tmp/other-project');
    for (const resumeNativeSessionId of [undefined, 'session']) {
      const opened = await adapter.openSession({
        hostSessionId: 'future', principal, cwd: '/tmp/proj-b',
        systemPrompt: '', resumeNativeSessionId, autoApproveDelivery:true,
        mcpServers: [
          {transport:'stdio',name:'agora',command:'node',args:['bridge'],env:{AGORA_AGENT_TOKEN:'fixture'}},
          {transport:'stdio',name:'other',command:'node',args:['extra'],env:{}},
        ],
      });
      expect(opened.capabilities).toMatchObject({ engineVersion: version ?? 'unknown', verifiedWriteIsolation: 'configured' });
      expect(opened.resumed).toBe(!!resumeNativeSessionId);
      const method = resumeNativeSessionId ? 'session/resume' : 'session/new';
      expect(connections.at(-1)!.received.find(r=>r.method===method)?.params).toMatchObject({
        _meta:{antigravity:{eagerMcpServers:['agora']}},
      });
      expect(connections.at(-1)!.args).toContain('--sandbox');
      const args = connections.at(-1)!.args;
      expect(args).not.toContain('--add-dir');
      expect(args).not.toContain('--dangerously-skip-permissions');
      const profile = args.find(a=>a.startsWith('--cli_dir_name='))!.split('=')[1]!;
      const settings = JSON.parse(readFileSync(join(homedir(),'.gemini','antigravity-cli',profile,'settings.json'),'utf8'));
      expect(settings).toMatchObject({agentMode:'auto',toolPermission:'proceed-in-sandbox',
        trustedWorkspaces:['/tmp/proj-b'],permissions:{
          allow:['read_url(*)',...shown,'read_file(/tmp/other-project)','mcp(agora/*)'], deny:expect.arrayContaining([expect.stringContaining('/operator)'),expect.stringContaining('/libraries.yaml)')]),
        }});
      expect(settings.permissions.deny.join()).not.toContain('/tmp/proj-b');
      await adapter.closeSession('future');
    }
  });

  it.each([1, 2])('refuses to stay in the plan mode or an incompatible ACP protocol (%i)', async protocolVersion => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { ...VALID_AGY_INIT, protocolVersion } });
      if (msg.method === 'session/new') conn.send({ id: msg.id, result: { sessionId: 's', modes: { currentModeId: 'plan' } } });
    });
    await expect(new AgyAcpAdapter({spawnFn}).openSession({
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-b',
      systemPrompt: '', mcpServers: [],
    })).rejects.toThrow(AdapterCapabilityError);
    expect(connections[0]!.received.some(m => m.method === 'session/prompt')).toBe(false);
    expect(connections[0]!.received.some(m => m.method === 'session/new')).toBe(protocolVersion === 1);
  });

  it('starts no session where AGY hides its automatic mode, as it does when its own sandbox cannot run', async () => {
    // As AGY 1.6.4 answered on a Linux system without user namespaces.
    const offered = ['default', 'accept-edits', 'plan'];
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: VALID_AGY_INIT });
      if (msg.method === 'session/new') conn.send({ id: msg.id, result: { sessionId: 's',
        modes: { currentModeId: 'default', availableModes: offered.map(id => ({ id })) },
        configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: offered.map(value => ({ value })) }] } });
    });
    await expect(new AgyAcpAdapter({ spawnFn }).openSession({
      hostSessionId: 'hidden', principal: makePrincipal(), cwd: '/tmp/proj-b', systemPrompt: '', mcpServers: [],
    })).rejects.toThrow(IsolationRequirementError);
    expect(connections[0]!.received.some(m => String(m.method).startsWith('session/set'))).toBe(false);
  });

  it('fails fast when AGY ACP server does not advertise _meta.antigravity.systemPrompt.append === true', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.2.1' },
            agentCapabilities: { _meta: {} },
          },
        });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await expect(
      adapter.openSession({
        hostSessionId: 'old-agy',
        principal: makePrincipal(),
        cwd: '/tmp/proj-b',
        systemPrompt: 'Role: p2/w1-gemini',
        mcpServers: [],
      }),
    ).rejects.toThrow(AdapterCapabilityError);
  });

  it('injects systemPrompt.append and MCP servers, and configures model/mode', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-sess-1',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon-high',
                options: [{ value: 'gemini-4-neon-high' }, { value: 'gemini-4-neon-medium' }],
              },
              {
                id: 'thought_level',
                currentValue: 'high',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'plan', name: 'Plan' },
                { id: 'auto', name: 'Auto' },
                { id: 'accept-edits', name: 'Accept Edits' },
              ],
            },
          },
        });
      } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode' || msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });

    const opened = await adapter.openSession({
      hostSessionId: 'agy-1',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      model: 'gemini-4-neon-medium',
      effort: 'low',
      systemPrompt: 'Role: p2/w1-gemini',
      mcpServers: [
        {
          transport: 'stdio',
          name: 'agora',
          command: 'node',
          args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-p2' },
        },
      ],
    });

    expect(opened.nativeSessionId).toBe('acp-sess-1');
    expect(opened.capabilities.engineVersion).toBe('1.5.30');
    expect(opened.capabilities.verifiedWriteIsolation).toBe('configured');
    expect(opened.capabilities.verifiedReadIsolation).toBe('advisory');

    const conn = connections[0]!;
    expect(conn.args).toContain('--process-per-session');
    expect(conn.args).toContain('--sandbox');

    const sessionNew = conn.received.find((m) => m.method === 'session/new');
    expect(sessionNew?.params).toEqual({
      cwd: '/tmp/proj-b',
      mcpServers: [{ name: 'agora', ...guarded('node', 'mcp.js'), env: [{ name: 'AGORA_AGENT_TOKEN', value: 'tok-p2' }] }],
      _meta: { antigravity: { systemPrompt: { append: 'Role: p2/w1-gemini' }, eagerMcpServers: ['agora'] } },
    });

    const setModel = conn.received.find(
      (m) => m.method === 'session/set_config_option' && (m.params as Record<string, unknown>).configId === 'model',
    );
    expect((setModel?.params as Record<string, unknown>)?.value).toBe('gemini-4-neon-medium');

    const setMode = conn.received.find((m) => m.method === 'session/set_mode');
    expect((setMode?.params as Record<string, unknown>)?.modeId).toBe('auto');

    await adapter.closeSession('agy-1');
  });

  it.each(['steer','eof'])('settles an orphaned %s without pretending the process stopped or accepting late answers',async mode=>{
    const prompts:unknown[]=[];
    const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
      const respond=(result:object)=>conn.send({jsonrpc:'2.0',id:msg.id,result});
      if(msg.method==='initialize') respond(VALID_AGY_INIT);
      if(msg.method==='session/new') respond({sessionId:'s',modes:{currentModeId:'auto'}});
      if(msg.method==='session/close') respond({});
      if(msg.method==='session/prompt') prompts.push(msg.id);
    });
    const adapter=new AgyAcpAdapter({spawnFn,steerIdleMs:1000});
    await adapter.openSession({hostSessionId:'live',principal:makePrincipal(),cwd:'/tmp/proj-b',
     systemPrompt:'',mcpServers:[]});
    const conn=connections[0]!;
    const send=(update:object)=>conn.send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update}});
    const events:AgoraEvent[]=[];
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      const read=(async()=>{
        for await(const event of adapter.startTurn('live',{turnId:'t',prompt:'work'})) events.push(event);
      })();
      await vi.advanceTimersByTimeAsync(4000);
      expect(events.map(e=>e.type)).toEqual(['turn.started']);
      const steer=adapter.steerTurn('live','t','hold');
      await new Promise(resolve=>setImmediate(resolve));
      expect(prompts).toHaveLength(2);
      if (mode==='eof') conn.endOutput();
      else {
        conn.send({jsonrpc:'2.0',id:prompts[0],result:{stopReason:'end_turn'}});
        send({sessionUpdate:'tool_call',toolCallId:'op',status:'in_progress',title:'review'});
        await vi.advanceTimersByTimeAsync(2500);
        send({sessionUpdate:'tool_call_update',toolCallId:'op',status:'completed'});
        await vi.advanceTimersByTimeAsync(600);
        send({sessionUpdate:'agent_thought_chunk',content:{text:'progress'}});
        await vi.advanceTimersByTimeAsync(600);
        conn.send({jsonrpc:'2.0',id:40,method:'session/request_permission',params:{
          sessionId:'s',toolCall:{title:'inspect',kind:'execute'},options:[{optionId:'yes',kind:'allow_once',name:'Allow once'}]}});
        await vi.advanceTimersByTimeAsync(3000);
        const permission=events.find(e=>e.type==='approval.requested');
        expect(permission).toBeDefined();
        await adapter.respondApproval('live',permission!.ref,'allow_once');
        await vi.advanceTimersByTimeAsync(999);
        expect(events.some(e=>e.type==='turn.failed')).toBe(false);
        await vi.advanceTimersByTimeAsync(2);
        conn.send({jsonrpc:'2.0',id:prompts[1],result:{stopReason:'end_turn'}});
      }
      await read;
      expect(await steer).toBe('unknown');
      expect(events.filter(e=>e.type.startsWith('turn.')).map(e=>e.type)).toEqual(['turn.started','turn.failed']);
      expect(events.at(-1)).toMatchObject({code:mode==='steer'?'AGY_STEER_STALLED':'AGY_OUTPUT_CLOSED',executionOutcomeUnknown:true});
      expect(adapter.isSessionReusable('live')).toBe(false);
      expect(()=>adapter.startTurn('live',{turnId:'u',prompt:'new'})).toThrow(/reconciliation/);
    } finally {vi.useRealTimers();await adapter.closeSession('live');}
  });

  it('keeps the logical turn and approvals open when AGY ends earlier prompts on steer', async () => {
    const prompts: unknown[] = [];
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      const result = (data: object) => conn.send({jsonrpc:'2.0',id:msg.id,result:data});
      if (msg.method==='initialize') result(VALID_AGY_INIT);
      if (msg.method==='session/new') result({sessionId:'session',modes:{currentModeId:'auto'}});
      if (msg.method==='session/close') result({});
      if (msg.method==='session/prompt') {
        if (prompts.length) conn.send({jsonrpc:'2.0',id:prompts.at(-1),result:{stopReason:'end_turn',usage:{totalTokens:5}}});
        prompts.push(msg.id);
        conn.send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'session',
          update:{sessionUpdate:'agent_message_chunk',content:{text:['working','still working','final answer'][prompts.length-1]}}}});
      }
    });
    const adapter = new AgyAcpAdapter({spawnFn,requestTimeoutMs:200});
    await adapter.openSession({hostSessionId:'live',principal:makePrincipal(),cwd:'/tmp/proj-b',
     systemPrompt:'',mcpServers:[]});
    try {
      const conn=connections[0]!;
      const events: AgoraEvent[]=[];
      const consume=(async()=>{
        for await(const event of adapter.startTurn('live',{turnId:'t',prompt:'start'})) events.push(event);
      })();
      const first=adapter.steerTurn('live','t','more');
      await new Promise(resolve=>setImmediate(resolve));
      const second=adapter.steerTurn('live','t','again');
      expect(await first).toBe('accepted');
      expect(events.some(e=>e.type==='turn.completed')).toBe(false);
      conn.send({jsonrpc:'2.0',id:'permission',method:'session/request_permission',params:{
        sessionId:'session',toolCall:{title:'inspect',kind:'execute'},
        options:[{optionId:'yes',kind:'allow_once',name:'Allow once'}]}});
      await new Promise(resolve=>setImmediate(resolve));
      const permission=events.find(e=>e.type==='approval.requested');
      expect(permission).toBeDefined();
      await adapter.respondApproval('live',permission!.ref,'allow_once');
      expect(conn.received).toContainEqual(expect.objectContaining({id:'permission',
        result:{outcome:{outcome:'selected',optionId:'yes'}}}));
      conn.send({jsonrpc:'2.0',id:prompts.at(-1),result:{stopReason:'end_turn',usage:{totalTokens:8}}});
      expect(await second).toBe('accepted');
      await consume;
      expect(events.filter(e=>e.type==='turn.started')).toHaveLength(1);
      expect(events.filter(e=>e.type==='turn.completed')).toHaveLength(1);
      expect(events.filter(e=>e.type==='message.final').map(e=>e.text)).toEqual(['working','still working','final answer']);
      expect(events.at(-1)).toMatchObject({type:'turn.completed',finalText:'final answer',usage:{turnUsage:{totalTokens:18}}});
    } finally { await adapter.closeSession('live'); }
  });

  it.each(['reject','cancel','fail','silent'])('settles one logical turn on a %s during steer', async mode => {
    const ids:unknown[]=[];
    const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
      const send=(result:object)=>conn.send({jsonrpc:'2.0',id:msg.id,result});
      if(msg.method==='initialize') send(VALID_AGY_INIT);
      if(msg.method==='session/new') send({sessionId:'session',modes:{currentModeId:'auto'}});
      if(msg.method==='session/close') send({});
      if(msg.method==='session/prompt'){
        ids.push(msg.id);
        if(ids.length===1 && mode==='silent') conn.send({jsonrpc:'2.0',method:'session/update',params:{
          sessionId:'session',update:{sessionUpdate:'agent_message_chunk',content:{text:'waiting for results'}}}});
        if(ids.length!==2) return;
        if(mode==='reject') conn.send({jsonrpc:'2.0',id:msg.id,error:{code:-32600,message:'not now'}});
        else conn.send({jsonrpc:'2.0',id:ids[0],result:{stopReason:'end_turn'}});
      }
    });
    const adapter=new AgyAcpAdapter({spawnFn});
    await adapter.openSession({hostSessionId:'live',principal:makePrincipal(),cwd:'/tmp/proj-b',
     systemPrompt:'',mcpServers:[]});
    try {
      const stream=adapter.startTurn('live',{turnId:'t',prompt:'original'});
      const receipt=adapter.steerTurn('live','t','change');
      const conn=connections[0]!;
      await new Promise(resolve=>setImmediate(resolve));
      if(mode==='cancel') expect(await adapter.cancelTurn('live','t')).toBe('cancelling');
      const result=mode==='cancel'?{stopReason:'cancelled'}:mode==='fail'?{stopReason:'error'}:{stopReason:'end_turn'};
      conn.send({jsonrpc:'2.0',id:ids[mode==='reject'?0:1],result});
      const events:AgoraEvent[]=[];
      for await(const e of stream) events.push(e);
      expect(events.filter(e=>e.type.startsWith('turn.')).map(e=>e.type)).toEqual([
        'turn.started',mode==='cancel'?'turn.cancelled':mode==='reject'?'turn.completed':'turn.failed']);
      if(mode==='reject') expect(await receipt).toBe('rejected');
      else if(mode==='silent') expect(events.at(-1)).toMatchObject({type:'turn.failed',code:'AGY_INCOMPLETE'});
      else expect(await receipt).toBe('unknown');
    } finally { await adapter.closeSession('live'); }
  });

  it('streams chunks, deduplicates single-shot completed tool_call, handles interactive permission approval and steerTurn', async () => {
    const permissionResponses: Array<{ id: unknown; result: unknown }> = [];
    let promptRpcId: unknown;

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-2', modes:{currentModeId:'auto'} } });
      } else if (msg.method === 'session/prompt') {
        const promptBlocks = ((msg.params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]!.text;
        if (promptBlocks === 'steer note') {
          conn.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        promptRpcId = msg.id;
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'inspecting...' } },
          },
        });
        // Agent-initiated permission request with string ID
        conn.send({
          jsonrpc: '2.0',
          id: 'perm-str-1',
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-sess-2',
            toolCall: { title: 'Run git status', kind: 'execute', rawInput: { CommandLine: 'git status' } },
            options: [
              { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'opt-deny', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
      } else if (msg.id === 'perm-str-1' && msg.result) {
        permissionResponses.push({ id: msg.id, result: msg.result });
        for (const text of ['Checking ', 'the tree.']) conn.send({
          jsonrpc:'2.0',method:'session/update',params:{sessionId:'acp-sess-2',
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}},
        });
        // Single-shot completed tool_call should emit both tool.started and tool.completed
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'run_command',
              status: 'completed',
              rawOutput: 'clean tree',
            },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working tree clean.' } },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: {
              sessionUpdate: 'usage_update',
              used: 4200,
              size: 1000000,
              totalTokens: 4500,
              _meta: {
                antigravity: {
                  turnUsage: {
                    inputTokens: 4100,
                    outputTokens: 100,
                    cachedReadTokens: 300,
                    thoughtTokens: 40,
                    totalTokens: 4200,
                  },
                },
              },
            },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          id: promptRpcId,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 4100, outputTokens: 100, cachedReadTokens: 300, thoughtTokens: 40, totalTokens: 4200 },
          },
        });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'agy-2',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('agy-2', { turnId: 't-1', prompt: 'check repo' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(ev.ref.nativeRequestId).toBe('perm-str-1');
        expect(await adapter.steerTurn('agy-2', 't-1', 'steer note')).toBe('accepted');
        expect(await adapter.respondApproval('agy-2', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
        expect(await adapter.respondApproval('agy-2', ev.ref, 'deny')).toBe('stale');
      }
    }

    expect(permissionResponses).toEqual([
      { id: 'perm-str-1', result: { outcome: { outcome: 'selected', optionId: 'opt-allow' } } },
    ]);

    const started = events.find((e) => e.type === 'turn.started');
    expect(started?.type === 'turn.started' ? started.nativeTurnOrRpcId : undefined).toBe(promptRpcId);

    expect(events.filter((e) => e.type === 'tool.started')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'tool.completed')).toHaveLength(1);
    expect(events.filter(e=>e.type==='message.final').map(e=>e.text)).toEqual(['Checking the tree.', 'Working tree clean.']);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type === 'turn.completed' ? completed.finalText : '').toBe('Working tree clean.');
    expect(completed?.type === 'turn.completed' ? completed.usage?.contextUsedTokens : undefined).toBe(4200);
    expect(completed?.type === 'turn.completed' ? completed.usage?.contextWindowSize : undefined).toBe(1000000);
    expect(completed?.type === 'turn.completed' ? completed.usage?.turnUsage : undefined).toEqual({
      inputTokens: 4100,
      outputTokens: 100,
      cachedInputTokens: 300,
      reasoningOutputTokens: 40,
      totalTokens: 4200,
    });

    await adapter.closeSession('agy-2');
  });

  it('follows ACP v1 cancellation spec: replies cancelled to pending permissions BEFORE session/cancel', async () => {
    const order: string[] = [];
    let promptRpcId: unknown;

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-cancel', modes:{currentModeId:'auto'} } });
      } else if (msg.method === 'session/prompt') {
        promptRpcId = msg.id;
        conn.send({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-cancel',
            toolCall: { title: 'Edit file', kind: 'edit' },
            options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
          },
        });
      } else if (msg.id === 99 && msg.result) {
        order.push(`perm:${JSON.stringify(msg.result)}`);
      } else if (msg.method === 'session/cancel') {
        order.push('session/cancel');
        conn.send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'cancelled' } });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'agy-c',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('agy-c', { turnId: 'tc', prompt: 'edit' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(await adapter.cancelTurn('agy-c', 'tc')).toBe('cancelling');
      }
    }

    expect(order).toEqual(['perm:{"outcome":{"outcome":"cancelled"}}', 'session/cancel']);
    expect(events.at(-1)?.type).toBe('turn.cancelled');
    expect(await adapter.cancelTurn('agy-c', 'tc')).toBe('already_ended');

    await adapter.closeSession('agy-c');
  });

  it('supports full-slug models.availableModels via session/set_model and isolates + cleans up --cli_dir_name settings', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-slug-1',
            modes: {currentModeId:'auto'},
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' },
                { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen Low' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }],
              },
            ],
          },
        });
      } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn, isolateSettingsProfile: true });
    await adapter.openSession({
      hostSessionId: 'agy-slug',
      principal: makePrincipal('/tmp/proj-slug'),
      cwd: '/tmp/proj-slug',
      model: 'gemini-4-hydrogen-low',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const conn = connections[0]!;
    const cliDirArg = conn.args.find((a) => a.startsWith('--cli_dir_name='));
    expect(cliDirArg).toBeDefined();
    const cliDirName = cliDirArg!.slice('--cli_dir_name='.length);
    const settingsDir = join(homedir(), '.gemini', 'antigravity-cli', cliDirName);
    const settingsPath = join(settingsDir, 'settings.json');
    expect(existsSync(settingsPath)).toBe(true);

    const parsedSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(parsedSettings.toolPermission).toBe('proceed-in-sandbox');
    expect(parsedSettings.permissions).toEqual({allow:['read_url(*)',...shown],deny:expect.arrayContaining([
      expect.stringMatching(/^read_file\(.*\/operator\)$/), expect.stringMatching(/^write_file\(.*\/tokens\)$/),
    ])});
    expect(parsedSettings.enableTerminalSandbox).toBe(true);
    expect(parsedSettings.allowNonWorkspaceAccess).toBe(false);

    const setModel = conn.received.find((m) => m.method === 'session/set_model');
    expect(setModel?.params).toEqual({ sessionId: 'acp-slug-1', modelId: 'gemini-4-hydrogen-low' });

    await adapter.closeSession('agy-slug');
    expect(existsSync(settingsDir)).toBe(false);
  });
});

const agyWarning = '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';

it.each([
  [agyWarning, 'end_turn', 'AGY_INVALID_ARGUMENT'],
  ['\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h34m36s.\n', 'end_turn', 'AGY_RESOURCE_EXHAUSTED'],
  ['⚠️ Individual quota reached.', 'end_turn', 'AGY_RESOURCE_EXHAUSTED'],
  ['说明\n⚠ Individual quota reached.\n这是示例。', 'end_turn', ''],
  // The limit can be reached in the middle of a reply. AGY then adds the notice to the text so far.
  ['先看一下构建。\n\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h34m36s.', 'end_turn', 'AGY_RESOURCE_EXHAUSTED', '先看一下构建。'],
  ['⚠️ Third-party quota reached. Resets in 3d.', 'end_turn', 'AGY_RESOURCE_EXHAUSTED'],
  // A reply that explains why something stopped can end with such a line as well.
  ['构建失败，原因如下。\n⚠️ Disk quota reached on the build host.', 'end_turn', ''],
  ['任务停下的原因：\n⚠️ Weekly quota reached for core/gemini, 请换型号。', 'end_turn', ''],
  ['日志最后一行是\n⚠ RESOURCE_EXHAUSTED (code 429): too many requests.', 'end_turn', ''],
  ['partial output', 'timeout', 'AGY_INCOMPLETE', 'partial output'],
  ['\n⚠️ RESOURCE_EXHAUSTED (code 429): private engine detail.\n', 'end_turn', 'AGY_RESOURCE_EXHAUSTED'],
  ['partial output', 'max_tokens', 'AGY_INCOMPLETE', 'partial output'],
  ['partial output', 'error', 'AGY_INCOMPLETE', 'partial output'],
  ['说明\n' + agyWarning + '\n以上为示例。', 'end_turn', ''],
  ['⚠ 注意事项', 'end_turn', ''],
  ['INVALID_ARGUMENT (code 400): an example', 'end_turn', ''],
])('classifies AGY terminal envelopes without treating quoted warnings as failures (%s, %s)', async (text, stopReason, code, written = '') => {
  const {spawnFn} = createFakeSpawn((conn, msg) => {
    const send = (result: object) => conn.send({jsonrpc:'2.0', id:msg.id, result});
    if (msg.method === 'initialize') send(VALID_AGY_INIT);
    if (msg.method === 'session/new') send({sessionId:'s',modes:{currentModeId:'auto'}});
    if (msg.method === 'session/prompt') {
      for (const chunk of [text.slice(0,9),text.slice(9)]) conn.send({
        jsonrpc:'2.0', method:'session/update', params:{sessionId:'s',
          update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}},
      });
      send({stopReason, usage:{inputTokens:125,outputTokens:5}});
    }
    if (msg.method === 'session/close') send({});
  });
  const adapter = new AgyAcpAdapter({spawnFn});
  await adapter.openSession({hostSessionId:'h', principal:makePrincipal(), cwd:'/tmp/proj-b',
   systemPrompt:'',mcpServers:[]});
  const events: AgoraEvent[] = [];
  try {
    for await (const event of adapter.startTurn('h', {turnId:'t',prompt:'test'})) events.push(event);
  } finally { await adapter.closeSession('h'); }
  // What the member had written stays visible even when the turn failed.
  expect(events.flatMap(e=>e.type==='message.final' ? [e.text] : [])).toEqual(code ? [written].filter(Boolean) : [text]);
  const last = events.at(-1);
  expect(last).toMatchObject(code ? {type:'turn.failed', code, retriable:false} : {type:'turn.completed', finalText:text});
  expect(last).toMatchObject({usage:{turnUsage:{inputTokens:125,outputTokens:5}}});
  expect(JSON.stringify(last)).not.toContain('private engine detail');
});

it('normalizes a 400 RPC rejection without relaying its upstream detail', async () => {
  const {spawnFn} = createFakeSpawn((conn, msg) => {
    const send = (result: object) => conn.send({jsonrpc:'2.0', id:msg.id, result});
    if (msg.method === 'initialize') send(VALID_AGY_INIT);
    if (msg.method === 'session/new') send({sessionId:'demo',modes:{currentModeId:'auto'}});
    if (msg.method === 'session/prompt') conn.send({jsonrpc:'2.0', id:msg.id,
      error:{code:400,message:'private upstream detail'}});
    if (msg.method === 'session/close') send({});
  });
  const adapter=new AgyAcpAdapter({spawnFn});
  await adapter.openSession({hostSessionId:'h', principal:makePrincipal(), cwd:'/tmp/proj-b',
   systemPrompt:'',mcpServers:[]});
  const events: AgoraEvent[] = [];
  try {
    for await (const event of adapter.startTurn('h',{turnId:'t',prompt:'test'})) events.push(event);
  } finally { await adapter.closeSession('h'); }
  expect(events.at(-1)).toMatchObject({type:'turn.failed',code:'AGY_INVALID_ARGUMENT',retriable:false});
  expect(JSON.stringify(events)).not.toContain('private upstream detail');
});
