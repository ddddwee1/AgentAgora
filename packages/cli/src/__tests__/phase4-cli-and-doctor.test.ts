import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator } from '@agora/core';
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

describe('Phase 4 CLI (`doctor`, `library`, `worktree`, `preset`) & `agora_library` MCP', () => {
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
      const { checks } = await runDoctor({});
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(2);
      for (const engine of engines) {
        expect(engine.metadata).toMatchObject({ detected: '47.0.999', isolationCheck: 'session' });
        expect(engine.status).toBe(process.platform === 'darwin' ? 'ok' : 'error');
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('runs the file library, `agora /compare`, `agora worktree`, and MCP `agora_library` end-to-end', async () => {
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
      expect(router.callTool(token,'agora_library',{path:'skills/example/SKILL.md'})).toMatchObject({content:'How to review'});
      expect(() => router.callTool(token,'agora_library',{projectId:'p2'})).toThrow();

      // 4. `agora /compare` & `agora worktree list` via Daemon CLI!
      orch.store.createWave({ waveId: 'wv-cli-p4', goal: 'CLI Presets' });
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
    }
  });
});
