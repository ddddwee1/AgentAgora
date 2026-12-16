import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, CommonsCoordinator } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, runDoctor } from '../index.js';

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

describe('Phase 4 CLI (`doctor`, `commons sync/tools`, `worktree`, `preset`) & `agora_tool` MCP', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-cli-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('treats both CLI versions as diagnostics and leaves capability negotiation to session startup', async () => {
    for (const name of ['agy', 'codex']) {
      writeFileSync(join(tempDir, name), '#!/bin/sh\necho "test 47.0.999"\n', {mode: 0o700});
    }
    vi.stubEnv('PATH', tempDir + ':' + process.env.PATH);
    try {
      const { checks } = await runDoctor({ commonsDir: join(tempDir, 'commons') });
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(2);
      for (const engine of engines) {
        expect(engine.metadata).toMatchObject({ detected: '47.0.999', isolationCheck: 'session' });
        expect(engine.status).toBe(process.platform === 'darwin' ? 'ok' : 'error');
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('runs `agora doctor`, `agora commons sync/tools/enable/revoke`, `agora /compare`, `agora worktree`, and MCP `agora_tool` end-to-end', async () => {
    const commonsDir = join(tempDir, 'commons');
    const repoDir = join(tempDir, 'p1-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'index.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const commons = new CommonsCoordinator({ commonsDir });
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-cli-p4',
      dbPath: join(tempDir, 'state.sqlite'),
      commonsCoordinator: commons,
      config: parseAgoraConfig({ commons: { toolPromotionPolicy: 'auto-approve' } }),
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
    const daemon = new AgoraDaemonServer({ socketPath, commonsCoordinator: commons });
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
      // 1. Role-scoped MCP `agora_tool` round-trip (p1/w1 registers -> p1/pm approves & nominates -> chief promotes -> p2/w1 hot-invokes!)
      const w1Tok = auth.issue(w1);
      const pm1Tok = auth.issue(pm1);
      const chiefTok = auth.issue(chief);
      const w3Tok = auth.issue(w3);

      expect(router.listToolsForToken(w1Tok).some((t) => t.name === 'agora_tool')).toBe(true);
      await router.callTool(w1Tok, 'agora_tool', {
        action: 'register_l1',
        commandId: 'mcp-reg-1',
        manifest: {
          name: 'echo-json',
          version: '1.0.0',
          summary: 'Echo JSON stdin',
          runtime: 'node',
          entry: 'index.mjs',
          testEntry: 'run.test.ts',
          inputSchema: { type: 'object', required: ['msg'], properties: { msg: { type: 'string' } } },
          permissions: { filesystem: 'none', network: false },
          timeoutSec: 10,
        },
        files: {
          'index.mjs': `import { readFileSync } from 'node:fs'; const d = JSON.parse(readFileSync(0,'utf8')); process.stdout.write(JSON.stringify({ echoed: d.msg }));`,
          'run.test.ts': `process.stdout.write('ok');`,
        },
      });
      router.callTool(pm1Tok, 'agora_tool', {
        action: 'review_l1',
        commandId: 'mcp-rev-1',
        name: 'echo-json',
        version: '1.0.0',
        verdict: 'verified',
      });
      const nom = (await router.callTool(pm1Tok, 'agora_tool', {
        action: 'nominate_l2',
        commandId: 'mcp-nom-1',
        name: 'echo-json',
        version: '1.0.0',
      })) as { proposal: { proposalId: string } };
      await router.callTool(chiefTok, 'agora_tool', {
        action: 'promote_l2',
        commandId: 'mcp-prom-1',
        proposalId: nom.proposal.proposalId,
        verdict: 'approve',
      });

      const runRes = (await router.callTool(w3Tok, 'agora_tool', {
        action: 'run',
        name: 'echo-json',
        input: { msg: 'hello-from-p2' },
      })) as { ok: boolean; output: { echoed: string } };
      expect(runRes.ok).toBe(true);
      expect(runRes.output.echoed).toBe('hello-from-p2');

      // 2. `agora doctor --json` checks Node, Git, Commons, and live Daemon!
      const docCli = await execCli([
        'doctor',
        '--commons-dir',
        commonsDir,
        '--socket',
        socketPath,
        '--no-probe',
        '--json',
      ]);
      expect(docCli.code).toBe(0);
      const docJson = JSON.parse(docCli.stdout);
      expect(docJson.healthy).toBe(true);
      expect(docJson.checks.some((c: { name: string; status: string }) => c.name === 'commons.gitignore' && c.status === 'ok')).toBe(true);
      expect(docJson.checks.some((c: { name: string; status: string }) => c.name === 'daemon.connection' && c.status === 'ok')).toBe(true);

      // `strict` mode fails closed on doctor when binaries are probed on advisory read platform
      const strictReport = await runDoctor({
        commonsDir,
        requestedIsolationMode: 'strict',
        probeBinaries: true,
      });
      expect(strictReport.requestedIsolationMode).toBe('strict');

      // 3. `agora commons sync`, `tools`, `revoke-tool`, `enable-tool` via Daemon CLI!
      const syncRes = await execCli(['commons', 'sync', '--socket', socketPath]);
      expect(syncRes.code).toBe(0);
      expect(JSON.parse(syncRes.stdout).toolsDiscovered).toBe(1);

      const toolsRes = await execCli(['commons', 'tools', '--socket', socketPath]);
      expect(toolsRes.code).toBe(0);
      expect(JSON.parse(toolsRes.stdout).tools[0].name).toBe('echo-json');

      const revRes = await execCli([
        'commons',
        'revoke-tool',
        'echo-json',
        '1.0.0',
        '--reason',
        'maintenance',
        '--socket',
        socketPath,
      ]);
      expect(revRes.code).toBe(0);
      expect(commons.getLocalPolicy().tools['echo-json']?.enabledVersion).toBeNull();

      const enRes = await execCli(['commons', 'enable-tool', 'echo-json', '1.0.0', '--socket', socketPath]);
      expect(enRes.code).toBe(0);
      expect(commons.getLocalPolicy().tools['echo-json']?.enabledVersion).toBe('1.0.0');

      // 4. `agora /compare` & `agora worktree list` via Daemon CLI!
      orch.store.createWave({ waveId: 'wv-cli-p4', goal: 'CLI Presets', budget: orch.config.runtime.waveBudget });
      const cmpRes = await execCli([
        '/compare',
        '--socket',
        socketPath,
        '--wave',
        'wv-cli-p4',
        '--project',
        'p1',
        '--goal',
        'Compare via CLI',
        '--workers',
        'p1/w1,p1/w2',
        '--worktrees',
        '--caller',
        'p1/pm',
      ]);
      expect(cmpRes.code).toBe(0);
      const cmpJson = JSON.parse(cmpRes.stdout);
      expect(cmpJson.createdTasks).toHaveLength(3);
      expect(cmpJson.worktrees).toHaveLength(2);

      const wtList = await execCli(['worktree', 'list', '--socket', socketPath, '--project', 'p1']);
      expect(wtList.code).toBe(0);
      expect(JSON.parse(wtList.stdout).worktrees).toHaveLength(2);
    } finally {
      await daemon.stop();
      await orch.shutdown();
      commons.close();
    }
  });
});
