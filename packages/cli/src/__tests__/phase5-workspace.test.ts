import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { startOrgTreeTui } from '../tui/index.js';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdapterCapabilityError, IsolationRequirementError } from '@agora/adapters';
import { commandReceipt, goalOverview, taskLabel } from '../tui/results.js';
import { conversationPage } from '../tui/history.js';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { type AgoraOrchestrator, ManualClock, openWorkspace, inspectTask } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { runCli } from '../commands.js';

// The workspace is the repository. Members `lead` and `named` are on file from the start, as Chief would have hired them.
// Without a configuration the workspace is the folder above, as a fresh `agora` there; `nested` opens the repository
// itself without one.
async function setup(blank: boolean | 'nested' = false, confirm = true) {
  const root = mkdtempSync(join(tmpdir(), 'ag5-'));
  const repo = join(root, 'app');
  mkdirSync(repo);
  const configFile = join(blank === 'nested' ? repo : root, 'agora.config.yaml');
  if (!blank) writeFileSync(configFile, `
chief: { adapter: codex-app-server, model: boss }
defaults:
  worker: { default: { adapter: agy-acp, model: globalWorker } }
`);
  const workspaceId = 'test';
  const socketPath = join(root, 's');
  const clock = new ManualClock();
  const turns = vi.fn<ScriptedTurnHandler>();
  const handler = confirm ? confirming(turns) : turns;
  // Set by `chief`, `assign` and `plan`: in its chat turn Chief hands the goal over, to itself or to members, and says
  // nothing. The turn does not reach `turns`.
  let route: Record<string, unknown> | (() => void) | undefined;
  const mock = new ScriptedMockAdapter({ onTurn: async ctx => {
    if (route && ctx.prompt.startsWith('[CHAT]')) {
      const next = route;
      route = undefined;
      if (typeof next === 'function') next();
      else collaborate('chief', { action: 'delegate', ...next });
      ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: clock.now(), finalText: '' });
      return;
    }
    return handler(ctx);
  } });
  const open = vi.spyOn(mock, 'openSession');
  let org: AgoraOrchestrator;
  let daemon: AgoraDaemonServer;
  const auth = new AgentTokenAuthority('workspace-integration');
  function handoff(agent: string, args: Record<string, unknown>) {
    const router = new RoleScopedMcpRouter(org, auth);
    return router.callTool(auth.issue(org.store.getPrincipal(agent)!), 'agora_collaborate', args);
  }
  const complete: ScriptedTurnHandler = async ctx => {
    if (ctx.prompt.startsWith('[TASK')) {
      ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:clock.now(),finalText:'ok'});
    }
  };
  turns.mockImplementation(complete);
  async function start(upgradeId?: string) {
    org = openWorkspace({ workspaceId, dbPath: join(root, 'state.sqlite'), rootDir: blank === true ? root : repo,
      configFile: blank ? undefined : configFile, providers: { 'codex-app-server': mock, 'agy-acp': mock }, clock });
    daemon = new AgoraDaemonServer({ socketPath, enableRoleMcp: false, upgradeId, onStop: () => {} });
    daemon.registerWorkspace(org);
    await daemon.start();
  }
  async function stop() {
    await daemon?.stop();
    await org?.shutdown();
  }
  async function cli(...args: string[]) {
    let out = '', err = '';
    const code = await runCli([...args, '--socket', socketPath, '--workspace', workspaceId], {
      stdout: s => { out += s; }, stderr: s => { err += s; },
    });
    return { code, out, err, data: out ? JSON.parse(out) : undefined };
  }
  onTestFinished(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  await start();
  const hire = (agentId: string, model?: string, effort?: 'high') => {
    const rootDir = org.store.project.rootDir;
    const principal: AgentPrincipal = { workspaceId, agentId, role: 'worker', projectId: 'main', generation: 1,
      allowedScopes: ['project:main'],
      fileScope: { projectRoots: [rootDir], writableRoots: [rootDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    org.registerAgent(principal, org.resolveMemberModel(principal, { engineKind: 'codex-app-server', model, effort }));
  };
  if (!blank) {
    hire('lead', 'lead', 'high');
    hire('named', 'specialist');
  }
  const propose = (text: string) => turns.mockImplementationOnce(async ctx => {
    ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
      finalText: text, timestamp: clock.now() });
  });
  const collaborate = (agent: string, args: Record<string,unknown>) => new RoleScopedMcpRouter(org, auth)
    .callTool(auth.issue(org.store.getPrincipal(agent)!), ['read','write'].includes(String(args.action))?'agora_board':'agora_collaborate', args) as {
      taskIds: string[]; waiting?: boolean; results?: {evidence:string}[]; revision?:number; content?:Record<string,string>;
    };
  return { cli, collaborate, repo, socketPath, configFile, clock, propose, get org() { return org; }, mock, open, turns, handoff, hire,
    /** The next chat turn of Chief hands `text` to a member, or to Chief itself to change the repository. */
    handTo(agent: string, text: string) { route = agent === 'chief' ? { agent, text, repoWrite: true } : { agent, text }; },
    /** `auto` with a Chief that takes the goal itself, writing in the repository. */
    chief(text: string, ...flags: string[]) { this.handTo('chief', text); return cli('auto', text, ...flags); },
    /** `auto` with a Chief that hands the goal to a member. */
    assign(agent: string, text: string, ...flags: string[]) { this.handTo(agent, text); return cli('auto', text, ...flags); },
    /** `auto` with a Chief that runs `steps` in its chat turn, such as several delegations. */
    plan(goal: string, steps: () => void, ...flags: string[]) { route = steps; return cli('auto', goal, ...flags); },
    async rpc(method: string, params: Record<string, unknown>) {
      const client = new AgoraDaemonClient(socketPath);
      try { return await client.request(method, params); } finally { client.close(); }
    },
    async restart(upgradeId?: string) { await stop(); if (!blank) writeFileSync(configFile, 'invalid: ['); await start(upgradeId); } };
}

it('routes automatic messages directly, replays once and rejects obsolete commands',async()=>{
  const a=await setup(true);
  for (const args of [['run','goal'],['chat','goal'],['auto','goal','--review','required'],['trust','trusted']])
    expect((await a.cli(...args)).code).toBe(1);
  expect(a.org.store.listTasks()).toHaveLength(0);
  const first=await a.cli('auto','describe','--json','--command-id','same');
  expect(first.data).toMatchObject({status:'turn.completed',exitCode:0});
  expect((await a.cli('auto','describe','--json','--command-id','same')).data).toEqual(first.data);
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listTasks()).toEqual([]);
  expect(a.org.store.listWaves()).toEqual([]);
});

it('resolves each model independently and preserves user choices when the daemon restarts', async () => {
  const a = await setup();
  expect((await a.assign('lead', 'execute')).code).toBe(0);
  expect(a.org.models.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: 'chief', model: 'boss' }),
    expect.objectContaining({ agentId: 'named', model: 'specialist' }),
    expect.objectContaining({ agentId: 'lead', model: 'lead', effort: 'high' }),
  ]));
  const change = await a.cli('model', 'set', 'lead', 'agy-acp', 'custom', '--effort', 'low');
  expect(change.data.to).toBe('agy-acp/custom');
  await a.restart();
  expect((await a.assign('lead', 'next')).code).toBe(0);
  const pm = a.open.mock.calls.map(([s]) => s).filter(s => s.principal.agentId === 'lead').at(-1);
  expect(pm).toMatchObject({ model: 'custom', effort: 'low' });
  expect(pm?.resumeNativeSessionId).toBeUndefined();
});

it('blocks on quota, does not retry or switch automatically, and goes on with the model the user picks', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => ctx.emit({
    type: 'turn.failed', code: 'RESOURCE_EXHAUSTED', message: 'quota exhausted', retriable: true,
    hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: Date.now(),
  }));
  const held = await a.assign('lead', 'demo');
  expect(held.code).toBe(2);
  expect(held.err).toContain('配额耗尽');
  expect(held.err).toContain('agora model set lead <adapter> <model>  →  agora resume ' + held.data.waveId);
  expect(a.org.buildWorkspaceSnapshot().usage?.models?.['codex-app-server/lead']).toMatchObject({quotaHits:1,turns:1});
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  await a.restart();
  expect((await a.cli('resume', held.data.waveId)).code).toBe(2);
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect((await a.cli('model', 'set', 'lead', 'codex-app-server', 'other')).data).toMatchObject({
    from: 'codex-app-server/lead', to: 'codex-app-server/other',
  });
  expect((await a.cli('resume', held.data.waveId)).code).toBe(0);
  expect(a.open.mock.calls.map(([s]) => s).filter(s => s.principal.agentId === 'lead').at(-1)?.model).toBe('other');
});

it('handles model errors in Chief planning without a false success or duplicate tasks', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => ctx.emit({
    type: 'turn.failed', code: 'MODEL_NOT_FOUND', message: 'unknown model', retriable: false,
    hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: Date.now(),
  }));
  const held = await a.cli('auto', 'plan');
  expect(held.code).toBe(2);
  expect(held.err).toContain('模型不可用');
  await a.cli('model', 'set', 'chief', 'codex-app-server', 'new');
  expect(held.data.waveId).toBeUndefined();
  expect(a.org.store.listTasks()).toHaveLength(0);
  expect((await a.assign('lead', 'plan')).code).toBe(0);
  expect(a.org.store.listTasks()).toHaveLength(1);
});

it('defers model changes until the active execution finishes', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async ctx => {
    const chosen = await a.cli('model', 'set', 'lead', 'codex-app-server', 'later');
    expect(chosen.data.pending).toBe(true);
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:Date.now(),finalText:'done'});
    expect(ctx.isCancelled()).toBe(false);
  });
  expect((await a.assign('lead', 'first')).code).toBe(0);
  expect((await a.assign('lead', 'next')).code).toBe(0);
  expect(a.open.mock.calls.map(([s]) => s).filter(s => s.principal.agentId === 'lead').map(s => s.model)).toEqual(['lead', 'later']);
});

it('returns an empty direct assignment to Chief once, without counting the reply as a delivery', async () => {
  const a = await setup();
  a.turns.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {});
  const result = await a.assign('lead', 'report');
  const [child,owner]=a.org.store.listTasks();
  expect(result.data).toMatchObject({exitCode:1,reason:'required_failed',interruptions:{total:1,covered:0,unresolved:[child!.taskId]}});
  expect(child).toMatchObject({status:'failed',helper:{parent:owner!.taskId,missingReport:true}});
  expect(owner).toMatchObject({status:'succeeded',assignee:'chief',targetDir:null});
  expect(a.turns.mock.calls.map(([c])=>c.hostSessionId)).toEqual(['test:lead','test:lead','test:chief']);
  expect(a.turns.mock.calls[2]![0].prompt).toContain('补交一次后仍未收到有效交付');
  expect(a.org.store.listArtifacts(child!.taskId)).toEqual([]);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  expect((await a.cli('resume',result.data.waveId)).code).toBe(1);
  expect(a.turns).toHaveBeenCalledTimes(3);
});

it('dispatches a TUI conversation only on actual handoff and gives each new member the model asked for', async () => {
  const a = await setup();
  await a.cli('auto', '只讨论');
  expect(a.org.store.listWaves()).toEqual([]);
  a.turns.mockImplementationOnce(async () => {
    a.handoff('chief', { action: 'delegate', text: 'start', members: [
      { id: 'editor', adapter: 'codex-app-server', model: 'editor', effort: 'high' },
      { id: 'tester', adapter: 'agy-acp', model: 'tester' },
    ] });
  });
  const result = await a.cli('auto', '执行');
  expect(result.code, result.err).toBe(0);
  expect(result.data.totalTurnsUsed).toBe(3);
  const sessions = a.open.mock.calls.map(([s]) => s);
  expect(sessions.find(s => s.principal.agentId === 'main/editor')).toMatchObject({ model: 'editor', effort: 'high' });
  expect(sessions.find(s => s.principal.agentId === 'main/tester')).toMatchObject({ model: 'tester' });
  // Hired for this goal: gone with it.
  expect(a.org.store.getPrincipal('main/editor')).toMatchObject({ tenure: 'ephemeral', active: false });
});

it('accepts text and slash commands in a terminal and leaves the workspace available after exit', async () => {
  const a = await setup();
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough;
  Object.assign(stdout, { columns: 120, rows: 30, isTTY: true });
  stdout.resume();
  const tui = await startOrgTreeTui({ socketPath: a.socketPath, workspaceId: 'test', stdin, stdout });
  const type = async (text: string) => {
    stdin.write(text);
    await new Promise(resolve => setTimeout(resolve, 35));
  };
  try {
    await type('i');
    await type('just discuss');
    await type('\r');
    await vi.waitFor(() => expect(a.turns).toHaveBeenCalledTimes(1));
    expect(a.org.store.listWaves()).toHaveLength(0);
    a.handTo('lead', 'test');
    await type('/');
    await type('auto test');
    await type('\r');
    await vi.waitFor(() => expect(a.org.store.listWaves()[0]?.status).toBe('succeeded'));
    expect(tui.store.getViewState().models?.find(m => m.agentId === 'lead')?.model).toBe('lead');
    // Only a terminal that opened its own service may replace the workspace under it.
    await type('/');
    await type('workspace reset');
    await type('\r');
    await vi.waitFor(() => expect(JSON.stringify(tui.store.getViewState().focusedRows)).toContain('请在本机终端运行 agora workspace reset'));
  } finally {
    tui.close();
    await tui.waitUntilExit();
  }
  // The process ends by itself once nothing keeps it. A timer left behind would hold the user's terminal.
  const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
  for (let i = 0; timers() && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 20));
  expect(timers()).toBe(0);
  expect((await a.cli('model')).code).toBe(0);
});

it('allows member local commits with the task lock and protects edits from before the task', async () => {
  const a = await setup();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: a.repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(a.repo, 'existing.txt'), 'user work');
  const pm = a.org.store.getPrincipal('lead')!;
  const auth = new AgentTokenAuthority('test-local-commit-owner');
  const router = new RoleScopedMcpRouter(a.org, auth);
  // Git commits beside the Daemon: the tool answers once it has finished.
  const commit = async (file: string) => router.callTool(auth.issue(pm), 'agora_commit', { files: [file], message: 'example' });
  await expect(commit('existing.txt')).rejects.toThrow();
  a.turns.mockImplementationOnce(async ctx => {
    writeFileSync(join(a.repo, 'generated.txt'), 'new');
    await expect(commit('existing.txt')).rejects.toThrow(/already had changes/);
    const result = await commit('generated.txt') as { commit: string };
    expect(result.commit).toBe(git('rev-parse', 'HEAD'));
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result = await a.assign('lead', 'commit');
  expect(result.code).toBe(0);
  expect(git('ls-tree', '--name-only', 'HEAD')).toBe('generated.txt');
  expect(git('status', '--porcelain')).toContain('?? existing.txt');
});

it.each(['direct','scoped'] as const)('lets a writable %s Worker commit only named reviewed changes from earlier work',async route=>{
  const a=await setup(route==='scoped');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:a.repo,encoding:'utf8'}).trim();
  const write=(path:string,text:string)=>writeFileSync(join(a.repo,path),text);
  git('init','-b','main');
  git('config','user.name','Tester');
  git('config','user.email','qa@example.test');
  for(const path of ['tracked','remove','user','private'])write(path,'original');
  git('add','.');
  git('commit','-qm','baseline');
  write('tracked','reviewed');
  rmSync(join(a.repo,'remove'));
  write('new file','reviewed');
  write('user','staged');
  git('add','user');
  write('private','keep');
  const auth=new AgentTokenAuthority('test-reviewed-commit');
  const router=new RoleScopedMcpRouter(a.org,auth);
  const errors:unknown[]=[];
  let calls=0;
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    if (id==='chief') {
      if(!c.prompt.includes('acceptedResults=')) a.collaborate(id,{action:'delegate',agent:'owner',scopeDir:'app',
        text:'commit only the reviewed files',required:true});
    } else try {
      calls++;
      const token=auth.issue(a.org.store.getPrincipal(id)!);
      const tool=router.listToolsForToken(token).find(t=>t.name==='agora_commit');
      expect(tool?.inputSchema.properties).toMatchObject({includeExisting:{type:'boolean'}});
      expect(a.open.mock.calls.at(-1)![0].systemPrompt).toContain('includeExisting:true');
      const commit=async(files:string[],includeExisting:unknown=true,commandId?:string)=>
        router.callTool(token,'agora_commit',{files,message:'reviewed',includeExisting,commandId});
      await expect(commit(['tracked'],false)).rejects.toThrow(/includeExisting/);
      await expect(commit(['tracked'],'true')).rejects.toThrow(/true/);
      await expect(commit(['../outside'])).rejects.toThrow();
      await expect(commit(['.git/config'])).rejects.toThrow();
      await expect(commit(['tracked','user'])).rejects.toThrow(/staged/);
      const receipt=await commit(['tracked','remove'],true,'first');
      expect(receipt).toMatchObject({commit:git('rev-parse','HEAD')});
      expect(await commit(['tracked','remove'],true,'first')).toEqual(receipt);
      expect(git('show','--format=','--name-only','HEAD').split('\n').sort()).toEqual(['remove','tracked']);
      await commit(['new file']);
      expect(git('show','--format=','--name-only','HEAD')).toBe('new file');
      git('switch','-qc','other');
      await expect(commit(['private'])).rejects.toThrow(/HEAD/);
      git('switch','-q','main');
      expect(git('show','HEAD:user')).toBe('original');
      expect(git('diff','--cached','--name-only')).toBe('user');
      expect(git('diff','--name-only')).toBe('private');
    } catch(e){errors.push(e);}
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result=route==='scoped' ? await a.chief('local commit') : await a.assign('named','local commit');
  expect(errors).toEqual([]);
  expect(result.code,result.err).toBe(0);
  expect(calls).toBe(1);
  expect(git('rev-list','--count','HEAD')).toBe('3');
  const commits=a.org.store.listEventsPage(0,a.org.store.getLatestWorkspaceSeq(),200).events.filter(e=>e.eventType==='delivery.committed');
  expect(commits.map(e=>e.payload.includeExisting)).toEqual([true,true]);
});

it('commits only named local changes and keeps unrelated staged work untouched', async () => {
  const a = await setup();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=qa@example.test', ...args],
    { cwd: a.repo, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(a.repo, 'a.txt'), 'initial');
  git('add', 'a.txt');
  git('commit', '-m', 'initial');
  writeFileSync(join(a.repo, 'a.txt'), 'user work');
  git('add', 'a.txt');
  writeFileSync(join(a.repo, 'b.txt'), 'new');
  const res = await a.cli('commit', 'b.txt', '--message', 'add b');
  expect(res.code, res.err).toBe(0);
  expect(git('show', 'HEAD:a.txt')).toBe('initial');
  expect(git('diff', '--cached', '--name-only')).toBe('a.txt');
  expect(readFileSync(join(a.repo, 'a.txt'), 'utf8')).toBe('user work');
  expect((await a.cli('commit')).data.diff).toContain('user work');
});

it('resolves engine presets for new members and reloads Chief before the first prompt', async () => {
  const a = await setup('nested');
  const member = (agentId: string) => a.org.models.list().find(m => m.agentId === agentId);
  expect(member('chief')).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  a.hire('editor');
  expect(member('editor')).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  expect((await a.cli('model', 'set', 'codex', 'gpt-6.2-sol', '--effort', 'high')).code).toBe(0);
  expect(member('editor')?.effort).toBe('high');
  expect((await a.cli('model', 'set', 'gemini', 'gemini-4-neon-high')).code).toBe(0);
  expect(member('chief')).toMatchObject({ model: 'gemini-4-neon-high', effort: 'high' });
  expect(a.open).not.toHaveBeenCalled();
  writeFileSync(a.configFile, 'chief: {adapter: codex-app-server, model: gpt-6.2-sol, effort: max}\n');
  expect((await a.cli('auto', 'hello')).code).toBe(0);
  expect(a.open.mock.calls[0]?.[0]).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  expect((await a.cli('model', 'set', 'editor', 'agy-acp', 'gemini-4-neon-xhigh')).code).toBe(0);
  expect(member('editor')).toMatchObject({ model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  const inherited = await a.cli('model', 'set', 'editor', 'preset');
  expect(inherited.code, inherited.err).toBe(0);
  expect(member('editor')).toMatchObject({ model: 'gpt-6.2-sol', effort: 'max' });
  // A preset takes no engine, a member always needs one, and roles have none of their own.
  for (const args of [['codex'], ['codex', 'codex-app-server', 'gpt'], ['chief', 'agy-acp'], ['chief', 'preset', 'gpt'], ['worker', 'agy-acp', 'gpt'], ['cyberPolicy']])
    expect((await a.cli('model', 'set', ...args)).code, args.join(' ')).toBe(1);
});

it('keeps explicit member choices over engine presets across restarts', async () => {
  const a = await setup();
  expect((await a.cli('model', 'set', 'chief', 'codex-app-server', 'chosen', '--effort', 'medium')).code).toBe(0);
  expect((await a.cli('model', 'set', 'codex', 'gpt-6.2-sol', '--effort', 'low')).code).toBe(0);
  expect((await a.cli('model', 'set', 'gemini', 'gemini-4-neon', '--effort', 'high')).code).toBe(0);
  expect((await a.cli('model')).data.presets.gemini).toEqual({
    adapter: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high',
  });
  await a.restart();
  expect(a.org.models.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ agentId: 'chief', model: 'chosen', effort: 'medium' }),
    expect.objectContaining({ agentId: 'lead', model: 'lead', effort: 'high' }),
    // No effort of its own: it follows the preset of its engine.
    expect.objectContaining({ agentId: 'named', model: 'specialist', effort: 'low' }),
  ]));
});

it('pauses one goal during drain, preserves child work on restart and resumes it once on an explicit request', async () => {
  const a=await setup();
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  a.turns.mockImplementationOnce(async ()=>{
    await gate;
    a.collaborate('lead',{action:'review',agent:'named',required:true,text:'finish after pause'});
  });
  const running=a.assign('lead', 'wait for my signal','--json');
  await vi.waitFor(()=>expect(a.turns).toHaveBeenCalledOnce());
  const waveId=a.org.store.listWaves()[0]!.waveId;
  const upgrade='pause-upgrade';
  try {
    expect(await a.rpc('daemon.upgrade',{action:'drain',id:upgrade})).toMatchObject({ready:false});
    expect((await a.cli('auto','do not dispatch')).code).toBe(1);
    await expect(a.rpc('workspace.submit',{text:'暂停当前目标',actorKey:'user:other'})).rejects.toThrow(/操作人/);
    expect(a.org.store.goalControl(waveId).paused).toBe(false);
    const stop=await a.cli('auto','暂停当前目标','--json','--command-id','hold');
    expect(stop.data).toMatchObject({changed:true,goals:[{waveId,paused:true,running:['lead']}]});
    expect(stop.data.answer).toContain('等待当前轮次结束');
    const replay=await a.cli('auto','暂停当前目标','--json','--command-id','hold');
    expect(replay.data.replayed).toBe(true);
    expect(await a.rpc('wave.control',{workspaceId:'test',action:'status',waveId})).toMatchObject({goals:[{running:['lead']}]});
    expect(a.org.store.listWaves()).toHaveLength(1);
    expect(a.org.store.listInboxDeliveries()).toHaveLength(0);
  } finally { finish(); }
  expect((await running).data.status).toBe('paused');
  expect(a.turns).toHaveBeenCalledOnce();
  expect(a.org.store.listTasks({waveId}).map(t=>t.status)).toEqual(['waiting_dependency','ready']);
  const reports=a.org.store.listEventsAfter(0,200).filter(e=>e.eventType==='wave.control_report');
  expect(reports).toHaveLength(2);
  expect(String(reports[1]?.payload.text)).toContain('目标已暂停');
  expect(await a.rpc('daemon.upgrade',{action:'drain',id:upgrade})).toMatchObject({ready:true});
  await a.rpc('daemon.stop',{upgradeId:upgrade});
  await a.restart(upgrade);
  expect(await a.rpc('daemon.upgrade',{action:'activate',id:upgrade})).toEqual({resumed:0});
  expect(a.turns).toHaveBeenCalledOnce();
  const snapshot=a.org.buildWorkspaceSnapshot('refresh');
  expect(goalOverview(snapshot.tasks)).toMatchObject({paused:true,controlRevision:1,label:'已暂停'});
  const resume=await a.cli('resume',waveId,'--command-id','go','--json');
  expect(resume.data.status,resume.err).toBe('succeeded');
  expect(a.org.store.goalControl(waveId).paused).toBe(false);
  expect(a.turns.mock.calls.map(([c])=>c.hostSessionId)).toEqual(['test:lead','test:named','test:lead']);
  const replay=await a.cli('resume',waveId,'--command-id','go','--json');
  expect(replay.data.status).toBe('succeeded');
  expect(a.turns).toHaveBeenCalledTimes(3);
});

it('finishes the current turn, restores its active wave once and leaves unrelated work untouched', async () => {
  const a = await setup();
  const manual = a.org.store.createWave({ goal: 'not started' });
  a.org.store.createTask({ waveId: manual.waveId, projectId: 'main', assignee: 'lead',
    title: 'unrelated', acceptanceCriteria: 'untouched' });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  a.turns.mockImplementationOnce(async () => {
    await gate;
    a.collaborate('lead',{action:'review',agent:'named',required:true,text:'check before upgrade'});
  });
  const running = a.assign('lead', 'work in progress');
  await vi.waitFor(() => expect(a.turns).toHaveBeenCalledTimes(1));
  const id = 'transaction-1';
  try {
    expect(await a.rpc('daemon.upgrade', { action: 'drain', id })).toMatchObject({ ready: false });
    await expect(a.rpc('daemon.stop', {upgradeId: id})).rejects.toThrow();
    expect((await a.cli('auto', 'do not start')).code).toBe(1);
  } finally { finish(); }
  const result = await running;
  const waveId = result.data.waveId;
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listTasks({ waveId })[0]?.status).toBe('waiting_dependency');
  expect(await a.rpc('daemon.upgrade', { action: 'drain', id })).toMatchObject({ ready: true });
  await a.rpc('daemon.stop', { upgradeId: id });
  await a.restart(id);
  expect((await a.cli('resume', waveId)).code).toBe(1);
  await expect(a.rpc('daemon.upgrade', { action: 'activate', id:'wrong' })).rejects.toThrow();
  expect(await a.rpc('daemon.upgrade', { action:'activate', id })).toEqual({ resumed: 1 });
  await vi.waitFor(() => expect(a.org.store.getWave(waveId)?.status).toBe('succeeded'));
  expect(a.turns.mock.calls.map(([c])=>c.hostSessionId)).toEqual(['test:lead','test:named','test:lead']);
  expect(a.org.store.listTasks({ waveId: manual.waveId })[0]?.status).toBe('ready');
  expect(a.org.store.listAttempts(a.org.store.listTasks({ waveId })[0]!.taskId)).toHaveLength(2);
  await expect(a.rpc('daemon.upgrade', {action:'activate', id})).rejects.toThrow();
});

it('restores the runtime settings of the local file at each start, without touching the project', async () => {
  const a = await setup(true);
  const initial = a.org.store.project;
  expect(existsSync(a.configFile)).toBe(false);
  writeFileSync(a.configFile, 'limit: &limit 3\nruntime:\n  maxResidentProcesses: *limit\n');
  await a.restart();
  expect(a.org.config.runtime.maxResidentProcesses).toBe(3);
  expect(a.org.config.runtime).not.toHaveProperty('waveBudget');
  expect(a.org.store.project).toEqual(initial);
});

it('passes an explicitly named Astra reviewer the plan, returns directly to Chief and retires it', async () => {
  const a = await setup();
  const { store } = a.org;
  const goal = '请拉起一个gpt 6.3 astra xhigh跟你互相审核计划';
  store.upsertBoardItem({ scopeId: 'council', itemId: 'other', content: { plan: 'private-other-item' }, updatedBy: 'agent:chief' });
  a.turns.mockImplementationOnce(async () => {
    const args = { action: 'review', text: '独立审核 revision-one', members: [{id:'critic',adapter:'codex-app-server', model:'gpt-6.3-astra', effort:'xhigh'}] };
    expect(() => a.handoff('chief', { ...args, members: [{id:'bad id', adapter:'codex-app-server'}] })).toThrow();
    expect(a.handoff('chief', args)).toMatchObject({
      members: [{agentId:'main/critic', model:'gpt-6.3-astra',effort:'xhigh'}],
    });
  });
  const result = await a.cli('auto', goal);
  expect(result.code, result.err).toBe(0);
  // The review, and the turn in which Chief takes the answer back to the user.
  expect(store.listTasks().map(t => t.assignee)).toEqual(['main/critic', 'chief']);
  const sessions = a.open.mock.calls.map(([v]) => v);
  expect(sessions.map(s => s.principal.agentId)).not.toContain('lead');
  expect(sessions.find(s => s.principal.agentId === 'main/critic')).toMatchObject({ model: 'gpt-6.3-astra', effort: 'xhigh' });
  expect(a.turns.mock.calls[1]![0].prompt).toContain('revision-one');
  expect(a.turns.mock.calls[1]![0].prompt).not.toContain('private-other-item');
  expect(store.getPrincipal('main/critic')).toMatchObject({ active: false, generation: 2, tenure: 'ephemeral' });
  expect(readFileSync(a.configFile, 'utf8')).not.toContain('critic');
});

it('explains a missing process guard to a trusted Chief and persists the reason without starting a turn', async () => {
  const a = await setup(true);
  a.open.mockRejectedValueOnce(new IsolationRequirementError('agy-acp', '缺少 bubblewrap。'));
  const result = await a.cli('auto', 'test startup', '--no-repo-write', '--json');
  expect(result.code, result.err).toBe(1);
  const {startupError} = result.data.deliveries[0];
  expect(startupError).toContain('AGY');
  expect(startupError).toContain('隔离');
  expect(startupError).toContain('未发送给模型');
  expect(startupError).toContain('agora doctor');
  expect(commandReceipt(['auto'], result.out)).toContain(startupError);
  expect(a.turns).not.toHaveBeenCalled();
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  expect(a.org.store.listAttempts()).toHaveLength(1);
  await a.restart();
  expect(a.org.buildWorkspaceSnapshot().tasks[0]).toMatchObject({status: 'failed', startupError});
  const history = conversationPage('chief', a.org.store.listEventsAfter(0, 100));
  expect(history.filter(line => line.text === startupError)).toHaveLength(1);
  const repeat = await a.cli('resume', result.data.waveId, '--json');
  expect(repeat.data.deliveries[0].startupError).toBe(startupError);
  expect(a.turns).not.toHaveBeenCalled();
  a.propose('recovered');
  const next = await a.cli('auto', 'new request', '--no-repo-write', '--json');
  expect(next.code).toBe(0);
  expect(next.data.deliveries[0].startupError).toBeUndefined();
  expect(a.turns).toHaveBeenCalledTimes(1);
});

it('reports session startup errors on the conversation path without echoing private engine details', async () => {
  const a = await setup('nested');
  a.open.mockRejectedValueOnce(new AdapterCapabilityError('agy-acp', 'private initialization details'));
  const result = await a.cli('auto', 'check', '--json');
  expect(result.code).toBe(1);
  expect(result.data.reason).toBe('session_start_failed');
  expect(commandReceipt(['auto'], result.out)).toContain('AGY');
  expect(result.out + result.err).not.toContain('private initialization details');
  expect(a.turns).not.toHaveBeenCalled();
});

it('keeps decisions in chat and restores only the last exchange on a fresh Chief session', async () => {
  const a = await setup(true);
  const { store } = a.org;
  const question = '请选择构建基线';
  const options = '方案 A 复用内置版本，方案 B 从源码编译';
  store.appendChannelMessage({scopeId:'root',fromActor:'user:cli',toActor:'agent:chief',body:question});
  store.appendChannelMessage({scopeId:'root',fromActor:'agent:chief',toActor:'user:cli',
    body:'依赖已核实\n' + '背景'.repeat(3000) + '\n' + options});
  a.propose('已选 B，尚未执行');
  expect((await a.cli('auto','--json','选 B')).code).toBe(0);
  const rules = a.open.mock.calls[0]![0].systemPrompt;
  expect(rules).toContain('用户只看对话');
  expect(rules).toContain('路径仅供成员交接');
  const first = a.turns.mock.calls[0]![0].prompt;
  expect(first).toContain(question);
  expect(first).toContain(options);
  expect(first).not.toContain('背景'.repeat(1000));
  expect(first.endsWith('选 B')).toBe(true);
  a.propose('将使用独立目录');
  await a.cli('auto','--json','怎么隔离？');
  expect(a.turns.mock.calls[1]![0].prompt).not.toContain('已选 B，尚未执行');
  await a.restart();
  a.propose('已说明');
  await a.cli('auto','--json','继续讲解');
  expect(a.open.mock.calls.at(-1)![0].resumeNativeSessionId).toBeTruthy();
  expect(a.turns.mock.calls[2]![0].prompt).not.toContain('将使用独立目录');
});

it('never supplies another user’s exchange as fresh chat context', async () => {
  const a = await setup(true);
  a.org.store.appendChannelMessage({scopeId:'root',fromActor:'user:other',toActor:'agent:chief',body:'earlier question'});
  a.org.store.appendChannelMessage({scopeId:'root',fromActor:'agent:chief',toActor:'user:other',body:'private answer'});
  a.propose('hello');
  await a.cli('auto','--json','你好');
  expect(a.turns.mock.calls[0]![0].prompt).not.toMatch(/earlier question|private answer/);
});

it('uses an ordinary reply for single-turn delivery', async () => {
  const a = await setup(true);
  a.turns.mockImplementation(async ctx => {
    expect(ctx.hostSessionId).toBe('test:chief');
    ctx.emit({ type:'turn.completed', hostSessionId:ctx.hostSessionId, turnId:ctx.turnId, timestamp: Date.now(), finalText:'finished locally' });
  });
  const out = await a.chief('fix one detail');
  expect(out.code, out.err).toBe(0);
  // The chat turn that handed the goal over, and the turn of the task.
  expect(out.data.totalTurnsUsed).toBe(2);
  expect(a.org.store.listArtifacts()[0]).toMatchObject({verdict:'delivered',verdictBy:null,evidence:'finished locally'});
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  const root = a.org.store.getSetting('root');
  expect(a.open.mock.calls[0]![0].principal.fileScope.writableRoots).toEqual([root]);
  expect(a.open.mock.calls[0]![0].systemPrompt).toContain('区分方案获认可、已实施、已验证');
  expect(a.open.mock.calls[0]![0].systemPrompt).toContain('远端操作只限用户已授权的主机');
  expect(commandReceipt(['auto'], out.out, 'chief')).toBe('');
});

it('registers two questions as one wait, resumes once, and never wakes a recipient just to read a note', async () => {
  const a = await setup();
  const authority = new AgentTokenAuthority('collaboration-test');
  const router = new RoleScopedMcpRouter(a.org, authority);
  const calls: string[] = [];
  const errors: unknown[] = [];
  const ask = (id: string, args: Record<string,unknown>) => router.callTool(authority.issue(a.org.store.getPrincipal(id)!),
    ['read','write'].includes(String(args.action))?'agora_board':'agora_collaborate',args);
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    calls.push(id);
    try {
      if (id === 'lead' && calls.length === 1) {
        const request = { action:'review', commandId:'request', members:[{id:'named'},{id:'helper'}], text:'check' };
        expect(ask(id,request)).toMatchObject({replayed:false});
        ask(id,{ action:'message', agent:'helper', text:'Only a note' });
        expect(ask(id,request)).toMatchObject({replayed:true});
      } else if (id === 'lead') {
        expect(c.prompt).toContain('result-main/helper');
        expect(c.prompt).toContain('result-named');
      } else {
        expect(c.prompt).toContain('只给意见和依据');
        expect(() => ask(id,{action:'review',agent:'lead',text:'recursive'})).toThrow(/循环/);
      }
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'result-' + id});
    } catch(err) { errors.push(err);throw err; }
  });
  const out = await a.assign('lead', 'check');
  expect(errors).toEqual([]);
  expect(out.code, out.err).toBe(0);
  expect(calls).toHaveLength(4);
  expect(calls.filter(id => id === 'lead')).toHaveLength(2);
  expect(a.org.store.listWaitGroups()).toHaveLength(1);
  const receipt = commandReceipt(['auto'], out.out, 'lead');
  expect(receipt).toContain('已汇总 2 份协作结果');
  expect(receipt).not.toContain('result-main/helper');
  const detail = out.data.deliveries.find((d: {assignee: string}) => d.assignee === 'main/helper');
  expect(detail.parentTaskId).toBeTruthy();
  expect(commandReceipt(['auto','--json'], out.out)).toContain('result-main/helper');
  const report = await a.cli('status', detail.taskId);
  expect(report.code, report.err).toBe(0);
  expect(commandReceipt(['status',detail.taskId], report.out)).toContain('result-main/helper');
  expect((await a.cli('status','missing')).code).toBe(1);
  expect(a.turns).toHaveBeenCalledTimes(4);
});

it.each([
  ['chief','初始问题','改用绿色'],
  ['chief','@chief 初始问题','@chief 改用绿色'],
  ['lead','@lead 初始问题','@lead 改用绿色'],
  ['named','@named 初始问题','@named 改用绿色'],
])('steers busy %s in the original turn, with durable replay protection (%s)', async (id, start, change) => {
  const a = await setup();
  const corrections: string[] = [];
  const results: unknown[] = [];
  const send = () => a.cli('auto',change,'--command-id','same-correction','--json');
  a.turns.mockImplementationOnce(async ctx=>{
    const denied=await a.cli('auto','--no-repo-write',change,'--json');
    results.push(denied.code, (await send()).data, (await send()).data);
    corrections.push(...ctx.steeredInputs);
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:Date.now(),finalText:'绿色'});
  });
  // An idle member takes no message: Chief hands it the work.
  const begin=()=>id==='chief' ? a.cli('auto',start,'--json') : a.assign(id,start.replace(/^@\S+ /,''),'--json');
  if (id!=='chief') expect((await a.cli('auto',start,'--json')).code).toBe(1);
  const result=await begin();
  expect(result.code,result.err).toBe(0);
  expect(results[0]).not.toBe(0);
  expect(results[1]).toMatchObject({agentId:id,status:'accepted'});
  expect(results[2]).toEqual(results[1]);
  expect(corrections).toEqual(['[human_override] 改用绿色']);
  expect((await send()).data).toEqual(results[1]);
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listWaves()).toHaveLength(id==='chief'?0:1);
  a.propose('新的回合');
  expect((await begin()).code).toBe(0);
  expect(a.turns).toHaveBeenCalledTimes(2);
});

it('refuses the read-only request of a client that is older than the upgrade, instead of running it without the limit', async () => {
  const a = await setup(true);
  await expect(a.rpc('workspace.submit', {workspaceId:'test', text:'look around', readOnly:true})).rejects.toThrow(/只读模式已移除，未执行/);
  expect(a.turns).not.toHaveBeenCalled();
  expect(await a.rpc('workspace.submit', {workspaceId:'test', text:'look around', readOnly:false})).toMatchObject({exitCode:0});
});

it('refuses @ for an idle member, reports counters per engine and keeps an explicit restriction', async () => {
  const a = await setup();
  a.turns.mockImplementation(async c => {
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'review notes',
      usage:{turnUsage:{inputTokens:100,outputTokens:10,cachedInputTokens:72,reasoningOutputTokens:6},sessionCumulativeUsage:{inputTokens:5000},contextUsedTokens:130}});
  });
  expect((await a.cli('auto', '@named give me an overview')).err).toContain('没有执行中的任务');
  const r = await a.assign('named', 'give me an overview');
  expect(r.code, r.err).toBe(0);
  expect(r.data.deliveries).toMatchObject([{assignee:'named', verdict:'delivered'}]);
  await a.cli('auto','--no-repo-write','describe the change');
  const request = a.open.mock.calls.at(-1)![0];
  expect(request.principal.fileScope.writableRoots).toEqual([request.cwd]);
  expect(request.cwd.startsWith(realpathSync(dirname(a.configFile)))).toBe(false);
  expect(request.systemPrompt).toContain('不得修改本地项目');
  expect(request.systemPrompt).not.toContain('BypassSandbox');
  // The chat turn in which Chief handed the overview to `named` counts too.
  expect(a.org.buildWorkspaceSnapshot().usage).toMatchObject({turns:3,
    engines:{'codex-app-server':{inputTokens:200,outputTokens:20,cachedInputTokens:144,freshInputTokens:56,reasoningOutputTokens:12}}});
  const unknown = await a.cli('auto','@unknown run');
  expect(unknown.code).not.toBe(0);
  expect(a.turns.mock.calls).toHaveLength(2);
});

it('starts background requests before the caller yields and returns completed work without another model turn', async () => {
  const a = await setup();
  const order: string[] = [];
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    order.push(id);
    try {
      if (id === 'named') {
        const call = (args:Record<string,unknown>) => a.collaborate(id,args);
        call({action:'message', agent:'chief', text:'progress note'});
        call({action:'write', itemId:'plan', revision:0, content:{choice:'A', keep:'kept'}});
        const bg = call({action:'review', agent:'assistant', text:'check plan'});
        expect(bg.waiting).toBe(false);
        expect(a.org.store.listWaitGroups()).toHaveLength(0);
        await vi.waitFor(() => expect(a.org.store.getTask(bg.taskIds[0]!)?.status).toBe('succeeded'),{timeout:2000});
        const answer = call({action:'wait', taskIds:bg.taskIds}).results?.[0];
        expect(answer?.evidence).toContain('verified');
        expect(answer).toMatchObject({author:'main/assistant',taskId:bg.taskIds[0],evidenceRef:a.org.store.listArtifacts(bg.taskIds[0])[0]!.artifactId});
        expect(() => call({action:'write',itemId:'plan',revision:1,content:{choice:'stale'}})).toThrow();
        expect(call({action:'read',itemId:'plan'})).toMatchObject({revision:2,content:{choice:'B',keep:'kept'}});
        order.push('continued');
      } else {
        expect(c.prompt).toContain('plan');
        expect(c.prompt).not.toContain('kept');
        const item = a.collaborate(id, {action:'read',itemId:'plan'});
        expect(item.content?.choice).toBe('A');
        // It works in the same project while the author still holds the lock.
        expect(a.org.store.listDirectoryLocks().map(l=>l.holderAgentId)).toEqual(['named']);
        expect(a.open.mock.calls.at(-1)![0].principal.fileScope.writableRoots).toEqual([realpathSync(a.repo)]);
        a.collaborate(id,{action:'write',itemId:'plan',revision:item.revision,content:{...item.content,choice:'B'}});
        expect(() => a.collaborate(id,{action:'delegate',agent:'pm',text:'edit',repoWrite:true})).toThrow(/仓库写权限/);
        expect(() => a.collaborate(id,{action:'review',agent:'named',text:'cycle'})).toThrow();
      }
    } catch (err) { failures.push(err); throw err; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'verified'});
  });
  const result = await a.assign('named', 'review plan');
  expect(failures).toEqual([]);
  expect(result.code, result.err).toBe(0);
  expect(order).toEqual(['named','main/assistant','continued']);
  expect(a.org.store.listWaitGroups()).toHaveLength(0);
  expect(a.org.store.getPrincipal('main/assistant')?.active).toBe(false);
  expect(a.org.store.listInboxDeliveries({recipientAgentId:'chief',status:'queued'})).toMatchObject([{body:'progress note'}]);
  await a.restart();
  const tasks = a.org.store.listTasks();
  // Every assignment is required. Picked up in the turn, it is no longer waited for in the background.
  expect(tasks[1]).toMatchObject({helper:{parent:tasks[0]!.taskId,background:false,action:'review'},targetDir:null});
});

it('lets a Worker engage another Worker directly, wait later and request fixes in a narrower directory', async () => {
  const a = await setup();
  mkdirSync(join(a.repo,'ui'));
  const calls: string[] = [], errors: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    calls.push(id);
    try {
      if (calls.length === 1) a.collaborate(id,{action:'delegate',agent:'named',text:'implement',repoWrite:true});
      else if (id === 'named' && calls.length === 2) {
        const bg = a.collaborate(id,{action:'delegate',agent:'helper',scopeDir:'ui',text:'fix'});
        expect(() => a.collaborate(id,{action:'wait',taskIds:[a.org.store.listTasks()[0]!.taskId]})).toThrow();
        a.collaborate(id,{action:'wait',taskIds:bg.taskIds});
      } else if (id === 'main/helper') {
        expect(a.open.mock.calls.at(-1)![0].principal.fileScope.writableRoots).toEqual([realpathSync(join(a.repo,'ui'))]);
        expect(() => a.collaborate(id,{action:'delegate',agent:'lead',text:'circular'})).toThrow(/循环/);
        expect(() => a.collaborate(id,{action:'delegate',agent:'second',scopeDir:'.',text:'outside'})).toThrow();
        expect(() => a.collaborate(id,{action:'delegate',agent:'p/../other',text:'invalid'})).toThrow();
      } else expect(c.prompt).toContain('completed-');
    } catch (e) { errors.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'completed-'+id});
  });
  const result=await a.assign('lead', 'implement and check');
  expect(errors).toEqual([]);
  expect(result.code,result.err).toBe(0);
  expect(calls).toEqual(['lead','named','main/helper','named','lead']);
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
});

it('preserves Git evidence and active task state without resending history during UI refresh', async () => {
  const a = await setup(true);
  const root = dirname(a.configFile);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'test');
  git('init', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), 'state.sqlite*\n/s\n*.sock\n');
  git('add', '.gitignore');
  commit();
  const file = 'with space.txt';
  const report = 'result '.repeat(800);
  a.turns.mockImplementationOnce(async c => {
    writeFileSync(join(root, file), 'v1');
    git('add', file);
    commit();
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: report });
  });
  const result = await a.chief('write file');
  expect(result.code, result.err).toBe(0);
  expect(a.org.store.listArtifacts()[0]).toMatchObject({
    verdict: 'delivered', kind: 'git_commit', versionRef: git('rev-parse', 'HEAD'), evidence: expect.stringContaining(file),
  });
  const client = new AgoraDaemonClient(a.socketPath);
  try {
    const full = await client.getSnapshot('test');
    const { snapshot } = await client.attach({ workspaceId: 'test', view: 'tui', subscribe: false });
    const refresh = await client.getSnapshot('test', 'tui');
    expect(snapshot.recentTurnOutputs).toEqual(full.recentTurnOutputs);
    expect(snapshot.recentTurnOutputs?.[0]?.text).toContain('result');
    expect(refresh.tasks).toEqual(full.tasks);
    expect(refresh.tasks[0]).toMatchObject({ fileCount: 1, deliveryState: 'delivered' });
    expect(refresh).toMatchObject({ recentTurnOutputs: [], messages: [], artifacts: [], waves: [] });
    expect(JSON.stringify(refresh).length).toBeLessThan(JSON.stringify(full).length / 2);
  } finally { client.close(); }
});

it.each(['direct','nested'] as const)('shows the provider failure without delivering it and renews the failed scope (%s)', async mode => {
  const a = await setup(mode==='direct'?true:'nested');
  const message = 'AGY 在生成回复时收到 HTTP 400（INVALID_ARGUMENT），本轮未完成。';
  a.turns.mockImplementationOnce(async ctx => {
    ctx.emit({type:'turn.failed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,code:'AGY_INVALID_ARGUMENT',
      message,retriable:false,timestamp:101});
  });
  const failed = await a.cli('auto','design','--json',...(mode==='direct'?['--no-repo-write']:[]));
  expect(failed.code).toBe(1);
  expect(failed.data.deliveries?.[0]?.turnError ?? failed.data.turnError).toBe(message);
  expect(a.org.store.listArtifacts()).toEqual([]);
  expect(a.org.store.getSessionCheckpoint('test:chief')).toBeNull();
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  expect(a.turns).toHaveBeenCalledTimes(1);
  const events = a.org.store.listEventsAfter(0, 100);
  expect(events.some(e=>e.eventType === 'turn.message_final')).toBe(false);
  expect(conversationPage('chief',events).filter(r=>r.text===message)).toHaveLength(1);
  if (mode==='direct') {
    expect(a.org.buildWorkspaceSnapshot('refresh').tasks).toMatchObject([{status:'failed',turnError:message}]);
    expect(commandReceipt(['auto'], failed.out)).toContain(message);
  }
  if (mode === 'nested') {
    await a.restart();
    expect(a.org.store.getSessionCheckpoint('test:chief')).toBeNull();
    expect(conversationPage('chief',a.org.store.listEventsAfter(0,100)).at(-1)?.text).toBe(message);
  }
  a.propose('next reply');
  expect((await a.cli('auto','new request','--json',...(mode==='direct'?['--no-repo-write']:[]))).code).toBe(0);
  expect(a.open).toHaveBeenCalledTimes(2);
  expect(a.open.mock.calls[1]![0].resumeNativeSessionId).toBeUndefined();
  a.propose('keep working');
  expect((await a.cli('auto','another request','--json',...(mode==='direct'?['--no-repo-write']:[]))).code).toBe(0);
  // Named tasks have their own scope. Conversations reuse the direct Chief session.
  expect(a.open).toHaveBeenCalledTimes(mode === 'direct' ? 3 : 2);
});

it('lets a fresh workspace invite a panel atomically from one Chief consult', async () => {
  const a=await setup('nested');
  const args={action:'review',commandId:'dual',text:'review plan',
    members:[{id:'gpt',adapter:'codex-app-server'},{id:'gemini',adapter:'agy-acp'}]};
  a.turns.mockImplementationOnce(async ctx=>{
    expect(() => a.handoff('chief',{...args,members:[args.members[0],{id:'bad',adapter:'missing'}]})).toThrow();
    expect(a.org.store.getPrincipal('main/gpt')).toBeNull();
    const first = a.handoff('chief',args);
    expect(first).toMatchObject({replayed:false,members:[
      {agentId:'main/gpt',engineKind:'codex-app-server'},
      {agentId:'main/gemini',engineKind:'agy-acp'},
    ]});
    expect(a.handoff('chief',args)).toMatchObject({replayed:true});
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:100,finalText:'review requested'});
  });
  a.propose('review one');
  a.propose('review two');
  a.propose('joint answer');
  const result=await a.cli('auto','please review','--json');
  expect(result.data, result.err).toMatchObject({status:'succeeded'});
  expect(a.org.store.listWaves()).toHaveLength(1);
  expect(a.org.store.listTasks()).toMatchObject([{assignee:'main/gpt',targetDir:null},{assignee:'main/gemini',targetDir:null},
    {assignee:'chief',targetDir:null,status:'succeeded'}]);
  expect(a.turns).toHaveBeenCalledTimes(4);
  const summary=a.turns.mock.calls.at(-1)![0].prompt;
  expect(summary).toContain('review one');
  expect(summary).toContain('review two');
});

it('carries only the selected draft into two rounds of review, then returns the conclusion to Chief', async () => {
  const a=await setup('nested');
  const {store}=a.org;
  const auth=new AgentTokenAuthority('review-flow-test');
  const router=new RoleScopedMcpRouter(a.org,auth);
  const board=(args:Record<string,unknown>)=>router.callTool(auth.issue(store.getPrincipal('chief')!), 'agora_board',args);
  const reviewers=['main/codex','main/gemini'];
  const longReport='main/codex round 1 ' + 'x'.repeat(19000) + ' critical last finding';
  const seen: string[] = [];
  const errors: unknown[] = [];
  a.turns.mockImplementation(async ctx=>{
    const id=ctx.hostSessionId.split(':')[1]!;
    const round=seen.filter(x=>x===id).length+1;
    seen.push(id);
    try {
      if (id==='chief' && round===1) {
        board({action:'write',itemId:'private',revision:0,text:'unrelated material'});
        const request={action:'review',text:'Review pinned draft',
          members:[{id:'codex',adapter:'codex-app-server'},{id:'gemini',adapter:'agy-acp'}]};
        expect(()=>a.handoff('chief',{...request,members:[request.members[0],request.members[0]]})).toThrow();
        expect(()=>a.handoff('chief',{...request,members:{codex:{adapter:'agy-acp'}}})).toThrow();
        a.handoff('chief',request);
      } else if (id==='chief' && round===2) {
        for(const agent of reviewers)expect(ctx.prompt).toContain(agent+' round 1');
        const report=store.listArtifacts().find(r=>r.evidence?.startsWith('main/codex round 1'))!;
        expect(report.evidence!.length).toBeLessThanOrEqual(8000);
        expect(ctx.prompt).toContain(report.artifactId);
        expect(ctx.prompt).not.toContain('critical last finding');
        const token=auth.issue(store.getPrincipal(id)!);
        expect(router.callTool(token,'agora_context',{evidenceRef:report.artifactId})).toMatchObject({evidence:longReport});
        expect(()=>router.callTool(token,'agora_context',{evidenceRef:'not-in-this-task'})).toThrow();
        a.collaborate(id,{action:'review',members:reviewers.map(id=>({id})),text:'cross-check updated after review',required:true});
      } else if (id==='chief') {
        for(const agent of reviewers)expect(ctx.prompt).toContain(agent+' round 2');
        expect(ctx.prompt).not.toContain('main/codex round 1');
      } else if (round===1) {
        expect(ctx.prompt).toContain('pinned draft');
        expect(ctx.prompt).not.toContain('unrelated material');
      } else {
        expect(ctx.prompt).toContain('updated after review');
        expect(ctx.prompt).not.toContain('unrelated material');
      }
    } catch(e) { errors.push(e); throw e; }
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,
      timestamp:100+seen.length,finalText:id==='main/codex' && round===1 ? longReport : id+' round '+round});
  });
  const result=await a.cli('auto','review and revisit disagreements','--json');
  expect(errors).toEqual([]);
  expect(result.data).toMatchObject({status:'succeeded',totalTurnsUsed:7});
  expect(store.listTasks().every(t=>!t.targetDir)).toBe(true);
  expect(store.listDirectoryLocks()).toHaveLength(0);
  expect(store.listPrincipals().filter(p=>p.active && p.tenure==='ephemeral')).toHaveLength(0);
  expect(store.listArtifacts().at(-1)?.evidence).toBe('chief round 3');
  const receipt=commandReceipt(['auto'],result.out,'chief');
  expect(receipt).toContain('已汇总 4 份协作结果');
  expect(receipt).not.toContain('main/codex round 1');
  const report=await a.cli('status',store.listTasks()[0]!.taskId);
  expect(report.data.report.evidence).toBe(longReport);
});

it.each(['reported','empty','unconfirmed','error','reassigned'] as const)('collects a missing Worker report once before handing the review back to Chief (%s)', async mode=>{
  const a=await setup('nested',false);
  const {store}=a.org;
  const calls:string[]=[], summaries:string[]=[], errors:unknown[]=[];
  let missing='', reviews=0;
  a.turns.mockImplementation(async ctx=>{
    const id=ctx.hostSessionId.split(':')[1]!;
    const common={hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:100};
    calls.push(id);
    const marker=ctx.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/)?.[0];
    let text='report by '+id;
    try {
      if(id==='chief' && !marker){
        missing=a.collaborate(id,{action:'review',text:'inspect boundaries',
          members:[{id:'peer'},{id:'silent'}]}).taskIds[1]!;
      } else if(id==='chief'){
        summaries.push(ctx.prompt);
        if(mode==='reassigned' && summaries.length===1)
          a.collaborate(id,{action:'review',agent:'backup',text:'inspect boundaries',taskIds:[missing]});
      } else if(id==='main/silent'){
        if(++reviews===1){
          ctx.emit({...common,type:'message.final',text:'progress only'});
          ctx.emit({...common,type:'tool.completed',source:'native',toolCallId:'compare',toolName:'diff',status:'error'});
          text='';
        } else {
          expect(reviews).toBe(2);
          expect(ctx.prompt).toContain('只用已有材料');
          expect(ctx.prompt).toContain('未核实');
          if(mode==='error'){
            ctx.emit({...common,type:'turn.failed',code:'PROVIDER_FAILED',message:'private details',retriable:true});
            return;
          }
          text=mode==='reported'?'limited findings':mode==='unconfirmed'?'not confirmed':'';
        }
      }
    }catch(e){errors.push(e);throw e;}
    const verdict=id==='main/silent'?'unverified':'passed';
    ctx.emit({...common,type:'turn.completed',finalText:text && marker && text!=='not confirmed'
      ?text+'\n'+marker.replace(']]','|'+verdict+']]'):text});
  });
  const result=await a.cli('auto','panel','--json');
  expect(errors).toEqual([]);
  expect(reviews).toBe(2);
  expect(calls.filter(id=>id==='main/peer')).toHaveLength(1);
  expect(summaries).toHaveLength(mode==='reassigned'?2:1);
  expect(summaries[0]).toContain('report by main/peer');
  expect(summaries[0]).not.toContain('progress only');
  expect(store.listWaitGroups({status:'collecting'})).toHaveLength(0);
  expect(store.listAttempts(missing)).toHaveLength(2);
  expect(store.listArtifacts(missing)).toHaveLength(mode==='reported'?1:0);
  expect(store.listDependencies({targetTaskId:missing})[0]?.stage).toBe(mode==='reported'?'adopted':'rejected');
  if(mode==='reported'){
    expect(summaries[0]).toContain('limited findings');
    expect(summaries[0]).toContain('unverified');
  } else {
    expect(summaries[0]).toContain(mode==='error'?'补交报告时引擎中断':'补交一次后仍未收到有效交付');
    expect(summaries[0]).not.toContain('private details');
    expect(summaries[0]).toContain(missing);
    expect(store.getTask(missing)?.status).toBe('failed');
    if(mode==='reassigned') expect(summaries[1]).toContain('report by main/backup');
    // A review that Chief asks for in conversation is advice: the goal goes on without the missing one.
    expect(result.data).toMatchObject({status:'succeeded'});
  }
});

it('keeps commits and configuration changes out of the reviews that a conversation asks for', async () => {
  const a=await setup(true);
  const auth=new AgentTokenAuthority('review-boundary-fixture');
  const router=new RoleScopedMcpRouter(a.org,auth);
  const errors: unknown[]=[];
  a.turns.mockImplementation(async ctx=>{
    const id=ctx.hostSessionId.split(':')[1]!;
    const token=auth.issue(a.org.store.getPrincipal(id)!);
    try {
      expect(a.org.store.listDirectoryLocks()).toEqual([]);
      const tools=router.listToolsForToken(token).map(t=>t.name), chat=ctx.prompt.startsWith('[CHAT]');
      expect(tools).not.toContain('agora_commit');
      expect(tools.includes('agora_configure')).toBe(chat);
      const commit=async()=>router.callTool(token,'agora_commit',{files:['existing.txt'],message:'no',includeExisting:true});
      await expect(commit()).rejects.toMatchObject({code:'POLICY_FORBIDDEN'});
      if (!chat) expect(()=>router.callTool(token,'agora_configure',{action:'create',agent:'main/new'})).toThrow();
      if (id==='chief' && !ctx.prompt.includes('acceptedResults=')) {
        a.collaborate(id,{action:'review',members:[{id:'reader',adapter:'codex-app-server'}],text:'inspect',required:true});
      }
    } catch(e){errors.push(e);throw e;}
    ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result=await a.cli('auto','ask for feedback');
  expect(errors).toEqual([]);
  expect(result.code,result.err).toBe(0);
  expect(a.turns).toHaveBeenCalledTimes(3);
  expect(a.org.store.listTasks().every(t=>!t.targetDir)).toBe(true);
});

it('keeps what a member delegates within its own directory',async()=>{
  const lead='lead',other='named';
  const a = await setup();
  const dir = join(realpathSync(a.repo),'ui');
  mkdirSync(dir);
  const plan = () => a.handoff('chief',{action:'delegate',scopeDir:'ui',text:'only ui',
    members:[{id:lead,model:'lead',adapter:'codex-app-server'}]});
  const calls: string[] = [];
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    calls.push(id);
    try {
      expect(a.open.mock.calls.at(-1)![0].principal.fileScope.writableRoots).toEqual([dir]);
      if (calls.length===1) {
        const task={action:'delegate',agent:other,text:'nested'};
        expect(()=>a.collaborate(id,{...task,scopeDir:'.'})).toThrow();
        a.collaborate(id, task);
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const r = await a.plan('limited task', plan);
  expect(failures).toEqual([]);
  expect(r.code,r.err + r.out).toBe(0);
  expect(calls).toEqual([lead,other,lead]);
  expect(r.data.deliveries[1]).toMatchObject({requestedBy:lead,assignee:other});
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
});

it('separates reviewer replies and delivery across task revisions', async () => {
  const a = await setup();
  const {store}=a.org;
  const {waveId}=store.createWave({goal:'delivery'});
  const common={waveId,projectId: 'main',title:'verify',acceptanceCriteria:'show evidence'};
  const parent=store.createTask({...common,assignee:'lead'});
  const child=store.createTask({...common,assignee:'named',
    helper:{parent:parent.taskId,parentRevision:1,action:'review'}});
  function deliver(task:typeof parent) {
    const {attemptId}=store.createAttempt({taskId:task.taskId,taskRevision:task.revision,executorAgentId:task.assignee,turnId:'t'});
    store.updateAttemptStatus(attemptId,'succeeded');
    const art=store.createArtifact({taskId:task.taskId,attemptId,kind:'report',versionRef:'v',evidence:'tests passed'});
    store.markArtifactDelivered(art.artifactId);
    store.updateTask(task.taskId,{status:'succeeded'});
  }
  const report=async()=>await a.cli('status',parent.taskId);
  deliver(parent);
  const unverified=await report();
  expect(commandReceipt(['status'],unverified.out)).toContain('已交付 · 未验证 · 未独立审核');
  deliver(child);
  const r=await report();
  expect(commandReceipt(['status'],r.out)).toContain('未验证 · 收到 named 的评审意见');
  const updated=store.updateTask(parent.taskId,{status:'ready',bumpRevision:true});
  expect((await report()).code).not.toBe(0);
  deliver(updated);
  const last=await report();
  // The reply was about the earlier revision.
  expect(commandReceipt(['status'],last.out)).toContain('已交付 · 未验证 · 未独立审核');
});

it.each([false,true])('wakes only for an unseen fast required result (inline pickup %s)', async pickedUp=>{
  const a = await setup();
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    try {
      if(id==='lead' && !c.prompt.includes('acceptedResults=')) {
        const bg=a.collaborate(id,{action:'review',agent:'named',text:'check',required:true,wait:false});
        await vi.waitFor(()=>expect(a.org.store.getTask(bg.taskIds[0]!)?.status).toBe('succeeded'));
        if(pickedUp) expect(a.collaborate(id,{action:'wait',taskIds:bg.taskIds}).results?.[0]?.evidence).toBe('reviewed');
      }
    }catch(e){errors.push(e);throw e;}
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'reviewed'});
  });
  const r=await a.assign('lead', 'inspect');
  expect(errors).toEqual([]);
  expect(r.code,r.err).toBe(0);
  expect(a.turns).toHaveBeenCalledTimes(pickedUp ? 2 : 3);
  expect(a.org.store.listResumeIntents()).toHaveLength(pickedUp ? 0 : 1);
});

it('honors a continuation and a blocking question, then resumes once after an answer across restart',async()=>{
  const a=await setup(true);
  const steps=['continue','blocked'] as const;
  for(const action of steps) a.turns.mockImplementationOnce(async c=>{
    a.collaborate('chief',{action,text:action==='continue' ? 'finish batch two' : 'which target?'});
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'interim only'});
  });
  const r=await a.chief('do the task');
  expect(r.data).toMatchObject({status:'awaiting_human',reason:'user_input',exitCode:2});
  expect(a.turns.mock.calls[1]![0].prompt).toContain('finish batch two');
  const t=a.org.store.listTasks()[0]!;
  expect(t.status).toBe('awaiting_human');
  expect(a.org.store.listArtifacts()).toEqual([]);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  const q=a.org.store.listUserInputs({status:'pending'})[0]!;
  expect(q.questions).toMatchObject([{question:'which target?'}]);
  await a.restart();
  const result=await a.cli('answer',q.inputId,'staging');
  expect(result.data).toMatchObject({status:'succeeded',deliveries:[{verdict:'delivered',taskId:t.taskId}]});
  expect(a.turns.mock.calls.at(-1)![0].prompt).toContain('staging');
  expect(a.turns).toHaveBeenCalledTimes(3);
  expect(a.org.store.listArtifacts()).toHaveLength(1);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  expect((await a.cli('answer',q.inputId,'again')).code).not.toBe(0);
  expect(a.turns).toHaveBeenCalledTimes(3);
});

it('resumes a closed root only on request when a required reply arrived later and has not been collected', async()=>{
  const a=await setup();
  await a.assign('lead', 'continue my work');
  const {store}=a.org;
  const parent=store.listTasks()[0]!;
  const resume=()=>a.cli('resume',parent.taskId,'--json');
  expect((await resume()).data.status).toBe('succeeded');
  expect(store.getTask(parent.taskId)?.status).toBe('succeeded');
  expect(store.listAttempts(parent.taskId)).toHaveLength(1);
  a.clock.advance(1000);
  const child=store.createTask({waveId:parent.waveId,projectId: 'main',assignee:'named',title:'reply',acceptanceCriteria:'ok',
    required:true,helper:{parent:parent.taskId,parentRevision:parent.revision,background:true,action:'delegate'}});
  const {attemptId}=store.createAttempt({taskId:child.taskId,taskRevision:1,turnId:'late',executorAgentId:child.assignee});
  store.updateAttemptStatus(attemptId,'succeeded');
  const art=store.createArtifact({taskId:child.taskId,attemptId,kind:'report',versionRef:'reply',evidence:'late review'});
  store.markArtifactDelivered(art.artifactId);
  store.updateTask(child.taskId,{status:'succeeded'});
  expect((await resume()).data.status).toBe('succeeded');
  expect(a.turns.mock.calls.at(-1)![0].prompt).toContain('late review');
  expect(store.listAttempts(child.taskId)).toHaveLength(1);
  expect(store.listAttempts(parent.taskId)).toHaveLength(2);
  expect((await resume()).data.status).toBe('succeeded');
  expect(store.listAttempts(parent.taskId)).toHaveLength(2);
});

it('shows queued work separately from continued work and verification',()=>{
  expect(taskLabel({status:'ready'})).toBe('已派单');
  expect(taskLabel({status:'running'})).toBe('启动中');
  expect(taskLabel({status:'running',activity:{phase:'执行中',since:1,at:1}})).toBe('执行中');
  expect(taskLabel({status:'ready',progress:{turns:1,elapsedMs:50,engines:{}}})).toBe('待继续');
  expect(taskLabel({status:'succeeded',deliveryState:'delivered'})).toBe('已交付');
});

it('does not fall back to a progress message when a tool ran after it',async()=>{
  const a=await setup(true);
  a.turns.mockImplementationOnce(async c=>{
    const common={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    c.emit({...common,type:'message.final',text:'before operation'});
    c.emit({...common,type:'tool.completed',source:'native',toolCallId:'call',toolName:'check',status:'ok'});
    c.emit({...common,type:'turn.completed',finalText:''});
  });
  a.propose('');
  const r=await a.chief('use a tool');
  expect(r.data).toMatchObject({reason:'required_failed',exitCode:1});
  expect(a.turns).toHaveBeenCalledTimes(2);
  expect(a.turns.mock.calls[1]![0].prompt).not.toContain('before operation');
  expect(a.turns.mock.calls[1]![0].prompt).toContain('"lastTool":');
  expect(a.org.store.listArtifacts()).toEqual([]);
});

it('does not queue a continuation or a question after cancellation',async()=>{
  const a=await setup(true);
  a.turns.mockImplementationOnce(async c=>{
    a.collaborate('chief',{action:'continue',text:'next'});
    c.emit({type:'turn.cancelled',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),reason:'stopped',cancelRequested:true});
  });
  await a.chief('stop');
  const t=a.org.store.listTasks()[0]!;
  expect(t.status).toBe('cancelled');
  expect(a.org.store.getSetting('nextStep:'+t.taskId)).toBeUndefined();
  expect(a.org.store.listUserInputs()).toEqual([]);
  expect(a.org.store.listResumeIntents()).toEqual([]);
  expect(a.turns).toHaveBeenCalledTimes(1);
});

it('requires a scoped completion line and offers just one correction before stopping',async()=>{
  const a=await setup(true,false);
  a.propose('等待同伴，稍后继续。');
  a.propose('已全部完成。\n[[agora:done:task-unrelated]]');
  const r=await a.chief('unfinished project');
  expect(r.data).toMatchObject({reason:'required_failed',exitCode:1});
  expect(a.turns).toHaveBeenCalledTimes(2);
  expect(a.turns.mock.calls[1]![0].prompt).toContain('不重复已做操作');
  expect(a.org.store.listTasks()).toMatchObject([{status:'failed'}]);
  expect(a.org.store.listArtifacts()).toHaveLength(0);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
});

it('accepts the inline confirmation on the one correction and delivers just the report',async()=>{
  const a=await setup(false,false);
  const body='已完成本地状态复核，未重复执行写操作。]]';
  a.propose('完成复核。');
  a.turns.mockImplementationOnce(async c=>{
    const marker=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)!.at(-1)!;
    const common={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    const text=body+' '+marker.slice(0,-2)+'|passed]]';
    c.emit({...common,type:'message.final',text});
    c.emit({...common,type:'turn.completed',finalText:text});
  });
  const result=await a.assign('lead','check the changes');
  expect(a.turns).toHaveBeenCalledTimes(2);
  expect(a.turns.mock.calls[1]![0].prompt).toContain('完成复核。');
  const repair=a.open.mock.calls.at(-1)![0];
  expect(repair).toMatchObject({knowledgeReview:true, mcpServers:[],autoApproveDelivery:false,
    principal:{allowedScopes:[],fileScope:{writableRoots:[],sharedReadOnlyDeps:[]}}});
  expect(repair.resumeNativeSessionId).toBeUndefined();
  expect(repair.cwd).not.toBe(a.repo);
  expect(a.org.store.listExecutionIntents().at(-1)?.targetDir).toBeNull();
  expect(result.data).toMatchObject({status:'succeeded',deliveries:[{evidence:body,assessment:['unverified']}]});
  expect(a.org.store.listArtifacts()).toHaveLength(1);
  expect(JSON.stringify(a.org.store.listEventsAfter(0))).not.toContain('[[agora:done:');
});

it.each(['resume','cancel'])('keeps the manual %s path for a legacy awaiting_review child',async action=>{
  const a=await setup(false,false);
  a.turns.mockImplementationOnce(async ()=>{
    const {taskIds}=a.collaborate('lead',{action:'review',agent:'named',required:true,text:'verify the fix'});
    a.org.store.updateTask(taskIds[0]!,{status:'awaiting_review'});
  });
  const result=await a.assign('lead','finish after the review');
  const {waveId,missingDeliveries}=result.data;
  expect(result.data).toMatchObject({status:'awaiting_human',reason:'missing_delivery',exitCode:2});
  const [child]=missingDeliveries;
  expect(a.org.store.listTasks()).toMatchObject([{status:'waiting_dependency'},{taskId:child,status:'awaiting_review'}]);
  expect(goalOverview(a.org.buildWorkspaceSnapshot().tasks)).toMatchObject({open:true,missingDeliveries:[child]});
  if (action==='cancel') {
    const cancelled=await a.cli('cancel',waveId);
    expect(cancelled.data.summary).toMatchObject({waveId,status:'cancelled'});
    expect(commandReceipt(['cancel',waveId],cancelled.out)).toBe('已取消 · '+waveId);
    expect(goalOverview(a.org.buildWorkspaceSnapshot().tasks)).toMatchObject({open:false,missingDeliveries:[],label:'已取消'});
    expect(a.turns).toHaveBeenCalledTimes(1);
    return;
  }
  const receipt=commandReceipt(['auto'],result.out);
  for (const text of ['恢复目标 '+waveId,'查看目标状态','继续当前目标']) {
    const control=await a.cli('auto',text,'--json');
    expect(control.data).toMatchObject({changed:false,goals:[{waveId,missingDeliveries:[child]}]});
    for (const reply of [receipt,control.data.answer]) {
      expect(reply).toContain('/resume '+child);
      expect(reply).toContain('/cancel '+waveId);
      expect(reply).not.toContain('/resume '+waveId);
    }
  }
  expect(a.turns).toHaveBeenCalledTimes(1);
  a.turns.mockImplementation(async c=>{
    const marker=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)!.at(-1)!;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),
      finalText:'checked by '+c.hostSessionId+'\n'+marker});
  });
  const resumed=await a.cli('resume',child);
  expect(resumed.data,resumed.err).toMatchObject({status:'succeeded',exitCode:0});
  expect(a.turns.mock.calls.map(([c])=>c.hostSessionId)).toEqual(['test:lead','test:named','test:lead']);
  expect(a.turns.mock.calls.at(-1)![0].prompt).toContain('checked by test:named');
  expect(goalOverview(a.org.buildWorkspaceSnapshot().tasks)?.open).toBe(false);
});

it.each(['legacy','automatic'])('retries a missing-delivery task while a sibling is running (%s)',async mode=>{
  const a=await setup(false,false);
  a.hire('slow','specialist');
  let releaseSlow!:()=>void;
  const slowGate=new Promise<void>(resolve=>{releaseSlow=resolve;});
  let slowRunning=false;
  let namedAttempts=0;
  let retriedWhileSlowActive=false;
  let missingChild='';
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    const marker=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1);
    const done=(text:string)=>c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:text});
    if (id==='lead' && !c.prompt.includes('acceptedResults=')) {
      const r1=a.collaborate('lead',{action:'review',agent:'named',required:true,text:'fast missing delivery'});
      missingChild=r1.taskIds[0]!;
      if (mode==='legacy') a.org.store.updateTask(missingChild,{status:'awaiting_review'});
      a.collaborate('lead',{action:'review',agent:'slow',required:true,text:'slow sibling'});
      return done('delegated');
    }
    if (id==='named') {
      namedAttempts++;
      if (mode==='automatic' && namedAttempts===1) return done('missing confirmation line');
      retriedWhileSlowActive=slowRunning;
      return done('confirmed retry\n'+marker);
    }
    if (id==='slow') {
      slowRunning=true;
      await slowGate;
      slowRunning=false;
      return done('slow done\n'+marker);
    }
    return done('all done\n'+(marker??''));
  });
  const pending=a.assign('lead','concurrent retry missing delivery');
  try {
    await vi.waitFor(()=>expect(slowRunning).toBe(true));
    if (mode==='legacy') {
      expect(a.org.store.getTask(missingChild)?.status).toBe('awaiting_review');
      const retryReceipt=await a.rpc('task.unpause',{workspaceId:'test',taskId:missingChild,commandId:'retry-while-sibling-runs'});
      expect(retryReceipt).toMatchObject({taskId:missingChild,status:'ready',revision:2});
    }
    await vi.waitFor(()=>expect(a.org.store.getTask(missingChild)?.status).toBe('succeeded'));
    expect(retriedWhileSlowActive).toBe(true);
    expect(namedAttempts).toBe(mode==='legacy'?1:2);
  } finally { releaseSlow(); }
  const result=await pending;
  expect(result.data,result.err).toMatchObject({status:'succeeded',exitCode:0});
});

it('accepts a confirmation only with a body and removes the protocol line from streaming and history',async()=>{
  const a=await setup(true,false);
  const chunks:string[]=[];
  const stop=a.org.subscribe({onTransientDelta:d=>chunks.push(d.delta)});
  try{
    a.turns.mockImplementationOnce(async c=>{
      const line=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/)![0];
      const common={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
      const text='checked\n'+line;
      for (const delta of ['check','ed\n[','[agora:','done:',line.slice('[[agora:done:'.length)]) {
        c.emit({...common,type:'message.delta',delta});
      }
      c.emit({...common,type:'message.final',text});
      c.emit({...common,type:'turn.completed',finalText:text});
    });
    const r=await a.chief('one reply');
    expect(r.data.deliveries[0].evidence).toBe('checked');
    expect(chunks.join('').trim()).toBe('checked');
    expect(JSON.stringify(a.org.store.listEventsPage(0,a.org.store.getLatestWorkspaceSeq(),200))).not.toContain('[[agora:done:');
    a.turns.mockImplementationOnce(async c=>{
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),
        finalText:c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/)![0]});
    });
    a.propose('');
    const empty=await a.chief('empty');
    expect(empty.data.reason).toBe('required_failed');
    expect(a.org.store.listArtifacts()).toHaveLength(1);
    // Nor does the history show an empty message.
    expect(conversationPage('chief',a.org.store.listEventsAfter(0)).filter(e=>e.turnId).map(e=>e.text)).toEqual(['checked']);
  }finally{stop();}
});

it('rejects provisioning without an assignment and rolls back invalid batches before a single-turn dispatch', async()=>{
  const a=await setup(true);
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    if(a.turns.mock.calls.length===1) try{
      const call=(args:Record<string,unknown>)=>a.collaborate('chief',args);
      expect(()=>call({action:'spawn',agent:'ghost'})).toThrow();
      expect(()=>call({action:'message',agent:'ghost',text:'hi'})).toThrow();
      expect(()=>call({action:'delegate',agent:'ghost'})).toThrow();
      expect(()=>call({action:'delegate',members:[{id:'ghost'},{id:'ghost2'}],scopeDir:'missing',text:'test'})).toThrow();
      expect(a.org.store.listPrincipals().map(p=>p.agentId)).toEqual(['chief']);
      const args={action:'delegate',agent:'partner',required:true,text:'review files',commandId:'assign-once'};
      const receipt=call(args);
      expect(receipt.taskIds).toHaveLength(1);
      expect(call(args).taskIds).toEqual(receipt.taskIds);
      expect(a.org.store.getTask(receipt.taskIds[0]!)?.assignee).toBe('main/partner');
    }catch(e){errors.push(e);throw e;}
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const r=await a.chief('delegate');
  expect(errors).toEqual([]);
  expect(r.data.status).toBe('succeeded');
  expect(a.org.store.listTasks()).toHaveLength(2);
  expect(a.turns).toHaveBeenCalledTimes(3);
});

it('shares by alias, wakes the exclusive waiter on early release and leaves unrelated work running',async()=>{
  const a=await setup(), {store}=a.org;
  const assign=(agent:string, resource:string, access?:string)=>a.collaborate('chief',
    {action:'delegate',agent,text:'work',resource,access,repoWrite:false});
  const plan=()=>{
    expect(()=>assign('bad','two words')).toThrow();
    expect(()=>assign('bad','editor','other')).toThrow();
    assign('alpha','preview','shared');
    assign('beta','preview','shared');
    assign('gamma','preview');
    assign('delta','build');
  };
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  a.turns.mockImplementation(async c=>{
    c.emit({type:'message.final',hostSessionId:c.hostSessionId,turnId:c.turnId,text:'sample update',timestamp:Date.now()});
    await gate;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,finalText:'done',timestamp:Date.now()});
  });
  const run=a.plan('use a shared environment',plan);
  const release=(agent:string)=>a.collaborate('main/'+agent,{action:'release',resource:'preview'});
  try {
    await vi.waitFor(()=>expect(a.turns).toHaveBeenCalledTimes(3));
    const snap=a.org.buildWorkspaceSnapshot('refresh');
    expect(snap.tasks.filter(t=>t.resource?.held)).toHaveLength(3);
    expect(snap.tasks[0]?.goalTitle).toBe('use a shared environment');
    const auth = new AgentTokenAuthority('resource-visibility');
    const router = new RoleScopedMcpRouter(a.org,auth);
    const actor = auth.issue(store.getPrincipal('main/alpha')!);
    expect(router.callTool(actor,'agora_context',{view:'resources'})).toMatchObject({
      holders:expect.arrayContaining([expect.objectContaining({assignee:'main/delta',name:'build'})]),
    });
    expect(snap.tasks.find(t=>t.assignee==='main/gamma')).toMatchObject({queueReason:expect.stringContaining('等待资源 preview'),
      status:'ready',resource:{held:false,access:'exclusive'}});
    expect(store.listDirectoryLocks()).toHaveLength(0);
    expect(snap.tasks.find(t=>t.assignee==='main/alpha')?.summary).toBe('sample update');
    expect(release('delta')).toMatchObject({released:false});
    expect(release('alpha')).toMatchObject({released:true});
    expect(a.collaborate('main/alpha',{action:'claim',resource:'preview'})).toMatchObject({acquired:false,owner:'main/beta'});
    expect(release('beta')).toMatchObject({released:true});
    await vi.waitFor(()=>expect(a.turns).toHaveBeenCalledTimes(4));
    expect(store.heldResources().find(r=>r.name==='preview')?.assignee).toBe('main/gamma');
    expect(a.collaborate('main/alpha',{action:'claim',resource:'workspace-docs'})).toMatchObject({acquired:true});
  } finally { finish(); }
  expect((await run).code).toBe(0);
  expect(store.heldResources()).toEqual([]);
  expect(a.org.buildWorkspaceSnapshot().tasks.every(t=>!t.resource)).toBe(true);
});

it('acquires a named resource only for the next step when an owner yields',async()=>{
  const a=await setup(true);
  const prompts:string[]=[];
  a.turns.mockImplementation(async c=>{
    prompts.push(c.prompt);
    if (prompts.length===1) a.collaborate('chief',{action:'continue',text:'finish',resource:'review-room'});
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,finalText:'done',timestamp:Date.now()});
  });
  expect((await a.chief('work')).code).toBe(0);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('review-room');
  expect(a.org.store.heldResources()).toEqual([]);
});

it('runs three separately dispatched hardware tasks together with distinct scratch directories and no repository lease', async()=>{
  const a=await setup(true);
  const source=realpathSync(dirname(a.repo));
  let release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  const running=new Set<string>();
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    try {
      if(id==='chief' && !c.prompt.includes('acceptedResults=')) {
        for (const agent of ['a','b','c']) a.collaborate(id,{action:'delegate',agent,text:'probe',wait:false,repoWrite:false});
      } else if(id!=='chief'){
        const opts=a.open.mock.calls.find(([o])=>o.principal.agentId===id)![0];
        expect(opts.principal.fileScope.writableRoots).toEqual([opts.cwd]);
        expect(opts.principal.fileScope.sharedReadOnlyDeps).toContain(source);
        expect(opts.cwd.startsWith(source+'/')).toBe(false);
        expect(opts.systemPrompt).toContain('不得修改本地项目');
        writeFileSync(join(opts.cwd,'check.txt'),id);
        running.add(opts.cwd);
        await gate;
        expect(readFileSync(join(opts.cwd,'check.txt'),'utf8')).toBe(id);
      }
    }catch(e){errors.push(e);throw e;}
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result=a.chief('parallel');
  try{
    // Background tasks may all enter before Chief settles its own fourth slot.
    // Keep all three peers blocked until Chief yields its lease and capacity.
    await vi.waitFor(()=>{
      const snap=a.org.buildWorkspaceSnapshot('refresh');
      expect(running.size).toBe(3);
      expect(snap.tasks.find(t=>t.assignee==='chief')?.status).toBe('waiting_dependency');
      expect(snap.scheduler.execution.active).toBe(3);
      expect(snap.tasks.filter(t=>t.status==='running' && t.repoWrite===false)).toHaveLength(3);
      expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
    },{timeout:3500});
  }finally{release();}
  expect((await result).code).toBe(0);
  expect(errors).toEqual([]);
  expect(a.turns).toHaveBeenCalledTimes(5);
  for (const dir of running) expect(existsSync(dir)).toBe(false);
});

it('runs two writers inside the same directory with separate leases',async()=>{
  const a=await setup();
  const scopeDir='knowledge',dir=join(realpathSync(a.repo),scopeDir);
  mkdirSync(dir,{recursive:true});
  const {store}=a.org;
  const writers=['named','main/editor'];
  let release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  a.turns.mockImplementation(async c=>{
    const agent=c.hostSessionId.split(':')[1]!;
    const {cwd}=a.open.mock.calls.find(([opts])=>opts.principal.agentId===agent)![0];
    writeFileSync(join(cwd,agent.split('/').at(-1)+'.md'),agent);
    await gate;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result=a.plan('write two different documents',()=>{
    for (const agent of writers) a.handoff('chief',{action:'delegate',agent,scopeDir,text:'write '+agent});
  });
  try{
    await vi.waitFor(()=>expect(a.turns).toHaveBeenCalledTimes(2),{timeout:2200});
    const locks=store.listDirectoryLocks();
    expect(locks.map(l=>l.targetDir)).toEqual([dir,dir]);
    expect(new Set(locks.map(l=>l.writeGeneration)).size).toBe(2);
    for (const [opts] of a.open.mock.calls.filter(([o])=>o.principal.agentId!=='chief')) {
      expect(opts.cwd).toBe(dir);
      expect(opts.principal.fileScope.writableRoots).toEqual([dir]);
    }
    expect(a.org.buildWorkspaceSnapshot('refresh').tasks.every(t=>t.status==='running' && !t.queueReason)).toBe(true);
  } finally {
    release();
    await result;
  }
  expect((await result).code).toBe(0);
  for (const agent of writers)expect(readFileSync(join(dir,agent.split('/').at(-1)+'.md'),'utf8')).toBe(agent);
  expect(store.listArtifacts()).toHaveLength(2);
  for (const report of store.listArtifacts()) expect(report.evidence).toContain('多人共用目录');
  expect(store.listDirectoryLocks()).toHaveLength(0);
});

it('serializes parent and child scopes while allowing a scratch peer',async()=>{
  const a=await setup();
  let release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  const {store}=a.org;
  mkdirSync(join(a.repo,'knowledge'));
  a.turns.mockImplementation(async c=>{
    await gate;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result=a.plan('mixed',()=>{
    a.handoff('chief',{action:'delegate',scopeDir:'.',text:'run',agent:'writer'});
    a.handoff('chief',{action:'delegate',scopeDir:'knowledge',text:'edit',agent:'named'});
    a.handoff('chief',{action:'delegate',agent:'probe',repoWrite:false,text:'test'});
  });
  try{
    await vi.waitFor(()=>expect(a.turns.mock.calls.length).toBe(2),{timeout:3000});
    const snap=a.org.buildWorkspaceSnapshot('refresh');
    expect(snap.tasks.find(t=>t.assignee==='main/probe')).toMatchObject({status:'running',repoWrite:false});
    const locks=store.listDirectoryLocks();
    expect(locks).toHaveLength(1);
    const queued=snap.tasks.filter(t=>t.status==='ready');
    expect(queued).toHaveLength(1);
    expect(queued[0]!.queueReason).toBe('等待 '+locks[0]!.holderAgentId+' 释放目录写锁');
  }finally{release();}
  expect((await result).code).toBe(0);
  expect(store.listDirectoryLocks()).toHaveLength(0);
  expect(a.org.buildWorkspaceSnapshot().tasks.every(t=>!t.queueReason)).toBe(true);
});

it('inherits repository restrictions without widening them',async()=>{
  const a=await setup(true);
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    try{
      if(id==='chief' && !c.prompt.includes('acceptedResults=')){
        const task={action:'delegate',agent:'peer',text:'remote'};
        for (const patch of [{scopeDir:'.'},{worktree:true},{repoWrite:true},{members:[{id:'peer',repoWrite:true}],agent:undefined}])
          expect(()=>a.collaborate(id,{...task,...patch})).toThrow();
        expect(a.org.store.getPrincipal('main/peer')).toBeNull();
        a.collaborate(id,task);
        a.collaborate(id,{action:'review',agent:'audit',text:'what do you think',required:true});
      }
      if(id==='main/peer') {
        expect(()=>a.collaborate(id,{action:'delegate',text:'bad',agent:'new',repoWrite:true})).toThrow();
        expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
      }
    }catch(e){errors.push(e);throw e;}
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const r=await a.cli('auto','--no-repo-write','experiment');
  expect(errors).toEqual([]);
  expect(r.code,r.err).toBe(0);
  const opts=(id:string)=>a.open.mock.calls.find(([o])=>o.principal.agentId===id)![0];
  const members=['chief','main/peer','main/audit'], root=realpathSync(dirname(a.configFile));
  for (const id of members) {
    expect(opts(id).principal.fileScope.writableRoots).toEqual([opts(id).cwd]);
    expect(opts(id).cwd.startsWith(root)).toBe(false);
  }
  expect(new Set(members.map(id=>opts(id).cwd)).size).toBe(3);
  expect((await a.cli('auto','--project','main','--worktree','--no-repo-write','bad')).err).toContain('--project');
});

it('keeps scratch across a pause, a question and restarts, and resumes under the same ID',async()=>{
  const a=await setup();
  const {waveId}=a.org.store.createWave({goal:'test'});
  const {taskId}=a.org.store.createTask({waveId,projectId: 'main',assignee:'named',title:'test',acceptanceCriteria:'ok',repoWrite:false});
  expect((await a.cli('pause',taskId,'--json')).data.paused).toBe(true);
  await a.restart();
  expect(a.org.store.getTask(taskId)).toMatchObject({repoWrite:false,status:'paused'});
  a.turns.mockImplementationOnce(async c=>{
    writeFileSync(join(a.open.mock.calls.at(-1)![0].cwd,'progress'),'preserved');
    a.collaborate('named',{action:'blocked',text:'continue?'});
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:1,finalText:'progress'});
  });
  expect((await a.cli('resume',taskId,'--json')).data.status).toBe('awaiting_human');
  expect(a.org.store.getTask(taskId)?.waveId).toBe(waveId);
  const dir=a.open.mock.calls.at(-1)![0].cwd;
  const input=a.org.store.listUserInputs({status:'pending'})[0]!;
  await a.restart();
  expect(readFileSync(join(dir,'progress'),'utf8')).toBe('preserved');
  expect((await a.cli('answer',input.inputId,'continue')).code).toBe(0);
  expect(a.open.mock.calls.at(-1)![0].cwd).toBe(dir);
  expect(existsSync(dir)).toBe(false);
  expect(a.org.store.getTask(taskId)?.status).toBe('succeeded');
});

it('lets a waiting owner answer two peers privately without releasing the join or issuing new tasks',async()=>{
  const a=await setup(true);
  const replies: Record<string,string>={};
  let sent=false;
  a.turns.mockImplementation(async c=>{
    const agent=c.hostSessionId.split(':')[1]!;
    let finalText='delivered';
    if(agent==='chief') {
      if(!sent) {
        sent=true;
        a.collaborate(agent,{action:'review',members:[{id:'aa'},{id:'bb'}],text:'check',required:true,wait:false});
      } else if(c.prompt.includes('本轮只答复协作者')) {
        finalText=c.prompt.includes('question-aa') ? 'answer-aa' : 'answer-bb';
      }
    } else if(c.prompt.includes('委派人回复')) {
      replies[agent]=c.prompt;
    } else {
      a.collaborate(agent,{action:'blocked',text:'question-'+agent.split('/')[1]});
      finalText='need help';
    }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText});
  });
  const r=await a.chief('help peers');
  expect(r.data.status,r.err).toBe('succeeded');
  expect(replies['main/aa']).toContain('answer-aa');
  expect(replies['main/aa']).not.toContain('answer-bb');
  expect(replies['main/bb']).toContain('answer-bb');
  expect(replies['main/bb']).not.toContain('answer-aa');
  expect(a.org.store.listUserInputs()).toHaveLength(0);
  expect(a.org.store.listTasks()).toHaveLength(3);
  expect(a.org.store.listArtifacts().map(t=>t.evidence)).toEqual(['delivered','delivered','delivered']);
  expect(a.org.store.listWaitGroups()).toHaveLength(1);
  expect(a.turns).toHaveBeenCalledTimes(8);
});

it('escalates real decisions via the original owner and returns the answer after restart',async()=>{
  const a=await setup(true);
  let ownerTurns=0;
  a.turns.mockImplementation(async c=>{
    const agent=c.hostSessionId.split(':')[1]!;
    let finalText='done';
    if(agent==='chief') {
      if(++ownerTurns===1) a.collaborate(agent,{action:'review',agent:'aa',text:'check',required:true});
      else if(ownerTurns===2) a.collaborate(agent,{action:'blocked',text:'user decision?'});
      else if(c.prompt.includes('human_answers') && c.prompt.includes('allow-red')) finalText='use red';
    } else if(!c.prompt.includes('委派人回复')) a.collaborate(agent,{action:'blocked',text:'red or blue?'});
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText});
  });
  const r=await a.chief('ask owner');
  expect(r.data.status).toBe('awaiting_human');
  const [pending]=a.org.store.listUserInputs({status:'pending'});
  expect(pending?.questions[0]).toMatchObject({question:'user decision?'});
  expect(a.org.store.getTask(pending!.taskId)?.assignee).toBe('chief');
  await a.restart();
  expect((await a.cli('answer',pending!.inputId,'allow-red')).code).toBe(0);
  expect(a.turns.mock.calls.at(-2)![0].prompt).toContain('委派人回复 use red');
  expect(a.org.store.listArtifacts()).toHaveLength(2);
  expect(ownerTurns).toBe(4);
});

it('preserves a paused requester when the delegator answers mid-pause',async()=>{
  const a=await setup(true);
  let child='',wave='';
  a.turns.mockImplementation(async c=>{
    const agent=c.hostSessionId.split(':')[1]!;
    if(!child) {
      child=a.collaborate('chief',{action:'review',agent:'aa',text:'check',required:true}).taskIds[0]!;
      wave=a.org.store.getTask(child)!.waveId;
    } else if(c.prompt.includes('本轮只答复协作者')) {
      a.org.waitGroupEngine.pauseTask('user:cli','pause-child',child);
    } else if(agent==='main/aa' && !c.prompt.includes('委派人回复')) {
      a.collaborate(agent,{action:'blocked',text:'which file?'});
    }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:1,finalText:'file-a'});
  });
  await a.chief('test pause');
  expect(a.org.store.getTask(child)).toMatchObject({status:'paused',prePauseStatus:'ready'});
  expect(a.org.store.listArtifacts()).toHaveLength(0);
  expect(a.org.store.getTask(child)?.waveId).toBe(wave);
  expect((await a.cli('resume',child)).code).toBe(0);
  expect(a.turns.mock.calls.at(-2)![0].prompt).toContain('委派人回复 file-a');
  expect(a.turns).toHaveBeenCalledTimes(5);
});

it('delivers a mixed outcome exactly once and strips the split marker',async()=>{
  const a=await setup(true,false);
  const text:string[]=[];
  const stop=a.org.subscribe({onTransientDelta:d=>text.push(d.delta)});
  a.turns.mockImplementationOnce(async c=>{
    const line=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/)![0].slice(0,-2)+'|failed,unverified,deferred]]';
    const common={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    for (const delta of ['summary\n',line.slice(0,-15),line.slice(-15)+'\n'])
      c.emit({...common,type:'message.delta',delta});
    c.emit({...common,type:'turn.completed',finalText:'summary\n'+line,
      usage:{turnUsage:{inputTokens:120,cachedInputTokens:440,reasoningOutputTokens:8,outputTokens:16}}});
  });
  const r=await a.chief('report');
  stop();
  expect(text.join('').trim()).toBe('summary');
  expect(r.data.status).toBe('succeeded');
  expect(r.data.assessment).toEqual(['failed','unverified','deferred']);
  expect(r.data.deliveries[0]).toMatchObject({evidence:'summary',assessment:['failed','unverified','deferred']});
  expect(commandReceipt(['auto'],r.out,'chief')).toContain('未通过、未验证、搁置');
  const usage = a.org.buildWorkspaceSnapshot().usage!;
  expect(usage.engines['agy-acp']).toMatchObject({freshInputTokens:120,cachedInputTokens:440});
  // Two turns of Chief's model: the chat turn that took the goal on, and the task.
  expect(Object.values(usage.models!)).toEqual([expect.objectContaining({
    turns:2,freshInputTokens:120,cachedInputTokens:440,reasoningOutputTokens:8,outputTokens:16,
  })]);
  await a.restart();
  const [task]=a.org.buildWorkspaceSnapshot().tasks;
  expect(taskLabel(task!)).toBe('交付有例外');
  expect(task!.assessment).toEqual(['failed','unverified','deferred']);
});

it('publishes safe, live operations, even on reattach, without echoing tool output',async()=>{
  const a=await setup(true);
  const messages:string[]=[],phases:string[]=[];
  const stop=a.org.subscribe({onTransientDelta:d=>{messages.push(d.delta);if(d.phase)phases.push(d.phase);}});
  a.turns.mockImplementationOnce(async c=>{
    const base={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    const tool={...base,toolCallId:'x',toolName:'ssh private-runner pnpm test',source:'native' as const};
    c.emit({...base,type:'message.final',text:'testing'});
    c.emit({...tool,type:'tool.started'});
    c.emit({...base,type:'tool.progress',toolCallId:'x',outputDelta:'private output'});
    await vi.waitFor(()=>expect(a.org.buildWorkspaceSnapshot().tasks[0]?.activity?.phase).toBe('远端运行测试'));
    c.emit({...tool,type:'tool.completed',status:'error',errorMessage:'permission denied on private-runner'});
    await vi.waitFor(()=>expect(a.org.buildWorkspaceSnapshot().tasks[0]?.activity).toMatchObject({
      completedTools:1,lastMessageAt:base.timestamp,phase:'远端运行测试 · 权限受限'}));
    c.emit({...base,type:'turn.completed',finalText:'report'});
  });
  const r=await a.chief('inspect');
  stop();
  expect(r.code).toBe(0);
  expect(phases).toContain('远端运行测试');
  expect(messages.join('')).not.toContain('private');
  const ev=a.org.store.listEventsPage(0,a.org.store.getLatestWorkspaceSeq(),200).events.find(e=>e.eventType==='turn.tool_completed');
  expect(ev?.payload.reason).toBe('权限受限');
  expect(JSON.stringify(ev)).not.toContain('private');
  expect(a.org.buildWorkspaceSnapshot().tasks[0]?.activity).toBeUndefined();
});

it('explains tool refusals in live progress and both timelines without persisting raw errors',async()=>{
  const a=await setup(true);
  const errors=[
    ['mcp_agora_agora_context','该引用不可读或已失效。请用 view=results 查询。可用引用 private-report','不在可读范围'],
    ['agora::agora_collaborate','followUp 只能关联自己在本目标派给同一成员的同类有效交付。private-task','需匹配原成员'],
    ['mcp__agora__agora_collaborate','使用独立临时目录的任务不能指定写入目录 private-path','省略 scopeDir'],
    ['agora_collaborate','unknown tool: "agora_collaborate" — check spelling private-suffix','工具名不匹配'],
  ] as const;
  a.turns.mockImplementationOnce(async c=>{
    const base={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    for (const [toolName,message] of errors) {
      c.emit({...base,type:'tool.completed',source:'mcp',toolName,toolCallId:toolName,status:'error',
        output:message.startsWith('unknown')?message:{content:[{type:'text',text:JSON.stringify({error:'POLICY_FORBIDDEN',message})}]}});
    }
    await vi.waitFor(()=>expect(a.org.buildWorkspaceSnapshot().tasks[0]?.activity?.phase).toContain('工具名不匹配'));
    c.emit({...base,type:'turn.completed',finalText:'report'});
  });
  await a.chief('inspect');
  const task=a.org.store.listTasks()[0]!;
  for(const local of [true,false]) {
    const events=inspectTask(a.org,task.taskId,local).timeline.map(e=>e.label);
    for(const [,,hint] of errors) expect(events.some(s=>s.includes(hint))).toBe(true);
    expect(events.join(' ')).not.toContain('private');
  }
  const events=a.org.store.listEventsAfter(0,100).filter(e=>e.eventType==='turn.tool_completed');
  expect(events).toHaveLength(4);
  expect(JSON.stringify(events)).not.toContain('private');
});

it('distinguishes a sandbox startup failure from a rejected file operation without exposing output', async () => {
  const a=await setup(true);
  a.turns.mockImplementationOnce(async c=>{
    const base={hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now()};
    c.emit({...base,type:'tool.completed',source:'native',toolName:'Bash',toolCallId:'pwd',status:'error',
      errorMessage:'Exit code 71\nsandbox-exec: sandbox_apply: Operation not permitted. private details'});
    c.emit({...base,type:'turn.completed',finalText:'report'});
  });
  await a.chief('inspect');
  const ev=a.org.store.listEventsPage(0,a.org.store.getLatestWorkspaceSeq(),200).events.find(e=>e.eventType==='turn.tool_completed');
  expect(ev?.payload.reason).toBe('系统沙箱启动失败');
  expect(JSON.stringify(ev)).not.toContain('private');
});

it('keeps safe progress for overlapping commands and separates tool replies from exits',async()=>{
  const a=await setup(true);
  const updates:unknown[]=[];
  const stop=a.org.subscribe({onTransientDelta:d=>{if(d.tools) updates.push(d.tools);}});
  a.turns.mockImplementationOnce(async c=>{
    const base={hostSessionId:c.hostSessionId,turnId:c.turnId,source:'native' as const,timestamp:1000};
    const git={...base,toolCallId:'git',toolName:'run_command'};
    c.emit({...git,type:'tool.started',input:{CommandLine:'GIT_SSH_COMMAND="ssh private-host" git -C private-dir show --stat HEAD'}});
    c.emit({...git,type:'tool.progress',timestamp:1050,outputDelta:'Receiving objects: 10% private-output'});
    for (let i=0;i<5;i++) {
      const cmd={...base,toolCallId:'cmd'+i,toolName:'Bash'};
      c.emit({...cmd,type:'tool.started',input:{command:'pytest private-suite'}});
      c.emit({...cmd,type:'tool.completed',timestamp:1400,status:'ok',exitCode:i===3?71:1,
        output:['test_invalid_type.py\ninvalid_input_case','timeout=90\nConnectionRefusedError: refused',
          JSON.stringify({error:'INVALID_ARGUMENT',message:'private path'}),
          'Command exited with code 71.\nCommand output:\nsandbox-exec: sandbox_apply: Operation not permitted',
          'test_invalid_options\nFAILED (failures=1)'][i]});
    }
    c.emit({...git,type:'tool.progress',timestamp:1600,outputDelta:'Resolving deltas: 100%'});
    c.emit({...git,type:'tool.completed',timestamp:4500,status:'ok',exitCode:0});
    c.emit({...base,type:'turn.completed',timestamp:4510,finalText:'done'});
  });
  await a.chief('inspect');
  stop();
  const results=a.org.store.listEventsPage(0,a.org.store.getLatestWorkspaceSeq(),200).events
    .filter(e=>e.eventType==='turn.tool_completed').map(e=>e.payload);
  expect(results.map(r=>r.reason)).toEqual(['命令非零退出','连接被拒绝','参数不符','系统沙箱启动失败','测试未通过',undefined]);
  expect(results[3]).toMatchObject({providerStatus:'ok',status:'error',exitCode:71,durationMs:400,tools:{
    count:1,running:[{label:'Git 提交统计',startedAt:1000,outputAt:1050,stage:'downloading'}]}});
  expect(updates.at(-1)).toMatchObject({count:1,running:[{stage:'resolving',outputAt:1600}]});
  expect(results.at(-1)).toMatchObject({tools:{count:0,running:[],last:{label:'Git 提交统计',exitCode:0,durationMs:3500}}});
  expect(a.org.buildWorkspaceSnapshot().tasks[0]?.lastCommand).toMatchObject({
    label:'Git 提交统计',exitCode:0,durationMs:3500,gitTransfer:true});
  expect(JSON.stringify({updates,results})).not.toMatch(/private|--stat|timeout=|invalid_type/);
});

it('shows each tool result alongside pending work when calls overlap', async () => {
  const a = await setup(true);
  const phases: string[] = [];
  const stop = a.org.subscribe({onTransientDelta: d => { if (d.phase) phases.push(d.phase); }});
  a.turns.mockImplementationOnce(async c => {
    const base = {hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), source:'native' as const};
    const remote = {...base, toolCallId:'a', toolName:'ssh private-runner pytest'};
    const read = {...base, toolCallId:'b', toolName:'read_file'};
    const git = {...base, toolCallId:'c', toolName:'git status'};
    for (const tool of [remote, read, git]) c.emit({...tool, type:'tool.started'});
    c.emit({...read, type:'tool.completed', status:'ok', output:'private contents'});
    c.emit({...git, type:'tool.completed', status:'error', errorMessage:'permission denied on private path'});
    c.emit({...base, type:'thinking.delta', delta:'private thought'});
    c.emit({...base, type:'message.delta', delta:'waiting for results'});
    c.emit({...remote, type:'tool.completed', status:'ok'});
    c.emit({...base, type:'turn.completed', finalText:'report'});
  });
  await a.chief('inspect');
  stop();
  expect(phases.slice(-2)).toEqual(['思考中 · 远端运行测试中', '正在回复 · 远端运行测试中']);
  const results = a.org.store.listEventsPage(0, a.org.store.getLatestWorkspaceSeq(), 200).events
    .filter(e => e.eventType === 'turn.tool_completed').map(e => e.payload);
  expect(results.map(r => r.phase)).toEqual([
    '查阅资料 · 已返回 · 另有 2 项进行中',
    '版本管理 · 权限受限 · 远端运行测试中',
    '远端运行测试 · 已返回',
  ]);
  expect(JSON.stringify({results, phases})).not.toContain('private');
});

it.each(['local_passed','unverified','local_passed,failed'])('only covers local review findings with explicit local proof (%s)',async tag=>{
  const a=await setup(true,false);
  let prior='',proof='',owner=0;
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    const actor=c.hostSessionId.split(':')[1]!;
    const id=/\[\[agora:done:(task-[\w-]+)/.exec(c.prompt)![1]!;
    let result='passed';
    if(actor==='chief') {
      if (++owner===1) prior=a.collaborate(actor,{action:'review',agent:'expert',text:'check',required:true}).taskIds[0]!;
      else if(owner===2) proof=a.collaborate(actor,{action:'review',agent:'expert',text:'check fix',required:true,followUp:prior}).taskIds[0]!;
      else try {
        const evidenceRef=a.org.store.listArtifacts(proof)[0]!.artifactId;
        const link=(localOnly:boolean)=>a.collaborate(actor,{action:'link',taskIds:[prior],evidenceRef,localOnly,text:'verified locally'});
        expect(()=>link(false)).toThrow();
        if (tag==='local_passed') expect(link(true)).toMatchObject({remaining:['unverified'],localOnly:true});
        else expect(()=>link(true)).toThrow();
      } catch(e){errors.push(e);}
    } else result=id===prior?'failed':tag;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:100,
      finalText:'report '+id+'\n[[agora:done:'+id+'|'+result+']]'});
  });
  const r=await a.chief('review');
  expect(errors).toEqual([]);
  expect(owner).toBe(3);
  expect(r.data.assessment).toContain(tag==='local_passed'?'unverified':'failed');
  expect(r.data.assessment).not.toContain('passed');
  await a.restart();
  const tasks=a.org.buildWorkspaceSnapshot().tasks;
  expect(tasks.find(t=>t.taskId===prior)?.replacedBy).toBe(tag==='local_passed'?proof:undefined);
  if(tag==='local_passed'){
    expect(tasks.find(t=>t.taskId===prior)?.coverageLocal).toBe(true);
    expect(tasks.find(t=>t.taskId===proof)).toMatchObject({localPassed:true,assessment:['unverified']});
  }
});

it.each(['context','chief'] as const)('keeps review exceptions until explicitly covered, even with followUp (%s)',async mode=>{
  const a=await setup(true,false);
  let prior='',last='',calls=0, reviews=0;
  const sources:string[]=[];
  const errors:unknown[]=[];
  let evidenceRef='';
  const longReview='复审结论：PASS\n\n'+ '证据 A 和 B\n'.repeat(2300)+'末尾复核依据';
  a.turns.mockImplementation(async c=>{
    const actor=c.hostSessionId.split(':')[1]!;
    const id=/\[\[agora:done:(task-[\w-]+)/.exec(c.prompt)![1]!;
    let body='delivered';
    if(actor==='chief'){
      if(++calls<=3){
        const req=a.collaborate(actor,{action:'review',agent:'expert',required:true,text:'verify version '+calls,
          ...(calls>1 && {followUp:last})});
        last=req.taskIds[0]!;
        if(calls<=2) sources.push(last);
        if(calls===1)prior=last;
      } else {
        evidenceRef=a.org.store.listArtifacts(last)[0]!.artifactId;
        const link=(taskIds:string[],ref=evidenceRef)=>a.collaborate(actor,{action:'link',taskIds,evidenceRef:ref,text:'both fixes verified'});
        try {
          const archived=await a.collaborate(actor,{action:'write',artifact:'verified-review.md',evidenceRef});
          expect(archived).toMatchObject({bytes:Buffer.byteLength(longReview)});
          const dir=a.org.store.getProject('main')!.rootDir;
          expect(readFileSync(join(dir,'.agora/artifacts/verified-review.md'),'utf8')).toBe(longReview);
          expect(()=>link([...sources,'missing'])).toThrow();
          expect(()=>link(sources,a.org.store.listArtifacts(prior)[0]!.artifactId)).toThrow();
          expect(a.org.store.getTask(prior)?.helper?.coverage).toBeUndefined();
          if(mode==='chief') expect(link(sources)).toMatchObject({taskIds:sources,replacedBy:last});
        } catch(e){errors.push(e);}
      }
    }else body=++reviews<=2?'### 评审结论：**FAIL**（修复输入校验）':longReview;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:100,
      finalText:body+'\n[[agora:done:'+id+'|passed]]'});
  });
  const r=await a.chief('review changes');
  expect(r.data.status).toBe('succeeded');
  expect(errors).toEqual([]);
  expect(r.data.assessment).toEqual(mode==='chief'?['passed']:['failed']);
  const linked=mode!=='context';
  const summary=(await a.cli('status',r.data.waveId,'--json')).data;
  expect(summary.exceptions??[]).toHaveLength(linked?0:2);
  expect(goalOverview(a.org.buildWorkspaceSnapshot().tasks)?.label).toBe(linked?'已交付':'已交付 · 验收有例外');
  expect(r.data.deliveries[1].assessment).toEqual(['failed']);
  for (const id of sources) {
    const t=a.org.buildWorkspaceSnapshot().tasks.find(t=>t.taskId===id);
    expect(t?.replacedBy).toBe(linked?last:undefined);
    expect(t?.coverageReason).toBe(linked?'both fixes verified':undefined);
  }
  expect(commandReceipt(['auto'],r.out,'chief').includes('FAIL')).toBe(mode!=='chief');
  expect(a.org.store.listArtifacts(prior)[0]!.evidence).toContain('FAIL');
  const tasks=a.org.store.listTasks({waveId:r.data.waveId});
  if (mode==='context') {
    // Prior versions persisted a binding to the delivery. Keep that history
    // readable without turning a new conversation reference into an approval.
    const recorded=tasks.map(t=>t.helper?.contextRef
      ? {...t,helper:{...t.helper,priorArtifact:t.helper.contextRef,contextRef:undefined}} : t);
    expect(a.org.store.deliveryFacts(recorded,r.data.waveId).get(prior)?.replacedBy).toBe(last);
  } else {
    const altered=tasks.map(t=>t.taskId===last?{...t,waveId:'unrelated'}:t);
    expect(a.org.store.deliveryFacts(altered,r.data.waveId).get(prior)?.replacedBy).toBeUndefined();
  }
});

it('resumes an interrupted owner with one operator command, keeps identity and does not replay failed work',async()=>{
  const a=await setup(true);
  let caller=0,child='';
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    if(id==='chief'){
      if(++caller===1) child=a.collaborate(id,{action:'delegate',agent:'one',text:'initial'}).taskIds[0]!;
      else if(caller===2)a.collaborate(id,{action:'delegate',agent:'one',text:'remaining independent work',taskIds:[child]});
    }else if(caller===1){
      c.emit({type:'turn.failed',code:'CODEX_TURN_FAILED',message:'raw text',hostSessionId:c.hostSessionId,turnId:c.turnId,retriable:false,timestamp:100});
      return;
    }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:150,finalText:'completed'});
  });
  const first=await a.chief('do work');
  expect(first.data.resumeOwner).toBeTruthy();
  const r=await a.cli('resume',first.data.resumeOwner,'--json');
  expect(r.data).toMatchObject({waveId:first.data.waveId,status:'succeeded'});
  expect(a.org.store.listAttempts(child)).toHaveLength(1);
  expect(caller).toBe(3);
  // Asking again replays nothing.
  expect((await a.cli('resume',first.data.resumeOwner,'--json')).data.status).toBe('succeeded');
  expect(caller).toBe(3);
  expect(a.org.store.listAttempts(child)).toHaveLength(1);
});

it('goes on with another engine after a refusal, and tells the user which one', async () => {
  const a=await setup(true);
  const engine=(id:string)=>a.org.models.list().find(m=>m.agentId===id)!;
  const ran:string[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    if(id==='chief'){
      if(!a.org.store.listTasks().some(t=>t.assignee==='main/reader'))
        a.collaborate(id,{action:'review',agent:'reader',required:true,text:'review the kernel'});
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:150,finalText:'both opinions are in'});
      return;
    }
    ran.push(engine(id).engineKind);
    if(engine(id).engineKind==='codex-app-server')
      c.emit({type:'turn.failed',code:'CODEX_CYBER_POLICY',message:'private text',hostSessionId:c.hostSessionId,turnId:c.turnId,retriable:false,timestamp:100});
    else c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:150,
      finalText:'no defect found\n'+/\[\[agora:done:task-[\w-]+/.exec(c.prompt)![0]+'|passed]]'});
  });
  const run=await a.chief('ship the kernel');
  expect(run.data.status).toBe('succeeded');
  expect(ran).toEqual(['codex-app-server','agy-acp']);
  const review=run.data.deliveries.find((d:{assignee:string})=>d.assignee==='main/reader');
  expect(review.engineSwitch).toEqual({from:'codex-app-server/gpt-6.2-sol',to:'agy-acp/gemini-4-neon-xhigh'});
  const {parentTaskId:_,...alone}=review;
  expect(commandReceipt(['auto'],JSON.stringify({...run.data,deliveries:[alone]})))
    .toContain('换引擎  codex-app-server/gpt-6.2-sol → agy-acp/gemini-4-neon-xhigh · 原引擎因 cyber_policy 中止');
  // Both changes are on record, and a chat with nobody to go on in it still says what to do.
  expect(a.org.store.listEventsAfter(0).filter(e=>e.eventType==='model.changed').map(e=>e.payload.to)).toEqual(['agy-acp/gemini-4-neon-xhigh','codex-app-server/gpt-6.2-sol']);
  a.turns.mockImplementation(async c=>c.emit({type:'turn.failed',code:'CODEX_CYBER_POLICY',message:'private text',
    hostSessionId:c.hostSessionId,turnId:c.turnId,retriable:false,timestamp:200}));
  expect((await a.cli('auto','hello')).data.turnError).toBe('Codex 因内容安全策略中止本轮（cyber_policy）。可为该成员换引擎后重试。');
});

it('shows and changes the engine after a refusal from the command line', async () => {
  const a=await setup(true);
  const preset=async(...args:string[])=>{
    const command=['model',...(args.length?['set',...args]:[])];
    return commandReceipt(command,(await a.cli(...command)).out);
  };
  expect(await preset()).toMatch(/^成员\n  chief · .*\n预设\n  codex · [^]*\n  cyber_policy 备用 · gemini-4-neon-xhigh · xhigh$/);
  expect(await preset('cyberPolicy','claude-code','claude-opus-5-6','--effort','max')).toContain('cyber_policy 备用 · claude-opus-5-6 · max');
  expect(readFileSync(a.configFile,'utf8')).toContain('cyberPolicy');
  expect(await preset('cyber_policy','off')).toContain('cyber_policy 备用 · 已关闭');
  expect(await preset()).toContain('cyber_policy 备用 · 已关闭');
  expect(await preset('cyber-policy','agy-acp')).toContain('cyber_policy 备用 · gemini-4-neon-xhigh · xhigh');
  expect((await a.cli('model','set','cyberPolicy','gemini')).code).not.toBe(0);
});

// These three keep the engine after a refusal. refusal-takeover.test.ts covers the default, where another engine goes on.
const keepEngine=async(a:Awaited<ReturnType<typeof setup>>)=>
  expect((await a.cli('model','set','cyber_policy','off')).data).toMatchObject({cyberPolicy:false});

it.each(['batch','follow-up','repeated'] as const)('notifies only the owner of an explicit refusal without replaying work (%s)', async mode=>{
  const a=await setup(true);
  await keepEngine(a);
  const grouped=mode==='batch', follow=mode==='follow-up'||mode==='repeated';
  const prompts:string[]=[];
  let first='',calls=0,peers=0;
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    try{
      if(id==='chief'){
        prompts.push(c.prompt);
        if(prompts.length===1){
          first=a.collaborate(id,{action:'delegate',members:grouped?[{id:'one'},{id:'two'}]:[{id:'one'}],
            text:'original assignment',repoWrite:false}).taskIds[0]!;
          if(!grouped)a.collaborate(id,{action:'delegate',agent:'two',text:'independent assignment',repoWrite:false});
        } else if(c.prompt.includes('"closed":true')){
          const again=a.org.store.listTasks({status:'failed'}).at(-1)!;
          expect(()=>a.collaborate(id,{action:'delegate',agent:'one',text:'more',taskIds:[again.taskId]})).toThrow(/再次中止/);
        } else if(c.prompt.includes('cyber_policy') && follow && a.org.store.getTask(first)?.helper?.replacement==='pending'){
          expect(()=>a.collaborate(id,{action:'delegate',agent:'one',text:'original assignment'})).toThrow(/重放/);
          a.collaborate(id,{action:'delegate',agent:'one',text:'check the existing bibliography',repoWrite:false,taskIds:[first]});
        }
      }else if(id==='main/one'){
        if(++calls===1 || mode==='repeated'){
          c.emit({type:'turn.failed',code:'CODEX_CYBER_POLICY',message:'private provider details',hostSessionId:c.hostSessionId,turnId:c.turnId,retriable:false,timestamp:100});
          return;
        }
      }else{
        peers++;
        await vi.waitFor(()=>expect(a.org.store.getTask(first)?.status).toBe('failed'));
      }
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:150,
        finalText:id==='main/two'?'independent report ready':'delivered'});
    }catch(e){errors.push(e);throw e;}
  });
  const report=await a.chief('review materials');
  expect(errors).toEqual([]);
  expect(prompts.slice(1).some(p=>p.includes('cyber_policy') && p.includes(first))).toBe(true);
  expect(prompts.join('')).not.toContain('private provider details');
  expect(prompts.join('')).toContain('independent report ready');
  expect(a.org.store.listAttempts(first)).toHaveLength(1);
  expect(a.org.store.listArtifacts(first)).toHaveLength(0);
  expect(a.org.store.listDependencies({targetTaskId:first})[0]?.stage).toBe('rejected');
  expect(peers).toBe(1);
  expect(calls).toBe(follow?2:1);
  expect(report.data.status).toBe(mode==='follow-up'?'succeeded':'failed');
  if(!follow)expect(a.org.store.listTasks()[0]?.status).toBe('succeeded');
  if(grouped)expect(prompts).toHaveLength(2);
  if(mode==='repeated')expect(prompts.join('')).toContain('"closed":true');
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
},10000);

it.each(['followUp','chief'] as const)('settles interruptions from the final adopted evidence via %s without replay',async mode=>{
  const a=await setup(true,false);
  await keepEngine(a);
  let stopped='',first='',passed='',review=0,calls=0;
  const errors:unknown[]=[];
  a.turns.mockImplementation(async c=>{
    try {
      const actor=c.hostSessionId.split(':')[1]!;
      const id=/\[\[agora:done:(task-[\w-]+)/.exec(c.prompt)![1]!;
      let verdict='passed';
      if (actor==='chief') {
        const assign=(agent:string,text:string,args:Record<string,unknown>={})=>
          a.collaborate(actor,{action:'review',agent,required:true,text,...args}).taskIds[0]!;
        if (++calls===1) stopped=assign('reader','review the draft');
        else if (calls===2) {
          expect(c.prompt).toContain(stopped);
          first=mode==='followUp' ? assign('reader','check the revised document',{taskIds:[stopped]})
            : assign('peer','verify the independent delivery');
        } else if (calls===3) {
          if(mode==='chief') expect(()=>a.collaborate(actor,{action:'link',taskIds:[stopped,first],text:'no'})).toThrow(/通过/);
          passed=assign(mode==='followUp'?'reader':'peer','confirm the fixes',{followUp:first});
        } else {
          const evidenceRef=a.org.store.listArtifacts(passed)[0]!.artifactId;
          expect(a.collaborate(actor,{action:'link',taskIds:[stopped,first],evidenceRef,text:'same document and checklist'}))
            .toMatchObject({taskId:stopped,replacedBy:passed});
        }
      } else if (++review===1) {
        c.emit({type:'turn.failed',code:'CODEX_CYBER_POLICY',message:'private details',hostSessionId:c.hostSessionId,
          turnId:c.turnId,retriable:false,timestamp:100});
        return;
      } else if (review===2) verdict='failed';
      c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:100,
        finalText:'report '+review+'\n[[agora:done:'+id+'|'+verdict+']]'});
    } catch(e){errors.push(e);throw e;}
  });
  const run=await a.chief('verify documents');
  expect(errors).toEqual([]);
  const waveId=run.data.waveId;
  expect(run.data.status).toBe('succeeded');
  const before=a.turns.mock.calls.length;
  const attempt=a.org.store.listAttempts(stopped);
  const stoppedAt=a.org.store.getTask(stopped)!.updatedAt;
  {
    expect(run.data.assessment).toEqual(['passed']);
    expect(commandReceipt(['auto'],run.out)).toContain('1 项中止已补齐');
  }
  const result=await a.cli('status',waveId,'--json');
  expect(result.data).toMatchObject({status:'succeeded',exitCode:0,interruptions:{total:1,covered:1,unresolved:[]}});
  expect(goalOverview(a.org.buildWorkspaceSnapshot().tasks)).toMatchObject({label:'已交付',history:'1 项中止已补齐'});
  const report=(await a.cli('status',stopped)).data.report;
  expect(report).toMatchObject({interrupted:true,status:'failed',replacedBy:passed});
  expect(report.turnError).toContain('cyber_policy');
  if(mode!=='followUp') expect(report.coverageReason).toBe('same document and checklist');
  const {store}=a.org;
  expect(store.getTask(stopped)?.updatedAt).toBe(stoppedAt);
  expect(store.listDependencies({targetTaskId:stopped})[0]!.stage).toBe('rejected');
  expect(store.listAttempts(stopped)).toEqual(attempt);
  expect(a.turns.mock.calls.length).toBe(before);
  const tasks=store.listTasks({waveId});
  expect(store.deliveryFacts([...tasks].reverse(),waveId).get(stopped)?.replacedBy).toBe(passed);
  for (const patch of [{required:false},{projectId:'other'},{waveId:'unrelated'},
    {helper:{...store.getTask(passed)!.helper!,parentRevision:2}},
    {helper:{...store.getTask(passed)!.helper!,action:'delegate' as const}}]) {
    const changed=tasks.map(t=>t.taskId===passed ? {...t,...patch} : t);
    expect(store.deliveryFacts(changed,waveId).get(stopped)?.replacedBy).toBeUndefined();
  }
  // Nor does an opinion settle a repair that stopped.
  const repair=tasks.map(t=>t.taskId===stopped ? {...t,helper:{...t.helper!,action:'delegate' as const}} : t);
  expect(store.deliveryFacts(repair,waveId).get(stopped)?.replacedBy).toBeUndefined();
  const art=store.listArtifacts(passed)[0]!;
  store.setSetting('assessment:'+art.attemptId,['unverified']);
  expect(a.org.waveTracker.evaluateWaveSummary(waveId).status).toBe('failed');
  store.setSetting('assessment:'+art.attemptId,['passed']);
  store.updateDependency(store.listDependencies({targetTaskId:passed})[0]!.requestId,{stage:'rejected'});
  expect(a.org.waveTracker.evaluateWaveSummary(waveId).status).toBe('failed');
},10000);

it('reports an optional refusal without turning it into required work or repeating it',async()=>{
  const a=await setup(true);
  await keepEngine(a);
  const prompts:string[]=[];
  a.turns.mockImplementation(async c=>{
    const id=c.hostSessionId.split(':')[1]!;
    if(id!=='chief'){
      c.emit({type:'turn.failed',code:'CODEX_CYBER_POLICY',message:'private text',hostSessionId:c.hostSessionId,turnId:c.turnId,retriable:false,timestamp:100});
      return;
    }
    prompts.push(c.prompt);
    // Asked for in conversation, a review is advice.
    if(prompts.length===1)a.collaborate(id,{action:'review',agent:'reviewer',text:'optional feedback'});
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:150,finalText:'done'});
  });
  expect((await a.cli('auto','inspect','--json')).data.status).toBe('succeeded');
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('"advisory":true');
  expect(prompts[1]).toContain('cyber_policy');
  expect(prompts[1]).not.toContain('private text');
  expect(a.org.store.listTasks().find(t=>t.assignee==='main/reviewer')?.helper?.replacement).toBeUndefined();
});
