import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraCoreError,
  AgoraOrchestrator,
  PolicyForbiddenError,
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

  it('supports concurrent multi-writer Git worktrees, conflict detection/resolution, and mandatory post-merge re-acceptance', async () => {
    const repoDir = join(tempDir, 'project-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    writeFileSync(join(repoDir, 'shared.txt'), 'line1\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'initial commit']);

    let concurrentActive = 0;
    let peakConcurrent = 0;
    const mock = new ScriptedMockAdapter({
      onTurn: async ({ turnId, hostSessionId, emit }) => {
        concurrentActive++;
        peakConcurrent = Math.max(peakConcurrent, concurrentActive);
        await new Promise((r) => setTimeout(r, 80));
        concurrentActive--;
        emit({ type: 'message.final', turnId, hostSessionId, text: 'coded in worktree', timestamp: Date.now() });
      },
    });

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-wt',
      dbPath: join(tempDir, 'wt.sqlite'),
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-wt', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-wt', 'p1/pm', 'pm', 'p1', repoDir);
    const w1 = makePrincipal('ws-wt', 'p1/w1', 'worker', 'p1', repoDir);
    const w2 = makePrincipal('ws-wt', 'p1/w2', 'worker', 'p1', repoDir);
    for (const p of [chief, pm1, w1, w2]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.store.upsertProject({ projectId: 'p1', name: 'P1', rootDir: repoDir, pmAgentId: 'p1/pm', status: 'active' });
    orch.boot();

    try {
      const wave = orch.store.createWave({ waveId: 'wv-wt', goal: 'Parallel coding' });
      const t1 = orch.store.createTask({
        taskId: 't-wt-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Feature A',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'merged and verified',
        targetDir: repoDir,
      });
      const t2 = orch.store.createTask({
        taskId: 't-wt-2',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Feature B',
        assignee: 'p1/w2',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'merged and verified',
        targetDir: repoDir,
      });

      // Worker cannot allocate worktree (403); PM allocates two isolated Git worktrees
      expect(() =>
        orch.worktreeManager.createWorktree(w1, 'cmd-w1-forbidden', { projectId: 'p1', taskId: t1.taskId, agentId: 'p1/w1' }),
      ).toThrow(PolicyForbiddenError);

      const wt1 = orch.worktreeManager.createWorktree(pm1, 'cmd-wt1', { projectId: 'p1', taskId: t1.taskId, agentId: 'p1/w1' }).worktree;
      const wt2 = orch.worktreeManager.createWorktree(pm1, 'cmd-wt2', { projectId: 'p1', taskId: t2.taskId, agentId: 'p1/w2' }).worktree;
      expect(wt1.worktreePath).not.toBe(wt2.worktreePath);

      // Both workers run TRULY concurrently because each holds a distinct worktree DirectoryWriteLock!
      const [res1, res2] = await Promise.all([
        orch.dispatchTaskAttempt(t1.taskId, { prompt: 'implement feature A' }),
        orch.dispatchTaskAttempt(t2.taskId, { prompt: 'implement feature B' }),
      ]);
      expect(peakConcurrent).toBe(2);

      // Worker 1 edits & commits in wt1; Worker 2 edits & commits conflicting shared.txt in wt2
      writeFileSync(join(wt1.worktreePath, 'feature-a.txt'), 'A\n', 'utf8');
      writeFileSync(join(wt1.worktreePath, 'shared.txt'), 'line1-from-A\n', 'utf8');
      git(wt1.worktreePath, ['add', '-A']);
      const sha1 = (git(wt1.worktreePath, ['commit', '-m', 'feat A']), git(wt1.worktreePath, ['rev-parse', 'HEAD']));

      writeFileSync(join(wt2.worktreePath, 'feature-b.txt'), 'B\n', 'utf8');
      writeFileSync(join(wt2.worktreePath, 'shared.txt'), 'line1-from-B\n', 'utf8');
      git(wt2.worktreePath, ['add', '-A']);
      const sha2 = (git(wt2.worktreePath, ['commit', '-m', 'feat B']), git(wt2.worktreePath, ['rev-parse', 'HEAD']));

      // Workers submit branch-level artifacts
      const art1 = orch.submitArtifact(w1, 'cmd-art1', {
        taskId: t1.taskId,
        attemptId: res1.attempt.attemptId,
        kind: 'git_commit',
        versionRef: sha1,
        checksPassed: true,
      }).artifact;
      const art2 = orch.submitArtifact(w2, 'cmd-art2', {
        taskId: t2.taskId,
        attemptId: res2.attempt.attemptId,
        kind: 'git_commit',
        versionRef: sha2,
        checksPassed: true,
      }).artifact;

      // PM accepts art1 before merge -> historical audit truth!
      orch.reviewArtifact(pm1, 'cmd-acc-art1', { artifactId: art1.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');

      // Worker cannot merge worktree (403)
      expect(() => orch.worktreeManager.mergeWorktree(w1, 'cmd-w1-merge', { worktreeId: wt1.worktreeId })).toThrow(
        PolicyForbiddenError,
      );

      // PM merges wt1 cleanly -> produces mergeSha1 and triggers new-version re-acceptance on t1!
      const m1 = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-1', {
        worktreeId: wt1.worktreeId,
        postMergeChecksPassed: true,
      });
      expect(m1.merged).toBe(true);
      expect(m1.mergedCommitSha).toBeTruthy();
      expect(m1.reacceptanceArtifacts).toHaveLength(1);
      expect(orch.store.getTask(t1.taskId)?.status).toBe('awaiting_review');
      // Historical art1 stays accepted!
      expect(orch.store.getArtifact(art1.artifactId)?.verdict).toBe('accepted');

      // PM accepts post-merge v1
      orch.reviewArtifact(pm1, 'cmd-acc-m1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'accepted' });
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');

      // PM attempts to merge wt2 without resolution -> detects conflict & keeps repoRoot clean!
      const m2Conflict = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-2-conflict', {
        worktreeId: wt2.worktreeId,
      });
      expect(m2Conflict.merged).toBe(false);
      expect(m2Conflict.conflictedFiles).toEqual(['shared.txt']);
      expect(m2Conflict.worktree.status).toBe('conflict');
      expect(git(repoDir, ['status', '--porcelain'])).toBe('');

      // PM resolves conflict & merges wt2 -> BOTH t1 AND t2 require fresh re-acceptance against mergeSha2!
      const m2 = orch.worktreeManager.mergeWorktree(pm1, 'cmd-merge-2-resolve', {
        worktreeId: wt2.worktreeId,
        resolvedFiles: { 'shared.txt': 'line1-from-A-and-B\n' },
        postMergeChecksPassed: true,
      });
      expect(m2.merged).toBe(true);
      expect(m2.mergedCommitSha).toBeTruthy();
      expect(readFileSync(join(repoDir, 'shared.txt'), 'utf8')).toBe('line1-from-A-and-B\n');
      expect(m2.reacceptanceArtifacts).toHaveLength(2);
      expect(orch.store.getTask(t1.taskId)?.status).toBe('awaiting_review');
      expect(orch.store.getTask(t2.taskId)?.status).toBe('awaiting_review');

      // Stale pre-merge art2 CANNOT finalize t2 anymore!
      expect(() =>
        orch.reviewArtifact(pm1, 'cmd-stale-art2', { artifactId: art2.artifactId, verdict: 'accepted' }),
      ).toThrow(AgoraCoreError);

      // PM re-accepts BOTH new mergeSha2 artifacts -> both tasks succeed!
      for (let i = 0; i < m2.reacceptanceArtifacts.length; i++) {
        orch.reviewArtifact(pm1, `cmd-reacc-${i}`, {
          artifactId: m2.reacceptanceArtifacts[i]!.artifactId,
          verdict: 'accepted',
        });
      }
      expect(orch.store.getTask(t1.taskId)?.status).toBe('succeeded');
      expect(orch.store.getTask(t2.taskId)?.status).toBe('succeeded');

      // Cleanup worktrees cleanly -> unbinds task.targetDir & worker writableRoots (W3)
      const c1 = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-clean-1', { worktreeId: wt1.worktreeId });
      const c2 = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-clean-2', { worktreeId: wt2.worktreeId });
      expect(c1.worktree.status).toBe('removed');
      expect(c2.worktree.status).toBe('removed');
      expect(orch.store.getTask(t1.taskId)?.targetDir).toBe(repoDir);
      expect(orch.store.getPrincipal('p1/w1')?.fileScope.writableRoots).not.toContain(wt1.worktreePath);
      expect(orch.store.getPrincipal('p1/w2')?.fileScope.writableRoots).not.toContain(wt2.worktreePath);
    } finally {
      await orch.shutdown();
    }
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

      // Explicit force=true cleanup is still allowed
      const forced = orch.worktreeManager.cleanupWorktree(pm1, 'cmd-det-clean-force', {
        worktreeId: wt.worktreeId,
        force: true,
      });
      expect(forced.worktree.status).toBe('removed');
      expect(existsSync(wt.worktreePath)).toBe(false);
    } finally {
      await orch.shutdown();
    }
  });

});
