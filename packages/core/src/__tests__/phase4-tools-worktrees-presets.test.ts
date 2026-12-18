import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraOrchestrator,

} from '../index.js';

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

describe('Phase 4: Multi-Writer Worktrees & Collaboration Presets', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-core-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists session checkpoint cwd and never passes stale resumeNativeSessionId after hibernation + Worktree assignment', async () => {
    const repoDir = join(tempDir, 'p1-hib-wt-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'base.txt'), 'v0\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const openedInputs: Array<{ cwd: string; resumeNativeSessionId?: string }> = [];
    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'ok', timestamp: Date.now() });
      },
    });
    const origOpen = mock.openSession.bind(mock);
    mock.openSession = async (input) => {
      openedInputs.push({
        cwd: input.cwd,
        ...(input.resumeNativeSessionId ? { resumeNativeSessionId: input.resumeNativeSessionId } : {}),
      });
      return origOpen(input);
    };

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-hib-wt',
      dbPath: join(tempDir, 'hib-wt.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-hib-wt', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-hib-wt', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-hib-wt', 'p1/w1', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-hib', goal: 'Hibernate then worktree' });
      const task = orch.store.createTask({
        taskId: 't-hib-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Run in root then worktree',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: repoDir,
      });

      // Turn 1 in repoDir, then hibernate idle worker session
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'turn1' });
      const hibernated = await orch.hibernateIdleWorkers(Date.now() + 600_000, 1);
      expect(hibernated).toContain('ws-hib-wt:p1/w1');

      // Assign Worktree on the SAME task after hibernation -> Turn 2 MUST open fresh session in worktree (NO stale resumeNativeSessionId!)
      const wt = orch.worktreeManager.createWorktree(pm1, 'cmd-wt-hib', {
        projectId: 'p1',
        taskId: task.taskId,
        agentId: 'p1/w1',
      }).worktree;

      orch.store.updateTask(task.taskId,{status:'ready'});
      await orch.dispatchTaskAttempt(task.taskId, { prompt: 'turn2' });
      expect(openedInputs).toHaveLength(2);
      expect(openedInputs[0]?.cwd).toBe(repoDir);
      expect(openedInputs[1]?.cwd).toBe(wt.worktreePath);
      expect(openedInputs[1]?.resumeNativeSessionId).toBeUndefined();
    } finally {
      await orch.shutdown();
    }
  });

  it('rejects merge and non-force cleanup when Worktree HEAD is detached or switched off its assigned branch (W2c/W3c)', async () => {
    const repoDir = join(tempDir, 'p1-detached-wt-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'answer.txt'), 'base\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        emit({ type: 'message.final', turnId, hostSessionId, text: 'ok', timestamp: Date.now() });
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-wt-branch-guard',
      dbPath: join(tempDir, 'wt-branch-guard.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-wt-branch-guard', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-wt-branch-guard', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-wt-branch-guard', 'p1/w1', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-det', goal: 'Guard detached HEAD' });
      const task = orch.store.createTask({
        taskId: 't-det-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Worktree branch guard',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: repoDir,
      });
      const wt = orch.worktreeManager.createWorktree(pm1, 'cmd-det-wt', {
        projectId: 'p1',
        taskId: task.taskId,
        agentId: 'p1/w1',
      }).worktree;

      // First clean commit & merge on assigned branch
      writeFileSync(join(wt.worktreePath, 'answer.txt'), 'v1\n', 'utf8');
      git(wt.worktreePath, ['add', 'answer.txt']);
      git(wt.worktreePath, ['commit', '-m', 'v1']);
      orch.store.setSetting('autoTree:'+task.taskId,{id:wt.worktreeId,branch:git(repoDir,['symbolic-ref','HEAD']),approved:git(wt.worktreePath,['rev-parse','HEAD'])});
      const first = orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-1', { worktreeId: wt.worktreeId });
      expect(first.merged).toBe(true);

      // Detach HEAD and commit rework inside worktree
      git(wt.worktreePath, ['switch', '--detach']);
      writeFileSync(join(wt.worktreePath, 'answer.txt'), 'v2-detached\n', 'utf8');
      git(wt.worktreePath, ['add', 'answer.txt']);
      git(wt.worktreePath, ['commit', '-m', 'v2 detached']);
      const detachedSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

      // Merge MUST fail closed with 409 WORKTREE_HEAD_UNBOUND
      expect(() =>
        orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-2', { worktreeId: wt.worktreeId }),
      ).toThrow(/detached|unreadable/i);
      expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(first.mergedCommitSha);

      // Non-force cleanup MUST fail closed and preserve worktree + detached commit
      expect(() =>
        orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-1', { worktreeId: wt.worktreeId }),
      ).toThrow(/detached|unreadable/i);
      expect(existsSync(wt.worktreePath)).toBe(true);
      expect(git(wt.worktreePath, ['rev-parse', 'HEAD'])).toBe(detachedSha);

      // Switching to a different branch MUST also fail closed with 409 WORKTREE_BRANCH_CHANGED
      git(wt.worktreePath, ['switch', '-c', 'rogue-branch']);
      expect(() =>
        orch.worktreeManager.mergeWorktree(pm1, 'cmd-det-merge-3', { worktreeId: wt.worktreeId }),
      ).toThrow(/assigned branch/i);
      expect(() =>
        orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-2', { worktreeId: wt.worktreeId }),
      ).toThrow(/assigned branch/i);

      expect(existsSync(wt.worktreePath)).toBe(true);
    } finally {
      await orch.shutdown();
    }
  });

});
