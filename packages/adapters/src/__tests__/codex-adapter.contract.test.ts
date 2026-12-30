import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import { AdapterCapabilityError, IsolationRequirementError, type SteerTurnOptions } from '../contract.js';
import type { JsonObject } from '../json-rpc-stdio.js';
import { createFakeSpawn, type FakeServerConnection, threadReply } from './fake-stdio-process.js';

function makePrincipal(cwd = '/tmp/proj-a'): AgentPrincipal {
  return {
    workspaceId: 'ws-1',
    agentId: 'p1/w1-codex',
    role: 'worker',
    projectId: 'p1',
    generation: 1,
    allowedScopes: ['project:p1'],
    fileScope: {
      projectRoots: [cwd],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: [cwd],
    },
  };
}

describe('CodexAppServerAdapter contract tests', () => {
  it.each(['confirmed','no profile','other profile','wrong base','extra root','online','full access'])(
    'gives a knowledge review no tools, writes or network, and starts none that Codex does not confirm (%s)',async answer=>{
    const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
      if(msg.method==='initialize') conn.send({id:msg.id,result:{userAgent:'client/0.171.0'}});
      if(msg.method==='thread/start') {
        const reply=threadReply(msg,'review');
        const changed:Record<string,object>={
          'no profile':{activePermissionProfile:undefined},
          'other profile':{activePermissionProfile:{...reply.activePermissionProfile,id:'personal'}},
          'wrong base':{activePermissionProfile:{...reply.activePermissionProfile,extends:':workspace'}},
          'extra root':{runtimeWorkspaceRoots:['/tmp/proj-a','/outside']},
          online:{sandbox:{...reply.sandbox,networkAccess:true}},
          'full access':{sandbox:{type:'dangerFullAccess'}},
        };
        conn.send({id:msg.id,result:{...reply,...changed[answer]}});
      }
      if(msg.method==='turn/start') {
        conn.send({id:msg.id,result:{turn:{id:'t'}}});
        conn.send({method:'turn/completed',params:{threadId:'review',turn:{id:'t',status:'completed'}}});
      }
    });
    const adapter=new CodexAppServerAdapter({spawnFn});
    const principal=makePrincipal();
    principal.fileScope.writableRoots.length=0;
    const input={hostSessionId:'review',principal,cwd:'/tmp/proj-a',systemPrompt:'',mcpServers:[],knowledgeReview:true};
    expect(()=>adapter.openSession({...input,resumeNativeSessionId:'ordinary'})).toThrow(/isolated/);
    expect(connections).toHaveLength(0);
    if (answer!=='confirmed') return expect(adapter.openSession(input)).rejects.toThrow(IsolationRequirementError);
    expect((await adapter.openSession(input)).capabilities.access).toBe('none');
    for await (const _ of adapter.startTurn('review',{turnId:'turn',prompt:'judge'})) { /* Only the request matters here. */ }
    const {args,received}=connections[0]!;
    const sent=(method:string)=>received.find(m=>m.method===method)!.params as {permissions:string};
    const {permissions}=sent('thread/start');
    expect(permissions).toMatch(/^agora-[0-9a-f-]{36}$/);
    expect(args).toContain('default_permissions='+JSON.stringify(permissions));
    const profile=args.find(s=>s.startsWith('permissions.'+permissions+'='));
    expect(profile).toContain('extends=":read-only",network={enabled=false}');
    for (const name of ['operator','remote.key','libraries']) expect(profile).toContain('/'+name+'"="deny"');
    expect(sent('thread/start')).toMatchObject({approvalPolicy:'never',runtimeWorkspaceRoots:['/tmp/proj-a'],
      config:{web_search:'disabled',features:{shell_tool:false}}});
    expect(sent('thread/start')).not.toHaveProperty('sandbox');
    expect(sent('turn/start')).toMatchObject({approvalPolicy:'never',permissions});
    await adapter.closeSession('review');
  });

  it.each([['client/8.0.0-rc.1', '8.0.0-rc.1'], ['custom build', 'unknown']])(
    'uses the negotiated policy on start and resume for %s', async (userAgent, version) => {
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent } });
        if (msg.method === 'thread/start' || msg.method === 'thread/resume')
          conn.send({ id: msg.id, result: threadReply(msg, 'thread') });
      });
      const adapter = new CodexAppServerAdapter({ spawnFn });
      for (const resumeNativeSessionId of [undefined, 'thread']) {
        const opened = await adapter.openSession({
          hostSessionId: 'future', principal: makePrincipal(), cwd: '/tmp/proj-a',
          systemPrompt: '', mcpServers: [], resumeNativeSessionId,
        });
        expect(opened.capabilities).toMatchObject({ engineVersion: version, access: 'full' });
        expect(opened.resumed).toBe(!!resumeNativeSessionId);
        await adapter.closeSession('future');
      }
    },
  );

  it.each([
    ['missing', undefined],
    ['no writes', { type: 'readOnly', networkAccess: true }],
    ['project only', { type: 'workspaceWrite', writableRoots: [], networkAccess: true }],
  ] as const)('starts no turn when Codex grants less than full access (%s)', async (_reason, sandbox) => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'client/0.171.0' } });
      if (msg.method === 'thread/resume') conn.send({ id: msg.id, result: { ...threadReply(msg,'thread'), sandbox } });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    await expect(adapter.openSession({
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-a',
      systemPrompt: '', mcpServers: [], resumeNativeSessionId: 'thread',
    })).rejects.toThrow(AdapterCapabilityError);
    expect(connections[0]!.received.some(m => m.method === 'turn/start')).toBe(false);
  });

  it('gives a member whatever the user may do, on every turn', async () => {
    const {spawnFn,connections} = createFakeSpawn((conn,msg) => {
      if (msg.method === 'initialize') conn.send({id:msg.id,result:{}});
      if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        const reply = threadReply(msg,'online');
        conn.send({id:msg.id,result:reply});
      }
      if (msg.method === 'turn/start') {
        conn.send({id:msg.id,result:{turn:{id:'probe'}}});
        conn.send({method:'turn/completed',params:{threadId:'online',turn:{id:'probe',status:'completed'}}});
      }
    });
    const adapter = new CodexAppServerAdapter({spawnFn});
    for (const resumeNativeSessionId of [undefined,'online']) {
      await adapter.openSession({hostSessionId:'check',principal:makePrincipal(),cwd:'/tmp/proj-a',
        systemPrompt:'',mcpServers:[],resumeNativeSessionId});
      try {
        const events = [];
        for await (const event of adapter.startTurn('check',{turnId:'net',prompt:'network probe'})) events.push(event);
        expect(events.at(-1)?.type).toBe('turn.completed');
        const turn = connections.at(-1)!.received.find(m=>m.method==='turn/start')!.params;
        const connection=connections.at(-1)!;
        const thread=connection.received.find(m=>m.method=== (resumeNativeSessionId ? 'thread/resume' : 'thread/start'))!.params as Record<string, unknown>;
        expect(connection.command).toBe('codex');
        expect(connection.args.join(' ')).not.toContain('permissions');
        expect(connection.received[0]!.params).toMatchObject({capabilities:{experimentalApi:true}});
        expect(thread).toMatchObject({sandbox:'danger-full-access',approvalPolicy:'never'});
        // A profile beside the sandbox is an error to Codex, and nothing here takes tools away.
        for (const name of ['permissions','runtimeWorkspaceRoots','config']) expect(thread).not.toHaveProperty(name);
        // Its commands know whose they are, so that `agora` can refuse them.
        expect(connection.options.env).toMatchObject({PATH:process.env.PATH,AGORA_MEMBER_OF:expect.stringMatching(/^\//)});
        expect(turn).toMatchObject({approvalPolicy:'never'});
        for (const name of ['permissions','sandboxPolicy']) expect(turn).not.toHaveProperty(name);
      } finally { await adapter.closeSession('check'); }
    }
  });

  it.each([
    {codexErrorInfo:'cyberPolicy',message:'sensitive details and quota'},
    {codex_error_info:'cyber_policy',message:'sensitive details'},
    {message:'This content was flagged for possible cybersecurity risk. sensitive details'}
  ])('keeps policy stops distinct, final, and free of provider text',async error=>{
    const {spawnFn}=createFakeSpawn((conn,msg)=>{
      if (msg.method==='initialize')conn.send({id:msg.id,result:{}});
      if (msg.method==='thread/start')conn.send({id:msg.id,result:threadReply(msg,'example')});
      if (msg.method==='turn/start'){
        conn.send({id:msg.id,result:{turn:{id:'sample'}}});
        conn.send({method:'turn/completed',params:{threadId:'example',turn:{id:'sample',status:'failed',error}}});
      }
    });
    const adapter=new CodexAppServerAdapter({spawnFn});
    await adapter.openSession({hostSessionId:'policy',principal:makePrincipal(),cwd:'/tmp/proj-a',
     systemPrompt:'',mcpServers:[]});
    try {
      const events=[];
      for await (const event of adapter.startTurn('policy',{turnId:'one',prompt:'fixture'}))events.push(event);
      expect(events.at(-1)).toMatchObject({type:'turn.failed',code:'CODEX_CYBER_POLICY',retriable:false});
      expect(JSON.stringify(events)).not.toContain('sensitive');
    } finally { await adapter.closeSession('policy'); }
  });

  it.each([
    [{ status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: "You're out of credits." } }, 'CODEX_QUOTA'],
    [{ status: 'failed', error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, message: 'retry limit' } }, 'CODEX_QUOTA'],
    [{ status: 'failed', error: { codexErrorInfo: 'modelNotFound', message: 'gone' } }, 'CODEX_MODEL_UNAVAILABLE'],
    [{ status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded', message: 'Too large for this model. The request was invalid.' } }, 'CODEX_CONTEXT_FULL'],
    [{ status: 'failed', error: { codexErrorInfo: 'serverOverloaded', message: 'Selected model is at capacity.' } }, 'CODEX_BUSY'],
    [{ status: 'failed', error: { codex_error_info: 'unauthorized', message: 'token expired' } }, 'CODEX_LOGIN'],
    [{ status: 'failed', error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, message: 'stream ended' } }, 'CODEX_TURN_FAILED'],
    [{ status: 'budgetLimited' }, 'CODEX_TURN_FAILED'],
  ])('reports the reason that Codex names, and takes only a completed turn as an answer (%j)', async (turn, code) => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thread') });
      if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'native' } } });
        conn.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'native', itemId: 'm', delta: 'half an answer' } });
        conn.send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'native', ...turn } } });
      }
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({ hostSessionId: 'h', principal: makePrincipal(), cwd: '/tmp/proj-a', systemPrompt: '', mcpServers: [] });
    try {
      const events: AgoraEvent[] = [];
      for await (const event of adapter.startTurn('h', { turnId: 't', prompt: 'x' })) events.push(event);
      expect(events.at(-1)).toMatchObject({ type: 'turn.failed', code, retriable: false });
    } finally { await adapter.closeSession('h'); }
  });

  it('refuses an unexpected change to approval policy', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start')
        conn.send({ id: msg.id, result: { ...threadReply(msg, 'thread'), approvalPolicy: 'untrusted' } });
    });
    await expect(new CodexAppServerAdapter({ spawnFn }).openSession({
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-a',
      systemPrompt: '', mcpServers: [],
    })).rejects.toThrow(AdapterCapabilityError);
  });

  it('completes the handshake and maps the MCP configuration', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          id: msg.id,
          result: {
            userAgent: 'agent-agora/0.171.0 (Mac OS 26.4.1; arm64)',
            platformFamily: 'unix',
            platformOs: 'macos',
          },
        });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadReply(msg, 'thr-1') });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const principal = makePrincipal();

    const opened = await adapter.openSession({
      hostSessionId: 'h-1',
      principal,
      cwd: '/tmp/proj-a',
      model: 'gpt-5.4',
      systemPrompt: 'Role: p1/w1-codex',
      mcpServers: [
        {
          transport: 'stdio',
          name: 'agora',
          command: 'node',
          args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-123' },
        },
      ],
    });

    expect(opened.nativeSessionId).toBe('thr-1');
    expect(opened.resumed).toBe(false);
    expect(opened.capabilities.engineVersion).toBe('0.171.0');
    expect(opened.capabilities.access).toBe('full');

    const threadStart = connections[0]!.received.find((m) => m.method === 'thread/start');
    expect((threadStart?.params as Record<string, unknown>)?.developerInstructions).toBe('Role: p1/w1-codex');
    expect((threadStart?.params as Record<string, unknown>)?.config).toEqual({
      mcp_servers: {
        agora: {
          command: 'node', args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-123' },
        },
      },
    });

    await adapter.closeSession('h-1');
  });

  it('handles streaming events, lossless string/number approval IDs, stale generations, steer, and 3-bucket usage', async () => {
    const serverApprovalResponses: Array<{ id: unknown; result: unknown }> = [];
    const steeredPayloads: unknown[] = [];

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadReply(msg, 'thr-stream') });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-1' } } });
        conn.send({ method: 'turn/started', params: { threadId: 'thr-stream', turn: { id: 'codex-turn-1' } } });
        conn.send({
          method: 'item/reasoning/textDelta',
          params: { itemId: 'r1', delta: 'checking tests' },
        });
        conn.send({
          method: 'item/started',
          params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'pnpm test', cwd: '/tmp/proj-a' } },
        });
        // Numeric server request ID
        conn.send({
          id: 77,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'cmd-1', threadId: 'thr-stream', turnId: 'codex-turn-1', command: 'pnpm test', startedAtMs: 1 },
        });
      } else if (msg.method === 'turn/steer') {
        steeredPayloads.push(msg.params);
        conn.send({ id: msg.id, result: {} });
      } else if (msg.id === 77 && msg.result) {
        serverApprovalResponses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-stream', requestId: 77 } });
        conn.send({
          method: 'item/commandExecution/outputDelta',
          params: { itemId: 'cmd-1', delta: '7 passed\n' },
        });
        conn.send({
          method: 'item/completed',
          params: {
            item: {
              id: 'cmd-1',
              type: 'commandExecution',
              command: 'pnpm test',
              status: 'completed',
              exitCode: 0,
              aggregatedOutput: '7 passed\n',
            },
          },
        });
        // String server request ID
        conn.send({
          id: 'req-2',
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'cmd-2', threadId: 'thr-stream', turnId: 'codex-turn-1', command: 'pnpm build', startedAtMs: 2 },
        });
      } else if (msg.id === 'req-2' && msg.result) {
        serverApprovalResponses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-stream', requestId: 'req-2' } });
        conn.send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'All ' } });
        conn.send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'green!' } });
        conn.send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr-stream',
            turnId: 'codex-turn-1',
            tokenUsage: {
              last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 },
              total: { inputTokens: 5000, cachedInputTokens: 1000, outputTokens: 250, reasoningOutputTokens: 50, totalTokens: 5250 },
              modelContextWindow: 200000,
            },
          },
        });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-stream', turn: { id: 'codex-turn-1', status: 'completed' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'h-stream',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-stream', { turnId: 't-1', prompt: 'run tests' })) {
      events.push(ev);
      if (ev.type === 'approval.requested' && ev.ref.nativeRequestId === 'req-2') {
        expect(await adapter.respondApproval('h-stream', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
      } else if (ev.type === 'approval.requested') {
        // Wrong connectionGeneration / connectionInstanceId / turnId must return stale
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: ev.ref.connectionInstanceId,
              connectionGeneration: 999,
              turnId: ev.ref.turnId,
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: 'other-daemon-instance',
              connectionGeneration: ev.ref.connectionGeneration,
              turnId: ev.ref.turnId,
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: ev.ref.connectionInstanceId,
              connectionGeneration: ev.ref.connectionGeneration,
              turnId: 'wrong-turn',
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');

        // Steer while running
        expect(await adapter.steerTurn('h-stream', 't-1', 'also check warnings')).toBe('accepted');

        // Correct generation + numeric ID preserved
        expect(typeof ev.ref.nativeRequestId).toBe('number');
        expect(await adapter.respondApproval('h-stream', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
        // Second response must be stale
        expect(await adapter.respondApproval('h-stream', ev.ref, 'deny')).toBe('stale');
      }
    }

    expect(steeredPayloads).toEqual([
      {
        threadId: 'thr-stream',
        expectedTurnId: 'codex-turn-1',
        input: [{ type: 'text', text: 'also check warnings' }],
      },
    ]);
    expect(serverApprovalResponses).toEqual([
      { id: 77, result: { decision: 'accept' } },
      { id: 'req-2', result: { decision: 'accept' } },
    ]);

    // After turn completes, steer returns stale
    expect(await adapter.steerTurn('h-stream', 't-1', 'late')).toBe('stale');

    const resolvedEvs = events.filter((e) => e.type === 'approval.resolved');
    expect(resolvedEvs.every((e) => e.deliveryState === 'engine_confirmed')).toBe(true);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.finalText).toBe('All green!');
      expect(completed.usage?.turnUsage?.inputTokens).toBe(1000);
      expect(completed.usage?.sessionCumulativeUsage?.inputTokens).toBe(5000);
      expect(completed.usage?.contextUsedTokens).toBe(1000);
      expect(completed.usage?.contextWindowSize).toBe(200000);
    }

    await adapter.closeSession('h-stream');
  });

  it('marks serverRequest/resolved as closed_unknown when raced with cancelTurn and transitions cancelling -> turn.cancelled', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadReply(msg, 'thr-cancel') });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-c' } } });
        conn.send({
          id: 5,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'c1', threadId: 'thr-cancel', turnId: 'codex-turn-c', command: 'rm -rf tmp', startedAtMs: 1 },
        });
      } else if (msg.method === 'turn/interrupt') {
        conn.send({ id: msg.id, result: {} });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-cancel', requestId: 5 } });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-cancel', turn: { id: 'codex-turn-c', status: 'interrupted' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'h-cancel',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-cancel', { turnId: 't-c', prompt: 'cancel me' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(await adapter.cancelTurn('h-cancel', 't-c')).toBe('cancelling');
      }
    }

    expect(events.some((e) => e.type === 'approval.resolved' && e.deliveryState === 'closed_unknown')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.cancelled');
    expect(await adapter.cancelTurn('h-cancel', 't-c')).toBe('already_ended');

    await adapter.closeSession('h-cancel');
  });

  it.each(['answer', 'refusal', 'exit', 'close'])('ends the commands of a cancelled turn before the turn itself (%s)', async (reply) => {
    // Codex keeps a command that was running in the background, and the end of the turn lets the next member write.
    let asked: JsonObject | undefined;
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thread') });
      if (msg.method === 'turn/start') conn.send({ id: msg.id, result: { turn: { id: 'native' } } });
      if (msg.method === 'turn/interrupt') {
        conn.send({ id: msg.id, result: {} });
        conn.send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'native', status: 'interrupted' } } });
      }
      if (msg.method === 'thread/backgroundTerminals/clean') asked = msg;
    }, undefined, { 'config/read': { config: {} } });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({ hostSessionId: 'host', principal: makePrincipal(), cwd: '/tmp/proj-a', systemPrompt: '', mcpServers: [] });
    const events: AgoraEvent[] = [];
    const turn = (async () => { for await (const ev of adapter.startTurn('host', { turnId: 't', prompt: 'work' })) events.push(ev); })();
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn.started')).toBe(true));
    await adapter.cancelTurn('host', 't');
    await vi.waitFor(() => expect(asked?.params).toEqual({ threadId: 'thread' }));
    expect(events.some((e) => e.type === 'turn.cancelled')).toBe(false);
    if (reply === 'answer') connections[0]!.send({ id: asked!.id, result: {} });
    if (reply === 'refusal') connections[0]!.send({ id: asked!.id, error: { code: -32601, message: 'unknown method' } });
    if (reply === 'exit') connections[0]!.exit(1);
    const closed = reply === 'close' && adapter.closeSession('host');
    await turn;
    await closed;
    expect(events.filter((e) => e.type === 'turn.cancelled')).toMatchObject([{ cancelRequested: true,
      nativeStatus: { answer: 'interrupted', refusal: 'interrupted', exit: 'disconnected_unknown', close: 'process_terminated' }[reply] }]);
    await adapter.closeSession('host');
  });

  it('supports thread/resume and distinguishes exact match vs fresh replacement', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/resume') {
        const params = msg.params as Record<string, unknown>;
        conn.send({ id: msg.id, result: threadReply(msg, params.threadId) });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const resumed = await adapter.openSession({
      hostSessionId: 'h-res',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      systemPrompt: 'sys',
      mcpServers: [],
      resumeNativeSessionId: 'thr-existing',
    });

    expect(resumed.nativeSessionId).toBe('thr-existing');
    expect(resumed.resumed).toBe(true);
    await adapter.closeSession('h-res');
  });

  it('maps mcpServer/elicitation/request to approval.requested (kind=mcp) and responds with accept/decline action', async () => {
    const responses: Array<{ id: unknown; result: unknown }> = [];
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadReply(msg, 'thr-mcp') });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-mcp' } } });
        conn.send({
          id: 91,
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 'thr-mcp',
            turnId: 'codex-turn-mcp',
            serverName: 'agora',
            mode: 'form',
            message: 'Allow the agora MCP server to run tool "agora_dependency"?',
          },
        });
      } else if (msg.id === 91 && 'result' in msg) {
        responses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-mcp', requestId: 91 } });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-mcp', turn: { id: 'codex-turn-mcp', status: 'completed' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'h-mcp',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-mcp', { turnId: 't-mcp', prompt: 'call agora mcp' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(ev.kind).toBe('mcp');
        expect(ev.summary).toContain('[MCP:agora]');
        expect(await adapter.respondApproval('h-mcp', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
      }
    }

    expect(responses).toEqual([{ id: 91, result: { action: 'accept', content: {}, _meta: null } }]);
    expect(events.some((e) => e.type === 'approval.resolved' && e.deliveryState === 'engine_confirmed')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.completed');
    await adapter.closeSession('h-mcp');
  });
});

describe('a message sent into a running Codex turn', () => {
  /** A turn that Codex confirms when told to. It answers every message to the turn in the same way. */
  async function running(answer: JsonObject | 'exit' = { result: {} }, interrupted = 'interrupted') {
    const steers: unknown[] = [], events: AgoraEvent[] = [];
    let confirm: (() => void) | undefined;
    const end = (conn: FakeServerConnection, status: string) =>
      conn.send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'native', status } } });
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thread') });
      if (msg.method === 'turn/start') confirm = () => conn.send({ id: msg.id, result: { turn: { id: 'native' } } });
      if (msg.method === 'turn/interrupt') {
        conn.send({ id: msg.id, result: {} });
        end(conn, interrupted);
      }
      if (msg.method !== 'turn/steer') return;
      steers.push(msg.params);
      if (answer === 'exit') conn.exit(1);
      else conn.send({ id: msg.id, ...answer });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({ hostSessionId: 'host', principal: makePrincipal(), cwd: '/tmp/proj-a', systemPrompt: 'sys', mcpServers: [] });
    onTestFinished(() => adapter.closeSession('host'));
    const ended = (async () => {
      for await (const ev of adapter.startTurn('host', { turnId: 'turn', prompt: 'hi' })) events.push(ev);
      return events.at(-1)!.type;
    })();
    await vi.waitFor(() => expect(confirm).toBeDefined());
    const conn = connections[0]!;
    return { conn, steers, events, ended, end: () => end(conn, 'completed'), confirm: () => confirm!(),
      ask: () => conn.send({ id: 'q', method: 'item/tool/requestUserInput', params: {
        threadId: 'thread', turnId: 'native', itemId: 'i', isBlocking: true, questions: [{ id: 'format', question: 'Format?' }] } }),
      cancel: () => adapter.cancelTurn('host', 'turn'),
      send: (text: string, options?: SteerTurnOptions) => adapter.steerTurn('host', 'turn', text, options) };
  }

  it('is delivered once and in order as soon as Codex confirms the turn', async () => {
    const turn = await running();
    const outcomes: string[] = [];
    let settled = false;
    const first = turn.send('first', { awaitDelivery: true }).finally(() => { settled = true; });
    expect(await turn.send('second', { onOutcome: (o) => outcomes.push(o) })).toBe('queued');
    // What Codex asks before it confirms the turn is shown after the start of the turn.
    turn.ask();
    expect(settled).toBe(false);
    turn.confirm();
    expect(await first).toBe('accepted');
    await vi.waitFor(() => expect(outcomes).toEqual(['accepted']));
    turn.end();
    await turn.ended;
    expect(turn.events.map((e) => e.type)).toEqual(['turn.started', 'user_input.requested', 'approval.resolved', 'turn.completed']);
    expect(turn.steers).toMatchObject(['first', 'second'].map((text) => ({ expectedTurnId: 'native', input: [{ text }] })));
  });

  it('is not sent to a turn that ended before Codex confirmed it', async () => {
    const turn = await running();
    turn.end();
    const outcome = turn.send('too late', { awaitDelivery: true });
    turn.confirm();
    expect(await outcome).toBe('stale');
    expect(await turn.ended).toBe('turn.completed');
    expect(turn.steers).toEqual([]);
  });

  it('is no longer taken once a question to the user ends the turn, which leaves the question without an answer', async () => {
    const turn = await running();
    turn.confirm();
    turn.ask();
    await vi.waitFor(() => expect(turn.events.at(-1)).toMatchObject({
      type: 'user_input.requested', isBlocking: true, questions: [{ id: 'format', question: 'Format?' }] }));
    expect(await turn.cancel()).toBe('cancelling');
    expect(await turn.send('too late')).toBe('stale');
    expect(await turn.ended).toBe('turn.cancelled');
    expect(turn.conn.received.find((msg) => msg.id === 'q')).toEqual({ id: 'q', result: { answers: {} } });
  });

  it('may come too late to stop the turn, whose answer counts then', async () => {
    const turn = await running({ result: {} }, 'completed');
    turn.confirm();
    turn.conn.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'native', itemId: 'm', delta: 'all done' } });
    await turn.cancel();
    expect(await turn.ended).toBe('turn.completed');
    expect(turn.events.at(-1)).toMatchObject({ finalText: 'all done', cancelRequested: true });
  });

  // Only an answer that contradicts nothing says that the message was taken in.
  it.each<[string, string, JsonObject | 'exit']>([
    ['accepted', 'an empty result', { result: {} }],
    ['accepted', 'a full result', { result: { accepted: true, ok: true, status: 'accepted', rejected: false, stale: false, queued: false,
      threadId: 'thread', turnId: 'native', turn: { id: 'native', threadId: 'thread', status: 'inProgress' } } }],
    ['rejected', 'a refusal', { error: { code: -32000, message: 'turn already finishing' } }],
    ['unknown', 'the end of the process', 'exit'],
    ['unknown', 'neither result nor error', {}],
    ['unknown', 'an error without content', { error: {} }],
    ['unknown', 'an error in the result', { result: { error: 'rejected' } }],
    ['unknown', 'another turn', { result: { turnId: 'other' } }],
    ['unknown', 'another thread', { result: { accepted: true, turn: { id: 'native', threadId: 'other' } } }],
    ['unknown', 'a turn that ended', { result: { turn: { id: 'native', status: 'completed' } } }],
    ['unknown', 'a turn that failed', { result: { turn: { id: 'native', status: 'failed', error: { message: 'failed' } } } }],
    ['unknown', 'a flag that is no boolean', { result: { accepted: 'false' } }],
    ['unknown', 'a negative flag', { result: { success: false } }],
    ['unknown', 'an unknown field', { result: { accepted: true, unknownFlag: true } }],
  ])('counts as %s after %s', async (outcome, _answer, answer) => {
    const turn = await running(answer);
    const sent = turn.send('note', { awaitDelivery: true });
    turn.confirm();
    expect(await sent).toBe(outcome);
    if (answer !== 'exit') turn.end();
    expect(await turn.ended).toBe(answer === 'exit' ? 'turn.failed' : 'turn.completed');
  });
});

describe('Codex delivery permissions', () => {
  it.each([
    [true, ['agora_board', 'agora_collaborate', 'agora_commit', 'agora_configure', 'agora_context', 'agora_library', 'agora_task']],
    [false, []],
  ] as const)('approves only the trusted bridge (%s) without broadening other servers', async (autoApproveDelivery, expected) => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'trusted-test') });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    const cwd = '/tmp/proj-a';
    await adapter.openSession({
      hostSessionId: 'delivery', principal: makePrincipal(cwd), cwd,
      autoApproveDelivery, systemPrompt: 'test', mcpServers: ['agora', 'custom'].map(name => ({
        name, transport: 'stdio' as const, command: 'node', args: ['fixture.js'], env: {},
      })),
    });
    try {
      const params = connections[0]!.received.find(m => m.method === 'thread/start')!.params as {
        config: { mcp_servers: Record<string, { tools?: Record<string, { approval_mode: string }> }> };
      };
      const { agora, custom } = params.config.mcp_servers;
      expect(Object.keys(agora?.tools ?? {}).sort()).toEqual(expected);
      expect(Object.values(agora?.tools ?? {}).every(v => v.approval_mode === 'approve')).toBe(true);
      expect(custom?.tools).toBeUndefined();
    } finally {
      await adapter.closeSession('delivery');
    }
  });
});
