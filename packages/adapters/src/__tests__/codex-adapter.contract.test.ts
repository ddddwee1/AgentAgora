import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import { AdapterCapabilityError, IsolationRequirementError } from '../contract.js';
import { createFakeSpawn, threadReply } from './fake-stdio-process.js';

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
          hostSessionId: 'future', principal: makePrincipal(), cwd: '/tmp/proj-a', permissionMode: 'plan',
          systemPrompt: '', mcpServers: [], resumeNativeSessionId,
        });
        expect(opened.capabilities).toMatchObject({ engineVersion: version, verifiedWriteIsolation: 'configured' });
        expect(opened.resumed).toBe(!!resumeNativeSessionId);
        await adapter.closeSession('future');
      }
    },
  );

  it.each([
    ['missing', undefined],
    ['wrong policy', { type: 'dangerFullAccess' }],
    ['unexpected writes', { type: 'workspaceWrite', networkAccess: true }],
    ['extra directory', { type: 'workspaceWrite', writableRoots: ['/outside'], networkAccess: false }],
  ] as const)('rejects a Codex sandbox mismatch before turn/start (%s)', async (reason, sandbox) => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'client/0.171.0' } });
      if (msg.method === 'thread/resume') conn.send({ id: msg.id, result: { ...threadReply(msg,'thread'), sandbox } });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    await expect(adapter.openSession({
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-a', permissionMode: reason==='unexpected writes'?'plan':'yolo',
      systemPrompt: '', mcpServers: [], resumeNativeSessionId: 'thread',
    })).rejects.toThrow(IsolationRequirementError);
    expect(connections[0]!.received.some(m => m.method === 'turn/start')).toBe(false);
  });

  it.each(['missing','other','wrong base','extra root','offline'])('rejects an unconfirmed native profile (%s)', async reason => {
    const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
      if (msg.method==='initialize') conn.send({id:msg.id,result:{}});
      if (msg.method==='thread/start') {
        const reply=threadReply(msg,'untrusted');
        const changed=reason==='missing' ? {activePermissionProfile:undefined}
          : reason==='other' ? {activePermissionProfile:{...reply.activePermissionProfile,id:'personal'}}
          : reason==='wrong base' ? {activePermissionProfile:{...reply.activePermissionProfile,extends:':read-only'}}
          : reason==='extra root' ? {runtimeWorkspaceRoots:['/tmp/proj-a','/outside']}
          : {sandbox:{...reply.sandbox,networkAccess:false}};
        conn.send({id:msg.id,result:{...reply,...changed}});
      }
    });
    const adapter=new CodexAppServerAdapter({spawnFn});
    await expect(adapter.openSession({hostSessionId:'deny',principal:makePrincipal(),cwd:'/tmp/proj-a',
      permissionMode:'yolo',systemPrompt:'',mcpServers:[]})).rejects.toThrow(IsolationRequirementError);
    expect(connections[0]!.received.some(m=>m.method==='turn/start')).toBe(false);
  });

  it.each(['plan','yolo'] as const)('enables networking on every %s turn without granting extra writes', async permissionMode => {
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
        permissionMode,systemPrompt:'',mcpServers:[],resumeNativeSessionId});
      try {
        const events = [];
        for await (const event of adapter.startTurn('check',{turnId:'net',prompt:'network probe'})) events.push(event);
        expect(events.at(-1)?.type).toBe('turn.completed');
        const turn = connections.at(-1)!.received.find(m=>m.method==='turn/start')!.params;
        const connection=connections.at(-1)!;
        const thread=connection.received.find(m=>m.method=== (resumeNativeSessionId ? 'thread/resume' : 'thread/start'))!.params as Record<string, unknown>;
        expect(thread).not.toHaveProperty('sandbox');
        expect(connection.command).toBe('codex');
        expect(connection.received[0]!.params).toMatchObject({capabilities:{experimentalApi:true}});
        expect(thread.runtimeWorkspaceRoots).toEqual(['/tmp/proj-a']);
        expect(thread.permissions).toMatch(permissionMode==='plan'?/^agora-read-/:/^agora-write-/);
        expect(connection.args).toContain('default_permissions='+JSON.stringify(thread.permissions));
        const profile=connection.args.find(s=>s.startsWith('permissions.'+thread.permissions+'='))!;
        expect(profile).toContain('network={enabled=true}');
        expect(profile).toContain('/operator"="deny"');
        expect(profile).toContain('/remote.key"="deny"');
        expect(profile).toContain('/libraries"="deny"');
        expect(profile).toContain(permissionMode==='plan'?'extends=":read-only"':'extends=":workspace"');
        expect(turn).toMatchObject({approvalPolicy:'never',permissions:thread.permissions});
        expect(turn).not.toHaveProperty('sandboxPolicy');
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
      permissionMode:'yolo',systemPrompt:'',mcpServers:[]});
    try {
      const events=[];
      for await (const event of adapter.startTurn('policy',{turnId:'one',prompt:'fixture'}))events.push(event);
      expect(events.at(-1)).toMatchObject({type:'turn.failed',code:'CODEX_CYBER_POLICY',retriable:false});
      expect(JSON.stringify(events)).not.toContain('sensitive');
    } finally { await adapter.closeSession('policy'); }
  });

  it.each([
    [{ status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: "You're out of credits." } }, 'CODEX_QUOTA'],
    [{ status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded', message: 'Slow down.' } }, 'CODEX_QUOTA'],
    [{ status: 'failed', error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, message: 'retry limit' } }, 'CODEX_QUOTA'],
    [{ status: 'failed', error: { codexErrorInfo: 'modelNotFound', message: 'gone' } }, 'CODEX_MODEL_UNAVAILABLE'],
    [{ status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded', message: 'Too large for this model. The request was invalid.' } }, 'CODEX_CONTEXT_FULL'],
    [{ status: 'failed', error: { codexErrorInfo: 'serverOverloaded', message: 'Selected model is at capacity.' } }, 'CODEX_BUSY'],
    [{ status: 'failed', error: { codex_error_info: 'unauthorized', message: 'token expired' } }, 'CODEX_LOGIN'],
    [{ status: 'failed', error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, message: 'stream ended' } }, 'CODEX_TURN_FAILED'],
    [{ status: 'failed', error: { codexErrorInfo: 'newKind', message: 'something else' } }, 'CODEX_TURN_FAILED'],
    [{ status: 'failed', error: null }, 'CODEX_TURN_FAILED'],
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
    await adapter.openSession({ hostSessionId: 'h', principal: makePrincipal(), cwd: '/tmp/proj-a', permissionMode: 'yolo', systemPrompt: '', mcpServers: [] });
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
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-a', permissionMode: 'yolo',
      systemPrompt: '', mcpServers: [],
    })).rejects.toThrow(AdapterCapabilityError);
  });

  it('completes handshake, maps MCP config, enforces write-sandboxed', async () => {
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

    // write-sandboxed succeeds and reports explicit advisory degradation notice
    const opened = await adapter.openSession({
      hostSessionId: 'h-1',
      principal,
      cwd: '/tmp/proj-a',
      permissionMode: 'yolo',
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
    expect(opened.capabilities.verifiedWriteIsolation).toBe('configured');
    expect(opened.capabilities.verifiedReadIsolation).toBe('advisory');
    expect(opened.capabilities.degradationNotices.length).toBeGreaterThan(0);

    const threadStart = connections[0]!.received.find((m) => m.method === 'thread/start');
    expect((threadStart?.params as Record<string, unknown>)?.developerInstructions).toBe('Role: p1/w1-codex');
    expect((threadStart?.params as Record<string, unknown>)?.config).toEqual({
      mcp_servers: {
        agora: {
          command: '/usr/bin/sandbox-exec',
          args: ['-p', expect.stringContaining('/operator'), 'node', 'mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-123' },
        },
      },
    });

    await adapter.closeSession('h-1');
  });

  it('handles streaming events, lossless string/number approval IDs, stale generations, user input, steer, and 3-bucket usage', async () => {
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
        // String server request ID for user input
        conn.send({
          id: 'req-ui-1',
          method: 'item/tool/requestUserInput',
          params: {
            threadId: 'thr-stream',
            turnId: 'codex-turn-1',
            itemId: 'ui-1',
            isBlocking: true,
            questions: [{ id: 'q1', question: 'Confirm deploy target?' }],
          },
        });
      } else if (msg.id === 'req-ui-1' && msg.result) {
        serverApprovalResponses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-stream', requestId: 'req-ui-1' } });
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
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-stream', { turnId: 't-1', prompt: 'run tests' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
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
      } else if (ev.type === 'user_input.requested') {
        expect(ev.isBlocking).toBe(true);
        expect(ev.ref.nativeRequestId).toBe('req-ui-1');
        expect(await adapter.respondUserInput('h-stream', ev.ref, { q1: ['staging'] })).toBe('sent_unconfirmed');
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
      { id: 'req-ui-1', result: { answers: { q1: { answers: ['staging'] } } } },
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
      permissionMode: 'yolo',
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
      permissionMode: 'yolo',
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
      permissionMode: 'yolo',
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

  it('awaits native turn/steer ack for pre-ack steers, returns stale when buffered turn/completed arrives first, and surfaces delayed RPC/transport failures', async () => {
    // 1) Pre-ack steer -> turn/start acks -> turn/steer acks -> 'accepted'
    {
      let releaseStartAck!: () => void;
      const startAckGate = new Promise<void>((r) => {
        releaseStartAck = r;
      });
      const steerCalls: unknown[] = [];
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-preack-ok') });
        else if (msg.method === 'turn/start') {
          void startAckGate.then(() => {
            conn.send({ id: msg.id, result: { turn: { id: 'codex-preack-1' } } });
          });
        } else if (msg.method === 'turn/steer') {
          steerCalls.push(msg.params);
          conn.send({ id: msg.id, result: {} });
          if (steerCalls.length >= 2) {
            conn.send({
              method: 'turn/completed',
              params: { threadId: 'thr-preack-ok', turn: { id: 'codex-preack-1', status: 'completed' } },
            });
          }
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-preack-ok',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-preack-ok', { turnId: 't-ok', prompt: 'hi' });
      const drain = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      // Steer BEFORE turn/start ack arrives with awaitDelivery -> MUST NOT resolve early as 'queued'
      let settledEarly = false;
      const steerPromise = adapter
        .steerTurn('h-preack-ok', 't-ok', 'pre-ack-instruction', { awaitDelivery: true })
        .then((r) => {
          settledEarly = true;
          return r;
        });
      // Non-blocking queued steer with onOutcome returns 'queued' immediately and reports native confirmation on flush
      const outcomes: string[] = [];
      const immediateResult = await adapter.steerTurn('h-preack-ok', 't-ok', 'second-pre-ack', {
        onOutcome: (o) => outcomes.push(o),
      });
      expect(immediateResult).toBe('queued');
      await Promise.resolve();
      await Promise.resolve();
      expect(settledEarly).toBe(false);

      releaseStartAck();
      expect(await steerPromise).toBe('accepted');
      await vi.waitFor(() => expect(outcomes).toEqual(['accepted']));
      expect(steerCalls).toHaveLength(2);
      const evs = await drain;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession('h-preack-ok');
    }

    // 2) Pre-ack steer + buffered turn/completed arrives BEFORE turn/start ack -> turn/steer NEVER sent -> resolves 'stale'
    {
      let releaseStartAck!: () => void;
      const startAckGate = new Promise<void>((r) => {
        releaseStartAck = r;
      });
      const steerCalls: unknown[] = [];
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-buf-end') });
        else if (msg.method === 'turn/start') {
          // Send turn/completed BEFORE turn/start ack so it buffers in bufferedInbound!
          conn.send({
            method: 'turn/completed',
            params: { threadId: 'thr-buf-end', turn: { id: 'codex-buf-1', status: 'completed' } },
          });
          void startAckGate.then(() => {
            conn.send({ id: msg.id, result: { turn: { id: 'codex-buf-1' } } });
          });
        } else if (msg.method === 'turn/steer') {
          steerCalls.push(msg.params);
          conn.send({ id: msg.id, result: {} });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-buf-end',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-buf-end', { turnId: 't-buf', prompt: 'hi' });
      const drain = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      const steerPromise = adapter.steerTurn('h-buf-end', 't-buf', 'unsent-due-to-buffered-end', {
        awaitDelivery: true,
      });
      releaseStartAck();
      expect(await steerPromise).toBe('stale');
      expect(steerCalls).toHaveLength(0);
      const evs = await drain;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession('h-buf-end');
    }

    // 3) Pre-ack steer -> delayed turn/steer RPC rejection -> resolves 'rejected' (NOT swallowed)
    {
      let releaseStartAck!: () => void;
      const startAckGate = new Promise<void>((r) => {
        releaseStartAck = r;
      });
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-steer-rej') });
        else if (msg.method === 'turn/start') {
          void startAckGate.then(() => {
            conn.send({ id: msg.id, result: { turn: { id: 'codex-rej-1' } } });
          });
        } else if (msg.method === 'turn/steer') {
          conn.send({ id: msg.id, error: { code: -32000, message: 'turn already finishing' } });
          conn.send({
            method: 'turn/completed',
            params: { threadId: 'thr-steer-rej', turn: { id: 'codex-rej-1', status: 'completed' } },
          });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-steer-rej',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-steer-rej', { turnId: 't-rej', prompt: 'hi' });
      const drain = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      const steerPromise = adapter.steerTurn('h-steer-rej', 't-rej', 'rejected-steer', { awaitDelivery: true });
      releaseStartAck();
      expect(await steerPromise).toBe('rejected');
      const evs = await drain;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession('h-steer-rej');
    }

    // 4) Pre-ack steer -> delayed turn/steer transport drop (non-RPC error) -> resolves 'unknown' (NOT swallowed)
    {
      let releaseStartAck!: () => void;
      const startAckGate = new Promise<void>((r) => {
        releaseStartAck = r;
      });
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-steer-drop') });
        else if (msg.method === 'turn/start') {
          void startAckGate.then(() => {
            conn.send({ id: msg.id, result: { turn: { id: 'codex-drop-1' } } });
          });
        } else if (msg.method === 'turn/steer') {
          // Process crashes right after receiving turn/steer without replying!
          conn.exit(1);
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-steer-drop',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-steer-drop', { turnId: 't-drop', prompt: 'hi' });
      const drain = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      const steerPromise = adapter.steerTurn('h-steer-drop', 't-drop', 'dropped-steer', { awaitDelivery: true });
      releaseStartAck();
      expect(await steerPromise).toBe('unknown');
      const evs = await drain;
      expect(evs.at(-1)?.type).toBe('turn.failed');
      await adapter.closeSession('h-steer-drop');
    }

    // 5) R1-P0-2: Response frame with matching id ONLY (missing both result and error) -> resolves 'unknown' (NEVER 'accepted')
    {
      let releaseTurnEnd!: () => void;
      const turnEndGate = new Promise<void>((r) => {
        releaseTurnEnd = r;
      });
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-steer-empty') });
        else if (msg.method === 'turn/start') {
          conn.send({ id: msg.id, result: { turn: { id: 'codex-empty-1' } } });
          void turnEndGate.then(() => {
            conn.send({ method: 'turn/completed', params: { threadId: 'thr-steer-empty', turn: { id: 'codex-empty-1', status: 'completed' } } });
          });
        } else if (msg.method === 'turn/steer') {
          // Malformed response: only matching id, neither result nor error!
          conn.send({ id: msg.id });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-steer-empty',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-steer-empty', { turnId: 't-empty', prompt: 'hi' });
      const evsPromise = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      // Wait briefly until turn/start ack is processed
      await new Promise((r) => setTimeout(r, 20));
      expect(await adapter.steerTurn('h-steer-empty', 't-empty', 'missing-result-steer', { awaitDelivery: true })).toBe('unknown');
      releaseTurnEnd();
      const evs = await evsPromise;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession('h-steer-empty');
    }

    // 6) R1-P0-2: Response frame with contradictory result.turnId pointing to another turn -> resolves 'unknown' (NEVER 'accepted')
    {
      let releaseTurnEnd!: () => void;
      const turnEndGate = new Promise<void>((r) => {
        releaseTurnEnd = r;
      });
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'thr-steer-wrong-turn') });
        else if (msg.method === 'turn/start') {
          conn.send({ id: msg.id, result: { turn: { id: 'codex-target-turn-1' } } });
          void turnEndGate.then(() => {
            conn.send({ method: 'turn/completed', params: { threadId: 'thr-steer-wrong-turn', turn: { id: 'codex-target-turn-1', status: 'completed' } } });
          });
        } else if (msg.method === 'turn/steer') {
          conn.send({ id: msg.id, result: { turnId: 'codex-other-turn-999' } });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: 'h-steer-wrong-turn',
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn('h-steer-wrong-turn', { turnId: 't-wrong', prompt: 'hi' });
      const evsPromise = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      await new Promise((r) => setTimeout(r, 20));
      expect(await adapter.steerTurn('h-steer-wrong-turn', 't-wrong', 'wrong-turn-steer', { awaitDelivery: true })).toBe('unknown');
      releaseTurnEnd();
      const evs = await evsPromise;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession('h-steer-wrong-turn');
    }

    // 7-16) R1-P0-2 (R4 & R5 allowlist hardening): Malformed/unrecognized/contradictory success payloads & malformed JSON-RPC error:{} ->
    // ALL resolve 'unknown' (NEVER 'accepted' and NEVER 'rejected'), while valid {} and allowlisted accepted payloads resolve 'accepted'!
    for (const [label, steerResponse] of [
      ['accepted-str-false', { result: { accepted: 'false' } }],
      ['accepted-num-zero', { result: { accepted: 0 } }],
      ['embedded-error', { result: { error: 'rejected' } }],
      ['malformed-empty-rpc-error', { error: {} }],
      ['success-false', { result: { success: false } }],
      ['delivered-false', { result: { delivered: false } }],
      ['nested-turn-wrong-thread', { result: { accepted: true, turn: { id: 'codex-nested-turn-wrong-thread-1', threadId: 'other' } } }],
      ['nested-turn-failed-with-error', { result: { turn: { id: 'codex-nested-turn-failed-with-error-1', status: 'failed', error: { message: 'failed' } } } }],
      ['nested-turn-completed', { result: { turn: { id: 'codex-nested-turn-completed-1', status: 'completed' } } }],
      ['unrecognized-extra-field', { result: { accepted: true, unknownFlag: true } }],
    ] as const) {
      let releaseTurnEnd!: () => void;
      const turnEndGate = new Promise<void>((r) => {
        releaseTurnEnd = r;
      });
      const hostId = `h-steer-${label}`;
      const turnId = `t-${label}`;
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, `thr-${label}`) });
        else if (msg.method === 'turn/start') {
          conn.send({ id: msg.id, result: { turn: { id: `codex-${label}-1` } } });
          void turnEndGate.then(() => {
            conn.send({
              method: 'turn/completed',
              params: { threadId: `thr-${label}`, turn: { id: `codex-${label}-1`, status: 'completed' } },
            });
          });
        } else if (msg.method === 'turn/steer') {
          conn.send({ id: msg.id, ...steerResponse });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: hostId,
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn(hostId, { turnId, prompt: 'hi' });
      const evsPromise = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      await new Promise((r) => setTimeout(r, 20));
      expect(await adapter.steerTurn(hostId, turnId, `steer-${label}`, { awaitDelivery: true })).toBe('unknown');
      releaseTurnEnd();
      const evs = await evsPromise;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession(hostId);
    }

    // Positive allowlist checks: empty {} and fully valid allowlisted nested turn still resolve 'accepted'!
    for (const [label, makeResp] of [
      ['valid-empty', () => ({})],
      [
        'valid-nested-turn',
        (thr: string, turn: string) => ({
          accepted: true,
          ok: true,
          status: 'accepted',
          rejected: false,
          stale: false,
          queued: false,
          threadId: thr,
          turnId: turn,
          turn: { id: turn, threadId: thr, status: 'inProgress' },
        }),
      ],
    ] as const) {
      let releaseTurnEnd!: () => void;
      const turnEndGate = new Promise<void>((r) => {
        releaseTurnEnd = r;
      });
      const hostId = `h-steer-${label}`;
      const turnId = `t-${label}`;
      const thrId = `thr-${label}`;
      const nativeTurnId = `codex-${label}-1`;
      const { spawnFn } = createFakeSpawn((conn, msg) => {
        if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
        else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, thrId) });
        else if (msg.method === 'turn/start') {
          conn.send({ id: msg.id, result: { turn: { id: nativeTurnId } } });
          void turnEndGate.then(() => {
            conn.send({
              method: 'turn/completed',
              params: { threadId: thrId, turn: { id: nativeTurnId, status: 'completed' } },
            });
          });
        } else if (msg.method === 'turn/steer') {
          conn.send({ id: msg.id, result: makeResp(thrId, nativeTurnId) });
        }
      });

      const adapter = new CodexAppServerAdapter({ spawnFn });
      await adapter.openSession({
        hostSessionId: hostId,
        principal: makePrincipal(),
        cwd: '/tmp/proj-a',
        permissionMode: 'yolo',
        systemPrompt: 'sys',
        mcpServers: [],
      });

      const stream = adapter.startTurn(hostId, { turnId, prompt: 'hi' });
      const evsPromise = (async () => {
        const out: AgoraEvent[] = [];
        for await (const ev of stream) out.push(ev);
        return out;
      })();

      await new Promise((r) => setTimeout(r, 20));
      expect(await adapter.steerTurn(hostId, turnId, `steer-${label}`, { awaitDelivery: true })).toBe('accepted');
      releaseTurnEnd();
      const evs = await evsPromise;
      expect(evs.at(-1)?.type).toBe('turn.completed');
      await adapter.closeSession(hostId);
    }
  });
});

describe('Codex delivery permissions', () => {
  it.each([
    ['yolo', true, ['agora_board', 'agora_check', 'agora_collaborate', 'agora_commit', 'agora_context', 'agora_handoff', 'agora_library']],
    ['plan', true, ['agora_board', 'agora_check', 'agora_collaborate', 'agora_context', 'agora_handoff', 'agora_library']],
    ['plan', false, []],
    ['yolo', false, []],
  ] as const)('maps %s on the trusted bridge (%s) without broadening other servers', async (permissionMode, autoApproveDelivery, expected) => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'trusted-test') });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    const cwd = '/tmp/proj-a';
    await adapter.openSession({
      hostSessionId: 'delivery', principal: makePrincipal(cwd), cwd,
      autoApproveDelivery, permissionMode, systemPrompt: 'test', mcpServers: ['agora', 'custom'].map(name => ({
        name, transport: 'stdio' as const, command: 'node', args: ['fixture.js'], env: {},
      })),
    });
    try {
      const params = connections[0]!.received.find(m => m.method === 'thread/start')!.params as {
        config: { mcp_servers: Record<string, { tools?: Record<string, { approval_mode: string }> }> };
        permissions: string;
      };
      const { agora, custom } = params.config.mcp_servers;
      expect(Object.keys(agora?.tools ?? {}).sort()).toEqual(expected);
      expect(Object.values(agora?.tools ?? {}).every(v => v.approval_mode === 'approve')).toBe(true);
      expect(custom?.tools).toBeUndefined();
      expect(params.permissions).toMatch(permissionMode === 'plan' ? /^agora-read-/ : /^agora-write-/);
    } finally {
      await adapter.closeSession('delivery');
    }
  });
});
