import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, KnowledgeStore, knowledgeServer } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, runDoctor } from '../index.js';
import { remoteArgs } from '../tui/remote.js';
import { commandReceipt } from '../tui/results.js';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'TestAgora',
  GIT_AUTHOR_EMAIL: 'test@agora.local',
  GIT_COMMITTER_NAME: 'TestAgora',
  GIT_COMMITTER_EMAIL: 'test@agora.local',
};

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  mkdirSync(rootDir, { recursive: true });
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes:
      role === 'chief' ? ['root', 'council'] : role === 'pm' ? ['council', `project:${projectId}`] : [`project:${projectId}`],
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

describe('Phase 4 CLI (`doctor`, `library`, `worktree`, `preset`) & `agora_library` MCP', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-cli-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('treats the CLI versions as diagnostics and leaves capability negotiation to session startup', async () => {
    // Stand-ins for every engine: the real ones on PATH never start. The Claude one is signed in.
    for (const name of ['agy', 'codex', 'claude']) {
      writeFileSync(join(tempDir, name), '#!/bin/sh\n[ "$1" = auth ] && echo \'{"loggedIn":true,"authMethod":"claude.ai"}\' && exit 0\necho "test 47.0.999"\n', {mode: 0o700});
    }
    vi.stubEnv('PATH', tempDir + ':' + process.env.PATH);
    try {
      const { checks } = await runDoctor({});
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(3);
      expect(engines.find(c => c.name === 'engine.claude-code')?.metadata).toMatchObject({ loggedIn: true, authMethod: 'claude.ai' });
      for (const engine of engines) {
        expect(engine.metadata).toMatchObject({ detected: '47.0.999', isolationCheck: 'session' });
        expect(engine.status).toBe(process.platform === 'darwin' ? 'ok' : 'error');
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('runs the file library, retired command checks, `agora worktree`, and MCP `agora_library` end-to-end', async () => {
    // The local-file fixture must not inherit the operator's exchange configuration.
    vi.stubEnv('AGORA_HOME', join(tempDir, 'file-library-home'));
    const repoDir = join(tempDir, 'p1-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'index.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-cli-p4',
      dbPath: join(tempDir, 'state.sqlite'),
      providers: { 'scripted-mock': mock },
    });

    const chief = makePrincipal('ws-cli-p4', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-cli-p4', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-cli-p4', 'p1/w1', 'worker', 'p1', repoDir);
    const w2 = makePrincipal('ws-cli-p4', 'p1/w2', 'worker', 'p1', repoDir);
    const w3 = makePrincipal('ws-cli-p4', 'p2/w1', 'worker', 'p2', join(tempDir, 'p2'));
    for (const p of [chief, pm1, w1, w2, w3]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    const socketPath = join(tempDir, 'daemon.sock');
    const daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(orch);
    await daemon.start();

    const auth = new AgentTokenAuthority('phase4-mcp-secret');
    const router = new RoleScopedMcpRouter(orch, auth);

    const execCli = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
      });
      return { code, stdout, stderr };
    };

    try {
      const library = join(repoDir, '.agora', 'skills', 'example');
      mkdirSync(library,{recursive:true});
      writeFileSync(join(library, 'SKILL.md'), 'How to review');
      const files = await execCli(['library','list','--project','p1','--socket',socketPath]);
      expect(JSON.parse(files.stdout).files).toEqual(['skills/example/SKILL.md']);
      const token = auth.issue(w1);
      expect(await router.callTool(token,'agora_library',{path:'skills/example/SKILL.md'})).toMatchObject({content:'How to review'});
      await expect(router.callTool(token,'agora_library',{projectId:'p2'})).rejects.toThrow();
      const notes = join(repoDir,'.agora','knowledge');
      mkdirSync(notes);
      writeFileSync(join(notes,'guide.md'),'规则\n休假需要提前申请');
      const found = await execCli(['library','search','休假','提前','--project','p1','--socket',socketPath]);
      expect(JSON.parse(found.stdout)).toMatchObject({scope:'project',hits:[{line:2, path:'knowledge/guide.md'}]});
      const {ref} = JSON.parse(found.stdout).hits[0];
      expect(await router.callTool(token,'agora_library',{action:'search',scope:'project',query:'休假'})).toMatchObject({hits:[{ref}]});
      writeFileSync(join(notes,'guide.md'),'更新正文');
      const gone = await execCli(['library','read','knowledge/guide.md','--project','p1','--ref',ref,'--socket',socketPath]);
      expect(gone.code).toBe(1);
      expect(gone.stderr).toContain('重新搜索');

      const home = join(tempDir, 'books');
      const store = new KnowledgeStore(':memory:');
      const server = knowledgeServer(store, home);
      try {
        vi.stubEnv('AGORA_HOME', home);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('missing server address');
        const origin = 'http://127.0.0.1:' + address.port;
        mkdirSync(join(home, 'tokens'), {recursive:true});
        writeFileSync(join(home, 'tokens', 'general'), 't'.repeat(40), {mode:0o600});
        writeFileSync(join(home, 'libraries.yaml'), JSON.stringify({version:1,sources:[{id:'general', origin,
          access:[{workspace:orch.workspaceId,projects:['p1']}]}]}));
        const doc = 'knowledge/process/guide.md';
        store.publish('general', null, [{path:doc, bytes:Buffer.from('# 复审流程')}], 'first');
        const command = (...args:string[]) => execCli(['library', ...args, '--socket', socketPath,'--project','p1']);
        expect(JSON.parse((await command('sources')).stdout).sources[0]).toMatchObject({sourceId:'general',available:false});
        const update = await command('sync','--source','general');
        expect(update.stderr).toBe('');
        expect(JSON.parse(update.stdout)).toMatchObject({revision:1,total:1});
        const search = await command('search','复审','--source','general','--prefix','knowledge/process');
        const [hit] = JSON.parse(search.stdout).hits;
        expect(hit).toMatchObject({path:doc,sourceId:'general',revision:1});
        expect(await router.callTool(token,'agora_library',{action:'read',sourceId:'general',path:doc,ref:hit.ref}))
          .toMatchObject({content:'# 复审流程'});
        await expect(router.callTool(token,'agora_library',{action:'sync',sourceId:'general'})).rejects.toThrow(/Chief/);
        expect(remoteArgs(['library','search','复审','--source','general'])).toContain('general');
        expect(()=>remoteArgs(['library','sync','--source','general'])).toThrow();
        expect(()=>remoteArgs(['library','--source','general','sync'])).toThrow();
        vi.stubEnv('HOME',tempDir);
        const credentials = join(tempDir,'.config','agora-knowledge');
        mkdirSync(credentials,{recursive:true});
        const owner = store.reviews.grant('general','owner','admin');
        writeFileSync(join(credentials,'general.json'),JSON.stringify({origin,sourceId:'general',token:owner}),{mode:0o600});
        const local = (...args:string[]) => command(...args,'--source','general');
        const submitted = await local('submit','knowledge/guide.md','--message','核对休假规则');
        expect(submitted.stderr).toBe('');
        const proposal = JSON.parse(submitted.stdout).proposal;
        expect(proposal.state).toBe('pending');
        const list = await local('review');
        expect(commandReceipt(['library','review'],list.stdout)).toContain('/library review '+proposal.id);
        expect(list.stdout).not.toContain(owner);
        const opened=await local('review',proposal.id);
        expect(commandReceipt(['library','review'],opened.stdout)).toContain('/library assess '+proposal.id);
        const detail=JSON.parse(opened.stdout).proposal;
        const draft=JSON.parse((await local('review','knowledge/guide.md')).stdout);
        expect(draft.assessment).toBeNull();
        expect(draft.ref).toHaveLength(64);
        expect((await local('admit','knowledge/guide.md','--ref','stale','--message','test')).code).toBe(1);
        expect(detail.changes[0]).toMatchObject({content:'更新正文',before:null});
        const bad=await local('approve',proposal.id,'--message','检查','--ref','bad');
        expect(bad.code).toBe(1);
        const accepted = await local('approve',proposal.id,'--message','已校对','--ref',proposal.fingerprint);
        expect(JSON.parse(accepted.stdout)).toMatchObject({proposal:{state:'approved',decisionMode:'self'},syncedRevision:2});
        writeFileSync(join(notes,'guide.md'),'下一版');
        const direct = await local('admit','knowledge/guide.md','--message','原件核对完成');
        expect(JSON.parse(direct.stdout)).toMatchObject({proposal:{decisionMode:'direct'},syncedRevision:3});
        expect(JSON.parse((await local('search','下一版')).stdout).hits[0].revision).toBe(3);
        expect((await local('submit','../outside','--message','不可读')).code).toBe(1);
        for (const action of ['submit','review','assess','approve','admit']) {
          expect(()=>remoteArgs(['library',action,'--source','general'])).toThrow();
          await expect(router.callTool(token,'agora_library',{action,sourceId:'general'})).rejects.toThrow();
        }
        store.initialize('work',true);
        writeFileSync(join(home,'tokens','work'),'w'.repeat(40),{mode:0o600});
        writeFileSync(join(credentials,'work.json'),JSON.stringify({origin,sourceId:'work',
          token:store.reviews.grant('work','owner','admin')}),{mode:0o600});
        writeFileSync(join(home,'libraries.yaml'),JSON.stringify({version:1,sources:[{origin,id:'general'},
          {origin,id:'work',private:true,access:[{workspace:orch.workspaceId,projects:['p1']}]}],
          policies:[{workspace:orch.workspaceId,project:'p1',projectLibrary:'work',imports:['general']}]}));
        const sql=async(...args:string[])=>{
          const response=await command(...args,'--source','work');
          expect(response.stderr).toBe('');
          return JSON.parse(response.stdout);
        };
        await sql('sync');
        const file=join(tempDir,'new.md');
        writeFileSync(file,'---\nid: test\n---\nprivate draft');
        expect(await sql('save','knowledge/test.md','--expected','0','--file',file)).toMatchObject({rev:1,local:true});
        const draftRow=await sql('read','--id','test','--view','draft');
        expect(draftRow.content).toContain('private draft');
        const send=['admit','knowledge/test.md','--message','checked'];
        const {preview}=await sql(...send);
        expect(store.head('work')!.revision).toBe(1);
        expect(await sql(...send,'--operation',preview.operation,'--confirm',preview.confirm)).toMatchObject({syncedRevision:2});
        expect((await sql('read','agora://work/test')).content).toBe(draftRow.content);
        expect(()=>remoteArgs(['library','save','knowledge/test.md','--file',file])).toThrow();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        store.close();
        vi.unstubAllEnvs();
      }

      for(const retired of ['run','chat','trust','preset','/peer','/review','/compare','/plan-exec']) {
        expect((await execCli([retired,'--socket',socketPath])).code).toBe(1);
      }
      const wtList = await execCli(['worktree', 'list', '--socket', socketPath, '--project', 'p1']);
      expect(wtList.code).toBe(0);
      expect(JSON.parse(wtList.stdout).worktrees).toHaveLength(0);
    } finally {
      await daemon.stop();
      await orch.shutdown();
    }
  });
});

it('exports exactly one selected revision without a daemon, project paths, metadata or remote commands', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agora-board-'));
  const dir = join(home,'workspaces','team');
  mkdirSync(dir,{recursive:true});
  vi.stubEnv('AGORA_HOME',home);
  const org = new AgoraOrchestrator({workspaceId:'team',dbPath:join(dir,'state.sqlite'),providers:{}});
  const command = async (...args:string[]) => {
    let stdout = '', stderr = '';
    const code = await runCli(['board',...args,'--workspace','team'],{
      stdout:s=>{stdout+=s;}, stderr:s=>{stderr+=s;},
    });
    return {stdout,stderr,code};
  };
  try {
    const {store} = org;
    store.upsertProject({projectId:'main', name:'main', rootDir:home, pmAgentId:'main/pm',status:'active'});
    store.createWave({waveId:'wave-1',goal:'review'});
    const {taskId} = store.createTask({waveId:'wave-1',projectId:'main',title:'draft',assignee:'chief',
      acceptanceCriteria:'return a text draft'});
    const write = (scopeId:string,text:string) => store.upsertBoardItem({scopeId, itemId:'notes',
      content:{text,internal:home},updatedBy:'agent:chief'});
    const board = 'wave:wave-1:' + home;
    write('council','different scope');
    write('project:main','another draft');
    write(board,'old');
    write(board,'# 原文\r\n不附元数据');
    const tasks = ['--task',taskId];
    const valid = ['export','notes',...tasks,'--revision','2'];
    expect(JSON.parse((await command('list',...tasks)).stdout)).toEqual([{itemId:'notes',revision:2}]);
    expect(await command(...valid)).toEqual({stdout:'# 原文\r\n不附元数据',stderr:'',code:0});
    expect(await command('export','notes','--project','main','--revision','1')).toMatchObject({stdout:'another draft'});
    expect(await command('export','notes','--scope','council','--revision','1')).toMatchObject({stdout:'different scope'});
    for (const args of [['export','notes',...tasks], [...valid,'--socket','other'], [...valid,'--project','main'],
      ['list','--scope',board], ['export','notes','--revision','2'], ['list','--task','other']])
      expect(await command(...args)).toMatchObject({stdout:'',code:1});
    expect(()=>remoteArgs(['board',...valid])).toThrow();
    write(board,'published later');
    expect(await command(...valid)).toMatchObject({stdout:'',code:1,stderr:expect.stringContaining('重新审阅')});
  } finally { vi.unstubAllEnvs(); await org.shutdown(); rmSync(home,{force:true,recursive:true}); }
});

it('shows source, incomplete coverage and a pinned read command for a search hit', () => {
  const result = {scope:'shared',label:'已发布 · 本机同步版本',sourceId:'guide',version:'123',
    hits:[{path:'knowledge/a b.md',line:2,excerpt:'需要提前申请',ref:'guide@123'}],scanned:2,skipped:1,truncated:true};
  const output = commandReceipt(['library','search','提前'], JSON.stringify(result));
  expect(output).toContain('本机同步版本 · guide · 123');
  expect(output).toContain('已跳过 1');
  expect(output).toContain('部分结果');
  expect(output).toContain('/library read "knowledge/a b.md" --scope shared --ref guide@123');
  expect(remoteArgs(['library','read','knowledge/a b.md','--scope','shared','--ref','guide@123'])).toContain('guide@123');
});
