import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import YAML from 'yaml';
import { CodexAppServerAdapter, IsolationRequirementError, type JsonObject, type SpawnFunction, type SpawnedProcessLike } from '@agora/adapters';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import {
  DaemonRpcRequestSchema,
  HEADLESS_EXIT_CODES,
  ReconcileExecuteParamsSchema,
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import {
  AgoraOrchestrator,
  IdempotencyConflictError,
  ManualClock,
  PolicyForbiddenError,
  ReconcileConflictError,
  SimulatedCrashError,
  WorktreeSimulatedCrashError,
  getExecutionIntentMetadata,
  openWorkspace,
} from '../index.js';
import { listDependencyLockfiles } from '../worktree/git.js';
import {
  assertMergeTargetMatchesObligations,
  findPendingMergeReacceptanceForTask,
  getMergeReacceptanceObligations,
  reconcileMergeReacceptanceOnAcceptance,
  requireReacceptance,
  saveMergeReacceptanceObligations,
  upsertMergeReacceptanceObligation,
} from '../worktree/reacceptance.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim();
}

function makeGitWorkspace(options: { yaml?: string; onTurn?: ScriptedTurnHandler } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-')));
  const root = join(dir, 'repo');
  const dbPath = join(dir, 'state.sqlite');
  const configFile = join(root, 'agora.config.yaml');
  mkdirSync(join(root, 'packages/core'), { recursive: true });
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  writeFileSync(
    configFile,
    options.yaml ??
      [
        'projects:',
        '  core:',
        '    rootDir: .',
        '    focusPaths: [packages/core]',
        '    pm: { adapter: codex-app-server, model: lead, effort: high }',
        '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
        '    workers:',
        '      named: { adapter: codex-app-server, model: specialist, effort: max }',
        '  cli:',
        '    rootDir: .',
        '    focusPaths: [packages/cli]',
        '    workers:',
        '      a: { adapter: codex-app-server }',
      ].join('\n') + '\n',
  );
  writeFileSync(join(root, 'README.md'), 'init\n');
  writeFileSync(join(root, 'packages/core/init.txt'), 'core\n');
  writeFileSync(join(root, 'packages/cli/init.txt'), 'cli\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');

  const clock = new ManualClock(1_760_000_000_000);
  let turnHandler: ScriptedTurnHandler =
    options.onTurn ??
    (async (ctx) => {
      clock.advance(10);
      ctx.emit({
        type: 'message.final',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        text: 'ok',
        timestamp: clock.now(),
      });
    });

  const makeProviders = () => {
    const mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
    return {
      mock,
      providers: {
        'codex-app-server': mock,
        'agy-acp': mock,
        'scripted-mock': mock,
      },
    };
  };

  let runtime = makeProviders();
  let org = openWorkspace({
    workspaceId: 'ws-m2',
    rootDir: root,
    dbPath,
    configFile,
    clock,
    providers: runtime.providers,
  });

  onTestFinished(async () => {
    try {
      await org.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return {
    dir,
    root,
    dbPath,
    configFile,
    clock,
    setTurnHandler(fn: ScriptedTurnHandler) {
      turnHandler = fn;
    },
    get mock() {
      return runtime.mock;
    },
    get org() {
      return org;
    },
    async restart() {
      await org.shutdown();
      runtime = makeProviders();
      org = openWorkspace({
        workspaceId: 'ws-m2',
        rootDir: root,
        dbPath,
        configFile,
        clock,
        providers: runtime.providers,
      });
      return org;
    },
  };
}

function makeSimpleEnv(onTurn?: ScriptedTurnHandler) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-m2-core-')));
  const dbPath = join(dir, 'state.sqlite');
  const vaultBaseDir = join(dir, 'vault');
  const clock = new ManualClock(1_760_100_000_000);
  let turnHandler: ScriptedTurnHandler =
    onTurn ??
    (async (ctx) => {
      clock.advance(5);
      ctx.emit({
        type: 'message.final',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        text: 'done',
        timestamp: clock.now(),
      });
    });

  let mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
  const createOrch = () =>
    new AgoraOrchestrator({
      workspaceId: 'ws-core-m2',
      dbPath,
      vaultBaseDir,
      config: parseAgoraConfig({}),
      clock,
      providers: { 'scripted-mock': mock },
    });

  let orch = createOrch();
  const chief: AgentPrincipal = {
    workspaceId: 'ws-core-m2',
    agentId: 'chief',
    role: 'chief',
    projectId: null,
    generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.registerAgent(chief, { engineKind: 'scripted-mock' });
  orch.boot();

  const p1Dir = join(dir, 'p1');
  const p2Dir = join(dir, 'p2');
  const p1Pm = orch.topologyManager.createProject(chief, 'init-p1', {
    projectId: 'p1',
    name: 'P1',
    rootDir: p1Dir,
    engineKind: 'scripted-mock',
  }).pmPrincipal;
  const p2Pm = orch.topologyManager.createProject(chief, 'init-p2', {
    projectId: 'p2',
    name: 'P2',
    rootDir: p2Dir,
    engineKind: 'scripted-mock',
  }).pmPrincipal;
  const w1 = orch.topologyManager.createWorker(p1Pm, 'init-w1', {
    agentId: 'p1/w1',
    engineKind: 'scripted-mock',
  }).worker;

  onTestFinished(async () => {
    try {
      await orch.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return {
    dir,
    dbPath,
    clock,
    chief,
    p1Pm,
    p2Pm,
    w1,
    setTurnHandler(fn: ScriptedTurnHandler) {
      turnHandler = fn;
    },
    get mock() {
      return mock;
    },
    get orch() {
      return orch;
    },
    async restart() {
      await orch.shutdown();
      mock = new ScriptedMockAdapter({ onTurn: (ctx) => turnHandler(ctx) });
      orch = createOrch();
      const boot = orch.boot();
      return { orch, boot };
    },
  };
}

describe('M2 (P0-2) Reliability, Recovery & Declarative Config Isolation', () => {
  describe('1A. Worktree prepare & merge operation intent journal, unknown-state protection and recovery', () => {
    it('persists prepare intent before Git, protects lock across crash/boot, blocks blind retry, and recovers via verified reconciliation', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'parallel prepare crash', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Core work',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'cli',
        title: 'CLI work',
        assignee: 'cli/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });

      // Allocate automatic worktrees cleanly, then force t1 into an unprepared state to test prepare crash!
      await env.org.parallel.advance(wave);
      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      const baseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined });

      // 1) Crash right AFTER persisting intent + lock and BEFORE Git/deps execute
      let crashedIntentId = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'after_intent_before_git' });
        expect.unreachable('Expected WorktreeSimulatedCrashError');
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crashedIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const opBeforeBoot = env.org.store.getWorktreeOperationIntent(crashedIntentId)!;
      expect(opBeforeBoot).toMatchObject({
        operationType: 'prepare',
        worktreeId: wt1.worktreeId,
        taskId: t1.taskId,
        originalBranch: 'refs/heads/' + wt1.branchName,
        originalHeadSha: baseSha,
        targetVersion: baseSha,
        phase: 'prepared_intent',
      });
      expect(env.org.lockManager.inspect(wt1.worktreePath)?.writeGeneration).toBe(opBeforeBoot.writeGeneration);

      // 2) Restart: boot() transitions intent -> unknown, upgrades lock -> reconciliation_protected, pauses task
      const restarted = await env.restart();
      const opAfterBoot = restarted.store.getWorktreeOperationIntent(crashedIntentId)!;
      expect(opAfterBoot.phase).toBe('unknown');
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');
      expect(restarted.store.getTask(t1.taskId)?.status).toBe('paused');

      // 3) Blind retry / dispatch / cleanup MUST be rejected while unknown!
      await expect(restarted.parallel.prepareTask(t1.taskId)).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      const pm = restarted.store.getPrincipal('core/pm')!;
      expect(() =>
        restarted.worktreeManager.cleanupWorktree(pm, 'cmd-cleanup-blocked', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|WORKTREE_OPERATION_UNKNOWN/i);

      // 4) Stale writeGeneration is rejected
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-stale', {
          intentId: crashedIntentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: opAfterBoot.writeGeneration + 99,
        }),
      ).toThrow(/writeGeneration/i);

      // 5) Observe reports clean pre-operation Git state; confirm_aborted releases protected lock
      const obs = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-obs', {
        intentId: crashedIntentId,
        action: 'observe',
      });
      expect(obs.lockReleased).toBe(false);
      expect(obs.inspection.git.matchesOriginalHead).toBe(true);
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');

      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-abort', {
        intentId: crashedIntentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: opAfterBoot.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.intent.phase).toBe('reconciled');
      expect(restarted.lockManager.inspect(wt1.worktreePath)).toBeNull();

      // 6) Now unpause and verify prepare mutating dirty tree enters unknown + reconciliation_protected instead of releasing lock!
      restarted.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
      await expect(
        restarted.parallel.prepareTask(t1.taskId, {
          installDeps: async (dir) => {
            writeFileSync(join(dir, 'mutated-by-install.txt'), 'dirty');
          },
        }),
      ).rejects.toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

      const dirtyOp = restarted.worktreeManager
        .listWorktreeOperations({ worktreeId: wt1.worktreeId })
        .find((o) => o.phase === 'unknown')!;
      expect(dirtyOp).toBeTruthy();
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');
      // confirm_aborted MUST refuse until dirty file is cleaned!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-dirty-refuse', {
          intentId: dirtyOp.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: dirtyOp.writeGeneration,
        }),
      ).toThrow(/clean pre-operation/i);
      // Clean up manually, then confirm_aborted succeeds and fresh prepare succeeds!
      rmSync(join(wt1.worktreePath, 'mutated-by-install.txt'));
      const rec2 = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-dirty-ok', {
        intentId: dirtyOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: dirtyOp.writeGeneration,
      });
      expect(rec2.lockReleased).toBe(true);
      await restarted.parallel.prepareTask(t1.taskId);
      expect(restarted.parallel.state(t1.taskId)?.prepared).toBe(baseSha);
      expect(t2.taskId).toBeTruthy();
    });

    it('persists merge intent before Git, survives crash after Git commit without losing lock/state, blocks blind retry, and settles on verified confirm_completed', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'merge crash recovery', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Core feature',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'cli',
        title: 'CLI sibling',
        assignee: 'cli/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      await env.org.parallel.advance(wave);
      env.org.cancelTask('user:op', 'cancel-t2', t2.taskId);

      const wt1 = env.org.store.getWorktreeRecord(env.org.parallel.state(t1.taskId)!.id)!;
      const originalRootHead = git(env.root, 'rev-parse', 'HEAD');
      writeFileSync(join(wt1.worktreePath, 'packages/core/feature.txt'), 'hello m2\n');
      git(wt1.worktreePath, 'add', 'packages/core/feature.txt');
      git(wt1.worktreePath, 'commit', '-m', 'core feature');
      const approvedSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');

      const auto1 = env.org.parallel.state(t1.taskId)!;
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, approved: approvedSha });
      env.org.store.updateTask(t1.taskId, { status: 'pending' });

      // Simulate crash RIGHT AFTER `git merge` landed on disk and BEFORE SQLite settlement commits!
      const pm = env.org.store.getPrincipal('core/pm')!;
      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-1', {
          worktreeId: wt1.worktreeId,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable('Expected WorktreeSimulatedCrashError');
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      // Git already merged on disk, while SQLite worktree is still `active` and lock + intent persist!
      const mergedDiskHead = git(env.root, 'rev-parse', 'HEAD');
      expect(mergedDiskHead).not.toBe(originalRootHead);
      expect(env.org.store.getWorktreeRecord(wt1.worktreeId)?.status).toBe('active');
      expect(env.org.lockManager.inspect(env.root)?.intentId).toBe(mergeIntentId);

      // Restart -> boot recovers intent to `unknown` and lock to `reconciliation_protected`, does NOT auto-rollback Git!
      const restarted = await env.restart();
      expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedDiskHead);
      const recoveredOp = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(recoveredOp).toMatchObject({
        operationType: 'merge',
        worktreeId: wt1.worktreeId,
        originalBranch: 'refs/heads/dev',
        originalHeadSha: originalRootHead,
        approvedSha,
        phase: 'unknown',
      });
      expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // Blind retry (same OR different commandId) MUST fail cleanly without touching Git!
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-1', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|reconcile/i);
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-2', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|reconcile/i);

      // Wrong reconciliation action `confirm_aborted` MUST be rejected because merge already landed!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-wrong-abort', {
          intentId: mergeIntentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: recoveredOp.writeGeneration,
        }),
      ).toThrow(/pre-operation/i);

      // Inspection detects completed merge; `confirm_completed` settles worktree, releases lock, and schedules [VERIFY_MERGE]!
      const inspection = restarted.worktreeManager.inspectWorktreeOperation(mergeIntentId);
      expect(inspection.git.branchMergedIntoHead).toBe(true);
      expect(inspection.suggestedAction).toBe('confirm_completed');

      const settled = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-confirm-merge', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: recoveredOp.writeGeneration,
      });
      expect(settled.lockReleased).toBe(true);
      expect(settled.intent.phase).toBe('reconciled');
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.store.getWorktreeRecord(wt1.worktreeId)).toMatchObject({
        status: 'merged',
        mergedIntoCommitSha: mergedDiskHead,
      });
      expect(restarted.parallel.state(t1.taskId)?.verify).toBe(mergedDiskHead);
      expect(restarted.store.getTask(t1.taskId)?.status).toBe('ready');
    });

    it('keeps lock reconciliation_protected when merge fails without a verifiable clean conflict abort', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'merge unknown error', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Conflict task',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-create-1', {
        projectId: 'core',
        taskId: t1.taskId,
        agentId: 'core/pm',
      });
      // Delete the branch ref after creation -> git merge fails without MERGE_HEAD / conflicted files!
      // Instead simulate by creating a conflicting file AND making repoRoot un-mergeable via untracked collision!
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'from worktree\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'add clash');
      // Place an untracked file with the same name in repoRoot -> git merge refuses with non-conflict error (0 unmerged files)!
      writeFileSync(join(env.root, 'clash.txt'), 'untracked local user file\n');

      expect(() =>
        env.org.worktreeManager.mergeWorktree(pm, 'merge-untracked-clash', { worktreeId: wt.worktreeId }),
      ).toThrow(/WORKTREE_OPERATION_UNKNOWN|verifiable/i);

      const unknownOp = env.org.worktreeManager
        .listWorktreeOperations({ worktreeId: wt.worktreeId })
        .find((o) => o.phase === 'unknown')!;
      expect(unknownOp).toBeTruthy();
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // Remove blocking untracked file, inspect, confirm_aborted -> lock releases cleanly!
      rmSync(join(env.root, 'clash.txt'));
      const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-untracked', {
        intentId: unknownOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: unknownOp.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
    });
  });

  describe('1B. Unified reconciliation.completed event (with legacy reconciliation.resolved compatibility)', () => {
    it('retires ephemeral workers online on reconciliation.completed and remains backward-compatible with reconciliation.resolved', async () => {
      const env = makeSimpleEnv();
      const wave1 = env.orch.store.createWave({ waveId: 'wv-rec-1', goal: 'online retire', budget: env.orch.config.runtime.waveBudget });
      env.orch.ensureRequestedWorkers(wave1.waveId, env.p1Pm, ['p1/temp1']);
      const task1 = env.orch.store.createTask({
        taskId: 't-rec-1',
        waveId: wave1.waveId,
        projectId: 'p1',
        title: 'Crash task',
        assignee: 'p1/temp1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });

      env.setTurnHandler(async (ctx) => {
        ctx.emit({
          type: 'turn.failed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code: 'UNKNOWN',
          message: 'dropped',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: env.clock.now(),
        });
      });

      const res = await env.orch.dispatchTaskAttempt(task1.taskId, { prompt: 'do work' });
      expect(res.executionIntent.status).toBe('needs_reconciliation');

      // Cancel wave: ephemeral worker MUST stay active while reconciliation intent is unresolved!
      env.orch.store.updateWave(wave1.waveId, { status: 'cancelled', cancelledByUser: true });
      env.orch.retireTemporary(wave1.waveId);
      expect(env.orch.store.getPrincipal('p1/temp1')?.active).toBe(true);

      // Observe stopped_clean -> reconcile(abort) emits `reconciliation.completed` -> online microtask retires p1/temp1!
      env.orch.reconciliationManager.reconcile('user:op', 'obs-1', {
        intentId: res.executionIntent.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_clean',
      });
      env.orch.reconciliationManager.reconcile('user:op', 'abort-1', {
        intentId: res.executionIntent.intentId,
        action: 'abort',
        expectedWriteGeneration: res.executionIntent.writeGeneration,
      });

      // Flush microtask queue
      await Promise.resolve();
      await Promise.resolve();

      const completedEvents = env.orch.store.listEventsAfter(0).filter((e) => e.eventType === 'reconciliation.completed');
      expect(completedEvents.length).toBeGreaterThanOrEqual(1);
      expect(env.orch.store.getPrincipal('p1/temp1')).toMatchObject({ active: false, generation: 2 });

      // Backward compatibility: legacy `reconciliation.resolved` event ALSO triggers online retireTemporary!
      const wave2 = env.orch.store.createWave({ waveId: 'wv-rec-2', goal: 'legacy event', budget: env.orch.config.runtime.waveBudget });
      env.orch.ensureRequestedWorkers(wave2.waveId, env.p1Pm, ['p1/temp2']);
      env.orch.store.updateWave(wave2.waveId, { status: 'cancelled', cancelledByUser: true });
      expect(env.orch.store.getPrincipal('p1/temp2')?.active).toBe(true);

      env.orch.store.appendEvent('reconciliation.resolved', { intentId: 'legacy-ei', taskId: 'legacy-t' });
      await Promise.resolve();
      await Promise.resolve();
      expect(env.orch.store.getPrincipal('p1/temp2')).toMatchObject({ active: false, generation: 2 });
    });
  });

  describe('2. Reliable transactional inbox delivery (replacing read-and-burn)', () => {
    it('writes channel message and inbox in one SQLite transaction, rolls back pre-dispatch failures, preserves unknown on crash/outcomeUnknown, and enforces generation & scope isolation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-inbox', goal: 'inbox durability', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-inbox-1',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Inbox task',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });

      // 1) Atomic same-transaction write of channel message + queued inbox delivery for both target and manager
      const sent = await env.orch.intervene('user:op', 'p1/w1', 'keep-tests');
      expect(sent.status).toBe('next_turn');
      expect(sent.managerNotified).toBe('p1/pm');
      const w1Row = env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')!;
      expect(w1Row).toMatchObject({
        messageId: sent.messageId,
        recipientAgentId: 'p1/w1',
        generation: 1,
        scope: 'project:p1',
        status: 'queued',
        turnLease: null,
      });
      expect(env.orch.store.listChannelMessages('project:p1').some((m) => m.messageId === sent.messageId)).toBe(true);
      const pmRows = env.orch.store.listInboxDeliveries({ recipientAgentId: 'p1/pm', status: 'queued' });
      expect(pmRows).toHaveLength(1);
      expect(pmRows[0]!.scope).toBe('project:p1');

      // 2) Pre-dispatch crash (`after_execution_intent_before_dispatch`) -> leased -> boot() rolls back to `queued`!
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, {
          prompt: 'attempt-1',
          crashPoint: 'after_execution_intent_before_dispatch',
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('leased');

      const r1 = await env.restart();
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });
      // Reconcile the pre-dispatch crashed intent so task returns to ready
      const eiPre = r1.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
      r1.orch.reconciliationManager.reconcile('user:op', 'rec-pre', {
        intentId: eiPre.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiPre.writeGeneration,
      });

      // 3) Pre-dispatch openSession failure -> rolls back to `queued` immediately!
      const origOpen = env.mock.openSession.bind(env.mock);
      env.mock.openSession = async () => {
        throw new Error('session open failed before startTurn');
      };
      await expect(r1.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-open-fail' })).rejects.toThrow(
        'session open failed',
      );
      env.mock.openSession = origOpen;
      expect(r1.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // 4) Post-dispatch crash (`after_dispatch_before_result`) -> boot() marks `unknown` (NEVER lost, NEVER burnt)!
      r1.orch.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
      await expect(
        r1.orch.dispatchTaskAttempt(task.taskId, {
          prompt: 'attempt-crash-mid',
          crashPoint: 'after_dispatch_before_result',
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      const r2 = await env.restart();
      const afterMidCrash = r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')!;
      expect(afterMidCrash.status).toBe('unknown');
      expect(afterMidCrash.turnLease).toBeTruthy();

      // Reconcile as stopped_clean + retry-clean -> requeues `unknown` back to `queued`!
      const eiMid = r2.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;
      r2.orch.reconciliationManager.reconcile('user:op', 'obs-mid', {
        intentId: eiMid.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_clean',
      });
      r2.orch.reconciliationManager.reconcile('user:op', 'retry-mid', {
        intentId: eiMid.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiMid.writeGeneration,
      });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // 5) executionOutcomeUnknown -> preserves `unknown` without confirming!
      env.setTurnHandler(async (ctx) => {
        ctx.emit({
          type: 'turn.failed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code: 'STREAM_DROP',
          message: 'dropped',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: env.clock.now(),
        });
      });
      await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-unknown' });
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('unknown');

      // Requeue explicitly via operator recovery, reconcile task, then complete cleanly -> `confirmed`!
      const eiUnk = r2.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;
      r2.orch.reconciliationManager.reconcile('user:op', 'obs-unk', {
        intentId: eiUnk.intentId,
        action: 'observe',
        confirmedStopEvidence: 'stopped_partial',
      });
      r2.orch.reconciliationManager.reconcile('user:op', 'retry-unk', {
        intentId: eiUnk.intentId,
        action: 'retry-clean',
        expectedWriteGeneration: eiUnk.writeGeneration,
      });
      // stopped_partial did NOT auto-requeue; operator explicitly requeues!
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('unknown');
      r2.orch.store.requeueInboxDelivery(sent.messageId, 'p1/w1');
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('queued');

      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'completed',
          timestamp: env.clock.now(),
        });
      });
      const completed = await r2.orch.dispatchTaskAttempt(task.taskId, { prompt: 'attempt-ok' });
      expect(seenPrompts.at(-1)).toContain('[human_override] keep-tests');
      expect(r2.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'confirmed',
        turnLease: completed.attempt.turnId,
      });

      // 6) Generation isolation: bump p1/w1 generation from 1 -> 2; gen=1 message MUST NOT be delivered to gen=2!
      const staleMsg = await r2.orch.intervene('user:op', 'p1/w1', 'gen-1-only');
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'p1/w1')?.generation).toBe(1);
      r2.orch.store.bumpPrincipalGeneration('p1/w1');
      expect(r2.orch.store.getPrincipal('p1/w1')?.generation).toBe(2);

      const task2 = r2.orch.store.createTask({
        taskId: 't-inbox-gen2',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Gen2 task',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      await r2.orch.dispatchTaskAttempt(task2.taskId, { prompt: 'gen2-prompt' });
      expect(seenPrompts.at(-1)).not.toContain('gen-1-only');
      expect(r2.orch.store.getInboxDelivery(staleMsg.messageId, 'p1/w1')?.status).toBe('queued');

      // 7) Scope isolation: enqueue `council` and unauthorized `project:p2` messages to `p1/pm`!
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-council-pm',
        recipientAgentId: 'p1/pm',
        generation: 1,
        scope: 'council',
        body: '[council_only] sync-contract',
      });
      r2.orch.store.enqueueInboxDelivery({
        messageId: 'msg-cross-proj',
        recipientAgentId: 'p1/pm',
        generation: 1,
        scope: 'project:p2',
        body: '[p2_leak] forbidden',
      });

      const pmTask = r2.orch.store.createTask({
        taskId: 't-pm-scope',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'PM project task',
        assignee: 'p1/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      await r2.orch.dispatchTaskAttempt(pmTask.taskId, { prompt: 'pm-project-work' });
      const pmTaskPrompt = seenPrompts.at(-1)!;
      // p1/pm receives its own project:p1 notice, NEVER `council` and NEVER `project:p2`!
      expect(pmTaskPrompt).toContain('[human_override to p1/w1] keep-tests');
      expect(pmTaskPrompt).not.toContain('sync-contract');
      expect(pmTaskPrompt).not.toContain('forbidden');
      expect(r2.orch.store.getInboxDelivery('msg-council-pm', 'p1/pm')?.status).toBe('queued');
      expect(r2.orch.store.getInboxDelivery('msg-cross-proj', 'p1/pm')?.status).toBe('queued');

      // Now run a `council` coordination turn for `p1/pm` -> delivers `council`, STILL blocks unauthorized `project:p2`!
      await r2.orch.dispatchCoordinationTurn('p1/pm', {
        waveId: wave.waveId,
        scope: 'council',
        prompt: '[COORD:EXTERNAL_DEP] check',
      });
      const councilPrompt = seenPrompts.at(-1)!;
      expect(councilPrompt).toContain('sync-contract');
      expect(councilPrompt).not.toContain('forbidden');
      expect(r2.orch.store.getInboxDelivery('msg-council-pm', 'p1/pm')?.status).toBe('confirmed');
      expect(r2.orch.store.getInboxDelivery('msg-cross-proj', 'p1/pm')?.status).toBe('queued');
    });

    it('handles live steerTurn reliably without race-burning rejected steers or losing unknown outcomes', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-steer', goal: 'live steer', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-steer',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Steer target',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });

      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((r) => {
        releaseTurn = r;
      });
      let turnStarted!: () => void;
      const startedGate = new Promise<void>((r) => {
        turnStarted = r;
      });

      env.setTurnHandler(async (ctx) => {
        turnStarted();
        await turnGate;
        ctx.emit({
          type: 'message.final',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          text: 'finished',
          timestamp: env.clock.now(),
        });
      });

      // Mock steerTurn rejecting AFTER the turn already completes!
      let rejectSteer!: () => void;
      const steerGate = new Promise<void>((r) => {
        rejectSteer = r;
      });
      env.mock.steerTurn = async () => {
        await steerGate;
        return 'rejected';
      };

      const turnPromise = env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'running' });
      await startedGate;
      const steerPromise = env.orch.intervene('user:op', 'p1/w1', 'late-steer-rejected');

      // Complete the running turn BEFORE steerTurn resolves `'rejected'`!
      releaseTurn();
      await turnPromise;
      rejectSteer();
      const steerRes = await steerPromise;

      expect(steerRes.status).toBe('next_turn');
      // Because two-step `steer-pending:` lease isolated it from turn completion, it MUST NOT be falsely confirmed!
      expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });
    });
  });

  describe('3. F5: Cut runtime model YAML writeback & promote default inherit vs explicit pin', () => {
    it('prevents runtime models.select (user and actor) from leaking into YAML on projectChanged or configure', async () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const pm = env.org.store.getPrincipal('core/pm')!;
      const cliPm = env.org.store.getPrincipal('cli/pm')!;

      // Switch models at runtime:
      // 1) User selects runtime override for core/pm (which has declared YAML pm)
      env.org.models.select('core/pm', { adapter: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' });
      // 2) Chief (actor) selects runtime override for cli/pm (which has NO declared YAML pm!)
      env.org.models.select('cli/pm', { adapter: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' }, chief);
      // 3) User selects runtime override for core/named (which has declared YAML worker)
      env.org.models.select('core/named', { adapter: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' });

      const yamlAfterSelect = readFileSync(env.configFile, 'utf8');
      expect(yamlAfterSelect).not.toContain('gemini-4-neon-low');
      expect(yamlAfterSelect).not.toContain('gemini-4-carbon-medium');
      expect(yamlAfterSelect).not.toContain('gemini-4-neon-high');

      // Trigger projectChanged on BOTH projects via permanent worker add!
      env.org.topologyManager.createWorker(pm, 'add-core-w2', { agentId: 'core/w2' });
      env.org.topologyManager.createWorker(cliPm, 'add-cli-b', { agentId: 'cli/b' });

      const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
        projects: Record<string, { pm?: Record<string, unknown>; workers?: Record<string, Record<string, unknown>> }>;
      };

      // Declared YAML stays completely unpolluted by runtime switches!
      expect(parsed.projects.core?.pm).toEqual({ adapter: 'codex-app-server', model: 'lead', effort: 'high' });
      expect(parsed.projects.core?.workers?.named).toEqual({ adapter: 'codex-app-server', model: 'specialist', effort: 'max' });
      expect(parsed.projects.core?.workers?.w2).toEqual({ adapter: 'codex-app-server' });
      expect(parsed.projects.cli?.pm).toBeUndefined();
      expect(parsed.projects.cli?.workers?.b).toEqual({ adapter: 'codex-app-server' });

      // Trigger team.configure (rename project) -> still NEVER leaks runtime override to YAML!
      env.org.team.configure(chief, 'rename-core', 'projects: { core: { name: CoreRenamed } }', false);
      const yamlAfterConfigure = readFileSync(env.configFile, 'utf8');
      expect(yamlAfterConfigure).not.toContain('gemini-4-neon-low');
      expect(yamlAfterConfigure).not.toContain('gemini-4-neon-high');

      // SQLite still retains effective runtime overrides + config version/fingerprint across refresh & restart!
      expect(env.org.store.getSetting<number>('config.version')).toBeGreaterThanOrEqual(2);
      expect(env.org.store.getSetting<string>('config.fingerprint')).toMatch(/^[a-f0-9]{64}$/);
      env.org.models.refresh();
      expect(env.org.models.list().find((m) => m.agentId === 'core/pm')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-neon-low',
        effort: 'low',
      });
      expect(env.org.models.list().find((m) => m.agentId === 'cli/pm')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-carbon-medium',
        effort: 'medium',
      });

      const restarted = await env.restart();
      expect(restarted.models.list().find((m) => m.agentId === 'core/pm')?.model).toBe('gemini-4-neon-low');
      // Inherit cleanly reverts back to original YAML declaration!
      restarted.models.select('core/pm', 'inherit');
      expect(restarted.models.list().find((m) => m.agentId === 'core/pm')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'lead',
        effort: 'high',
      });
    });

    it('defaults promote to inheriting declared config and only writes YAML override on explicit persistRuntimeModel/pinRuntimeModel', async () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const pm = env.org.store.getPrincipal('core/pm')!;
      const wave = env.org.store.createWave({ goal: 'ephemeral helpers', budget: env.org.config.runtime.waveBudget });

      env.org.ensureRequestedWorkers(wave.waveId, pm, ['core/h-default', 'core/h-persist', 'core/h-pin'], {
        'core/h-default': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
        'core/h-persist': { engineKind: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' },
        'core/h-pin': { engineKind: 'agy-acp', model: 'gemini-4-neon-medium', effort: 'medium' },
      });
      // Also apply runtime `models.select` on h-default before promoting!
      env.org.models.select('core/h-default', { adapter: 'agy-acp', model: 'gemini-4-hydrogen-low', effort: 'low' });

      // 1) Default promote -> inherits declarative project/workspace worker config (NO runtime leak into YAML!)
      const pDef = env.org.team.promote(chief, 'core/h-default');
      expect(pDef).toMatchObject({ tenure: 'persistent', ownerWaveId: null });
      expect(env.org.models.list().find((m) => m.agentId === 'core/h-default')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'projectWorker',
        effort: 'max',
      });

      // 2) Explicit persistRuntimeModel: true -> writes runtime model into YAML
      env.org.team.promote(chief, 'core/h-persist', { persistRuntimeModel: true });
      // 3) Explicit pinRuntimeModel: true -> alias writes runtime model into YAML
      env.org.team.promote(chief, 'core/h-pin', { pinRuntimeModel: true });

      const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
        projects: { core: { workers: Record<string, Record<string, unknown>> } };
      };
      expect(parsed.projects.core.workers['h-default']).toEqual({ adapter: 'codex-app-server' });
      expect(parsed.projects.core.workers['h-persist']).toEqual({
        adapter: 'agy-acp',
        model: 'gemini-4-carbon-high',
        effort: 'high',
      });
      expect(parsed.projects.core.workers['h-pin']).toEqual({
        adapter: 'agy-acp',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
      });

      // Restart preserves both inherited and pinned members deterministically!
      const restarted = await env.restart();
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-default')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'projectWorker',
        effort: 'max',
      });
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-persist')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-carbon-high',
        effort: 'high',
      });
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-pin')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
      });
    });
  });

  describe('4. M2 R2 Fault Regression Suite (P0-1..2, P1-1..8, P2-1..3)', () => {
    function createFakeCodexSpawn(
      onMessage: (conn: { send(m: JsonObject): void; exit(code?: number): void }, msg: JsonObject) => void,
    ): SpawnFunction {
      return () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const raw = Object.assign(new EventEmitter(), {
          pid: 88_888,
          stdin,
          stdout,
          stderr,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill(signal: NodeJS.Signals | number = 'SIGTERM') {
            if (raw.exitCode !== null || raw.signalCode !== null) return false;
            raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
            queueMicrotask(() => {
              stdout.end();
              stderr.end();
              raw.emit('exit', null, raw.signalCode);
            });
            return true;
          },
        });
        const conn = {
          send: (message: JsonObject) => {
            stdout.write(`${JSON.stringify(message)}\n`);
          },
          exit: (code = 0) => {
            if (raw.exitCode !== null) return;
            raw.exitCode = code;
            stdout.end();
            stderr.end();
            raw.emit('exit', code, null);
          },
        };
        const rl = createInterface({ input: stdin, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          onMessage(conn, JSON.parse(trimmed) as JsonObject);
        });
        return raw as unknown as SpawnedProcessLike;
      };
    }

    it('[P0-1] blocks immediate and post-restart dispatch on manual worktrees with unknown merge without starting provider or mutating source HEAD/index, and protects autoCommit source dir', async () => {
      let providerStarts = 0;
      const env = makeGitWorkspace({
        onTurn: async (ctx) => {
          providerStarts++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ran', timestamp: 1 });
        },
      });
      const wave = env.org.store.createWave({ goal: 'manual wt unknown', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Manual worktree task',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'manual-wt-create', {
        projectId: 'core',
        taskId: t1.taskId,
        agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'manual worktree change\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'manual change');
      const srcHeadBefore = git(wt.worktreePath, 'rev-parse', 'HEAD');
      const srcTreeBefore = git(wt.worktreePath, 'write-tree');

      // Untracked collision in repoRoot forces merge into `unknown`!
      writeFileSync(join(env.root, 'clash.txt'), 'local untracked\n');
      let mergeErr: unknown;
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'manual-merge-clash', { worktreeId: wt.worktreeId });
      } catch (err) {
        mergeErr = err;
      }
      expect(mergeErr).toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

      // Both repoRoot AND source worktree directory locks are reconciliation_protected!
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
      expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

      // 1) Immediate dispatch MUST be rejected without launching provider or changing source HEAD/index!
      await expect(env.org.dispatchTaskAttempt(t1.taskId, { prompt: 'immediate write' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
      expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(srcHeadBefore);
      expect(git(wt.worktreePath, 'write-tree')).toBe(srcTreeBefore);
      expect(git(wt.worktreePath, 'status', '--porcelain')).toBe('');

      // 2) Restart -> boot pauses the manual worktree task AND keeps BOTH locks protected!
      const restarted = await env.restart();
      expect(restarted.store.getTask(t1.taskId)).toMatchObject({ status: 'paused', prePauseStatus: 'ready' });
      expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
      expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

      // Even if manually unpaused while intent is unknown, dispatch MUST still reject before starting provider!
      restarted.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
      await expect(restarted.dispatchTaskAttempt(t1.taskId, { prompt: 'post-restart write' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
      expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(srcHeadBefore);
      expect(git(wt.worktreePath, 'write-tree')).toBe(srcTreeBefore);

      // Reconcile clean abort -> releases BOTH locks, then verify autoCommit also locks source dir in Phase 1!
      rmSync(join(env.root, 'clash.txt'));
      const unknownOp = restarted.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'manual-rec-abort', {
        intentId: unknownOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: unknownOp.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();

      // Phase 1 autoCommit source-dir protection: crash after intent before git -> source dir is locked!
      writeFileSync(join(wt.worktreePath, 'dirty-for-autocommit.txt'), 'pending\n');
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'manual-autocommit-lock', {
          worktreeId: wt.worktreeId,
          autoCommitMessage: 'auto commit dirty',
          crashPoint: 'after_intent_before_git',
        }),
      ).toThrow(WorktreeSimulatedCrashError);
      expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('held');
      await expect(restarted.dispatchTaskAttempt(t1.taskId, { prompt: 'during autocommit' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
    });

    it('[P0-2] never confirms unconfirmed queued/pre-ack live steers on turn completion; requeues unsent steers and preserves unknown outcomes', async () => {
      // A. Provider returning 'queued' (no native confirmation) MUST NEVER be confirmed when turn completes!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-p02-q', goal: 'queued steer', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-p02-q', waveId: wave.waveId, projectId: 'p1', title: 'Q', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: join(env.dir, 'p1'),
        });
        let releaseTurn!: () => void;
        const turnGate = new Promise<void>((r) => { releaseTurn = r; });
        let started!: () => void;
        const startedGate = new Promise<void>((r) => { started = r; });
        env.setTurnHandler(async (ctx) => {
          started();
          await turnGate;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
        });
        env.mock.steerTurn = async () => 'queued';

        const turnP = env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run' });
        await startedGate;
        const steerRes = await env.orch.intervene('user:op', 'p1/w1', 'unconfirmed-queued-steer');
        expect(steerRes.status).toBe('unknown');
        releaseTurn();
        await turnP;
        // Original turn completed, yet unconfirmed 'queued' steer MUST remain 'unknown', NEVER 'confirmed'!
        expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/w1')?.status).toBe('unknown');
      }

      // B. Real CodexAppServerAdapter: pre-ack steer + buffered turn/completed arrives first -> requeued to 'queued' & delivered next turn!
      {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-p02-codex-')));
        let turnNum = 0;
        let releaseFirstAck!: () => void;
        const firstAckGate = new Promise<void>((r) => { releaseFirstAck = r; });
        let firstStartSent!: () => void;
        const firstStartSentGate = new Promise<void>((r) => { firstStartSent = r; });
        const promptsSeen: string[] = [];

        const spawnFn = createFakeCodexSpawn((conn, msg) => {
          if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
          else if (msg.method === 'thread/start') conn.send({ id: msg.id, result: { thread: { id: 'thr-p02' } } });
          else if (msg.method === 'turn/start') {
            turnNum++;
            const inputArr = (msg.params as { input?: Array<{ text?: string }> })?.input ?? [];
            promptsSeen.push(inputArr.map((x) => x.text ?? '').join('\n'));
            if (turnNum === 1) {
              firstStartSent();
              // Buffered terminal arrives BEFORE turn/start ack!
              conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'ct-1', status: 'completed' } } });
              void firstAckGate.then(() => {
                conn.send({ id: msg.id, result: { turn: { id: 'ct-1' } } });
              });
            } else if (turnNum === 2) {
              // Delayed turn/steer RPC error on turn 2!
              void firstAckGate.then(() => {
                conn.send({ id: msg.id, result: { turn: { id: 'ct-2' } } });
              });
            } else {
              conn.send({ id: msg.id, result: { turn: { id: `ct-${turnNum}` } } });
              conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: `ct-${turnNum}`, status: 'completed' } } });
            }
          } else if (msg.method === 'turn/steer') {
            conn.send({ id: msg.id, error: { code: -32001, message: 'steer rejected' } });
            conn.send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'ct-2', status: 'completed' } } });
          }
        });

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: 'ws-p02-codex',
          dbPath: join(dir, 'state.sqlite'),
          config: parseAgoraConfig({}),
          clock: new ManualClock(),
          providers: { 'codex-app-server': codex },
        });
        onTestFinished(async () => {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        });
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const chief: AgentPrincipal = {
          workspaceId: 'ws-p02-codex', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const pm = orch.topologyManager.createProject(chief, 'p1', { projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server' }).pmPrincipal;
        orch.topologyManager.createWorker(pm, 'w1', { agentId: 'p1/w1', engineKind: 'codex-app-server' });

        const wave = orch.store.createWave({ waveId: 'wv-c', goal: 'codex steer', budget: orch.config.runtime.waveBudget });
        const t1 = orch.store.createTask({
          taskId: 't-c1', waveId: wave.waveId, projectId: 'p1', title: 'C1', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        const turn1P = orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn-1' });
        await firstStartSentGate;
        // Pre-ack steer while turn/start hasn't acked yet; buffered turn/completed wins!
        const steer1P = orch.intervene('user:op', 'p1/w1', 'must-not-be-lost-buffered');
        releaseFirstAck();
        const [res1, steer1] = await Promise.all([turn1P, steer1P]);
        expect(res1.terminalEvent.type).toBe('turn.completed');
        expect(steer1.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'p1/w1')?.status).toBe('queued');

        // Next turn (turn 2) delivers steer1, and a delayed turn/steer RPC rejection on turn 2 ALSO requeues steer2!
        const t2 = orch.store.createTask({
          taskId: 't-c2', waveId: wave.waveId, projectId: 'p1', title: 'C2', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });
        const turn2P = orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn-2' });
        // Wait briefly for turn 2 to enter dispatched state, then steer (triggers RPC error on turn/steer)
        await new Promise((r) => setTimeout(r, 20));
        const steer2 = await orch.intervene('user:op', 'p1/w1', 'must-not-be-lost-rpc-rej');
        const res2 = await turn2P;
        expect(res2.terminalEvent.type).toBe('turn.completed');
        expect(promptsSeen[1]).toContain('must-not-be-lost-buffered');
        expect(orch.store.getInboxDelivery(steer1.messageId, 'p1/w1')?.status).toBe('confirmed');
        expect(steer2.status).toBe('next_turn');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'p1/w1')?.status).toBe('queued');

        // Turn 3 delivers steer2 and confirms it!
        const t3 = orch.store.createTask({
          taskId: 't-c3', waveId: wave.waveId, projectId: 'p1', title: 'C3', assignee: 'p1/w1', acceptor: 'p1/pm',
          acceptanceCriteria: 'ok', targetDir: p1Dir,
        });
        await orch.dispatchTaskAttempt(t3.taskId, { prompt: 'turn-3' });
        expect(promptsSeen[2]).toContain('must-not-be-lost-rpc-rej');
        expect(orch.store.getInboxDelivery(steer2.messageId, 'p1/w1')?.status).toBe('confirmed');
      }
    });

    it('[P1-1] rejects invalid/missing reconcile actions, non-numeric/missing generations, missing lock, wrong owner, and rolls back when lock release returns false', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'p1-1 lock guard', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'p11-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'a\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'c');
      writeFileSync(join(env.root, 'clash.txt'), 'u\n');
      expect(() => env.org.worktreeManager.mergeWorktree(pm, 'p11-merge', { worktreeId: wt.worktreeId })).toThrow();
      rmSync(join(env.root, 'clash.txt'));

      const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(op.phase).toBe('unknown');

      // 1) Invalid or missing action MUST NOT fall through to confirm_aborted!
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-act-1', {
          intentId: op.intentId,
          action: 'typo' as unknown as 'observe',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/INVALID_RECONCILE_ACTION|Invalid worktree reconcile action/i);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-act-2', {
          intentId: op.intentId,
          action: undefined as unknown as 'observe',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/INVALID_RECONCILE_ACTION|Invalid worktree reconcile action/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // 2) Missing or non-numeric generation on mutating action MUST reject!
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-gen-missing', {
          intentId: op.intentId,
          action: 'confirm_aborted',
        }),
      ).toThrow(/WRITE_GENERATION_REQUIRED|numeric expectedWriteGeneration/i);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-gen-str', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: '1' as unknown as number,
        }),
      ).toThrow(/INVALID_WRITE_GENERATION|positive safe integer/i);

      // 3) lockManager.release returning false MUST roll back ENTIRE transaction (intent stays unknown)!
      const releaseSpy = vi.spyOn(env.org.lockManager, 'release').mockReturnValueOnce(false);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rel-false', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_RELEASE_FAILED|Failed to release/i);
      releaseSpy.mockRestore();
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // 4) Wrong lock owner (different intentId / holderAgentId) MUST reject and preserve foreign lock!
      const origLock = env.org.store.getDirectoryLock(env.root)!;
      env.org.store.deleteDirectoryLock(env.root, origLock.writeGeneration);
      env.org.store.insertDirectoryLock({
        ...origLock,
        intentId: 'foreign-intent',
        holderAgentId: 'cli/pm',
      });
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'wrong-owner', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_OWNERSHIP_MISMATCH|held by intent/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.store.getDirectoryLock(env.root)?.intentId).toBe('foreign-intent');

      // 5) Missing lock MUST reject and keep intent unknown!
      env.org.store.deleteDirectoryLock(env.root, origLock.writeGeneration);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'missing-lock', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_MISSING|is missing/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');

      // Restore original lock -> valid confirm_aborted succeeds cleanly!
      env.org.store.insertDirectoryLock(origLock);
      const ok = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'valid-abort', {
        intentId: op.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: op.writeGeneration,
      });
      expect(ok.lockReleased).toBe(true);
      expect(ok.intent.phase).toBe('reconciled');
    });

    it('[P1-2] refuses confirm_completed on initial prepare crash or interrupted install without receipt and requires stop confirmation before safe redo', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'p1-2 prepare receipt', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Prep 1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'Prep 2', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      await env.org.parallel.advance(wave);
      env.org.cancelTask('user:op', 'stop-t2', t2.taskId);

      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      const baseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      writeFileSync(join(wt1.worktreePath, '.gitignore'), 'node_modules/\n');
      git(wt1.worktreePath, 'add', '.gitignore');
      git(wt1.worktreePath, 'commit', '-m', 'ignore node_modules');
      const nextBaseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.updateWorktreeRecord(wt1.worktreeId, { headCommitSha: nextBaseSha });
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined, verify: nextBaseSha });

      // Branch 1: Initial prepare crashes immediately after intent persisted (originalHeadSha === targetVersion, Git clean, NO deps installed!)
      let crash1Intent = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'after_intent_before_git' });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash1Intent = (err as WorktreeSimulatedCrashError).intentId;
      }

      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const op1 = r1.store.getWorktreeOperationIntent(crash1Intent)!;
      const obs1 = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-obs-1', {
        intentId: crash1Intent,
        action: 'observe',
      });
      expect(obs1.inspection.git.matchesTargetVersion).toBe(true);
      expect(obs1.inspection.depsReceiptValid).toBe(false);
      // MUST NOT suggest confirm_completed!
      expect(obs1.inspection.suggestedAction).toBe('confirm_aborted');
      // Kernel MUST reject confirm_completed!
      expect(() =>
        r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-bad-complete-1', {
          intentId: crash1Intent,
          action: 'confirm_completed',
          expectedWriteGeneration: op1.writeGeneration,
        }),
      ).toThrow(/receipt|WORKTREE_RECONCILE_MISMATCH/i);
      expect(r1.parallel.state(t1.taskId)?.prepared).toBeUndefined();

      // Reconcile confirm_aborted -> safe redo actually invokes installDeps!
      r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-abort-1', {
        intentId: crash1Intent,
        action: 'confirm_aborted',
        expectedWriteGeneration: op1.writeGeneration,
      });
      r1.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });

      // Branch 2: Install interrupted mid-way (`during_install` leaving gitignored partial node_modules & unconfirmed old process!)
      let crash2Intent = '';
      try {
        await r1.parallel.prepareTask(t1.taskId, {
          crashPoint: 'during_install',
          simulatedProcessPid: process.pid,
          installDeps: async (dir) => {
            mkdirSync(join(dir, 'node_modules/partial-pkg'), { recursive: true });
            writeFileSync(join(dir, 'node_modules/partial-pkg/index.js'), '// incomplete\n');
          },
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash2Intent = (err as WorktreeSimulatedCrashError).intentId;
      }

      const r2 = await env.restart();
      const pm2 = r2.store.getPrincipal('core/pm')!;
      const op2 = r2.store.getWorktreeOperationIntent(crash2Intent)!;
      const obsLive = r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-live', {
        intentId: crash2Intent,
        action: 'observe',
      });
      expect(obsLive.inspection.depsReceiptValid).toBe(false);
      expect(obsLive.inspection.processRunning).toBe(true);
      expect(obsLive.inspection.suggestedAction).toBe('manual_cleanup_required');
      // Both confirm_completed AND confirm_aborted MUST reject while old process PID is alive!
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-live-complete', {
          intentId: crash2Intent,
          action: 'confirm_completed',
          expectedWriteGeneration: op2.writeGeneration,
        }),
      ).toThrow(/STILL_RUNNING|still running/i);
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-live-abort', {
          intentId: crash2Intent,
          action: 'confirm_aborted',
          expectedWriteGeneration: op2.writeGeneration,
          confirmedStopped: true,
        }),
      ).toThrow(/STILL_RUNNING|still running/i);

      // Simulate old process no longer tracked by live PID (unknown stop state) -> MUST still require stop confirmation!
      r2.store.updateWorktreeOperationIntent(crash2Intent, { processPid: null, processStopped: false });
      const obsUnconfirmed = r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-unconf', {
        intentId: crash2Intent,
        action: 'observe',
      });
      expect(obsUnconfirmed.inspection.processStopped).toBe(false);
      expect(obsUnconfirmed.inspection.suggestedAction).toBe('manual_cleanup_required');
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-unconf-abort', {
          intentId: crash2Intent,
          action: 'confirm_aborted',
          expectedWriteGeneration: op2.writeGeneration,
        }),
      ).toThrow(/WORKTREE_PROCESS_STOP_UNCONFIRMED|termination is confirmed/i);

      // R1-P1-1: observe is strictly read-only and MUST reject confirmedStopped=true without mutating processStopped!
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-stopped-reject', {
          intentId: crash2Intent,
          action: 'observe',
          confirmedStopped: true,
        }),
      ).toThrow(/read-only|OBSERVE_READ_ONLY|confirmedStopped/i);
      expect(r2.store.getWorktreeOperationIntent(crash2Intent)?.processStopped).toBe(false);

      // Operator confirms old process stopped atomically via confirm_aborted WITH expectedWriteGeneration + confirmedStopped=true!
      r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-abort-2', {
        intentId: crash2Intent,
        action: 'confirm_aborted',
        expectedWriteGeneration: op2.writeGeneration,
        confirmedStopped: true,
      });
      r2.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });

      // Branch 3: Crash AFTER installDeps succeeded & durable receipt persisted -> observe suggests confirm_completed and succeeds!
      let installRanCount = 0;
      let crash3Intent = '';
      try {
        await r2.parallel.prepareTask(t1.taskId, {
          crashPoint: 'after_git_before_commit',
          installDeps: async () => {
            installRanCount++;
          },
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash3Intent = (err as WorktreeSimulatedCrashError).intentId;
      }
      expect(installRanCount).toBe(1);

      const r3 = await env.restart();
      const pm3 = r3.store.getPrincipal('core/pm')!;
      const op3 = r3.store.getWorktreeOperationIntent(crash3Intent)!;
      const obs3 = r3.worktreeManager.reconcileWorktreeOperation(pm3, 'p12-obs-3', {
        intentId: crash3Intent,
        action: 'observe',
      });
      expect(obs3.inspection.depsReceiptValid).toBe(true);
      expect(obs3.inspection.suggestedAction).toBe('confirm_completed');
      const ok3 = r3.worktreeManager.reconcileWorktreeOperation(pm3, 'p12-complete-3', {
        intentId: crash3Intent,
        action: 'confirm_completed',
        expectedWriteGeneration: op3.writeGeneration,
      });
      expect(ok3.lockReleased).toBe(true);
      expect(r3.parallel.state(t1.taskId)?.prepared).toBe(nextBaseSha);
      expect(baseSha).toBeTruthy();
    });

    it('[P1-3 & P1-8] records only actual merged source SHA when branch advances, rejects drifted root HEAD, and restores original merge command idempotency on confirm_completed', async () => {
      // Case 1: Source branch advances A -> B after merge crash; confirm_completed records headCommitSha === A (NEVER B) AND restores idempotency receipt!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 & p1-8 source advance', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Manual merge idem', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-idem', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/a.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-idem-merge-1', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const mergedM = git(env.root, 'rev-parse', 'HEAD');

        // Advance source branch in worktree from A -> B AFTER merge landed on disk and crashed!
        writeFileSync(join(wt.worktreePath, 'packages/core/b.txt'), 'commit B unmerged\n');
        git(wt.worktreePath, 'add', 'packages/core/b.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit B');
        const shaB = git(wt.worktreePath, 'rev-parse', 'HEAD');
        expect(shaB).not.toBe(shaA);

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        const settled = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-idem-ok', {
          intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(settled.lockReleased).toBe(true);
        expect(settled.reacceptanceArtifacts?.length).toBeGreaterThanOrEqual(1);
        // P1-3: MUST record actual merged source SHA `A`, NEVER unmerged `B`!
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)).toMatchObject({
          status: 'merged',
          headCommitSha: shaA,
          mergedIntoCommitSha: mergedM,
        });

        // P1-8: Replay original merge commandId with SAME params -> returns original reacceptanceArtifacts, NEVER reruns Git (even though branch advanced to B)!
        const replay1 = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-idem-merge-1', {
          worktreeId: wt.worktreeId,
        });
        expect(replay1.replayed).toBe(true);
        expect(replay1.merged).toBe(true);
        expect(replay1.mergedCommitSha).toBe(mergedM);
        expect(replay1.worktree.headCommitSha).toBe(shaA);
        expect(replay1.reacceptanceArtifacts.map((a) => a.artifactId)).toEqual(
          settled.reacceptanceArtifacts!.map((a) => a.artifactId),
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);

        // P1-8: Replay original merge commandId with DIFFERENT params -> MUST throw IdempotencyConflictError!
        expect(() =>
          restarted.worktreeManager.mergeWorktree(pm2, 'cmd-idem-merge-1', {
            worktreeId: wt.worktreeId,
            postMergeChecksPassed: true,
          }),
        ).toThrow(IdempotencyConflictError);
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);
      }

      // Case 2: Root HEAD drifts from M -> R2 after crash -> observe suggests manual_cleanup_required and confirm_completed MUST reject preserving lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 root drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Root drift', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-drift', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/d.txt'), 'd\n');
        git(wt.worktreePath, 'add', 'packages/core/d.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit d');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-drift', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        // Mutate root HEAD on top of M -> root HEAD drifted!
        writeFileSync(join(env.root, 'drift.txt'), 'external drift commit\n');
        git(env.root, 'add', 'drift.txt');
        git(env.root, 'commit', '-m', 'external root drift');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
        expect(obs.git.branchMergedIntoHead).toBe(false);
        expect(obs.suggestedAction).toBe('manual_cleanup_required');
        expect(() =>
          restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-drift-reject', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          }),
        ).toThrow(/WORKTREE_RECONCILE_MISMATCH|un-drifted/i);
        expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
      }
    });

    it('[P1-3] rejects autoTree approvedSha override and refuses confirm_completed when autoCommit merge crashes before Git', async () => {
      // Defect A (kernel direct call): autoTree.approved=A, worktree advances to B -> passing approvedSha=B MUST be rejected!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 approve override', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoTree approve override', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-auto-ovr', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        const rootBranch = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        writeFileSync(join(wt.worktreePath, 'packages/core/a.txt'), 'approved A\n');
        git(wt.worktreePath, 'add', 'packages/core/a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: rootBranch, approved: shaA });

        writeFileSync(join(wt.worktreePath, 'packages/core/b.txt'), 'unapproved B\n');
        git(wt.worktreePath, 'add', 'packages/core/b.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit B');
        const shaB = git(wt.worktreePath, 'rev-parse', 'HEAD');
        const rootHeadBefore = git(env.root, 'rev-parse', 'HEAD');

        let err: unknown;
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-override-b', { worktreeId: wt.worktreeId, approvedSha: shaB });
        } catch (e) {
          err = e;
        }
        expect(err).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(rootHeadBefore);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
      }

      // Defect B: manual worktree at baseCommitSha === originalHeadSha with ONLY uncommitted file + autoCommitMessage crashes at after_intent_before_git!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 autocommit crash', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoCommit pre-git crash', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const rootHeadBefore = git(env.root, 'rev-parse', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-autocommit-crash', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        expect(wt.baseCommitSha).toBe(rootHeadBefore);
        expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(rootHeadBefore);

        // Only uncommitted file in worktree (no prior commit on branch -> wtHead === originalHeadSha!)
        const pendingRel = 'packages/core/pending-autocommit.txt';
        writeFileSync(join(wt.worktreePath, pendingRel), 'must not be lost\n');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-ac-crash', {
            worktreeId: wt.worktreeId,
            autoCommitMessage: 'auto commit pending work',
            crashPoint: 'after_intent_before_git',
          });
          expect.unreachable();
        } catch (err) {
          expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.phase).toBe('unknown');
        expect(op.approvedSha).toBeNull();

        // observe MUST suggest confirm_aborted (NEVER confirm_completed) because autoCommit never produced a commit!
        const observed = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'obs-ac-crash', {
          intentId,
          action: 'observe',
        });
        expect(observed.inspection.git.branchMergedIntoHead).toBe(false);
        expect(observed.inspection.suggestedAction).toBe('confirm_aborted');

        // Kernel MUST reject confirm_completed and keep locks + uncommitted file intact!
        let badCompleteErr: unknown;
        try {
          restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'bad-complete-ac', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          });
        } catch (e) {
          badCompleteErr = e;
        }
        expect(badCompleteErr).toMatchObject({ code: 'WORKTREE_RECONCILE_MISMATCH' });
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
        expect(existsSync(join(wt.worktreePath, pendingRel))).toBe(true);
        expect(existsSync(join(env.root, pendingRel))).toBe(false);

        // confirm_aborted cleanly releases both locks without losing the uncommitted file!
        const aborted = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'abort-ac-crash', {
          intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
        expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();
        expect(readFileSync(join(wt.worktreePath, pendingRel), 'utf8')).toBe('must not be lost\n');

        // Safe retry with autoCommitMessage commits and merges pendingRel into root!
        const merged = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-ac-retry', {
          worktreeId: wt.worktreeId,
          autoCommitMessage: 'auto commit pending work',
        });
        expect(merged.merged).toBe(true);
        expect(merged.worktree.status).toBe('merged');
        expect(merged.worktree.headCommitSha).not.toBe(rootHeadBefore);
        expect(readFileSync(join(env.root, pendingRel), 'utf8')).toBe('must not be lost\n');
      }
    });

    it('[P1-4] cleans up lock, busy session, concurrency slot, task status, and inbox leases when prompt builder throws after claim', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p14', goal: 'prompt throw cleanup', budget: env.orch.config.runtime.waveBudget });
      const targetDir = join(env.dir, 'p1');
      const task = env.orch.store.createTask({
        taskId: 't-p14', waveId: wave.waveId, projectId: 'p1', title: 'Prompt throw', assignee: 'p1/w1', acceptor: 'p1/pm',
        acceptanceCriteria: 'ok', targetDir,
      });

      const sent = await env.orch.intervene('user:op', 'p1/w1', 'deliver-after-prompt-throw');
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, {
          prompt: () => {
            throw new Error('prompt construction boom');
          },
        }),
      ).rejects.toThrow('prompt construction boom');

      // Immediately after throw (NO restart!): lock, session, slot, task status, and inbox MUST all be cleanly restored!
      expect(env.orch.lockManager.inspect(targetDir)).toBeNull();
      expect(env.orch.isAgentBusy('p1/w1')).toBe(false);
      expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
      expect(env.orch.store.getTask(task.taskId)?.status).toBe('ready');
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')).toMatchObject({
        status: 'queued',
        turnLease: null,
      });

      // Immediate redispatch without restart MUST succeed and deliver the queued message!
      const seen: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seen.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
      });
      const ok = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'second-try' });
      expect(ok.terminalEvent.type).toBe('turn.completed');
      expect(seen.at(-1)).toContain('deliver-after-prompt-throw');
      expect(env.orch.store.getInboxDelivery(sent.messageId, 'p1/w1')?.status).toBe('confirmed');
    });

    it('[P1-6] passes explicit trusted scopes from WaveDriver for project review, EXTERNAL_DEP, and EXTERNAL_OFFER without guessing from literal "scope=council"', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p16', goal: 'explicit coord scope', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-p16',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Task mentioning scope=council',
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'verify literal scope=council in criteria does not consume council inbox',
        targetDir: join(env.dir, 'p1'),
      });

      // Seed both project and council inbox messages for p1/pm and p2/pm!
      const p1Council = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p1/pm', body: '[P1_COUNCIL_SECRET]',
      }).message.messageId;
      const p1Proj = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/w1', toAgentId: 'p1/pm', body: '[P1_PROJECT_NOTE]',
      }).message.messageId;
      const p2Council = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_NOTE]',
      }).message.messageId;
      const p2Proj = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_PRIVATE]',
      }).message.messageId;

      const promptsByAgent: Array<{ agent: string; prompt: string }> = [];
      let extReqId = '';

      env.setTurnHandler(async (ctx) => {
        const agent = ctx.hostSessionId.split(':').slice(1).join(':');
        promptsByAgent.push({ agent, prompt: ctx.prompt });
        if (agent === 'p1/w1' && ctx.prompt.includes('[TASK:t-p16')) {
          const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
          env.orch.submitArtifact(env.w1, 'sub-p16', {
            taskId: task.taskId,
            attemptId: attId,
            kind: 'report',
            versionRef: 'v1',
            evidence: 'report containing literal scope=council text',
            checksPassed: true,
          });
        } else if (agent === 'p1/pm' && ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
          const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
          env.orch.reviewArtifact(env.p1Pm, 'rev-p16', { artifactId: artId, verdict: 'accepted' });
        } else if (agent === 'p2/pm' && ctx.prompt.startsWith('[COORD:EXTERNAL_DEP_INBOUND]')) {
          env.orch.store.publishContract({
            contractId: 'api-p16',
            publisherProjectId: 'p2',
            publishedByAgentId: 'p2/pm',
            schemaPayload: '{"v":1}',
          });
          env.orch.waitGroupEngine.offerExternalDependency(env.p2Pm, 'offer-p16', {
            externalRequestId: extReqId,
            contractId: 'api-p16',
            offeredRevision: 1,
          });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
      });

      // Step 1: Run wave -> p1/w1 submits artifact with 'scope=council' -> WaveDriver wakes p1/pm with explicit project:p1 scope!
      await env.orch.runWave(wave.waveId);
      const reviewTurn = promptsByAgent.find((p) => p.agent === 'p1/pm' && p.prompt.startsWith('[COORD:REVIEW_ARTIFACT]'))!;
      expect(reviewTurn).toBeTruthy();
      expect(reviewTurn.prompt).toContain('[P1_PROJECT_NOTE]');
      expect(reviewTurn.prompt).not.toContain('[P1_COUNCIL_SECRET]');
      expect(env.orch.store.getInboxDelivery(p1Proj, 'p1/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('queued');

      // Direct PM coordination turn with literal 'scope=council' in prompt (no explicit scope) MUST also NOT consume council!
      await env.orch.dispatchCoordinationTurn('p1/pm', { prompt: 'normal note mentioning scope=council literally' });
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('queued');

      // Step 2: Create a real external dependency (p1/pm -> p2/pm) and drive WaveDriver -> EXTERNAL_DEP_INBOUND + EXTERNAL_OFFER!
      const wave2 = env.orch.store.createWave({ waveId: 'wv-p16-ext', goal: 'ext coord scopes', budget: env.orch.config.runtime.waveBudget });
      const blockerTask = env.orch.store.createTask({
        taskId: 't-p16-wait', waveId: wave2.waveId, projectId: 'p1', title: 'Waiter', assignee: 'p1/w1', acceptor: 'p1/pm',
        acceptanceCriteria: 'ok', targetDir: join(env.dir, 'p1'),
      });
      env.orch.store.updateTask(blockerTask.taskId, { status: 'waiting_dependency' });
      const wg = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'wg-p16', {
        taskId: blockerTask.taskId,
        originTurnId: 'turn-origin-p16',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', contractId: 'api-p16', summary: 'need api' }],
      });
      const ext = env.orch.waitGroupEngine.createExternalDependencyRequest(env.p1Pm, 'ext-p16', {
        internalRequestId: wg.dependencies[0]!.requestId,
        toProjectId: 'p2',
        toPmId: 'p2/pm',
        contractId: 'api-p16',
        summary: 'need api',
      });
      extReqId = ext.externalDependency.externalRequestId;

      await env.orch.runWave(wave2.waveId, { maxTicks: 6 });

      // EXTERNAL_DEP_INBOUND for p2/pm MUST consume ONLY council (NOT project:p2)!
      const extInboundTurn = promptsByAgent.find((p) => p.agent === 'p2/pm' && p.prompt.startsWith('[COORD:EXTERNAL_DEP_INBOUND]'))!;
      expect(extInboundTurn).toBeTruthy();
      expect(extInboundTurn.prompt).toContain('[P2_COUNCIL_NOTE]');
      expect(extInboundTurn.prompt).not.toContain('[P2_PROJECT_PRIVATE]');
      expect(env.orch.store.getInboxDelivery(p2Council, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(p2Proj, 'p2/pm')?.status).toBe('queued');

      // EXTERNAL_OFFER for p1/pm MUST consume council!
      const extOfferTurn = promptsByAgent.find((p) => p.agent === 'p1/pm' && p.prompt.startsWith('[COORD:EXTERNAL_OFFER]'))!;
      expect(extOfferTurn).toBeTruthy();
      expect(extOfferTurn.prompt).toContain('[P1_COUNCIL_SECRET]');
      expect(env.orch.store.getInboxDelivery(p1Council, 'p1/pm')?.status).toBe('confirmed');
    });

    it('[P1-7] prevents legacy DB actor model switches from leaking into YAML after upgrade and keeps defaults.worker={} default promote free of ephemeral adapter pinning', async () => {
      // 1) Old DB upgrade: pre-M2 actor model switch stored with modelInput + userSelected=false + NO runtimeOverride
      {
        const env = makeGitWorkspace();
        const legacyBinding = {
          engineKind: 'agy-acp',
          model: 'gemini-4-carbon-medium',
          effort: 'medium',
          modelInput: { engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' },
          userSelected: false,
        };
        // Overwrite SQLite row directly to simulate a pre-M2 upgraded database!
        env.org.store.upsertAgentRuntimeBinding('cli/pm', legacyBinding);
        const restarted = await env.restart();
        const cliPm = restarted.store.getPrincipal('cli/pm')!;
        const chief = restarted.store.getPrincipal('chief')!;

        // Trigger projectChanged & team.configure on `cli` (which has NO declared `pm` in YAML!)
        restarted.topologyManager.createWorker(cliPm, 'add-cli-upg', { agentId: 'cli/upg' });
        restarted.team.configure(chief, 'rename-cli-upg', 'projects: { cli: { name: CliUpgraded } }', false);

        const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          projects: { cli: { pm?: unknown; workers?: Record<string, unknown> } };
        };
        expect(parsed.projects.cli.pm).toBeUndefined();
        expect(readFileSync(env.configFile, 'utf8')).not.toContain('gemini-4-carbon-medium');
        // SQLite runtime override stays intact until explicitly inherited
        expect(restarted.models.list().find((m) => m.agentId === 'cli/pm')?.model).toBe('gemini-4-carbon-medium');
      }

      // 2) Empty `defaults.worker: {}` with no project worker template + cross-engine promote!
      {
        const env = makeGitWorkspace({
          yaml: ['defaults:', '  worker: {}', 'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]'].join('\n') + '\n',
        });
        const chief = env.org.store.getPrincipal('chief')!;
        const pm = env.org.store.getPrincipal('core/pm')!;
        const wave = env.org.store.createWave({ goal: 'empty defaults worker promote', budget: env.org.config.runtime.waveBudget });

        env.org.ensureRequestedWorkers(wave.waveId, pm, ['core/cross-def', 'core/cross-pin'], {
          'core/cross-def': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
          'core/cross-pin': { engineKind: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' },
        });

        // Default promote MUST NOT silently pin ephemeral `agy-acp` adapter into YAML!
        env.org.team.promote(chief, 'core/cross-def');
        // Explicit pin MUST write `agy-acp` override into YAML!
        env.org.team.promote(chief, 'core/cross-pin', { persistRuntimeModel: true });

        const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          defaults: { worker: Record<string, unknown> };
          projects: { core: { workers: Record<string, Record<string, unknown>> } };
        };
        expect(parsed.defaults.worker).toEqual({});
        expect(parsed.projects.core.workers['cross-def']).toEqual({});
        expect(parsed.projects.core.workers['cross-pin']).toEqual({
          adapter: 'agy-acp',
          model: 'gemini-4-carbon-high',
          effort: 'high',
        });
        // Default promoted worker adopts workspace fallback (`codex-app-server`), NOT ephemeral `agy-acp`!
        expect(env.org.models.list().find((m) => m.agentId === 'core/cross-def')?.engineKind).toBe('codex-app-server');
        expect(env.org.models.list().find((m) => m.agentId === 'core/cross-pin')).toMatchObject({
          engineKind: 'agy-acp',
          model: 'gemini-4-carbon-high',
        });

        // Survives team.configure and restart without leaking!
        env.org.team.configure(chief, 'rename-empty-def', 'projects: { core: { name: CoreEmptyDef } }', false);
        const restarted = await env.restart();
        const parsedAfter = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          projects: { core: { workers: Record<string, Record<string, unknown>> } };
        };
        expect(parsedAfter.projects.core.workers['cross-def']).toEqual({});
        expect(restarted.models.list().find((m) => m.agentId === 'core/cross-def')?.engineKind).toBe('codex-app-server');
      }
    });

    it('[P2-3] rolls back intervene when manager inbox write fails and protects unknown state on conflict settlement & verifying DB fault injection for online reconcile', async () => {
      // 1) Manager inbox failure rollback inside `intervene`
      {
        const env = makeSimpleEnv();
        const eventsBefore = env.orch.store.listEventsAfter(0).length;
        const msgsBefore = env.orch.store.listChannelMessages().length;
        const inboxBefore = env.orch.listInboxDeliveries().length;

        const origEnqueue = env.orch.store.enqueueInboxDelivery.bind(env.orch.store);
        let calls = 0;
        env.orch.store.enqueueInboxDelivery = (params) => {
          calls++;
          if (calls === 2) throw new Error('injected manager inbox write failure');
          return origEnqueue(params);
        };
        await expect(env.orch.intervene('user:op', 'p1/w1', 'must-rollback-all')).rejects.toThrow(
          'injected manager inbox write failure',
        );
        env.orch.store.enqueueInboxDelivery = origEnqueue;

        expect(env.orch.store.listEventsAfter(0).length).toBe(eventsBefore);
        expect(env.orch.store.listChannelMessages().length).toBe(msgsBefore);
        expect(env.orch.listInboxDeliveries().length).toBe(inboxBefore);
      }

      // 2) Merge conflict settlement DB fault injection -> transitions cleanly to `unknown` + `reconciliation_protected` and reconciles online WITHOUT restart!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p2-3 conflict db fault', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Conflict fault', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-cf', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'README.md'), 'worktree conflict line\n');
        git(wt.worktreePath, 'add', 'README.md');
        git(wt.worktreePath, 'commit', '-m', 'wt edit');
        writeFileSync(join(env.root, 'README.md'), 'root conflict line\n');
        git(env.root, 'add', 'README.md');
        git(env.root, 'commit', '-m', 'root edit');

        const origUpdateWt = env.org.store.updateWorktreeRecord.bind(env.org.store);
        let injectedOnce = false;
        env.org.store.updateWorktreeRecord = (id, patch) => {
          if (!injectedOnce && patch.status === 'conflict') {
            injectedOnce = true;
            throw new Error('injected conflict settlement sqlite failure');
          }
          return origUpdateWt(id, patch);
        };

        expect(() =>
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-cf-fault', { worktreeId: wt.worktreeId }),
        ).toThrow('injected conflict settlement sqlite failure');
        env.org.store.updateWorktreeRecord = origUpdateWt;

        // Intent MUST be `unknown` (NOT stuck in `executing`) and locks `reconciliation_protected`!
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Reconcile online WITHOUT restart!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-cf-online', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(env.root)).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }

      // 3) Writing `verifying` DB fault injection right after Git merge -> transitions cleanly to `unknown` with targetVersion and reconciles online WITHOUT restart!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p2-3 verifying db fault', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Verifying fault', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-vf', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/vf.txt'), 'vf\n');
        git(wt.worktreePath, 'add', 'packages/core/vf.txt');
        git(wt.worktreePath, 'commit', '-m', 'vf commit');

        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let injectedOnce = false;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (!injectedOnce && patch.phase === 'verifying') {
            injectedOnce = true;
            throw new Error('injected verifying phase sqlite failure');
          }
          return origUpdateOp(id, patch);
        };

        expect(() =>
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-vf-fault', { worktreeId: wt.worktreeId }),
        ).toThrow('injected verifying phase sqlite failure');
        env.org.store.updateWorktreeOperationIntent = origUpdateOp;

        const mergedHead = git(env.root, 'rev-parse', 'HEAD');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.targetVersion).toBe(mergedHead);
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Reconcile online WITHOUT restart -> confirms merge & restores idempotency receipt!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-vf-online', {
          intentId: op.intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('merged');
        expect(env.org.lockManager.inspect(env.root)).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
        const replay = env.org.worktreeManager.mergeWorktree(pm, 'cmd-vf-fault', { worktreeId: wt.worktreeId });
        expect(replay.replayed).toBe(true);
        expect(replay.mergedCommitSha).toBe(mergedHead);
      }
    });
  });

  describe('7. M2 R3 Fault Regressions (all 12 active defects: R2-NEW-P0, R1-P0-2, R1-P1-1..5/8, R2-NEW-P1, R1-P2-1/3, R2-NEW-P2)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect((caught as { code?: string }).code).toBe(expectedCode);
    };

    it('[R2-NEW-P0] blocks accepting old candidate A and prevents premature Wave succeeded across manual merge crash before & after boot, requiring M reacceptance', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r2-new-p0 manual merge crash', budget: env.org.config.runtime.waveBudget });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const chief = env.org.store.getPrincipal('chief')!;
      const worker = env.org.store.getPrincipal('core/named')!;

      // Manual worktree task in awaiting_review with old candidate A, plus a downstream task waiting on it
      const task = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Manual worktree deliverable',
        assignee: worker.agentId,
        acceptor: pm.agentId,
        acceptanceCriteria: 'merged commit verified',
      });
      const downstream = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Downstream consumer',
        assignee: pm.agentId,
        acceptor: chief.agentId,
        acceptanceCriteria: 'ok',
      });
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p0-wt', {
        projectId: 'core',
        taskId: task.taskId,
        agentId: worker.agentId,
      });

      writeFileSync(join(wt.worktreePath, 'packages/core/manual.txt'), 'candidate A\n');
      git(wt.worktreePath, 'add', 'packages/core/manual.txt');
      git(wt.worktreePath, 'commit', '-m', 'candidate A');
      const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

      // Produce candidate A -> task is awaiting_review
      const attA = env.org.store.createAttempt({
        taskId: task.taskId,
        taskRevision: task.revision,
        executorAgentId: worker.agentId,
        turnId: 'turn-cand-a',
      });
      env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
      const artA = env.org.submitArtifact(worker, 'r3-sub-a', {
        taskId: task.taskId,
        attemptId: attA.attemptId,
        kind: 'git_commit',
        versionRef: shaA,
        checksPassed: true,
        evidence: 'candidate A checks ok',
      }).artifact;
      expect(env.org.store.getTask(task.taskId)?.status).toBe('awaiting_review');

      // Downstream depends on task
      env.org.store.updateTask(downstream.taskId, { status: 'waiting_dependency' });
      const wg = env.org.waitGroupEngine.requestInternalDependencies(pm, 'r3-wg-down', {
        taskId: downstream.taskId,
        originTurnId: 'turn-down-origin',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: pm.agentId, targetTaskId: task.taskId, summary: 'wait for manual task' }],
      });
      env.org.waitGroupEngine.markOriginTurnEnded('turn-down-origin');
      expect(wg.waitGroup.status).toBe('collecting');

      // Manual merge produces commit M and crashes at after_git_before_commit!
      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'r3-merge-p0', {
          worktreeId: wt.worktreeId,
          approvedSha: shaA,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }
      const shaM = git(env.root, 'rev-parse', 'HEAD');
      expect(shaM).not.toBe(shaA);

      // (1) BEFORE restart (op.phase === 'verifying'): accepting old candidate A MUST be rejected & Wave MUST NOT succeed!
      expectErrorCode(
        () => env.org.reviewArtifact(pm, 'r3-rev-a-preboot', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      const summaryPreBoot = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(summaryPreBoot.pendingReconciliations).toContain(mergeIntentId);
      expect(summaryPreBoot.status).toBe('awaiting_human');
      expect(summaryPreBoot.exitCode).not.toBe(0);
      expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');

      // (2) AFTER restart / boot recovery (op.phase === 'unknown'): STILL rejects old candidate A & Wave reports pendingReconciliations!
      const restarted = await env.restart();
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const chief2 = restarted.store.getPrincipal('chief')!;
      const opBoot = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(opBoot.phase).toBe('unknown');

      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-a-postboot', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      const summaryPostBoot = restarted.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(summaryPostBoot.pendingReconciliations).toContain(mergeIntentId);
      expect(summaryPostBoot.status).toBe('awaiting_human');
      expect(summaryPostBoot.exitCode).not.toBe(0);

      // (3) confirm_completed records M and creates a fresh reacceptance artifact for M; ONLY M candidate can pass & end Wave!
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-rec-p0-ok', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: opBoot.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      const artM = rec.reacceptanceArtifacts![0]!;
      expect(artM.versionRef).toBe(shaM);

      // Old candidate A is now permanently stale and MUST still be rejected!
      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-a-stale', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'STALE_ARTIFACT_REVISION',
      );

      // Downstream WaitGroup is STILL collecting until artM is accepted!
      expect(restarted.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(restarted.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

      // Accept new reacceptance candidate M -> task succeeds AND downstream WaitGroup is finally satisfied!
      const acceptedM = restarted.reviewArtifact(pm2, 'r3-rev-m-ok', { artifactId: artM.artifactId, verdict: 'accepted' });
      expect(acceptedM.taskStatus).toBe('succeeded');
      expect(restarted.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
      expect(restarted.store.getTask(downstream.taskId)?.status).toBe('ready');
      // Complete downstream via its newly created resumeIntent so this wave also finishes with status='succeeded' & exitCode=0!
      const downRi = restarted.store.listResumeIntents('queued').find((r) => r.taskId === downstream.taskId)!;
      expect(downRi).toBeTruthy();
      restarted.store.claimResumeIntent(downRi.intentId, 'test-lease-down', {
        taskId: downstream.taskId,
        taskRevision: downstream.revision,
      });
      const attDown = restarted.store.createAttempt({
        taskId: downstream.taskId, taskRevision: downstream.revision, executorAgentId: pm2.agentId, turnId: 'turn-down-done',
      });
      restarted.store.updateAttemptStatus(attDown.attemptId, 'succeeded');
      const artDown = restarted.submitArtifact(pm2, 'r3-sub-down', {
        taskId: downstream.taskId, attemptId: attDown.attemptId, kind: 'report', versionRef: 'down-v1', checksPassed: true,
      }).artifact;
      restarted.reviewArtifact(chief2, 'r3-rev-down', { artifactId: artDown.artifactId, verdict: 'accepted' });
      const finalSummary = restarted.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(finalSummary.pendingReconciliations).toEqual([]);
      expect(finalSummary.status).toBe('succeeded');
      expect(finalSummary.exitCode).toBe(0);
      // Now test single-task wave reaches exact status='succeeded' & exitCode=0!
      const waveSingle = restarted.store.createWave({ goal: 'r2-new-p0 single task', budget: restarted.config.runtime.waveBudget });
      const tSingle = restarted.store.createTask({
        waveId: waveSingle.waveId, projectId: 'core', title: 'Single manual merge', assignee: worker.agentId, acceptor: pm2.agentId, acceptanceCriteria: 'ok',
      });
      const { worktree: wtS } = restarted.worktreeManager.createWorktree(pm2, 'r3-p0-wt-s', {
        projectId: 'core', taskId: tSingle.taskId, agentId: worker.agentId,
      });
      writeFileSync(join(wtS.worktreePath, 'packages/core/single.txt'), 'single A\n');
      git(wtS.worktreePath, 'add', 'packages/core/single.txt');
      git(wtS.worktreePath, 'commit', '-m', 'single A');
      const shaSingleA = git(wtS.worktreePath, 'rev-parse', 'HEAD');
      const attS = restarted.store.createAttempt({
        taskId: tSingle.taskId, taskRevision: tSingle.revision, executorAgentId: worker.agentId, turnId: 'turn-single-a',
      });
      restarted.store.updateAttemptStatus(attS.attemptId, 'succeeded');
      const artSingleA = restarted.submitArtifact(worker, 'r3-sub-sa', {
        taskId: tSingle.taskId, attemptId: attS.attemptId, kind: 'git_commit', versionRef: shaSingleA, checksPassed: true,
      }).artifact;
      let singleIntentId = '';
      try {
        restarted.worktreeManager.mergeWorktree(pm2, 'r3-merge-single', {
          worktreeId: wtS.worktreeId, approvedSha: shaSingleA, crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        singleIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }
      const shaSingleM = git(env.root, 'rev-parse', 'HEAD');
      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-sa-blocked', { artifactId: artSingleA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      expect(restarted.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'awaiting_human',
        reason: 'needs_reconciliation',
        exitCode: 2,
        pendingReconciliations: [singleIntentId],
      });
      const restarted2 = await env.restart();
      const pm3 = restarted2.store.getPrincipal('core/pm')!;
      const opS = restarted2.store.getWorktreeOperationIntent(singleIntentId)!;
      expect(restarted2.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'awaiting_human',
        exitCode: 2,
        pendingReconciliations: [singleIntentId],
      });
      const recS = restarted2.worktreeManager.reconcileWorktreeOperation(pm3, 'r3-rec-single', {
        intentId: singleIntentId, action: 'confirm_completed', expectedWriteGeneration: opS.writeGeneration,
      });
      expect(recS.reacceptanceArtifacts).toHaveLength(1);
      expect(recS.reacceptanceArtifacts![0]!.versionRef).toBe(shaSingleM);
      expectErrorCode(
        () => restarted2.reviewArtifact(pm3, 'r3-rev-sa-stale', { artifactId: artSingleA.artifactId, verdict: 'accepted' }),
        'STALE_ARTIFACT_REVISION',
      );
      restarted2.reviewArtifact(pm3, 'r3-rev-sm-ok', { artifactId: recS.reacceptanceArtifacts![0]!.artifactId, verdict: 'accepted' });
      expect(restarted2.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        pendingReconciliations: [],
      });
    });

    it('[R1-P0-2] keeps Codex steer unknown (never confirmed on turn.completed and never requeued) for malformed result/error payloads and mismatched turnId', async () => {
      type SteerFrameMode =
        | 'missing_result_error'
        | 'wrong_turn_id'
        | 'accepted_string_false'
        | 'accepted_number_0'
        | 'embedded_error'
        | 'malformed_rpc_error_empty';
      const runSteerFrameCase = async (mode: SteerFrameMode) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `agora-r3-p02-${mode}-`)));
        const dbPath = join(dir, 'state.sqlite');
        const clock = new ManualClock(1_760_600_000_000);
        let releaseTurnEnd!: () => void;
        const turnEndGate = new Promise<void>((r) => { releaseTurnEnd = r; });
        let steerReceivedResolve!: () => void;
        const steerReceived = new Promise<void>((r) => { steerReceivedResolve = r; });

        const spawnFn: SpawnFunction = () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const raw = Object.assign(new EventEmitter(), {
            stdin,
            stdout,
            stderr,
            pid: 99123,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
              if (raw.exitCode !== null || raw.signalCode !== null) return false;
              raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
              queueMicrotask(() => {
                stdout.end();
                stderr.end();
                raw.emit('exit', null, raw.signalCode);
              });
              return true;
            },
          });
          const send = (obj: JsonObject) => stdout.write(JSON.stringify(obj) + '\n');
          createInterface({ input: stdin }).on('line', (line) => {
            if (!line.trim()) return;
            const msg = JSON.parse(line) as JsonObject;
            if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
            else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr-p02' } } });
            else if (msg.method === 'turn/start') {
              send({ id: msg.id, result: { turn: { id: 'codex-real-turn-1' } } });
              send({ method: 'turn/started', params: { threadId: 'thr-p02', turn: { id: 'codex-real-turn-1' } } });
              void turnEndGate.then(() => {
                send({ method: 'turn/completed', params: { threadId: 'thr-p02', turn: { id: 'codex-real-turn-1', status: 'completed' } } });
              });
            } else if (msg.method === 'turn/steer') {
              if (mode === 'missing_result_error') {
                send({ id: msg.id });
              } else if (mode === 'wrong_turn_id') {
                send({ id: msg.id, result: { turnId: 'codex-unrelated-turn-99' } });
              } else if (mode === 'accepted_string_false') {
                send({ id: msg.id, result: { accepted: 'false' } });
              } else if (mode === 'accepted_number_0') {
                send({ id: msg.id, result: { accepted: 0 } });
              } else if (mode === 'embedded_error') {
                send({ id: msg.id, result: { error: 'rejected' } });
              } else {
                send({ id: msg.id, error: {} });
              }
              steerReceivedResolve();
            }
          });
          return raw as SpawnedProcessLike;
        };

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: `ws-p02-${mode}`,
          dbPath,
          vaultBaseDir: join(dir, 'vault'),
          config: parseAgoraConfig({}),
          clock,
          providers: { 'codex-app-server': codex },
        });
        const chief: AgentPrincipal = {
          workspaceId: `ws-p02-${mode}`,
          agentId: 'chief',
          role: 'chief',
          projectId: null,
          generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const pm = orch.topologyManager.createProject(chief, 'init-p1', {
          projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server',
        }).pmPrincipal;
        const w1 = orch.topologyManager.createWorker(pm, 'init-w1', {
          agentId: 'p1/w1', engineKind: 'codex-app-server',
        }).worker;
        const wave = orch.store.createWave({ goal: 'p02 frame validation', budget: orch.config.runtime.waveBudget });
        const task = orch.store.createTask({
          waveId: wave.waveId, projectId: 'p1', title: 'Steer task', assignee: w1.agentId, acceptor: pm.agentId, acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        try {
          const turnP = orch.dispatchTaskAttempt(task.taskId, { prompt: 'start turn' });
          await new Promise((r) => setTimeout(r, 30));
          const steerRes = await orch.intervene('user:op', w1.agentId, `must-stay-unknown-${mode}`);
          await steerReceived;
          expect(steerRes.status).toBe('unknown');

          // Now let original turn complete cleanly -> delivery MUST STILL be `unknown`, NEVER `confirmed` and NEVER `queued`!
          releaseTurnEnd();
          const done = await turnP;
          expect(done.terminalEvent.type).toBe('turn.completed');
          const delivery = orch.store.getInboxDelivery(steerRes.messageId, w1.agentId)!;
          expect(delivery.status).toBe('unknown');
          expect(delivery.turnLease).toContain('steer-pending:');
        } finally {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      };

      await runSteerFrameCase('missing_result_error');
      await runSteerFrameCase('wrong_turn_id');
      await runSteerFrameCase('accepted_string_false');
      await runSteerFrameCase('accepted_number_0');
      await runSteerFrameCase('embedded_error');
      await runSteerFrameCase('malformed_rpc_error_empty');
    });

    it('[R1-P1-1] rejects observe + confirmedStopped and rolls back processStopped on invalid lock/gen/owner/phase', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p1-1 observe readonly', budget: env.org.config.runtime.waveBudget });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Core', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'CLI', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      await env.org.parallel.advance(wave);
      expect(t2.taskId).toBeTruthy();
      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined });

      let intentId = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'during_install' });
        expect.unreachable();
      } catch (err) {
        intentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const pm = env.org.store.getPrincipal('core/pm')!;
      // Phase is still `executing` (NOT `unknown`) and processStopped=false!
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.phase).toBe('executing');
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // 1) Non-unknown phase (`executing`): observe+confirmedStopped AND confirm_aborted+confirmedStopped MUST reject & keep processStopped=false
      const opExec = env.org.store.getWorktreeOperationIntent(intentId)!;
      expectErrorCode(
        () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'p11-obs-exec', {
          intentId, action: 'observe', confirmedStopped: true,
        }),
        'OBSERVE_READ_ONLY',
      );
      expectErrorCode(
        () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'p11-abort-exec', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opExec.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_OPERATION_NOT_UNKNOWN',
      );
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // Restart -> transitions to `unknown`, processStopped stays false
      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const opUnk = r1.store.getWorktreeOperationIntent(intentId)!;
      expect(opUnk.phase).toBe('unknown');
      expect(opUnk.processStopped).toBe(false);

      // 2) Missing writeGeneration or stale writeGeneration -> rejected, processStopped stays false
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-obs-unk', {
          intentId, action: 'observe', confirmedStopped: true,
        }),
        'OBSERVE_READ_ONLY',
      );
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-no-gen', {
          intentId, action: 'confirm_aborted', confirmedStopped: true,
        }),
        'WRITE_GENERATION_REQUIRED',
      );
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-bad-gen', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration + 5, confirmedStopped: true,
        }),
        'STALE_WRITE_GENERATION',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // 3) Missing lock -> confirm_aborted+confirmedStopped rejected & rolled back, processStopped stays false!
      r1.store.deleteDirectoryLock(wt1.worktreePath, opUnk.writeGeneration);
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-no-lock', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_LOCK_MISSING',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);
      expect(r1.store.getWorktreeOperationIntent(intentId)?.phase).toBe('unknown');

      // 4) Wrong lock owner -> confirm_aborted+confirmedStopped rejected & rolled back, processStopped stays false!
      r1.store.insertDirectoryLock({
        targetDir: wt1.worktreePath,
        writeGeneration: opUnk.writeGeneration,
        intentId: 'foreign-intent',
        attemptId: 'foreign-att',
        taskId: 'foreign-task',
        holderAgentId: 'cli/pm',
        status: 'reconciliation_protected',
        acquiredAt: Date.now(),
        updatedAt: Date.now(),
      });
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-wrong-owner', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_LOCK_OWNERSHIP_MISMATCH',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);
    });

    it('[R1-P1-2 & R2-NEW-P2] preserves processStopped=false across multi-package PID registration failure AND drains large stderr without pipe deadlock', async () => {
      const env = makeGitWorkspace();
      // Create TWO lockfiles (`package-lock.json` and `pkg-b/package-lock.json`) committed to git!
      writeFileSync(join(env.root, 'package.json'), '{"name":"root-pkg","version":"1.0.0"}\n');
      writeFileSync(join(env.root, 'package-lock.json'), '{"lockfileVersion":3}\n');
      mkdirSync(join(env.root, 'pkg-b'), { recursive: true });
      writeFileSync(join(env.root, 'pkg-b/package.json'), '{"name":"pkg-b","version":"1.0.0"}\n');
      writeFileSync(join(env.root, 'pkg-b/package-lock.json'), '{"lockfileVersion":3}\n');
      git(env.root, 'add', 'package.json', 'package-lock.json', 'pkg-b/package.json', 'pkg-b/package-lock.json');
      git(env.root, 'commit', '-m', 'add two lockfiles');

      const fakeBinDir = join(env.dir, 'fake-bin');
      mkdirSync(fakeBinDir, { recursive: true });
      const fakeNpmPath = join(fakeBinDir, 'npm');
      const bytesLogPath = join(env.dir, 'fake-npm-bytes.log');
      const expectedBytesPerInstall = 80 * 4096; // 327,680 bytes (>256KB, exceeds OS pipe buffer)
      // R3-NEW-P2-1: Synchronously write >256KB to raw fd 2 WITHOUT premature process.exit(0),
      // so the child genuinely blocks on OS pipe backpressure unless the parent drains stderr!
      writeFileSync(
        fakeNpmPath,
        [
          '#!/usr/bin/env node',
          "const fs = require('node:fs');",
          "const chunk = Buffer.from('W'.repeat(4095) + '\\n', 'utf8');",
          'let total = 0;',
          'for (let i = 0; i < 80; i++) {',
          '  let offset = 0;',
          '  while (offset < chunk.length) {',
          '    try {',
          '      const n = fs.writeSync(2, chunk, offset, chunk.length - offset);',
          '      offset += n;',
          '      total += n;',
          '    } catch (err) {',
          "      if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK')) continue;",
          '      throw err;',
          '    }',
          '  }',
          '}',
          `fs.appendFileSync(${JSON.stringify(bytesLogPath)}, String(total) + '\\n', 'utf8');`,
        ].join('\n') + '\n',
        'utf8',
      );
      chmodSync(fakeNpmPath, 0o755);

      const prevPath = process.env.PATH ?? '';
      process.env.PATH = `${fakeBinDir}:${prevPath}`;
      try {
        const wave = env.org.store.createWave({ goal: 'multi-pkg prepare', budget: env.org.config.runtime.waveBudget });
        const t1 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Multi-pkg 1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const t2 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Multi-pkg 2', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        // Allocate manual-free automatic worktree for t1 without running prepare yet
        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm, 'auto:' + t1.taskId, {
          projectId: 'core', taskId: t1.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + t1.taskId, { id: wt1.worktreeId, branch: 'refs/heads/dev' });
        expect(t2.taskId).toBeTruthy();

        // 1) R1-P1-2: Inject PID registration failure on the 2nd package child spawn!
        const origUpdate = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let pidWrites = 0;
        let sawFalseAfterFirstExit = false;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (typeof patch.processPid === 'number') {
            pidWrites++;
            if (pidWrites === 2) {
              throw new Error('injected SQLITE_BUSY on 2nd child PID registration');
            }
          } else if (pidWrites === 1 && patch.processPid === null) {
            sawFalseAfterFirstExit = patch.processStopped === false;
          }
          return origUpdate(id, patch);
        };

        await expect(env.org.parallel.prepareTask(t1.taskId)).rejects.toMatchObject({
          code: 'WORKTREE_OPERATION_UNKNOWN',
        });
        env.org.store.updateWorktreeOperationIntent = origUpdate;
        expect(pidWrites).toBe(2);
        expect(sawFalseAfterFirstExit).toBe(true);

        // Restart and verify recovery MUST keep processStopped=false & NEVER suggest confirm_aborted without proof!
        const r1 = await env.restart();
        const pm1 = r1.store.getPrincipal('core/pm')!;
        const op = r1.worktreeManager.listWorktreeOperations({ worktreeId: wt1.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.processStopped).toBe(false);
        const inspected = r1.worktreeManager.inspectWorktreeOperation(op.intentId);
        expect(inspected.processStopped).toBe(false);
        expect(inspected.suggestedAction).toBe('manual_cleanup_required');

        // Without confirmedStopped=true, confirm_aborted MUST reject and preserve lock!
        expectErrorCode(
          () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-no-proof-abort', {
            intentId: op.intentId,
            action: 'confirm_aborted',
            expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_PROCESS_STOP_UNCONFIRMED',
        );
        expect(r1.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');

        // With explicit confirmedStopped=true, unlock cleanly
        const unlocked = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-with-proof-abort', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
          confirmedStopped: true,
        });
        expect(unlocked.lockReleased).toBe(true);
        r1.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });

        // 2) R2-NEW-P2 & R3-NEW-P2-1: Run full multi-package prepare where BOTH packages synchronously flush >256KB to stderr!
        if (existsSync(bytesLogPath)) rmSync(bytesLogPath);
        await r1.parallel.prepareTask(t1.taskId);
        expect(r1.parallel.state(t1.taskId)?.prepared).toBe(wt1.baseCommitSha);
        const writtenSizes = readFileSync(bytesLogPath, 'utf8').trim().split('\n').map(Number);
        expect(writtenSizes).toEqual([expectedBytesPerInstall, expectedBytesPerInstall]);
      } finally {
        process.env.PATH = prevPath;
      }
    });

    it('[R1-P1-3] re-reads live HEAD before normal merge settlement and rejects detached target repo switched to a branch', async () => {
      // (1) Live HEAD drift from M -> R during `verifying` write while working tree is clean on same branch -> MUST reject & protect dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 verifying drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Drift test', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p13-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/p13.txt'), 'feat\n');
        git(wt.worktreePath, 'add', 'packages/core/p13.txt');
        git(wt.worktreePath, 'commit', '-m', 'p13 feat');

        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let drifted = false;
        let recordedM: string | null = null;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          const res = origUpdateOp(id, patch);
          if (!drifted && patch.phase === 'verifying') {
            drifted = true;
            recordedM = patch.targetVersion ?? null;
            // Advance target branch HEAD from M -> R cleanly while still on the same branch!
            writeFileSync(join(env.root, 'extra-drift.txt'), 'commit R\n');
            git(env.root, 'add', 'extra-drift.txt');
            git(env.root, 'commit', '-m', 'drift commit R');
          }
          return res;
        };

        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r3-p13-merge', { worktreeId: wt.worktreeId }),
          'WORKTREE_OPERATION_UNKNOWN',
        );
        env.org.store.updateWorktreeOperationIntent = origUpdateOp;

        const liveR = git(env.root, 'rev-parse', 'HEAD');
        expect(recordedM).toBeTruthy();
        expect(liveR).not.toBe(recordedM);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).not.toBe('merged');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (2) Detached HEAD target repo (`originalBranch === null`) switched to a named branch before confirm_completed -> MUST reject!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 detached branch drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p13-detach-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/det.txt'), 'det\n');
        git(wt.worktreePath, 'add', 'packages/core/det.txt');
        git(wt.worktreePath, 'commit', '-m', 'det feat');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'r3-p13-detach-merge', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const shaM = git(env.root, 'rev-parse', 'HEAD');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.originalBranch).toBeNull();
        expect(op.phase).toBe('unknown');

        // Reattach to a named branch at the exact same commit M!
        git(env.root, 'checkout', '-b', 'sneaky-branch');
        const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
        expect(obs.git.branch).toBe('refs/heads/sneaky-branch');
        expect(obs.git.branchMergedIntoHead).toBe(false);
        expect(obs.suggestedAction).toBe('manual_cleanup_required');

        expectErrorCode(
          () => restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-p13-det-reject', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_RECONCILE_MISMATCH',
        );
        expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Detach back to M -> confirm_completed succeeds!
        git(env.root, 'checkout', '--detach', shaM);
        const ok = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-p13-det-ok', {
          intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(ok.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
      }
    });

    it('[R1-P1-4] rolls back on onWorkerBranchStarted failure AND un-claims resumeIntentId when pre-dispatch prompt throws', async () => {
      // (1) onWorkerBranchStarted DB write error -> full cleanup, immediate retry without restart succeeds & delivers inbox!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-p14-branch', goal: 'branch start error', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-p14-branch',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Branch start fail',
          assignee: 'p1/w1',
          acceptor: 'p1/pm',
          acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1',
          fromActor: 'agent:p1/pm',
          toAgentId: 'p1/w1',
          body: '[P14_INBOX_MUST_SURVIVE]',
        });

        let providerCalls = 0;
        let seenPrompt = '';
        env.setTurnHandler(async (ctx) => {
          providerCalls++;
          seenPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
        });

        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let failedOnce = false;
        env.orch.store.updateWave = (id, patch) => {
          if (!failedOnce && patch.activeIntervalStartedAt !== undefined && patch.activeIntervalStartedAt !== null) {
            failedOnce = true;
            throw new Error('injected updateWave failure in onWorkerBranchStarted');
          }
          return origUpdateWave(id, patch);
        };

        await expect(env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'work' })).rejects.toThrow(
          'injected updateWave failure in onWorkerBranchStarted',
        );
        env.orch.store.updateWave = origUpdateWave;

        expect(providerCalls).toBe(0);
        expect(env.orch.store.getTask(task.taskId)?.status).toBe('ready');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.isAgentBusy('p1/w1')).toBe(false);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.budgetTracker.getActiveBranchCount(wave.waveId)).toBe(0);
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('queued');

        // Retry immediately WITHOUT restart!
        const retried = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'work retry' });
        expect(retried.terminalEvent.type).toBe('turn.completed');
        expect(providerCalls).toBe(1);
        expect(seenPrompt).toContain('[P14_INBOX_MUST_SURVIVE]');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }

      // (2) Dispatch with resumeIntentId when prompt(ctx) throws -> resumeIntent requeued & same ID retry gets full acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-p14-res', goal: 'resume rollback', budget: env.orch.config.runtime.waveBudget });
        const parentTask = env.orch.store.createTask({
          taskId: 't-p14-parent',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Parent task',
          assignee: 'p1/w1',
          acceptor: 'p1/pm',
          acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const childTask = env.orch.store.createTask({
          taskId: 't-p14-child',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Child dep',
          assignee: 'p1/pm',
          acceptor: 'chief',
          acceptanceCriteria: 'ok',
        });

        // Register dependency parent -> child, mark origin turn ended, complete & accept child -> creates queued ResumeIntent!
        env.orch.store.updateTask(parentTask.taskId, { status: 'waiting_dependency' });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'wg-p14-res', {
          taskId: parentTask.taskId,
          originTurnId: 'turn-parent-orig',
          quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: childTask.taskId, summary: 'child result' }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-parent-orig');
        const childAtt = env.orch.store.createAttempt({
          taskId: childTask.taskId, taskRevision: childTask.revision, executorAgentId: 'p1/pm', turnId: 'turn-child-1',
        });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.submitArtifact(env.p1Pm, 'sub-p14-child', {
          taskId: childTask.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'child-v1', evidence: 'CHILD_ACCEPTED_EVIDENCE', checksPassed: true,
        }).artifact;
        env.orch.reviewArtifact(env.chief, 'rev-p14-child', { artifactId: childArt.artifactId, verdict: 'accepted' });

        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parentTask.taskId)!;
        expect(ri).toBeTruthy();
        expect(env.orch.store.getTask(parentTask.taskId)?.status).toBe('ready');

        // First attempt with resumeIntentId throws inside prompt(ctx)!
        await expect(
          env.orch.dispatchTaskAttempt(parentTask.taskId, {
            expectedTaskRevision: parentTask.revision,
            resumeIntentId: ri.intentId,
            prompt: () => {
              throw new Error('simulated prompt builder failure');
            },
          }),
        ).rejects.toThrow('simulated prompt builder failure');

        // ResumeIntent MUST be atomically restored to `queued` (NOT stuck `claimed`)!
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('queued');
        expect(env.orch.store.getTask(parentTask.taskId)?.status).toBe('ready');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();

        // Retry via production runWave (which claims the SAME resumeIntentId and builds resume prompt with acceptedResults!)
        let resumedPrompt = '';
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes('[TASK:t-p14-parent')) {
            resumedPrompt = ctx.prompt;
            const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
            env.orch.submitArtifact(env.w1, 'sub-p14-parent-ok', {
              taskId: parentTask.taskId, attemptId: attId, kind: 'report', versionRef: 'parent-v1', checksPassed: true,
            });
          } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
            const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
            env.orch.reviewArtifact(env.p1Pm, 'rev-p14-parent-ok', { artifactId: artId, verdict: 'accepted' });
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 2 });
        });

        const summary = await env.orch.runWave(wave.waveId);
        expect(summary.status).toBe('succeeded');
        expect(resumedPrompt).toContain('mode=resume');
        expect(resumedPrompt).toContain('acceptedResults=');
        expect(resumedPrompt).toContain('CHILD_ACCEPTED_EVIDENCE');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
      }
    });

    it('[R1-P1-5] isolates pm-dm:<pair> deliveries from project/council turns and delivers them via production WaveDriver pm-dm scope', async () => {
      const env = makeSimpleEnv();
      // Send a legal `pm-dm:p1__p2` directed message + `project:p2` + `council` messages to `p2/pm`!
      const dmSent = env.orch.sendChannelMessage({
        caller: env.p1Pm,
        scopeId: 'pm-dm:p1__p2',
        fromActor: 'agent:p1/pm',
        toAgentId: 'p2/pm',
        body: '[PM_DM_P1_P2_ONLY]',
      });
      expect(dmSent.delivery).toMatchObject({ status: 'queued', scope: 'pm-dm:p1__p2', recipientAgentId: 'p2/pm' });

      const projMsg = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_ONLY]',
      });
      const councilMsg = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_ONLY]',
      });

      const prompts: Array<{ agent: string; prompt: string }> = [];
      env.setTurnHandler(async (ctx) => {
        const agent = ctx.hostSessionId.split(':').slice(1).join(':');
        prompts.push({ agent, prompt: ctx.prompt });
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 1 });
      });

      // 1) project:p2 turn MUST NOT consume pm-dm or council
      await env.orch.dispatchCoordinationTurn('p2/pm', { scope: 'project:p2', prompt: 'proj turn' });
      expect(prompts.at(-1)?.prompt).toContain('[P2_PROJECT_ONLY]');
      expect(prompts.at(-1)?.prompt).not.toContain('[PM_DM_P1_P2_ONLY]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // 2) council turn MUST NOT consume pm-dm
      await env.orch.dispatchCoordinationTurn('p2/pm', { scope: 'council', prompt: 'council turn' });
      expect(prompts.at(-1)?.prompt).toContain('[P2_COUNCIL_ONLY]');
      expect(prompts.at(-1)?.prompt).not.toContain('[PM_DM_P1_P2_ONLY]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // 3) Re-seed fresh project:p2 & council messages, then run production WaveDriver -> dispatches isolated pm-dm:p1__p2 turn!
      const projMsg2 = env.orch.sendChannelMessage({
        scopeId: 'project:p2', fromActor: 'user:op', toAgentId: 'p2/pm', body: '[P2_PROJECT_FRESH]',
      });
      const councilMsg2 = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p2/pm', body: '[P2_COUNCIL_FRESH]',
      });
      const wave = env.orch.store.createWave({ waveId: 'wv-p15-dm', goal: 'pm-dm scheduling', budget: env.orch.config.runtime.waveBudget });
      const waiter = env.orch.store.createTask({
        taskId: 't-p15-wait', waveId: wave.waveId, projectId: 'p1', title: 'Wait', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      env.orch.store.updateTask(waiter.taskId, { status: 'waiting_dependency' });

      await env.orch.runWave(wave.waveId, { maxTicks: 3 });

      const dmTurn = prompts.find((p) => p.agent === 'p2/pm' && p.prompt.startsWith('[COORD:PM_DM]'));
      expect(dmTurn).toBeTruthy();
      expect(dmTurn!.prompt).toContain('scope=pm-dm:p1__p2');
      expect(dmTurn!.prompt).toContain('[PM_DM_P1_P2_ONLY]');
      expect(dmTurn!.prompt).not.toContain('[P2_PROJECT_FRESH]');
      expect(dmTurn!.prompt).not.toContain('[P2_COUNCIL_FRESH]');
      expect(env.orch.store.getInboxDelivery(dmSent.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(projMsg2.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(councilMsg2.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(projMsg.message.messageId).toBeTruthy();
      expect(councilMsg.message.messageId).toBeTruthy();
    });

    it('[R1-P1-8] reserves original merge (actorKey, commandId) while intent is unsettled so observe/mismatched-replay cannot hijack it before confirm_completed', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p1-8 idempotency reservation', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Idem reserve', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p18-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/p18.txt'), 'p18\n');
      git(wt.worktreePath, 'add', 'packages/core/p18.txt');
      git(wt.worktreePath, 'commit', '-m', 'p18 feat');

      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: true,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const restarted = await env.restart();
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const op = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(op.phase).toBe('unknown');

      // 1) Same actor + original merge commandId calling `observe` MUST throw IdempotencyConflictError and NOT pollute idempotency_keys!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'cmd-merge-reserved', {
          intentId: mergeIntentId,
          action: 'observe',
        }),
      ).toThrow(IdempotencyConflictError);
      expect(restarted.store.getIdempotentCommandEntry('agent:core/pm', 'cmd-merge-reserved')).toBeNull();

      // 2) Same actor + original merge commandId with DIFFERENT params MUST throw IdempotencyConflictError!
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: false,
        }),
      ).toThrow(IdempotencyConflictError);

      // 3) Same actor + original merge commandId with IDENTICAL params while unsettled -> returns WORKTREE_OPERATION_UNKNOWN!
      expectErrorCode(
        () => restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: true,
        }),
        'WORKTREE_OPERATION_UNKNOWN',
      );

      // 4) confirm_completed with a NEW commandId succeeds cleanly, unlocks, and atomically upgrades reservation to final receipt!
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'cmd-rec-p18-complete', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: op.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();

      // 5) Replaying original merge commandId with identical params returns replayed receipt + reacceptanceArtifacts!
      const replay = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
        worktreeId: wt.worktreeId,
        postMergeChecksPassed: true,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.merged).toBe(true);
      expect(replay.reacceptanceArtifacts).toHaveLength(1);
      expect(replay.reacceptanceArtifacts[0]!.artifactId).toBe(rec.reacceptanceArtifacts![0]!.artifactId);
    });

    it('[R2-NEW-P1] transitions turns to unknown on coordination stream exception so a late steer accepted receipt becomes unknown (not leaked leased/running)', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r2-p1', goal: 'late steer race', budget: env.orch.config.runtime.waveBudget });

      let releaseStreamThrow!: () => void;
      const streamThrowGate = new Promise<void>((r) => { releaseStreamThrow = r; });
      let streamStartedResolve!: () => void;
      const streamStarted = new Promise<void>((r) => { streamStartedResolve = r; });

      let resolveLateSteer!: (res: 'accepted') => void;
      const lateSteerPromise = new Promise<'accepted'>((r) => { resolveLateSteer = r; });
      let steerCalledResolve!: () => void;
      const steerCalled = new Promise<void>((r) => { steerCalledResolve = r; });

      let capturedTurnId = '';
      const origStartTurn = env.mock.startTurn.bind(env.mock);
      const origSteer = env.mock.steerTurn.bind(env.mock);
      env.mock.startTurn = (hostSessionId, startInput) => {
        capturedTurnId = startInput.turnId;
        return (async function* () {
          yield {
            type: 'turn.started' as const,
            hostSessionId,
            turnId: startInput.turnId,
            nativeTurnOrRpcId: 'native-coord-crash',
            timestamp: 1,
          };
          streamStartedResolve();
          await streamThrowGate;
          throw new Error('simulated coordination stream transport crash');
        })();
      };
      env.mock.steerTurn = async () => {
        steerCalledResolve();
        return lateSteerPromise;
      };

      const coordPromise = env.orch.dispatchCoordinationTurn('p1/pm', {
        waveId: wave.waveId,
        scope: 'project:p1',
        prompt: '[COORD:STREAM_CRASH]',
      });
      await streamStarted;

      // Kick off live intervene steer while coordination turn is running (holds steer-pending lease)
      const intervenePromise = env.orch.intervene('user:op', 'p1/pm', 'late-steer-body');
      await steerCalled;

      // Stream throws & exits coordination turn FIRST!
      releaseStreamThrow();
      await expect(coordPromise).rejects.toThrow('simulated coordination stream transport crash');
      env.mock.startTurn = origStartTurn;

      // Verify turn exited cleanly BEFORE late steer receipt arrives!
      expect(env.orch.isAgentBusy('p1/pm')).toBe(false);
      const turnAfterThrow = env.orch.store.getTurnRecord(capturedTurnId)!;
      expect(turnAfterThrow.terminalStatus).toBe('unknown');
      expect(turnAfterThrow.endedAt).not.toBeNull();

      // NOW late steer `accepted` receipt arrives!
      resolveLateSteer('accepted');
      const steerRes = await intervenePromise;
      env.mock.steerTurn = origSteer;

      // R3-NEW-P1-3: External intervene receipt MUST report status='unknown' (NEVER 'accepted') and include messageId + outcomeNote!
      expect(steerRes.status).toBe('unknown');
      expect(steerRes.messageId).toBeTruthy();
      expect(steerRes.outcomeNote).toBeTruthy();

      // Assertions: busy=false, turn NOT running, delivery MUST be `unknown` (NEVER `leased`)!
      expect(env.orch.isAgentBusy('p1/pm')).toBe(false);
      expect(env.orch.store.getTurnRecord(capturedTurnId)?.terminalStatus).toBe('unknown');
      const del = env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/pm')!;
      expect(del.status).toBe('unknown');

      // Online public reconcile works immediately WITHOUT restart!
      const req = env.orch.reconcileInboxDelivery('user:op', 'r2-p1-online-req', {
        messageId: steerRes.messageId,
        recipientAgentId: 'p1/pm',
        action: 'requeue',
      });
      expect(req.delivery.status).toBe('queued');

      let deliveredOnNextTurn = '';
      env.setTurnHandler(async (ctx) => {
        deliveredOnNextTurn = ctx.prompt;
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 5 });
      });
      await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: wave.waveId, scope: 'project:p1', prompt: 'next coord' });
      expect(deliveredOnNextTurn).toContain('late-steer-body');
      expect(env.orch.store.getInboxDelivery(steerRes.messageId, 'p1/pm')?.status).toBe('confirmed');
    });

    it('[R1-P2-1] refuses implicit requeue when recipient generation changed until caller explicitly passes targetGeneration', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-p21', goal: 'gen requeue guard', budget: env.orch.config.runtime.waveBudget });
      const task = env.orch.store.createTask({
        taskId: 't-p21', waveId: wave.waveId, projectId: 'p1', title: 'Fail', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      const sent = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN2_EXPLICIT_REQUEUE]',
      });
      env.setTurnHandler(async (ctx) => {
        ctx.emit({ type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, code: 'FAIL', message: 'fail', retriable: false, timestamp: 1 });
      });
      await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'fail' });
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('unknown');

      // Bump p1/w1 generation from 1 -> 2
      const w1 = env.orch.store.getPrincipal('p1/w1')!;
      env.orch.store.upsertPrincipal({ ...w1, generation: 2 }, true);

      // Omitting targetGeneration MUST throw StaleGenerationError and keep status='unknown'
      expect(() =>
        env.orch.reconcileInboxDelivery('user:op', 'p21-omit', {
          messageId: sent.message.messageId,
          recipientAgentId: 'p1/w1',
          action: 'requeue',
        }),
      ).toThrow(/generation/i);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
        status: 'unknown',
        generation: 1,
      });

      // Passing stale generation 1 MUST also reject and keep status='unknown'
      expect(() =>
        env.orch.reconcileInboxDelivery('user:op', 'p21-stale', {
          messageId: sent.message.messageId,
          recipientAgentId: 'p1/w1',
          action: 'requeue',
          targetGeneration: 1,
        }),
      ).toThrow(/generation/i);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('unknown');

      // Passing explicit targetGeneration=2 succeeds -> queued/2 and consumed by gen-2 p1/w1!
      const ok = env.orch.reconcileInboxDelivery('user:op', 'p21-gen2', {
        messageId: sent.message.messageId,
        recipientAgentId: 'p1/w1',
        action: 'requeue',
        targetGeneration: 2,
      });
      expect(ok.delivery).toMatchObject({ status: 'queued', generation: 2 });

      let seenPrompt = '';
      env.setTurnHandler(async (ctx) => {
        seenPrompt = ctx.prompt;
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: 2 });
      });
      const task2 = env.orch.store.createTask({
        taskId: 't-p21-2', waveId: wave.waveId, projectId: 'p1', title: 'Consume gen2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(task2.taskId, { prompt: 'gen2 run' });
      expect(seenPrompt).toContain('[GEN2_EXPLICIT_REQUEUE]');
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
    });

    it('[R1-P2-3] isolates post-COMMIT subscriber throw on worktree.merged so settled merge intent, receipt, and zero locks never regress to unknown', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p2-3 subscriber throw', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Subscriber boom', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p23-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/sub-boom.txt'), 'ok\n');
      git(wt.worktreePath, 'add', 'packages/core/sub-boom.txt');
      git(wt.worktreePath, 'commit', '-m', 'sub boom commit');

      let throwingSubCalls = 0;
      let healthySubSawMerged = false;
      env.org.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'worktree.merged') {
            throwingSubCalls++;
            throw new Error('subscriber exploded on worktree.merged');
          }
        },
      });
      env.org.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'worktree.merged') healthySubSawMerged = true;
        },
      });

      const merged = env.org.worktreeManager.mergeWorktree(pm, 'cmd-p23-sub', { worktreeId: wt.worktreeId });
      expect(throwingSubCalls).toBe(1);
      expect(healthySubSawMerged).toBe(true);
      expect(merged.merged).toBe(true);
      expect(merged.worktree.status).toBe('merged');

      // Settled intent MUST remain `completed` (NEVER downgraded to `unknown`) and BOTH locks MUST be released!
      const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(op.phase).toBe('completed');
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
      expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();

      // Original idempotency receipt remains completely intact!
      const replay = env.org.worktreeManager.mergeWorktree(pm, 'cmd-p23-sub', { worktreeId: wt.worktreeId });
      expect(replay.replayed).toBe(true);
      expect(replay.mergedCommitSha).toBe(merged.mergedCommitSha);
    });
  });

  describe('M2 R4 Counterexample Regression Suite (R2-NEW-P0, R1-P1-4, R1-P1-5, R3-NEW-P1-1..2, R1-P2-1)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ code: expectedCode });
    };

    it('[R2-NEW-P0] locks merge reacceptance attempt against replacing M with old artifact A AND blocks resolve_internal/evaluateWaitGroup/resume on unsettled or un-reaccepted target tasks', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r4 p0 reacceptance + dep guard', budget: env.org.config.runtime.waveBudget });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const cliPm = env.org.store.getPrincipal('cli/pm')!;

      const upstream = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Upstream manual wt', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'merged M verified',
      });
      const downstream = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiting', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'after upstream',
        status: 'running',
      });

      // Downstream registers dependency with targetTaskId = upstream and ends origin turn
      const wgReq = env.org.waitGroupEngine.requestInternalDependencies(cliPm, 'r4-p0-wg', {
        taskId: downstream.taskId,
        originTurnId: 'turn-down-origin',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'cli/pm', targetTaskId: upstream.taskId, summary: 'wait for merged upstream' }],
      });
      env.org.waitGroupEngine.markOriginTurnEnded('turn-down-origin');
      expect(env.org.store.getTask(downstream.taskId)?.status).toBe('waiting_dependency');
      const depReqId = wgReq.dependencies[0]!.requestId;

      // Upstream creates manual worktree, produces candidate A, awaiting_review
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r4-p0-wt', {
        projectId: 'core', taskId: upstream.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/r4p0.txt'), 'commit-A\n');
      git(wt.worktreePath, 'add', 'packages/core/r4p0.txt');
      git(wt.worktreePath, 'commit', '-m', 'commit A');
      const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');
      const attA = env.org.store.createAttempt({
        taskId: upstream.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-a',
      });
      env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
      env.org.submitArtifact(pm, 'r4-p0-sub-a', {
        taskId: upstream.taskId, attemptId: attA.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'A ok',
      });
      expect(env.org.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');

      // Manual merge crashes at after_git_before_commit -> M exists on repoRoot, intent unsettled, dual locks held
      expect(() =>
        env.org.worktreeManager.mergeWorktree(pm, 'r4-p0-merge', {
          worktreeId: wt.worktreeId, approvedSha: shaA, crashPoint: 'after_git_before_commit',
        }),
      ).toThrow(WorktreeSimulatedCrashError);
      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const chief1 = r1.store.getPrincipal('chief')!;
      const opUnk = r1.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(opUnk.phase).toBe('unknown');

      // Counterexample (2a): While targetTask has unknown merge intent + dual locks, resolve_internal(adopted) MUST be rejected!
      expectErrorCode(
        () =>
          r1.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r4-p0-res-while-unk', {
            requestId: depReqId,
            stage: 'adopted',
          }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(r1.store.getTask(downstream.taskId)?.status).toBe('waiting_dependency');
      expect(r1.store.listResumeIntents('queued')).toHaveLength(0);

      // Reconcile confirm_completed -> generates merge reacceptance attempt & artifact M
      const rec = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r4-p0-confirm-m', {
        intentId: opUnk.intentId, action: 'confirm_completed', expectedWriteGeneration: opUnk.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      const artM = rec.reacceptanceArtifacts![0]!;
      const mergedSha = artM.versionRef;
      expect(mergedSha).not.toBe(shaA);

      // Counterexample (2b): While upstream awaits merge reacceptance of M, resolve_internal(adopted) MUST STILL be rejected!
      expectErrorCode(
        () =>
          r1.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r4-p0-res-while-reacc', {
            requestId: depReqId,
            stage: 'adopted',
          }),
        'MERGE_REACCEPTANCE_REQUIRED',
      );
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(r1.store.listResumeIntents('queued')).toHaveLength(0);

      // Counterexample (1): Attempting to resubmit old version A onto M's merge reacceptance attempt MUST be rejected!
      expectErrorCode(
        () =>
          r1.submitArtifact(pm1, 'r4-p0-hijack-sub', {
            taskId: upstream.taskId,
            attemptId: artM.attemptId,
            kind: 'git_commit',
            versionRef: shaA,
            checksPassed: true,
            evidence: 'attempting to replace M with A',
          }),
        'MERGE_REACCEPTANCE_LOCKED',
      );

      // Even if a rogue artifact for A were somehow inserted on that attempt, reviewArtifact MUST reject A and still allow ONLY M!
      const rogueArtA = r1.store.createArtifact({
        taskId: upstream.taskId,
        attemptId: artM.attemptId,
        kind: 'git_commit',
        versionRef: shaA,
        checksPassed: true,
        evidence: 'rogue A',
      });
      expectErrorCode(
        () => r1.reviewArtifact(chief1, 'r4-p0-rev-rogue-a', { artifactId: rogueArtA.artifactId, verdict: 'accepted' }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(r1.store.getArtifact(artM.artifactId)?.verdict).toBe('pending');
      expect(r1.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');

      // Accepting the true M candidate succeeds, completes upstream, AND satisfies downstream WaitGroup + queues resumeIntent!
      const revM = r1.reviewArtifact(chief1, 'r4-p0-rev-m', { artifactId: artM.artifactId, verdict: 'accepted' });
      expect(revM.taskStatus).toBe('succeeded');
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('satisfied');
      expect(r1.store.getTask(downstream.taskId)?.status).toBe('ready');
      const queuedResumes = r1.store.listResumeIntents('queued').filter((ri) => ri.taskId === downstream.taskId);
      expect(queuedResumes).toHaveLength(1);
    });

    it('[R1-P1-4] recovers task+resumeIntent atomically on transient openSession error, cancels resumeIntent on permanent isolation error, and never leaks slots or regresses completed tasks when onWorkerBranchEnded throws', async () => {
      // (1) Transient openSession failure with resumeIntentId -> task stays ready & resumeIntent stays queued, retry delivers acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-open', goal: 'openSession retry', budget: env.orch.config.runtime.waveBudget });
        const child = env.orch.store.createTask({
          taskId: 't-r4-p14-child', waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-child-1' });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'R4_CHILD_EVIDENCE', checksPassed: true,
        });
        env.orch.store.recordArtifactVerdict(childArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const parent = env.orch.store.createTask({
          taskId: 't-r4-p14-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r4-p14-wg', {
          taskId: parent.taskId, originTurnId: 'turn-p14-orig', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-orig');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri).toBeTruthy();

        let openCalls = 0;
        let startTurnPrompts: string[] = [];
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          openCalls++;
          if (openCalls === 1) throw new Error('transient ECONNRESET in openSession');
          return origOpen(input, signal);
        };
        env.setTurnHandler(async (ctx) => {
          startTurnPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'resumed ok', timestamp: 10 });
        });

        // runWave encounters transient openSession error on tick 1 -> MUST NOT leave task failed or split from resumeIntent; tick 2 succeeds!
        await env.orch.runWave(wave.waveId, { maxTicks: 5 });
        env.mock.openSession = origOpen;

        expect(openCalls).toBeGreaterThanOrEqual(2);
        expect(startTurnPrompts.some((p) => p.includes('R4_CHILD_EVIDENCE'))).toBe(true);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);

        // Permanent pre-dispatch failure (IsolationRequirementError) -> task=failed AND resumeIntent cancelled (never orphaned queued!)
        const parentPerm = env.orch.store.createTask({
          taskId: 't-r4-p14-perm', waveId: wave.waveId, projectId: 'p1', title: 'Perm fail', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r4-p14-wg-perm', {
          taskId: parentPerm.taskId, originTurnId: 'turn-p14-perm', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-perm');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const riPerm = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parentPerm.taskId)!;
        env.mock.openSession = async () => {
          throw new IsolationRequirementError('scripted-mock', 'strict', 'strict isolation unavailable');
        };
        await expect(
          env.orch.dispatchTaskAttempt(parentPerm.taskId, { prompt: 'perm', resumeIntentId: riPerm.intentId }),
        ).rejects.toThrow(IsolationRequirementError);
        env.mock.openSession = origOpen;
        expect(env.orch.store.getTask(parentPerm.taskId)?.status).toBe('failed');
        expect(env.orch.store.getResumeIntent(riPerm.intentId)?.status).toBe('cancelled');
      }

      // (2) Inject `activeIntervalStartedAt = null` DB error during prompt-exception cleanup AND after normal completed commit!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p14-end', goal: 'onWorkerBranchEnded fault', budget: env.orch.config.runtime.waveBudget });
        const t1 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-1', waveId: wave.waveId, projectId: 'p1', title: 'Prompt throw + end throw', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r4-p14-end-2', waveId: wave.waveId, projectId: 'p1', title: 'Completed + end throw', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });

        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let failNullIntervalWrite = false;
        let injectedNullHits = 0;
        env.orch.store.updateWave = (id, patch) => {
          if (failNullIntervalWrite && patch.activeIntervalStartedAt === null) {
            injectedNullHits++;
            throw new Error('SQLITE_BUSY injected on activeIntervalStartedAt=null');
          }
          return origUpdateWave(id, patch);
        };

        // (2a) Prompt builder throws while activeIntervalStartedAt=null also throws -> worker.active MUST return to 0!
        failNullIntervalWrite = true;
        await expect(
          env.orch.dispatchTaskAttempt(t1.taskId, {
            prompt: () => {
              throw new Error('prompt builder exploded');
            },
          }),
        ).rejects.toThrow('prompt builder exploded');
        expect(injectedNullHits).toBe(1);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.store.getTask(t1.taskId)?.status).toBe('ready');

        // (2b) Normal turn completes cleanly, THEN activeIntervalStartedAt=null throws in onWorkerBranchEnded ->
        // worker.active MUST be 0 AND completed task MUST remain awaiting_review (NEVER regress to needs_reconciliation)!
        const done = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'succeed cleanly' });
        env.orch.store.updateWave = origUpdateWave;
        expect(injectedNullHits).toBe(2);
        expect(done.terminalEvent.type).toBe('turn.completed');
        expect(done.attempt.status).toBe('succeeded');
        expect(done.executionIntent.status).toBe('completed');
        expect(env.orch.store.getTask(t2.taskId)?.status).toBe('awaiting_review');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
      }
    });

    it('[R1-P1-5] isolates pm-dm Wave ownership/budget, isolates same-Wave cross-scope nativeSessionIds, and rejects self/unknown-peer pm-dm at send time', async () => {
      const env = makeSimpleEnv();
      // Add a 3rd project `p3` (acting as unrelated project `r` and second pm-dm peer)
      const p3Dir = join(env.dir, 'p3');
      mkdirSync(p3Dir, { recursive: true });
      const p3Pm = env.orch.topologyManager.createProject(env.chief, 'init-p3', {
        projectId: 'p3', name: 'P3', rootDir: p3Dir,
      }).pmPrincipal;
      const p3W1 = env.orch.topologyManager.createWorker(p3Pm, 'init-p3-w1', { agentId: 'p3/w1' }).worker;
      expect(p3W1.agentId).toBe('p3/w1');

      // (3) Reject illegal pm-dm:p1__p1 (self), pm-dm:p1__ghost (nonexistent peer), and self-directed pm-dm:p1__p2 at send time!
      const beforeMsgCount = env.orch.store.listInboxDeliveries().length;
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'self-dm',
        }),
      ).toThrow();
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__ghost', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'ghost-peer',
        }),
      ).toThrow();
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'self-target',
        }),
      ).toThrow();
      expect(env.orch.store.listInboxDeliveries()).toHaveLength(beforeMsgCount);

      // (1) p1->p2 has a queued pm-dm; run a Wave containing ONLY project p3 (waiting_dependency, maxTotalTurns=1) ->
      // MUST NOT consume p1->p2 pm-dm and MUST NOT spend p3 Wave's budget!
      const dm12 = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[P1_P2_DM_ISOLATED]',
      });
      expect(dm12.delivery?.status).toBe('queued');

      const waveR = env.orch.store.createWave({
        waveId: 'wv-r4-only-p3',
        goal: 'p3 isolated budget',
        budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
      });
      const taskR = env.orch.store.createTask({
        taskId: 't-r4-p3-wait', waveId: waveR.waveId, projectId: 'p3', title: 'P3 wait', assignee: 'p3/w1', acceptor: 'p3/pm', acceptanceCriteria: 'ok',
      });
      env.orch.store.updateTask(taskR.taskId, { status: 'waiting_dependency' });

      const summaryR = await env.orch.runWave(waveR.waveId, { maxTicks: 3 });
      expect(summaryR.totalTurnsUsed).toBe(0);
      expect(summaryR.status).not.toBe('failed');
      expect(env.orch.store.getInboxDelivery(dm12.message.messageId, 'p2/pm')?.status).toBe('queued');

      // (2) Same Wave: execute project:p1, pm-dm:p1__p2, pm-dm:p1__p3, and council coordination turns for p1/pm ->
      // ALL FOUR MUST obtain mutually distinct nativeSessionIds (zero cross-scope session sharing)!
      const waveIso = env.orch.store.createWave({
        waveId: 'wv-r4-scope-iso', goal: 'cross-scope session isolation', budget: env.orch.config.runtime.waveBudget,
      });
      const openedSessionIds: string[] = [];
      const origOpen = env.mock.openSession.bind(env.mock);
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        openedSessionIds.push(res.nativeSessionId);
        return res;
      };
      try {
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'project:p1', prompt: 'proj p1' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'pm-dm:p1__p2', prompt: 'dm 1-2' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'pm-dm:p1__p3', prompt: 'dm 1-3' });
        await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: waveIso.waveId, scope: 'council', prompt: 'council' });
      } finally {
        env.mock.openSession = origOpen;
      }
      expect(openedSessionIds).toHaveLength(4);
      expect(new Set(openedSessionIds).size).toBe(4);
    });

    it('[R3-NEW-P1-1] transitions prepare to unknown (online-reconcilable) when initial git status times out OR failed_clean DB settlement throws', async () => {
      // (1) Initial `git status` timeout right after Phase-1 prepare intent claim!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r4 p1-1 git status timeout', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Status timeout', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        // Place a wrapper `git` ahead in PATH that fails with ETIMEDOUT-like error on `status` inside the worktree!
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const fakeGitDir = join(env.dir, 'fake-git-bin');
        mkdirSync(fakeGitDir, { recursive: true });
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(
          fakeGitPath,
          [
            '#!/usr/bin/env node',
            "const { execFileSync } = require('node:child_process');",
            "const args = process.argv.slice(2);",
            `const failStatus = args[0] === 'status' && process.cwd() === ${JSON.stringify(wt.worktreePath)};`,
            'if (failStatus) {',
            "  process.stderr.write('git status timed out (ETIMEDOUT)\\n');",
            '  process.exit(124);',
            '}',
            `try { const out = execFileSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }); } catch (e) { process.exit(e.status || 1); }`,
          ].join('\n') + '\n',
          'utf8',
        );
        chmodSync(fakeGitPath, 0o755);

        const prevPath = process.env.PATH ?? '';
        process.env.PATH = `${fakeGitDir}:${prevPath}`;
        try {
          await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
        } finally {
          process.env.PATH = prevPath;
        }

        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.processStopped).toBe(false);
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Online reconcile works IMMEDIATELY without restart (no WORKTREE_OPERATION_NOT_UNKNOWN)!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r4-p11-online-timeout', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
          confirmedStopped: true,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }

      // (2) `failed_clean` settlement DB write throws (both pre-mutation dirty guard AND post-executing clean failure) -> transitions cleanly to `unknown` & online-reconcilable!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r4 p1-1 failed_clean throw', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Failed clean throw', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        // Make worktree dirty so pre-mutation guard invokes settleCleanFailure(failed_clean)
        const dirtyFile = join(wt.worktreePath, 'uncommitted.txt');
        writeFileSync(dirtyFile, 'dirty\n');

        const origUpdate = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let failedCleanHits = 0;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (patch.phase === 'failed_clean') {
            failedCleanHits++;
            throw new Error('SQLITE_BUSY injected on failed_clean');
          }
          return origUpdate(id, patch);
        };

        await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
          code: 'WORKTREE_OPERATION_UNKNOWN',
        });
        env.org.store.updateWorktreeOperationIntent = origUpdate;
        expect(failedCleanHits).toBe(1);

        const op1 = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op1.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Clean up dirty file and reconcile online WITHOUT restart!
        rmSync(dirtyFile);
        const rec1 = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r4-p11-online-fc1', {
          intentId: op1.intentId, action: 'confirm_aborted', expectedWriteGeneration: op1.writeGeneration,
        });
        expect(rec1.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();

        // Now test post-executing `verifiedCleanUnchanged` -> `failed_clean` DB throw!
        writeFileSync(join(env.root, 'package.json'), '{"name":"r4-fc","version":"1.0.0"}\n');
        writeFileSync(join(env.root, 'package-lock.json'), '{"lockfileVersion":3}\n');
        git(env.root, 'add', 'package.json', 'package-lock.json');
        git(env.root, 'commit', '-m', 'add lockfile for fc2');
        const newHead = git(env.root, 'rev-parse', 'HEAD');
        git(wt.worktreePath, 'merge', '--ff-only', newHead);
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev', verify: newHead });

        const failNpmDir = join(env.dir, 'fail-npm-bin');
        mkdirSync(failNpmDir, { recursive: true });
        const failNpm = join(failNpmDir, 'npm');
        writeFileSync(failNpm, '#!/usr/bin/env node\nprocess.exit(1);\n', 'utf8');
        chmodSync(failNpm, 0o755);

        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (patch.phase === 'failed_clean') {
            failedCleanHits++;
            throw new Error('SQLITE_BUSY injected on post-exec failed_clean');
          }
          return origUpdate(id, patch);
        };
        const prevPath = process.env.PATH ?? '';
        process.env.PATH = `${failNpmDir}:${prevPath}`;
        try {
          await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
        } finally {
          process.env.PATH = prevPath;
          env.org.store.updateWorktreeOperationIntent = origUpdate;
        }
        expect(failedCleanHits).toBe(2);

        const op2 = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId }).at(-1)!;
        expect(op2.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        const rec2 = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r4-p11-online-fc2', {
          intentId: op2.intentId, action: 'confirm_aborted', expectedWriteGeneration: op2.writeGeneration,
        });
        expect(rec2.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }
    });

    it('[R3-NEW-P1-2] rolls back on-disk YAML byte-for-byte when config.fingerprint write throws SQLITE_BUSY during team.configure', () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const yamlBefore = readFileSync(env.configFile, 'utf8');
      const fpBefore = env.org.store.getSetting<string>('config.fingerprint');
      const cfgVersionBefore = env.org.store.getSetting<number>('config.version');
      const maxTurnsBefore = env.org.config.runtime.waveBudget.maxTotalTurns;

      const patchYaml = [
        'runtime:',
        '  waveBudget:',
        '    maxTotalTurns: 77',
      ].join('\n');

      // Preview first so apply matches expected preview fingerprint
      env.org.team.configure(chief, 'r4-p12-preview', patchYaml, true);

      // Inject SQLITE_BUSY strictly on the post-replaceConfig `config.fingerprint` write!
      const origSetSetting = env.org.store.setSetting.bind(env.org.store);
      let fpWriteCount = 0;
      env.org.store.setSetting = (key, value) => {
        if (key === 'config.fingerprint') {
          fpWriteCount++;
          // 1st call is inside installTeam (old fingerprint); 2nd call is immediately after replaceConfig(file, content)!
          if (fpWriteCount === 2) {
            throw new Error('SQLITE_BUSY: database is locked on config.fingerprint');
          }
        }
        return origSetSetting(key, value);
      };

      try {
        expect(() => env.org.team.configure(chief, 'r4-p12-apply', patchYaml, false)).toThrow(/SQLITE_BUSY/);
      } finally {
        env.org.store.setSetting = origSetSetting;
      }

      expect(fpWriteCount).toBe(2);
      // Disk YAML MUST be byte-for-byte identical to before, AND DB + runtime config MUST NOT diverge!
      expect(readFileSync(env.configFile, 'utf8')).toBe(yamlBefore);
      expect(env.org.store.getSetting<string>('config.fingerprint')).toBe(fpBefore);
      expect(env.org.store.getSetting<number>('config.version')).toBe(cfgVersionBefore);
      expect(env.org.config.runtime.waveBudget.maxTotalTurns).toBe(maxTurnsBefore);
    });

    it('[R1-P2-1] preserves stale-generation inbox deliveries as unknown across reconcile.execute(retry-clean) AND boot() recovery until explicitly requeued with targetGeneration', async () => {
      // (1) Regular turn executionOutcomeUnknown -> bumpPrincipalGeneration(1->2) -> reconcile(stopped_clean + retry-clean) ->
      // delivery MUST stay `unknown/1` (NEVER `queued/1`), then explicit inbox.reconcile(targetGeneration=2) delivers to gen-2!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-rc', goal: 'retry-clean gen guard', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-rc', waveId: wave.waveId, projectId: 'p1', title: 'Unknown outcome', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN_BUMP_RETRY_CLEAN_MSG]',
        });
        env.setTurnHandler(async (ctx) => {
          ctx.emit({
            type: 'turn.failed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            code: 'TRANSPORT_LOST',
            message: 'unknown outcome',
            retriable: false,
            executionOutcomeUnknown: true,
            timestamp: 1,
          });
        });
        const unknownTurn = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run unknown' });
        expect(unknownTurn.executionIntent.status).toBe('needs_reconciliation');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
          status: 'unknown',
          generation: 1,
        });

        // Bump p1/w1 generation from 1 -> 2 BEFORE reconcile retry-clean!
        expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);

        // Operator confirms stopped_clean and executes retry-clean
        env.orch.reconciliationManager.reconcile('user:op', 'r4-p21-obs', {
          intentId: unknownTurn.executionIntent.intentId,
          action: 'observe',
          expectedWriteGeneration: unknownTurn.executionIntent.writeGeneration,
          confirmedStopEvidence: 'stopped_clean',
        });
        env.orch.reconciliationManager.reconcile('user:op', 'r4-p21-retry', {
          intentId: unknownTurn.executionIntent.intentId,
          action: 'retry-clean',
          expectedWriteGeneration: unknownTurn.executionIntent.writeGeneration,
        });

        // CRITICAL: Delivery MUST NOT be blindly requeued as `queued/1`; it MUST remain `unknown/1`!
        const afterRetryClean = env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')!;
        expect(afterRetryClean.status).toBe('unknown');
        expect(afterRetryClean.generation).toBe(1);
        expect(afterRetryClean.outcomeNote).toMatch(/generation changed/i);

        // Omitting targetGeneration still rejects, while explicit targetGeneration=2 succeeds & delivers to gen-2!
        expect(() =>
          env.orch.reconcileInboxDelivery('user:op', 'r4-p21-omit', {
            messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue',
          }),
        ).toThrow(/generation/i);
        const recGen2 = env.orch.reconcileInboxDelivery('user:op', 'r4-p21-gen2', {
          messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        });
        expect(recGen2.delivery).toMatchObject({ status: 'queued', generation: 2 });

        let seenGen2Prompt = '';
        env.setTurnHandler(async (ctx) => {
          seenGen2Prompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'gen2 ok', timestamp: 2 });
        });
        await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'gen2 retry' });
        expect(seenGen2Prompt).toContain('[GEN_BUMP_RETRY_CLEAN_MSG]');
        expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }

      // (2) Startup boot() recovery of pending_dispatch after generation bump (1 -> 2) MUST also retain `unknown/1` (never `queued/1`)!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r4-p21-boot', goal: 'boot gen guard', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r4-p21-boot', waveId: wave.waveId, projectId: 'p1', title: 'Boot crash', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const sent = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[GEN_BUMP_BOOT_MSG]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: 'crash pre-dispatch',
            crashPoint: 'after_execution_intent_before_dispatch',
          }),
        ).rejects.toBeInstanceOf(SimulatedCrashError);

        // Bump generation 1 -> 2 before daemon boots!
        expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);
        const r1 = await env.restart();
        const afterBoot = r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')!;
        expect(afterBoot.status).toBe('unknown');
        expect(afterBoot.generation).toBe(1);
        expect(afterBoot.outcomeNote).toMatch(/generation changed/i);

        // Reconcile the boot-recovered execution intent with retry-clean -> delivery MUST STILL stay unknown/1 and lock releases!
        const bootEi = r1.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        r1.orch.reconciliationManager.reconcile('user:op', 'r4-p21-boot-rc', {
          intentId: bootEi.intentId,
          action: 'retry-clean',
          expectedWriteGeneration: bootEi.writeGeneration,
        });
        expect(r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')).toMatchObject({
          status: 'unknown',
          generation: 1,
        });

        // Explicit targetGeneration=2 requeues & delivers cleanly to gen-2!
        const recBoot = r1.orch.reconcileInboxDelivery('user:op', 'r4-p21-boot-gen2', {
          messageId: sent.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        });
        expect(recBoot.delivery).toMatchObject({ status: 'queued', generation: 2 });

        let seenBootPrompt = '';
        env.setTurnHandler(async (ctx) => {
          seenBootPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'boot gen2 ok', timestamp: 3 });
        });
        const t2 = r1.orch.store.createTask({
          taskId: 't-r4-p21-boot-2', waveId: wave.waveId, projectId: 'p1', title: 'Consume boot gen2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        await r1.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'boot gen2 run' });
        expect(seenBootPrompt).toContain('[GEN_BUMP_BOOT_MSG]');
        expect(r1.orch.store.getInboxDelivery(sent.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }
    });
  });

  describe('M2 R5 Counterexample Regression Suite (all 7 active defects: R2-NEW-P0, R1-P0-2, R1-P1-4, R1-P1-5, R3-NEW-P1-1, R1-P1-3-EXT, R1-P2-1-EXT)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect((caught as { code?: string }).code).toBe(expectedCode);
    };

    it('[R2-NEW-P0] closes all 3 merge reacceptance bypasses: any-quorum sibling protection, rejection obligation persistence, and openSession target freshness', async () => {
      // --- Path (1): Dual-target `any` WaitGroup where target 1 merged + crash-reconciled to pending M, target 2 succeeds ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 any-quorum merge protect', budget: env.org.config.runtime.waveBudget });
        const target1 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Merged sibling 1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const target2 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Fast sibling 2', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const downstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream any', assignee: 'cli/a', acceptor: 'cli/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const cliA = env.org.store.getPrincipal('cli/a')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wgAny = env.org.waitGroupEngine.requestInternalDependencies(cliA, 'r5-any-wg', {
          taskId: downstream.taskId,
          originTurnId: 'turn-r5-any',
          quorum: { mode: 'any', threshold: 1 },
          items: [
            { handlerAgentId: 'cli/pm', targetTaskId: target1.taskId, summary: 'branch 1' },
            { handlerAgentId: 'cli/pm', targetTaskId: target2.taskId, summary: 'branch 2' },
          ],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-any');

        // Merge target1 manually, crash at after_git_before_commit, restart, confirm_completed -> pending M
        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r5-any-wt1', {
          projectId: 'core', taskId: target1.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/r5-any.txt'), 'merged sibling 1\n');
        git(wt1.worktreePath, 'add', 'packages/core/r5-any.txt');
        git(wt1.worktreePath, 'commit', '-m', 'r5 any sibling 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        let crashIntentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm1, 'r5-any-merge1', {
            worktreeId: wt1.worktreeId, approvedSha: sha1, crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          crashIntentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const r1 = await env.restart();
        const pm1R = r1.store.getPrincipal('core/pm')!;
        const pm2R = r1.store.getPrincipal('cli/pm')!;
        const cliAR = r1.store.getPrincipal('cli/a')!;
        const chiefR = r1.store.getPrincipal('chief')!;
        const op1 = r1.store.getWorktreeOperationIntent(crashIntentId)!;
        const conf1 = r1.worktreeManager.reconcileWorktreeOperation(pm1R, 'r5-any-conf1', {
          intentId: crashIntentId, action: 'confirm_completed', expectedWriteGeneration: op1.writeGeneration,
        });
        const artM1 = conf1.reacceptanceArtifacts![0]!;
        expect(r1.store.getTask(target1.taskId)?.status).toBe('awaiting_review');

        // Now target2 succeeds -> satisfies `any` WaitGroup via target2!
        const att2 = r1.store.createAttempt({ taskId: target2.taskId, taskRevision: 1, executorAgentId: 'cli/pm', turnId: 'turn-t2' });
        r1.store.updateAttemptStatus(att2.attemptId, 'succeeded');
        const art2 = r1.submitArtifact(pm2R, 'r5-any-sub2', {
          taskId: target2.taskId, attemptId: att2.attemptId, kind: 'report', versionRef: 'v2', checksPassed: true, evidence: 't2 ok',
        }).artifact;
        r1.reviewArtifact(chiefR, 'r5-any-rev2', { artifactId: art2.artifactId, verdict: 'accepted' });

        // CRITICAL: target1 MUST NOT be marked `superseded_by_quorum` because its merge M awaits independent reacceptance!
        expect(r1.store.getWaitGroup(wgAny.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(r1.store.getTask(target1.taskId)?.status).toBe('awaiting_review');
        expect(r1.store.getArtifact(artM1.artifactId)?.verdict).toBe('pending');

        // Downstream resumes via its queued ResumeIntent, completes & gets accepted -> Wave MUST STILL NOT return succeeded/0 until M1 is independently accepted!
        const downRi = r1.store.listResumeIntents('queued').find((ri) => ri.taskId === downstream.taskId)!;
        expect(downRi).toBeTruthy();
        const downRun = await r1.dispatchTaskAttempt(downstream.taskId, {
          prompt: 'resume downstream',
          resumeIntentId: downRi.intentId,
          expectedTaskRevision: r1.store.getTask(downstream.taskId)!.revision,
        });
        const downArt = r1.submitArtifact(cliAR, 'r5-any-sub-down', {
          taskId: downstream.taskId, attemptId: downRun.attempt.attemptId, kind: 'report', versionRef: 'down-v1', checksPassed: true, evidence: 'down ok',
        }).artifact;
        r1.reviewArtifact(pm2R, 'r5-any-rev-down', { artifactId: downArt.artifactId, verdict: 'accepted' });

        const summaryBeforeM1 = r1.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summaryBeforeM1.status).not.toBe('succeeded');
        expect(summaryBeforeM1.exitCode).not.toBe(0);

        // Now independently accept M1 -> Wave finally succeeds with exitCode 0!
        const revM1 = r1.reviewArtifact(chiefR, 'r5-any-rev-m1', { artifactId: artM1.artifactId, verdict: 'accepted' });
        expect(revM1.taskStatus).toBe('succeeded');
        const summaryAfterM1 = r1.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summaryAfterM1.status).toBe('succeeded');
        expect(summaryAfterM1.exitCode).toBe(0);
        expect(pm2.agentId).toBe('cli/pm');
        expect(chief.agentId).toBe('chief');
      }

      // --- Path (2): Rejecting M keeps obligation alive (blocks adopted & old A resubmission) until superseding fix F or new merge M2 is accepted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 reject M keeps obligation', budget: env.org.config.runtime.waveBudget });
        const up = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream merged', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiter', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wg = env.org.waitGroupEngine.requestInternalDependencies(pm2, 'r5-rej-wg', {
          taskId: down.taskId, originTurnId: 'turn-r5-rej', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'cli/pm', targetTaskId: up.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-rej');
        const depId = wg.dependencies[0]!.requestId;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm1, 'r5-rej-wt', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r5-rej.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/r5-rej.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        const attA = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-a' });
        env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
        env.org.submitArtifact(pm1, 'r5-rej-sub-a', {
          taskId: up.taskId, attemptId: attA.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'old A',
        });

        const merged = env.org.worktreeManager.mergeWorktree(pm1, 'r5-rej-merge', {
          worktreeId: wt.worktreeId, approvedSha: shaA,
        });
        const artM = merged.reacceptanceArtifacts[0]!;
        const shaM = artM.versionRef;
        expect(shaM).not.toBe(shaA);

        // Reject M!
        const rejected = env.org.reviewArtifact(chief, 'r5-rej-m', {
          artifactId: artM.artifactId, verdict: 'rejected', note: 'integration test failed',
        });
        expect(rejected.taskStatus).toBe('ready');

        // (a) Downstream resolve_internal(adopted) MUST STILL BE REJECTED!
        expectErrorCode(
          () => env.org.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r5-rej-adopt', {
            requestId: depId, stage: 'adopted',
          }),
          'MERGE_REACCEPTANCE_REQUIRED',
        );
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');
        expect(env.org.store.listResumeIntents('queued')).toHaveLength(0);

        // (b) New attempt trying to resubmit old pre-merge version A MUST BE REJECTED!
        const revAfterReject = env.org.store.getTask(up.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: revAfterReject, executorAgentId: 'core/pm', turnId: 'turn-fix-1' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r5-rej-resubmit-a', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'trying old A',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Even direct DB insertion of old A MUST be rejected by reviewArtifact!
        const rogueA = env.org.store.createArtifact({
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'rogue A',
        });
        env.org.store.updateTask(up.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r5-rej-rev-rogue-a', { artifactId: rogueA.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // (c1) Legitimate superseding fix commit F built on top of M in repoRoot passes submit & review -> clears obligation & unblocks downstream!
        writeFileSync(join(env.root, 'packages/core/r5-fix.txt'), 'fix on top of M\n');
        git(env.root, 'add', 'packages/core/r5-fix.txt');
        git(env.root, 'commit', '-m', 'fix F on top of M');
        const shaF = git(env.root, 'rev-parse', 'HEAD');

        const artF = env.org.submitArtifact(pm1, 'r5-rej-sub-f', {
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF, checksPassed: true, evidence: 'fix F verified',
        }).artifact;
        const revF = env.org.reviewArtifact(chief, 'r5-rej-rev-f', { artifactId: artF.artifactId, verdict: 'accepted' });
        expect(revF.taskStatus).toBe('succeeded');
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(env.org.store.listResumeIntents('queued').some((ri) => ri.taskId === down.taskId)).toBe(true);

        // (c2) Single-task scenario with second mergeWorktree M2 after rejecting M1 -> M2 acceptance completes Wave cleanly!
        const wave2 = env.org.store.createWave({ goal: 'r5 single reject then merge M2', budget: env.org.config.runtime.waveBudget });
        const single = env.org.store.createTask({
          waveId: wave2.waveId, projectId: 'core', title: 'Single reject M1 -> M2', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r5-single-wt', {
          projectId: 'core', taskId: single.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/s1.txt'), 'v1\n');
        git(wt2.worktreePath, 'add', 'packages/core/s1.txt');
        git(wt2.worktreePath, 'commit', '-m', 's1');
        const s1Sha = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r5-single-m1', { worktreeId: wt2.worktreeId, approvedSha: s1Sha });
        env.org.reviewArtifact(chief, 'r5-single-rej-m1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        expect(env.org.budgetTracker.evaluateWaveSummary(wave2.waveId).status).not.toBe('succeeded');

        writeFileSync(join(wt2.worktreePath, 'packages/core/s1.txt'), 'v2 fixed\n');
        git(wt2.worktreePath, 'add', 'packages/core/s1.txt');
        git(wt2.worktreePath, 'commit', '-m', 's1 fix');
        const s2Sha = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        const m2 = env.org.worktreeManager.mergeWorktree(pm1, 'r5-single-m2', { worktreeId: wt2.worktreeId, approvedSha: s2Sha });
        const revM2 = env.org.reviewArtifact(chief, 'r5-single-acc-m2', { artifactId: m2.reacceptanceArtifacts[0]!.artifactId, verdict: 'accepted' });
        expect(revM2.taskStatus).toBe('succeeded');
        const sum2 = env.org.budgetTracker.evaluateWaveSummary(wave2.waveId);
        expect(sum2.status).toBe('succeeded');
        expect(sum2.exitCode).toBe(0);
      }

      // --- Path (3): Upstream merges M during downstream resume's async openSession -> startTurn NEVER gets stale A, rolls back until M accepted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 openSession upstream merge race', budget: env.org.config.runtime.waveBudget });
        const upstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const downstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Downstream D', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok', status: 'running', readOnly: true,
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const named = env.org.store.getPrincipal('core/named')!;
        const chief = env.org.store.getPrincipal('chief')!;

        env.org.waitGroupEngine.requestInternalDependencies(named, 'r5-race-wg', {
          taskId: downstream.taskId, originTurnId: 'turn-r5-race', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: upstream.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-race');

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-race-wt', {
          projectId: 'core', taskId: upstream.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r5-race.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/r5-race.txt');
        git(wt.worktreePath, 'commit', '-m', 'race A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        // Upstream initially accepted with A -> downstream becomes ready with queued ResumeIntent!
        const attU = env.org.store.createAttempt({ taskId: upstream.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u-a' });
        env.org.store.updateAttemptStatus(attU.attemptId, 'succeeded');
        const artA = env.org.submitArtifact(pm, 'r5-race-sub-a', {
          taskId: upstream.taskId, attemptId: attU.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'OLD_A_EVIDENCE',
        }).artifact;
        env.org.reviewArtifact(chief, 'r5-race-rev-a', { artifactId: artA.artifactId, verdict: 'accepted' });
        expect(env.org.store.getTask(downstream.taskId)?.status).toBe('ready');

        const downstreamPrompts: string[] = [];
        let mergedShaM = '';
        let injectedRace = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!injectedRace && input.principal.agentId === 'core/named') {
            injectedRace = true;
            // While downstream's resume is suspended in openSession, upstream merges M and transitions to awaiting_review!
            const m = env.org.worktreeManager.mergeWorktree(pm, 'r5-race-merge', {
              worktreeId: wt.worktreeId, approvedSha: shaA,
            });
            mergedShaM = m.mergedCommitSha!;
            expect(env.org.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');
          }
          return res;
        };
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${downstream.taskId}`)) {
            downstreamPrompts.push(ctx.prompt);
            const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
            env.org.submitArtifact(named, `r5-race-down-sub-${downstreamPrompts.length}`, {
              taskId: downstream.taskId, attemptId: attId, kind: 'report', versionRef: 'down-final', checksPassed: true, evidence: 'down done',
            });
          } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
            const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
            const reviewer = ctx.hostSessionId.endsWith(':chief') ? chief : pm;
            env.org.reviewArtifact(reviewer, `r5-race-rev-${artId}`, { artifactId: artId, verdict: 'accepted' });
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });

        try {
          const summary = await env.org.runWave(wave.waveId, { maxTicks: 15 });
          expect(summary.status).toBe('succeeded');
          expect(summary.exitCode).toBe(0);
        } finally {
          env.mock.openSession = origOpen;
        }

        expect(injectedRace).toBe(true);
        expect(mergedShaM).toBeTruthy();
        // CRITICAL: Downstream MUST NEVER execute startTurn with old A; its only startTurn received fresh M!
        expect(downstreamPrompts).toHaveLength(1);
        expect(downstreamPrompts[0]).not.toContain(shaA);
        expect(downstreamPrompts[0]).not.toContain('OLD_A_EVIDENCE');
        expect(downstreamPrompts[0]).toContain(mergedShaM);
      }
    });

    it('[R1-P0-2] enforces strict allowlist on Codex turn/steer responses across all 4 malformed frames plus unknown/completed fields, keeping delivery unknown after turn.completed', async () => {
      type R5SteerCase =
        | 'success_false'
        | 'delivered_false'
        | 'turn_wrong_thread'
        | 'turn_failed_error'
        | 'turn_completed'
        | 'extra_unknown_key'
        | 'valid_empty'
        | 'valid_allowlisted';

      const runCase = async (mode: R5SteerCase) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `agora-r5-p02-${mode}-`)));
        const dbPath = join(dir, 'state.sqlite');
        const clock = new ManualClock(1_760_700_000_000);
        let releaseTurnEnd!: () => void;
        const turnEndGate = new Promise<void>((r) => { releaseTurnEnd = r; });
        let steerReceivedResolve!: () => void;
        const steerReceived = new Promise<void>((r) => { steerReceivedResolve = r; });

        const spawnFn: SpawnFunction = () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const raw = Object.assign(new EventEmitter(), {
            stdin, stdout, stderr, pid: 99551,
            exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
            kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
              if (raw.exitCode !== null || raw.signalCode !== null) return false;
              raw.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
              queueMicrotask(() => { stdout.end(); stderr.end(); raw.emit('exit', null, raw.signalCode); });
              return true;
            },
          });
          const send = (obj: JsonObject) => stdout.write(JSON.stringify(obj) + '\n');
          createInterface({ input: stdin }).on('line', (line) => {
            if (!line.trim()) return;
            const msg = JSON.parse(line) as JsonObject;
            if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
            else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr-r5' } } });
            else if (msg.method === 'turn/start') {
              send({ id: msg.id, result: { turn: { id: 'turn-r5-1' } } });
              send({ method: 'turn/started', params: { threadId: 'thr-r5', turn: { id: 'turn-r5-1' } } });
              void turnEndGate.then(() => {
                send({ method: 'turn/completed', params: { threadId: 'thr-r5', turn: { id: 'turn-r5-1', status: 'completed' } } });
              });
            } else if (msg.method === 'turn/steer') {
              const payloads: Record<R5SteerCase, JsonObject> = {
                success_false: { success: false },
                delivered_false: { delivered: false },
                turn_wrong_thread: { accepted: true, turn: { id: 'turn-r5-1', threadId: 'other' } },
                turn_failed_error: { turn: { id: 'turn-r5-1', status: 'failed', error: { message: 'failed' } } },
                turn_completed: { turn: { id: 'turn-r5-1', status: 'completed' } },
                extra_unknown_key: { accepted: true, unexpectedFlag: true },
                valid_empty: {},
                valid_allowlisted: {
                  accepted: true, ok: true, status: 'accepted', rejected: false, stale: false, queued: false,
                  threadId: 'thr-r5', turnId: 'turn-r5-1',
                  turn: { id: 'turn-r5-1', threadId: 'thr-r5', status: 'inProgress' },
                },
              };
              send({ id: msg.id, result: payloads[mode] });
              steerReceivedResolve();
            }
          });
          return raw as SpawnedProcessLike;
        };

        const codex = new CodexAppServerAdapter({ spawnFn });
        const orch = new AgoraOrchestrator({
          workspaceId: `ws-r5-p02-${mode}`,
          dbPath,
          vaultBaseDir: join(dir, 'vault'),
          config: parseAgoraConfig({}),
          clock,
          providers: { 'codex-app-server': codex },
        });
        const chief: AgentPrincipal = {
          workspaceId: `ws-r5-p02-${mode}`, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
          allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
        };
        orch.registerAgent(chief, { engineKind: 'codex-app-server' });
        orch.boot();
        const p1Dir = join(dir, 'p1');
        mkdirSync(p1Dir, { recursive: true });
        const pm = orch.topologyManager.createProject(chief, 'init-p1', {
          projectId: 'p1', name: 'P1', rootDir: p1Dir, engineKind: 'codex-app-server',
        }).pmPrincipal;
        const w1 = orch.topologyManager.createWorker(pm, 'init-w1', {
          agentId: 'p1/w1', engineKind: 'codex-app-server',
        }).worker;
        const wave = orch.store.createWave({ goal: `r5 p02 ${mode}`, budget: orch.config.runtime.waveBudget });
        const task = orch.store.createTask({
          waveId: wave.waveId, projectId: 'p1', title: 'Steer target', assignee: w1.agentId, acceptor: pm.agentId, acceptanceCriteria: 'ok', targetDir: p1Dir,
        });

        try {
          const turnP = orch.dispatchTaskAttempt(task.taskId, { prompt: 'run' });
          await new Promise((r) => setTimeout(r, 30));
          const steerReceipt = await orch.intervene('user:op', w1.agentId, `steer-${mode}`);
          await steerReceived;
          releaseTurnEnd();
          const done = await turnP;
          expect(done.terminalEvent.type).toBe('turn.completed');

          const delivery = orch.store.getInboxDelivery(steerReceipt.messageId, w1.agentId)!;
          if (mode === 'valid_empty' || mode === 'valid_allowlisted') {
            expect(steerReceipt.status).toBe('accepted');
            expect(delivery.status).toBe('confirmed');
          } else {
            expect(steerReceipt.status).toBe('unknown');
            expect(delivery.status).toBe('unknown');
          }
        } finally {
          await orch.shutdown();
          rmSync(dir, { recursive: true, force: true });
        }
      };

      for (const mode of [
        'success_false',
        'delivered_false',
        'turn_wrong_thread',
        'turn_failed_error',
        'turn_completed',
        'extra_unknown_key',
        'valid_empty',
        'valid_allowlisted',
      ] as const) {
        await runCase(mode);
      }
    });

    it('[R1-P1-4] handles pauseTask during openSession rollback, SQLITE_BUSY rollback retry + slot release, and zero idle billing on activeIntervalStartedAt=null failure', async () => {
      // (1) pauseTask called while openSession is pending, then openSession throws transient error -> unpause restores ready & runWave delivers acceptedResults!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r5-p14-pause', goal: 'pause during openSession', budget: env.orch.config.runtime.waveBudget });
        const child = env.orch.store.createTask({
          taskId: 't-r5-p14-child', waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 'turn-c1' });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'R5_PAUSED_CHILD_RESULT', checksPassed: true,
        });
        env.orch.store.recordArtifactVerdict(childArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const parent = env.orch.store.createTask({
          taskId: 't-r5-p14-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent paused', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r5-p14-wg', {
          taskId: parent.taskId, originTurnId: 'turn-p14-pause-orig', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-p14-pause-orig');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri).toBeTruthy();

        const origOpen = env.mock.openSession.bind(env.mock);
        let openAttempt = 0;
        env.mock.openSession = async (input, signal) => {
          openAttempt++;
          if (openAttempt === 1) {
            // Pause task while openSession is suspended, then fail openSession with transient error!
            env.orch.waitGroupEngine.pauseTask('user:op', 'r5-pause-mid-open', parent.taskId);
            throw new Error('transient network drop during openSession');
          }
          return origOpen(input, signal);
        };

        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, {
            prompt: 'initial resume', resumeIntentId: ri.intentId, expectedTaskRevision: parent.revision,
          }),
        ).rejects.toThrow('transient network drop');
        env.mock.openSession = origOpen;

        const pausedTask = env.orch.store.getTask(parent.taskId)!;
        expect(pausedTask.status).toBe('paused');
        expect(pausedTask.prePauseStatus).toBe('ready');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('queued');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);

        // Unpause -> MUST restore to 'ready' (NOT 'failed'), and runWave executes startTurn with acceptedResults!
        env.orch.waitGroupEngine.unpauseTask('user:op', 'r5-unpause-mid-open', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('ready');

        const seenPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          seenPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 5 });
        expect(seenPrompts.some((p) => p.includes('R5_PAUSED_CHILD_RESULT'))).toBe(true);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
      }

      // (2) Single SQLITE_BUSY inside pre-dispatch rollback on updateExecutionIntent -> retries cleanly & releases slot (and persistent BUSY still releases slot!)
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r5-p14-busy', goal: 'rollback SQLITE_BUSY', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r5-p14-busy', waveId: wave.waveId, projectId: 'p1', title: 'Rollback busy', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', targetDir: join(env.dir, 'p1'),
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_BUSY_ROLLBACK_MSG]',
        });

        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        let busyInjections = 0;
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed' && busyInjections === 0) {
            busyInjections++;
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };

        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('prompt failed before dispatch'); },
          }),
        ).rejects.toThrow('prompt failed before dispatch');
        env.orch.store.updateExecutionIntent = origUpdateEi;

        expect(busyInjections).toBe(1);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.store.getTask(task.taskId)?.status).toBe('ready');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('queued');

        // Immediate retry succeeds cleanly!
        let deliveredPrompt = '';
        env.setTurnHandler(async (ctx) => {
          deliveredPrompt = ctx.prompt;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        const ok = await env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'retry after busy' });
        expect(ok.terminalEvent.type).toBe('turn.completed');
        expect(deliveredPrompt).toContain('[R5_BUSY_ROLLBACK_MSG]');
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);

        // Persistent SQLITE_BUSY (all 3 rollback retries fail) -> concurrency slot STILL unconditionally released in finally!
        const task2 = env.orch.store.createTask({
          taskId: 't-r5-p14-busy-perm', waveId: wave.waveId, projectId: 'p1', title: 'Perm busy', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') {
            throw Object.assign(new Error('SQLITE_BUSY: persistent lock'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task2.taskId, { prompt: () => { throw new Error('prompt boom'); } }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        expect(env.orch.isAgentBusy('p1/w1')).toBe(false);
      }

      // (3) activeIntervalStartedAt=null write fails on branch end -> advancing clock 1050ms (> 1000ms limit) while idle MUST NOT bill idle time or exhaust Wave budget!
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({
          waveId: 'wv-r5-p14-idle',
          goal: 'zero idle billing',
          budget: { maxTotalTurns: 10, maxDurationMs: 1000, maxParallelBranches: 2 },
        });
        const t1 = env.orch.store.createTask({
          taskId: 't-r5-p14-idle-1', waveId: wave.waveId, projectId: 'p1', title: 'Short active turn', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r5-p14-idle-2', waveId: wave.waveId, projectId: 'p1', title: 'Later turn', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });

        env.setTurnHandler(async (ctx) => {
          env.clock.advance(50);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done 50ms', timestamp: env.clock.now() });
        });

        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let blockClose = true;
        env.orch.store.updateWave = (id, patch) => {
          if (blockClose && patch.activeIntervalStartedAt === null) {
            throw Object.assign(new Error('SQLITE_BUSY on activeIntervalStartedAt=null'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };

        const done1 = await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'run 50ms' });
        expect(done1.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.budgetTracker.getActiveBranchCount(wave.waveId)).toBe(0);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
        // DB still holds unclosed activeIntervalStartedAt because close write threw!
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();

        // Advance clock by 1050ms while completely idle (total wall elapsed = 1100ms > 1000ms maxDurationMs!)
        env.clock.advance(1050);
        expect(env.orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);
        expect(env.orch.budgetTracker.checkBudget(wave.waveId)).toEqual({ exhausted: false });
        expect(env.orch.budgetTracker.enforceBudgetExhaustion(wave.waveId)).toEqual([]);
        expect(env.orch.store.getTask(t2.taskId)?.status).toBe('ready');

        // Restore DB writes -> flushing/summary persists activeIntervalStartedAt=null & activeDurationMs=50 (zero idle time billed!)
        blockClose = false;
        env.orch.store.updateWave = origUpdateWave;
        const summary = env.orch.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.activeDurationMs).toBe(50);
        expect(env.orch.store.getWave(wave.waveId)).toMatchObject({
          activeDurationMs: 50,
          activeIntervalStartedAt: null,
        });
      }
    });

    it('[R1-P1-5] enforces originWaveId isolation in BOTH initial and post-openSession atomic inbox leases for same pm-dm channel', async () => {
      const env = makeSimpleEnv();
      const wa = env.orch.store.createWave({ waveId: 'wv-r5-dm-a', goal: 'Wave A', budget: env.orch.config.runtime.waveBudget });
      const wb = env.orch.store.createWave({ waveId: 'wv-r5-dm-b', goal: 'Wave B', budget: env.orch.config.runtime.waveBudget });

      const waitA = env.orch.store.createTask({
        taskId: 't-r5-dm-wa', waveId: wa.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });
      const waitB = env.orch.store.createTask({
        taskId: 't-r5-dm-wb', waveId: wb.waveId, projectId: 'p1', title: 'Wait B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });
      expect(waitA.taskId).toBeTruthy();
      expect(waitB.taskId).toBeTruthy();

      // Send msgA from p1/pm during active wa turn, and msgB during active wb turn!
      let msgAId = '';
      let msgBId = '';
      let msgCId = '';
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'sender-in-wa') {
          msgAId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[PM_DM_FROM_WA_ONLY]',
          }).message.messageId;
        } else if (ctx.prompt === 'sender-in-wb') {
          msgBId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[PM_DM_FROM_WB_PREQUEUED]',
          }).message.messageId;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: wa.waveId, scope: 'project:p1', prompt: 'sender-in-wa' });
      await env.orch.dispatchCoordinationTurn('p1/pm', { waveId: wb.waveId, scope: 'project:p1', prompt: 'sender-in-wb' });
      expect(env.orch.store.getChannelMessage(msgAId)?.metadata?.originWaveId).toBe(wa.waveId);
      expect(env.orch.store.getChannelMessage(msgBId)?.metadata?.originWaveId).toBe(wb.waveId);

      // Hook openSession for p2/pm during wa: inject a NEW wb message (msgC) while wa's openSession is suspended (tests 2nd atomic lease!)
      const origOpen = env.mock.openSession.bind(env.mock);
      let injectedMidOpen = false;
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        if (!injectedMidOpen && input.principal.agentId === 'p2/pm') {
          injectedMidOpen = true;
          msgCId = env.orch.sendChannelMessage({
            caller: env.p1Pm,
            scopeId: 'pm-dm:p1__p2',
            fromActor: 'agent:p1/pm',
            toAgentId: 'p2/pm',
            body: '[PM_DM_FROM_WB_MID_OPENSESSION]',
            metadata: { originWaveId: wb.waveId },
          }).message.messageId;
        }
        return res;
      };

      const p2Prompts: Array<{ wave: string; prompt: string }> = [];
      let currentWaveLabel = 'wa';
      env.setTurnHandler(async (ctx) => {
        if (ctx.hostSessionId.endsWith(':p2/pm')) {
          p2Prompts.push({ wave: currentWaveLabel, prompt: ctx.prompt });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      try {
        // Run ONLY wa -> MUST lease & confirm ONLY msgA, leaving msgB and msgC untouched as queued!
        currentWaveLabel = 'wa';
        await env.orch.runWave(wa.waveId, { maxTicks: 3 });
      } finally {
        env.mock.openSession = origOpen;
      }

      expect(injectedMidOpen).toBe(true);
      const waPrompts = p2Prompts.filter((p) => p.wave === 'wa');
      expect(waPrompts).toHaveLength(1);
      expect(waPrompts[0]!.prompt).toContain('[PM_DM_FROM_WA_ONLY]');
      expect(waPrompts[0]!.prompt).not.toContain('[PM_DM_FROM_WB_PREQUEUED]');
      expect(waPrompts[0]!.prompt).not.toContain('[PM_DM_FROM_WB_MID_OPENSESSION]');
      expect(env.orch.store.getInboxDelivery(msgAId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgBId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(msgCId, 'p2/pm')?.status).toBe('queued');

      // Now run wb -> delivers & confirms BOTH msgB and msgC!
      currentWaveLabel = 'wb';
      await env.orch.runWave(wb.waveId, { maxTicks: 3 });
      const wbPrompts = p2Prompts.filter((p) => p.wave === 'wb');
      expect(wbPrompts).toHaveLength(1);
      expect(wbPrompts[0]!.prompt).toContain('[PM_DM_FROM_WB_PREQUEUED]');
      expect(wbPrompts[0]!.prompt).toContain('[PM_DM_FROM_WB_MID_OPENSESSION]');
      expect(env.orch.store.getInboxDelivery(msgBId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgCId, 'p2/pm')?.status).toBe('confirmed');
    });

    it('[R3-NEW-P1-1] transitions prepare to unknown (never failed_clean) on executing SQLITE_BUSY AND writePrepareDepsReceipt EIO, keeping lock for online reconcile', async () => {
      // (1) SQLITE_BUSY when persisting phase='executing' -> MUST enter unknown (NOT failed_clean) & retain lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 executing busy', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Exec busy', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        const origUpdate = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let hits = 0;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          if (patch.phase === 'executing') {
            hits++;
            throw Object.assign(new Error('SQLITE_BUSY on executing write'), { code: 'SQLITE_BUSY' });
          }
          return origUpdate(id, patch);
        };

        await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
          code: 'WORKTREE_OPERATION_UNKNOWN',
        });
        env.org.store.updateWorktreeOperationIntent = origUpdate;
        expect(hits).toBe(1);

        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Online reconcile succeeds immediately without WORKTREE_OPERATION_NOT_UNKNOWN!
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r5-exec-busy-rec', {
          intentId: op.intentId, action: 'confirm_aborted', expectedWriteGeneration: op.writeGeneration, confirmedStopped: true,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }

      // (2) EIO during writePrepareDepsReceipt -> MUST enter unknown (NOT failed_clean) & retain lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 receipt eio', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Receipt EIO', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        await expect(
          env.org.parallel.prepareTask(task.taskId, {
            writeDepsReceipt: () => {
              throw Object.assign(new Error('EIO: i/o error writing prepare receipt'), { code: 'EIO' });
            },
          }),
        ).rejects.toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.depsReceipt).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // confirm_completed MUST fail without receipt; confirm_aborted succeeds online!
        expectErrorCode(
          () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r5-eio-comp-fail', {
            intentId: op.intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_RECONCILE_MISMATCH',
        );
        const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r5-eio-abort-ok', {
          intentId: op.intentId, action: 'confirm_aborted', expectedWriteGeneration: op.writeGeneration,
        });
        expect(rec.lockReleased).toBe(true);
        expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();
      }
    });

    it('[R1-P1-3-EXT] distinguishes symbolic-ref ETIMEDOUT/failure from detached HEAD in BOTH normal verifying settlement and online confirm_completed, retaining dual locks', async () => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const makeFaultyGitDir = (dir: string, targetRepo: string, mode: 'etimedout' | 'silent_exit_1') => {
        const fakeGitDir = join(dir, `fake-git-${mode}-${Math.random().toString(36).slice(2, 6)}`);
        mkdirSync(fakeGitDir, { recursive: true });
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(
          fakeGitPath,
          [
            '#!/usr/bin/env node',
            "const { execFileSync } = require('node:child_process');",
            'const args = process.argv.slice(2);',
            `const isTargetSymRef = args[0] === 'symbolic-ref' && process.cwd() === ${JSON.stringify(targetRepo)};`,
            'if (isTargetSymRef) {',
            ...(mode === 'etimedout'
              ? ["  process.stderr.write('git symbolic-ref timed out: ETIMEDOUT\\n');", '  process.exit(124);']
              : ['  process.exit(1);']),
            '}',
            `try { execFileSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }); } catch (e) { process.exit(e.status || 1); }`,
          ].join('\n') + '\n',
          'utf8',
        );
        chmodSync(fakeGitPath, 0o755);
        return fakeGitDir;
      };

      // (1) Normal verifying settlement: detached target repo reattached to a branch + symbolic-ref ETIMEDOUT -> MUST refuse settlement & retain dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout verifying', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached verifying timeout', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-ext-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/ext1.txt'), 'ext1\n');
        git(wt.worktreePath, 'add', 'packages/core/ext1.txt');
        git(wt.worktreePath, 'commit', '-m', 'ext1');

        const fakeGitDir = makeFaultyGitDir(env.dir, env.root, 'etimedout');
        const origPath = process.env.PATH ?? '';
        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let switched = false;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          const res = origUpdateOp(id, patch);
          if (!switched && patch.phase === 'verifying') {
            switched = true;
            // Reattach to a branch AND inject ETIMEDOUT on symbolic-ref right before verifying live check!
            git(env.root, 'checkout', '-b', 'sneaky-verifying-branch');
            process.env.PATH = `${fakeGitDir}:${origPath}`;
          }
          return res;
        };

        try {
          expectErrorCode(
            () => env.org.worktreeManager.mergeWorktree(pm, 'r5-ext-merge1', { worktreeId: wt.worktreeId }),
            'WORKTREE_OPERATION_UNKNOWN',
          );
        } finally {
          process.env.PATH = origPath;
          env.org.store.updateWorktreeOperationIntent = origUpdateOp;
        }

        expect(switched).toBe(true);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).not.toBe('merged');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (2) Crash recovery + online confirm_completed: detached target repo reattached to branch + symbolic-ref ETIMEDOUT (and silent exit 1!) -> MUST reject & retain dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout reconcile', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached reconcile timeout', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-ext-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/ext2.txt'), 'ext2\n');
        git(wt.worktreePath, 'add', 'packages/core/ext2.txt');
        git(wt.worktreePath, 'commit', '-m', 'ext2');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'r5-ext-merge2', {
            worktreeId: wt.worktreeId, crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const shaM = git(env.root, 'rev-parse', 'HEAD');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.originalBranch).toBeNull();
        expect(op.phase).toBe('unknown');

        // Reattach to named branch at M
        git(env.root, 'checkout', '-b', 'sneaky-reconcile-branch');

        const origPath = process.env.PATH ?? '';
        for (const mode of ['etimedout', 'silent_exit_1'] as const) {
          const fakeGitDir = makeFaultyGitDir(env.dir, env.root, mode);
          process.env.PATH = `${fakeGitDir}:${origPath}`;
          try {
            const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
            expect(obs.git.branchReadable).toBe(false);
            expect(obs.git.branchMergedIntoHead).toBe(false);
            expect(obs.suggestedAction).toBe('manual_cleanup_required');

            expectErrorCode(
              () => restarted.worktreeManager.reconcileWorktreeOperation(pm2, `r5-ext-rec-${mode}`, {
                intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
              }),
              'WORKTREE_RECONCILE_MISMATCH',
            );
            expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
            expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
          } finally {
            process.env.PATH = origPath;
          }
        }

        // Detach back to M with real git -> confirm_completed succeeds and releases both locks!
        git(env.root, 'checkout', '--detach', shaM);
        const ok = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r5-ext-rec-ok', {
          intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
        });
        expect(ok.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
        expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();
      }
    });

    it('[R1-P2-1-EXT] keeps bump_generation stale queued/1 non-auto-deliverable while supporting explicit inbox.reconcile handling and blocking active queued', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r5-p21-ext', goal: 'stale queued reconcile', budget: env.orch.config.runtime.waveBudget });

      // Enqueue two never-leased messages at generation 1
      const m1 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_STALE_QUEUED_REQUEUE]',
      });
      const m2 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_STALE_QUEUED_CONFIRM]',
      });
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });
      expect(env.orch.store.getInboxDelivery(m2.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // Bump generation 1 -> 2
      expect(env.orch.store.bumpPrincipalGeneration('p1/w1')).toBe(2);

      // (1) Invariant preserved: gen-2 recipient MUST NOT auto-lease queued/1 deliveries!
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });
      const t1 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-auto', waveId: wave.waveId, projectId: 'p1', title: 'No auto cross-gen', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'gen2-turn-1' });
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_REQUEUE]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_CONFIRM]');
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });
      expect(env.orch.store.getInboxDelivery(m2.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // Discoverable via listInboxDeliveries({ staleOnly: true })
      const staleList = env.orch.listInboxDeliveries({ recipientAgentId: 'p1/w1', staleOnly: true });
      expect(staleList.map((d) => d.messageId)).toEqual(expect.arrayContaining([m1.message.messageId, m2.message.messageId]));

      // (2) Omitting targetGeneration or passing stale generation=1 rejects with STALE_GENERATION and leaves queued/1 untouched!
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-omit', {
          messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue',
        }),
        'STALE_GENERATION',
      );
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-old-gen', {
          messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 1,
        }),
        'STALE_GENERATION',
      );
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 1 });

      // (3) Explicit targetGeneration=2 migrates m1 to queued/2 and gen-2 recipient consumes & confirms it!
      const migrated = env.orch.reconcileInboxDelivery('user:op', 'r5-p21-migrate', {
        messageId: m1.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
      });
      expect(migrated.delivery).toMatchObject({ status: 'queued', generation: 2 });

      const t2 = env.orch.store.createTask({
        taskId: 't-r5-p21-gen2-consume', waveId: wave.waveId, projectId: 'p1', title: 'Consume migrated', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'gen2-turn-2' });
      expect(seenPrompts.at(-1)).toContain('[R5_STALE_QUEUED_REQUEUE]');
      expect(seenPrompts.at(-1)).not.toContain('[R5_STALE_QUEUED_CONFIRM]');
      expect(env.orch.store.getInboxDelivery(m1.message.messageId, 'p1/w1')?.status).toBe('confirmed');

      // (4) Explicit confirm closes stale queued/1 m2 without delivering to gen-2!
      const confirmedStale = env.orch.reconcileInboxDelivery('user:op', 'r5-p21-confirm-stale', {
        messageId: m2.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm', note: 'superseded by gen 2',
      });
      expect(confirmedStale.delivery).toMatchObject({ status: 'confirmed', generation: 1 });

      // (5) Normal active current-generation queued/2 delivery STILL strictly rejected with INBOX_DELIVERY_NOT_UNKNOWN!
      const m3 = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R5_ACTIVE_GEN2_QUEUED]',
      });
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 2 });
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-active-req', {
          messageId: m3.message.messageId, recipientAgentId: 'p1/w1', action: 'requeue', targetGeneration: 2,
        }),
        'INBOX_DELIVERY_NOT_UNKNOWN',
      );
      expectErrorCode(
        () => env.orch.reconcileInboxDelivery('user:op', 'r5-p21-active-conf', {
          messageId: m3.message.messageId, recipientAgentId: 'p1/w1', action: 'confirm',
        }),
        'INBOX_DELIVERY_NOT_UNKNOWN',
      );
      expect(env.orch.store.getInboxDelivery(m3.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', generation: 2 });
    });
  });

  describe('M2 R6 Counterexample Regression Suite (all 6 active defects: R2-NEW-P0, R1-P1-4, R3-NEW-P1-1, R5-NEW-P1-1, R5-NEW-P1-2, R5-NEW-P2-1)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect((caught as { code?: string }).code).toBe(expectedCode);
    };

    it('[R2-NEW-P0] accumulates non-ancestral merge reacceptance obligations without overwriting AND enforces one shared resume target validity assertion across WaitGroupEngine, WaveDriver, and TurnDispatcher', async () => {
      // --- (1) Cumulative non-ancestral merge obligations (diverged branches on same repoRoot): accepting M2 MUST NOT clear unaccepted M1! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 cumulative non-ancestral merges', budget: env.org.config.runtime.waveBudget });
        const up = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Dual-branch upstream', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiter', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wg = env.org.waitGroupEngine.requestInternalDependencies(pm2, 'r6-cum-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-cum', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'cli/pm', targetTaskId: up.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r6-cum');
        const depId = wg.dependencies[0]!.requestId;

        const baseSha = git(env.root, 'rev-parse', 'HEAD');

        // Merge M1 on branch `dev`
        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r6-cum-wt1', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/cum-1.txt'), 'm1\n');
        git(wt1.worktreePath, 'add', 'packages/core/cum-1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'cum commit 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r6-cum-merge1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(1);

        // Switch root to a separate diverged branch `alt` rooted at baseSha (so M1 is NOT an ancestor of alt HEAD!)
        git(env.root, 'checkout', '-b', 'alt', baseSha);
        const altHeadBefore = git(env.root, 'rev-parse', 'HEAD');
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r6-cum-wt2', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/cum-2.txt'), 'm2\n');
        git(wt2.worktreePath, 'add', 'packages/core/cum-2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'cum commit 2');
        const sha2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');

        // CRITICAL (R7): Phase-1 pre-merge guard MUST reject merging on diverged branch `alt` BEFORE executing any Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm1, 'r6-cum-merge2', { worktreeId: wt2.worktreeId, approvedSha: sha2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(altHeadBefore);
        expect(env.org.store.getWorktreeRecord(wt2.worktreeId)?.status).toBe('active');
        const obsStillM1 = getMergeReacceptanceObligations(env.org.store, up.taskId);
        expect(obsStillM1).toHaveLength(1);
        expect(obsStillM1[0]!.mergedCommitSha).toBe(shaM1);
        expect(obsStillM1[0]!.targetBranch).toBe('refs/heads/dev');

        // Also create a real non-ancestral commit N on `alt` (M1 is NOT an ancestor of N):
        writeFileSync(join(env.root, 'packages/core/alt-only.txt'), 'alt commit N\n');
        git(env.root, 'add', 'packages/core/alt-only.txt');
        git(env.root, 'commit', '-m', 'alt commit N');
        const shaN = git(env.root, 'rev-parse', 'HEAD');

        // Directly calling requireReacceptance(N) where M1 is NOT an ancestor of N MUST throw MERGE_REACCEPTANCE_MISMATCH and preserve M1!
        const revBeforeRebind = env.org.store.getTask(up.taskId)!.revision;
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt2, shaN, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(up.taskId)!.revision).toBe(revBeforeRebind);
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId).map((o) => o.mergedCommitSha)).toEqual([shaM1]);

        // Even if the DB already holds two non-ancestral obligations [M1, N] (e.g. legacy state),
        // accepting N alone, accepting F (covers M1 only, NOT N), or accepting N then M1 MUST ALL be rejected without stripping ANY obligation!
        const bumpedRev = env.org.store.updateTask(up.taskId, { status: 'awaiting_review', bumpRevision: true }).revision;
        const attN = env.org.store.createAttempt({
          taskId: up.taskId, taskRevision: bumpedRev, executorAgentId: 'core/pm', turnId: 'turn-diverged-n',
          retryReason: 'worktree_merge_reacceptance:' + wt2.worktreeId,
        });
        env.org.store.updateAttemptStatus(attN.attemptId, 'succeeded');
        const artN = env.org.store.createArtifact({
          taskId: up.taskId, attemptId: attN.attemptId, kind: 'git_commit', versionRef: shaN, checksPassed: true,
        });
        saveMergeReacceptanceObligations(env.org.store, up.taskId, [
          obsStillM1[0]!,
          {
            obligationId: 'mro-diverged-n',
            worktreeId: wt2.worktreeId,
            repoRoot: env.root,
            targetBranch: 'refs/heads/dev',
            mergedCommitSha: shaN,
            requiredCommitShas: [shaN],
            attemptId: attN.attemptId,
            artifactId: artN.artifactId,
            taskRevision: bumpedRev,
            status: 'pending_reacceptance',
            forbiddenVersionRefs: [baseSha],
          },
        ]);

        // Accepting exactPending artN MUST FAIL because N does NOT cover M1 (no exactPending bypass, no stripping!)
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r7-div-acc-n', { artifactId: artN.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);
        expect(env.org.store.getTask(up.taskId)?.status).toBe('awaiting_review');
        expectErrorCode(
          () => env.org.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r7-div-adopt-mid', {
            requestId: depId, stage: 'adopted',
          }),
          'MERGE_REACCEPTANCE_REQUIRED',
        );
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // Rejecting pending artN IS allowed (marks rejected_awaiting_superseding while preserving BOTH obligations!)
        const rejN = env.org.reviewArtifact(chief, 'r7-div-rej-n', { artifactId: artN.artifactId, verdict: 'rejected', note: 'must unify M1 and N' });
        expect(rejN.taskStatus).toBe('ready');
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);

        // Switch back to `dev` (at M1) and create F on top of M1 ONLY (covers M1 but NOT N) -> MUST BE REJECTED!
        git(env.root, 'checkout', 'dev');
        writeFileSync(join(env.root, 'packages/core/only-m1-fix.txt'), 'fix F on M1 without N\n');
        git(env.root, 'add', 'packages/core/only-m1-fix.txt');
        git(env.root, 'commit', '-m', 'fix F on M1 only');
        const shaFOnlyM1 = git(env.root, 'rev-parse', 'HEAD');

        const revForFix = env.org.store.getTask(up.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: revForFix, executorAgentId: 'core/pm', turnId: 'turn-r7-unify' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-f-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaFOnlyM1, checksPassed: true, evidence: 'missing N',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Re-submitting M1 alone or N alone is ALSO rejected!
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-m1-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaM1, checksPassed: true, evidence: 'only M1',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-n-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaN, checksPassed: true, evidence: 'only N',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // Now create ONE unified merge commit U on `dev` that merges `alt` (so BOTH M1 and N are real Git ancestors of U!)
        git(env.root, 'merge', '--no-ff', '-m', 'unified merge U covering M1 and N', 'alt');
        const shaU = git(env.root, 'rev-parse', 'HEAD');
        const artU = env.org.submitArtifact(pm1, 'r7-div-sub-u', {
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaU, checksPassed: true, evidence: 'unified U',
        }).artifact;
        const revU = env.org.reviewArtifact(chief, 'r7-div-acc-u', { artifactId: artU.artifactId, verdict: 'accepted' });
        expect(revU.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(0);
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(env.org.store.listResumeIntents('queued').some((ri) => ri.taskId === down.taskId)).toBe(true);
      }

      // --- (2) Rejected M1 blocks switching target to another branch (alt2) BEFORE Git merge, preserves M1 obligation, rejects old A1, and closes ONLY on superseding fix F1 built on M1 on `dev` ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r7 rejected M1 blocks diverged merge', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Rejected M1 + diverged guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;
        const baseSha = git(env.root, 'rev-parse', 'HEAD');

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r6-rejcum-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/rc1.txt'), 'a1\n');
        git(wt1.worktreePath, 'add', 'packages/core/rc1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'a1');
        const shaA1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r6-rejcum-m1', { worktreeId: wt1.worktreeId, approvedSha: shaA1 });
        const shaM1 = m1.mergedCommitSha!;
        env.org.reviewArtifact(chief, 'r6-rejcum-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Switch root to diverged branch alt2 (missing M1) -> mergeWorktree MUST be rejected BEFORE any Git merge!
        git(env.root, 'checkout', '-b', 'alt2', baseSha);
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r6-rejcum-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/rc2.txt'), 'a2\n');
        git(wt2.worktreePath, 'add', 'packages/core/rc2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'a2');
        const shaA2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm1, 'r6-rejcum-m2', { worktreeId: wt2.worktreeId, approvedSha: shaA2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(baseSha);
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(1);
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)[0]!.mergedCommitSha).toBe(shaM1);

        // Old A1 STILL rejected; superseding fix F1 on top of M1 on `dev` closes M1 and completes Wave!
        const revNow = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revNow, executorAgentId: 'core/pm', turnId: 'turn-r6-f1' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r6-rejcum-old-a1', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA1, checksPassed: true, evidence: 'stale a1',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        git(env.root, 'checkout', 'dev');
        writeFileSync(join(env.root, 'packages/core/rc1-fix.txt'), 'fix on M1\n');
        git(env.root, 'add', 'packages/core/rc1-fix.txt');
        git(env.root, 'commit', '-m', 'fix F1 on M1');
        const shaF1 = git(env.root, 'rev-parse', 'HEAD');

        const artF1 = env.org.submitArtifact(pm1, 'r6-rejcum-sub-f1', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF1, checksPassed: true, evidence: 'fix F1',
        }).artifact;
        const revF1 = env.org.reviewArtifact(chief, 'r6-rejcum-acc-f1', { artifactId: artF1.artifactId, verdict: 'accepted' });
        expect(revF1.taskStatus).toBe('succeeded');
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({ status: 'succeeded', exitCode: 0 });
      }

      // --- (3) Shared resume target validity assertion: earlier WaitGroup's adopted target U1 enters pending merge reacceptance while WG2 is active/queued -> WaitGroupEngine, WaveDriver, AND direct dispatchTaskAttempt (with or without resumeIntentId) ALL block! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 shared resume target assertion', budget: env.org.config.runtime.waveBudget });
        const u1 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const u2 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U2', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Downstream D', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok', status: 'running', readOnly: true,
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const named = env.org.store.getPrincipal('core/named')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Satisfy WG1 on U1 first
        const wg1 = env.org.waitGroupEngine.requestInternalDependencies(named, 'r6-sh-wg1', {
          taskId: down.taskId, originTurnId: 'turn-sh-1', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: u1.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-sh-1');
        const attU1 = env.org.store.createAttempt({ taskId: u1.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u1' });
        env.org.store.updateAttemptStatus(attU1.attemptId, 'succeeded');
        const artU1 = env.org.submitArtifact(pm, 'r6-sh-sub-u1', {
          taskId: u1.taskId, attemptId: attU1.attemptId, kind: 'report', versionRef: 'u1-v1', checksPassed: true, evidence: 'U1_OLD',
        }).artifact;
        env.org.reviewArtifact(chief, 'r6-sh-rev-u1', { artifactId: artU1.artifactId, verdict: 'accepted' });
        expect(env.org.store.getWaitGroup(wg1.waitGroup.waitGroupId)?.status).toBe('satisfied');
        const ri1 = env.org.store.listResumeIntents('queued').find((r) => r.waitGroupId === wg1.waitGroup.waitGroupId)!;
        env.org.store.cancelResumeIntent(ri1.intentId);

        // Register WG2 on U2 and satisfy WG2 -> down has queued ri2 for WG2!
        env.org.store.updateTask(down.taskId, { status: 'running' });
        const wg2 = env.org.waitGroupEngine.requestInternalDependencies(named, 'r6-sh-wg2', {
          taskId: down.taskId, originTurnId: 'turn-sh-2', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: u2.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-sh-2');
        const attU2 = env.org.store.createAttempt({ taskId: u2.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u2' });
        env.org.store.updateAttemptStatus(attU2.attemptId, 'succeeded');
        const artU2 = env.org.submitArtifact(pm, 'r6-sh-sub-u2', {
          taskId: u2.taskId, attemptId: attU2.attemptId, kind: 'report', versionRef: 'u2-v1', checksPassed: true, evidence: 'U2_OK',
        }).artifact;
        env.org.reviewArtifact(chief, 'r6-sh-rev-u2', { artifactId: artU2.artifactId, verdict: 'accepted' });
        const ri2 = env.org.store.listResumeIntents('queued').find((r) => r.waitGroupId === wg2.waitGroup.waitGroupId)!;
        expect(ri2).toBeTruthy();

        // Now U1 (from earlier WG1!) merges M1 -> pending reacceptance!
        const { worktree: wtU1 } = env.org.worktreeManager.createWorktree(pm, 'r6-sh-wt1', {
          projectId: 'core', taskId: u1.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wtU1.worktreePath, 'packages/core/sh-u1.txt'), 'u1 merge\n');
        git(wtU1.worktreePath, 'add', 'packages/core/sh-u1.txt');
        git(wtU1.worktreePath, 'commit', '-m', 'u1 merge');
        const mU1 = env.org.worktreeManager.mergeWorktree(pm, 'r6-sh-m1', { worktreeId: wtU1.worktreeId });
        const artMU1 = mU1.reacceptanceArtifacts[0]!;

        // (a) Direct dispatchTaskAttempt WITH ri2 MUST reject with MERGE_REACCEPTANCE_REQUIRED!
        await expect(
          env.org.dispatchTaskAttempt(down.taskId, { prompt: 'try resume ri2', resumeIntentId: ri2.intentId }),
        ).rejects.toMatchObject({ code: 'MERGE_REACCEPTANCE_REQUIRED' });

        // (b) Direct dispatchTaskAttempt WITHOUT resumeIntentId MUST ALSO reject with MERGE_REACCEPTANCE_REQUIRED!
        await expect(
          env.org.dispatchTaskAttempt(down.taskId, { prompt: 'try bypass without resumeIntentId' }),
        ).rejects.toMatchObject({ code: 'MERGE_REACCEPTANCE_REQUIRED' });

        // (c) WaveDriver checkTaskDispatchReadiness MUST NOT dispatch `down` while U1 awaits reacceptance (even though WG2 only lists U2)!
        const downRuns: string[] = [];
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) {
            downRuns.push(ctx.prompt);
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'noop', timestamp: env.clock.now() });
        });
        await env.org.runWave(wave.waveId, { maxTicks: 2 });
        expect(downRuns).toHaveLength(0);

        // Accept U1's merged commit M1 -> NOW down resumes cleanly via ri2 and receives fresh M1!
        env.org.reviewArtifact(chief, 'r6-sh-acc-mu1', { artifactId: artMU1.artifactId, verdict: 'accepted' });
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) {
            downRuns.push(ctx.prompt);
            const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
            env.org.submitArtifact(named, 'r6-sh-sub-down', {
              taskId: down.taskId, attemptId: attId, kind: 'report', versionRef: 'down-done', checksPassed: true, evidence: 'ok',
            });
          } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
            const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
            env.org.reviewArtifact(pm, `r6-sh-rev-${artId}`, { artifactId: artId, verdict: 'accepted' });
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        const doneSum = await env.org.runWave(wave.waveId, { maxTicks: 6 });
        expect(doneSum).toMatchObject({ status: 'succeeded', exitCode: 0 });
        expect(downRuns).toHaveLength(1);
        expect(downRuns[0]).toContain(artMU1.versionRef);
      }

      // --- (4) Historical HEAD^ via requireReacceptance: real repo HEAD=M, HEAD^=A -> calling requireReacceptance with A MUST refuse binding A (no rev bump, no pending candidate, A cannot be accepted, Wave never returns succeeded/0)! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 historical HEAD^ requireReacceptance', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Historical HEAD^ task', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Create initial worktree commit A and merge it -> repo HEAD=M, HEAD^=A (or baseSha=HEAD^, merged M=HEAD)
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-hist-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/hist-a.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/hist-a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaPreMerge = git(wt.worktreePath, 'rev-parse', 'HEAD');
        const mergeRes = env.org.worktreeManager.mergeWorktree(pm, 'r6-hist-merge', { worktreeId: wt.worktreeId, approvedSha: shaPreMerge });
        const shaM = mergeRes.mergedCommitSha!;
        const shaA = git(env.root, 'rev-parse', 'HEAD^');
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(shaM);
        expect(shaA).not.toBe(shaM);

        const revBefore = env.org.store.getTask(task.taskId)!.revision;
        const artCountBefore = env.org.store.listArtifacts(task.taskId).length;
        const updatedWt = env.org.store.getWorktreeRecord(wt.worktreeId)!;

        // Calling requireReacceptance with historical A=HEAD^ MUST throw MERGE_REACCEPTANCE_MISMATCH and refuse binding A!
        expectErrorCode(
          () => requireReacceptance(env.org.store, updatedWt, shaA, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)!.revision).toBe(revBefore);
        expect(env.org.store.listArtifacts(task.taskId)).toHaveLength(artCountBefore);
        const obsAfter = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(obsAfter).toHaveLength(1);
        expect(obsAfter[0]!.mergedCommitSha).toBe(shaM);

        // Directly calling upsertMergeReacceptanceObligation with historical A MUST throw MERGE_REACCEPTANCE_MISMATCH!
        expectErrorCode(
          () => upsertMergeReacceptanceObligation(env.org.store, task.taskId, {
            worktreeId: wt.worktreeId,
            repoRoot: env.root,
            mergedCommitSha: shaA,
            attemptId: 'att-hist-a',
            artifactId: 'art-hist-a',
            taskRevision: revBefore + 1,
            status: 'pending_reacceptance',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // Even if a rogue pending artifact for A were inserted, reviewArtifact MUST reject A with MERGE_REACCEPTANCE_MISMATCH!
        const rogueAtt = env.org.store.createAttempt({
          taskId: task.taskId, taskRevision: revBefore, executorAgentId: 'core/pm', turnId: 'turn-rogue-hist-a',
        });
        env.org.store.updateAttemptStatus(rogueAtt.attemptId, 'succeeded');
        const rogueArtA = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: rogueAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'hist A',
        });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r6-hist-rev-rogue-a', { artifactId: rogueArtA.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getArtifact(rogueArtA.artifactId)?.verdict).toBe('pending');
        expect(env.org.store.getTask(task.taskId)?.status).toBe('awaiting_review');
        const waveSum = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(waveSum.status).not.toBe('succeeded');
        expect(waveSum.exitCode).not.toBe(0);
      }

      // --- (5) openSession-suspended cancelTask on upstream: first dispatch rolls back before startTurn, second runWave dispatches 0 startTurn and NEVER passes rev1 A! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-open-cancel-up', goal: 'openSession cancel upstream', budget: env.orch.config.runtime.waveBudget });
        const up = env.orch.store.createTask({
          taskId: 't-r6-up-cancel', waveId: wave.waveId, projectId: 'p1', title: 'Upstream U', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.orch.store.createTask({
          taskId: 't-r6-down-cancel', waveId: wave.waveId, projectId: 'p1', title: 'Downstream D', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-oc-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-oc', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: up.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-r6-oc');
        const upAtt = env.orch.store.createAttempt({ taskId: up.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'turn-up-1' });
        env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
        const upArt = env.orch.submitArtifact(env.p1Pm, 'r6-oc-sub-up', {
          taskId: up.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'up-rev1-A', checksPassed: true, evidence: 'REV1_UPSTREAM_A_SECRET',
        }).artifact;
        env.orch.reviewArtifact(env.chief, 'r6-oc-rev-up', { artifactId: upArt.artifactId, verdict: 'accepted' });
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === down.taskId)!;
        expect(ri).toBeTruthy();

        const startedPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          startedPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'should never run', timestamp: env.clock.now() });
        });

        const origOpen = env.mock.openSession.bind(env.mock);
        let cancelledDuringOpen = false;
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!cancelledDuringOpen && input.principal.agentId === 'p1/w1') {
            cancelledDuringOpen = true;
            env.orch.cancelTask('user:op', 'r6-cancel-up-mid-open', up.taskId);
          }
          return res;
        };

        try {
          // First run: Gate 4 (post-openSession pre-startTurn tx) rejects with TARGET_TASK_INVALID & rolls back before startTurn!
          await expect(
            env.orch.dispatchTaskAttempt(down.taskId, {
              resumeIntentId: ri.intentId,
              prompt: 'resume with REV1_UPSTREAM_A_SECRET',
            }),
          ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        } finally {
          env.mock.openSession = origOpen;
        }
        expect(cancelledDuringOpen).toBe(true);
        expect(startedPrompts).toHaveLength(0);
        expect(env.orch.store.getTask(up.taskId)?.status).toBe('cancelled');
        expect(env.orch.store.getTask(down.taskId)?.status).toBe('ready');

        // Second run via runWave -> 0 startTurn, never passes REV1_UPSTREAM_A_SECRET!
        await env.orch.runWave(wave.waveId, { maxTicks: 3 });
        expect(startedPrompts).toHaveLength(0);
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'retry with ri' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { prompt: 'retry without ri' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        expect(startedPrompts).toHaveLength(0);
      }

      // --- (6) Explicit resolveInternalDependency(adopted) on pending/0-artifact target AND stale/non-succeeded artifact target -> readiness + all dispatch gates block with TARGET_TASK_NOT_ACCEPTED (0 startTurn)! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-pending-adopt', goal: 'pending target adopt block', budget: env.orch.config.runtime.waveBudget });
        const pendUp = env.orch.store.createTask({
          taskId: 't-r6-pend-up', waveId: wave.waveId, projectId: 'p1', title: 'Pending 0-artifact target', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'pending',
        });
        const down = env.orch.store.createTask({
          taskId: 't-r6-pend-down', waveId: wave.waveId, projectId: 'p1', title: 'Downstream on pending', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        const wg = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-pa-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-pa', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: pendUp.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-r6-pa');
        // Explicitly adopt pending target directly (WaitGroupEngine stays compatible with unit-level sibling adoption)
        env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r6-pa-adopt', {
          requestId: wg.dependencies[0]!.requestId, stage: 'adopted',
        });
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === down.taskId)!;
        expect(ri).toBeTruthy();

        const downTurns: string[] = [];
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) downTurns.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });

        // Downstream dispatch MUST be blocked with TARGET_TASK_NOT_ACCEPTED both with and without resumeIntentId, and in runWave (0 startTurn)!
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'try resume pending' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { prompt: 'try direct pending' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        // Prevent pendUp from being dispatched itself by pausing it, then verify runWave refuses to dispatch `down`!
        env.orch.store.updateTask(pendUp.taskId, { status: 'awaiting_review' });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(downTurns).toHaveLength(0);

        // Even if pendUp becomes `succeeded` with a stale/non-latest artifact or failed producing attempt, strict check STILL blocks!
        const failedAtt = env.orch.store.createAttempt({ taskId: pendUp.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 't-fail-att' });
        env.orch.store.updateAttemptStatus(failedAtt.attemptId, 'failed');
        const badAttArt = env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: failedAtt.attemptId, kind: 'report', versionRef: 'bad-att-v1', checksPassed: true, evidence: 'BAD_ATT',
        });
        env.orch.store.recordArtifactVerdict(badAttArt.artifactId, 'accepted', 'agent:chief', 'ok');
        env.orch.store.updateTask(pendUp.taskId, { status: 'succeeded' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'bad attempt status' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });

        // Good succeeded attempt at rev 1, followed by a newer non-accepted latest artifact -> strict check STILL blocks!
        const okAtt = env.orch.store.createAttempt({ taskId: pendUp.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 't-ok-att' });
        env.orch.store.updateAttemptStatus(okAtt.attemptId, 'succeeded');
        const okArt = env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: okAtt.attemptId, kind: 'report', versionRef: 'ok-v1', checksPassed: true, evidence: 'OK_V1',
        });
        env.orch.store.recordArtifactVerdict(okArt.artifactId, 'accepted', 'agent:chief', 'ok');
        env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: okAtt.attemptId, kind: 'report', versionRef: 'newer-pending-v2', checksPassed: true, evidence: 'UNACCEPTED_LATEST',
        });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'stale non-latest' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        expect(downTurns).toHaveLength(0);
      }
    });

    it('[R1-P1-4] rolls back WaveBudgetTracker pending closure on nested transaction rollback AND enforces all 3 reconcile branches (accept/abort/retry-clean) on undispatched intents', async () => {
      // --- (1) Nested budget rollback: flushPendingClosure succeeds inside outer claim tx which then throws -> pending closure MUST roll back so idle time is NEVER billed! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({
          waveId: 'wv-r6-nested-budget',
          goal: 'nested budget rollback',
          budget: { maxTotalTurns: 10, maxDurationMs: 1000, maxParallelBranches: 2 },
        });
        const t1 = env.orch.store.createTask({
          taskId: 't-r6-nb-1', waveId: wave.waveId, projectId: 'p1', title: 'Turn 1', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const t2 = env.orch.store.createTask({
          taskId: 't-r6-nb-2', waveId: wave.waveId, projectId: 'p1', title: 'Turn 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });

        env.setTurnHandler(async (ctx) => {
          env.clock.advance(50);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: '50ms', timestamp: env.clock.now() });
        });

        // Inject SQLITE_BUSY on Turn 1's activeIntervalStartedAt=null closure -> pending closure stays in memory!
        const origUpdateWave = env.orch.store.updateWave.bind(env.orch.store);
        let blockClose = true;
        env.orch.store.updateWave = (id, patch) => {
          if (blockClose && patch.activeIntervalStartedAt === null) {
            throw Object.assign(new Error('SQLITE_BUSY on branch end'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };
        await env.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'turn 1' });
        blockClose = false;
        env.orch.store.updateWave = origUpdateWave;
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();

        // Advance clock by 1050ms while idle (> maxDurationMs=1000ms)
        env.clock.advance(1050);

        // (1a) Direct outer transaction calling consumeTurnOrThrow (which flushes pending closure inside nested savepoint!) and then rolling back:
        expect(() =>
          env.orch.store.transaction(() => {
            env.orch.budgetTracker.consumeTurnOrThrow(wave.waveId);
            throw new Error('outer tx rolled back after consumeTurnOrThrow');
          }),
        ).toThrow('outer tx rolled back');
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);

        // (1b) Full dispatchTaskAttempt path while pending closure is STILL deferred: pre-reserve check fails closure once (transient BUSY), clock advances 1ms during reserveResidentSlot so claim-tx flush succeeds, then createExecutionIntent throws -> outer claim tx rolls back BOTH SQLite AND pending closure!
        const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
        let preReserveBusyHits = 0;
        env.orch.store.updateWave = (id, patch) => {
          if (patch.activeIntervalStartedAt === null && preReserveBusyHits === 0) {
            preReserveBusyHits++;
            throw Object.assign(new Error('SQLITE_BUSY on pre-reserve check'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateWave(id, patch);
        };
        env.orch.scheduler.reserveResidentSlot = async (sid, role) => {
          env.clock.advance(1);
          return origReserve(sid, role);
        };
        const origCreateEi = env.orch.store.createExecutionIntent.bind(env.orch.store);
        let injectedClaimRollback = false;
        env.orch.store.createExecutionIntent = (params) => {
          if (!injectedClaimRollback) {
            injectedClaimRollback = true;
            throw new Error('simulated claim tx failure after consumeTurnOrThrow');
          }
          return origCreateEi(params);
        };
        try {
          await expect(env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn 2 fail tx' })).rejects.toThrow(
            'simulated claim tx failure',
          );
        } finally {
          env.orch.store.updateWave = origUpdateWave;
          env.orch.scheduler.reserveResidentSlot = origReserve;
          env.orch.store.createExecutionIntent = origCreateEi;
        }
        expect(preReserveBusyHits).toBe(1);
        expect(injectedClaimRollback).toBe(true);

        // CRITICAL: Outer tx rolled back SQLite AND WaveBudgetTracker rolled back its pending closure!
        // Effective active duration MUST still be 50ms (NOT 1101ms), budget MUST NOT be exhausted!
        expect(env.orch.store.getWave(wave.waveId)?.activeIntervalStartedAt).not.toBeNull();
        expect(env.orch.store.getWave(wave.waveId)?.totalTurnsUsed).toBe(1);
        expect(env.orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(50);
        expect(env.orch.budgetTracker.checkBudget(wave.waveId)).toEqual({ exhausted: false });

        // Retrying Turn 2 succeeds cleanly and persists exact 100ms active duration (50ms + 50ms, 0ms idle billed)!
        const done2 = await env.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'turn 2 ok' });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getWave(wave.waveId)).toMatchObject({
          activeDurationMs: 100,
          activeIntervalStartedAt: null,
          totalTurnsUsed: 2,
        });
      }

      // --- (2) All 3 reconciliation branches (`accept` rejected, `abort` clean release, `retry-clean` resume preservation) on undispatched intents ---
      const setupUndispatchedReconcile = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r6-undisp-${suffix}`, goal: 'undispatched 3-branch', budget: env.orch.config.runtime.waveBudget });
        const child = env.orch.store.createTask({
          taskId: `t-r6-child-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Child', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const childAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `t-c-${suffix}` });
        env.orch.store.updateAttemptStatus(childAtt.attemptId, 'succeeded');
        const childArt = env.orch.store.createArtifact({
          taskId: child.taskId, attemptId: childAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: `CHILD_EV_${suffix}`, checksPassed: true,
        });
        env.orch.store.recordArtifactVerdict(childArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const task = env.orch.store.createTask({
          taskId: `t-r6-parent-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
          targetDir: join(env.dir, 'p1'),
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r6-wg-${suffix}`, {
          taskId: task.taskId, originTurnId: `turn-orig-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded(`turn-orig-${suffix}`);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === task.taskId)!;

        // Add both an inbox delivery AND an answered human user_input!
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: `[UNDISP_MSG_${suffix}]`,
        });
        const uiReq = env.orch.approvalHub.recordUserInputRequest({
          taskId: task.taskId, attemptId: 'att-prior', waveId: wave.waveId, hostSessionId: `${env.orch.workspaceId}:p1/w1`,
          nativeRef: { connectionInstanceId: `conn-${suffix}`, connectionGeneration: 1, turnId: `turn-prior-${suffix}`, nativeRequestId: `ui-${suffix}` },
          questions: [{ id: 'q', header: 'Confirm', question: 'confirm?' }], isBlocking: false,
        });
        await env.orch.answerUserInput('user:op', `ans-${suffix}`, { inputId: uiReq.inputId, answers: { q: ['YES_ANSWER'] } });

        // Force pre-dispatch failure + 3x SQLITE_BUSY rollback -> falls back to markNeedsReconciliation(stopped_clean)!
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') {
            throw Object.assign(new Error('SQLITE_BUSY: persistent rollback lock'), { code: 'SQLITE_BUSY' });
          }
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('prompt failed pre-dispatch'); },
            resumeIntentId: ri.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;

        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        expect(ei).toMatchObject({ status: 'needs_reconciliation', stopEvidence: 'stopped_clean', nativeSessionId: null });
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
        return { env, wave, task, ri, msg, uiReq, ei };
      };

      // Branch 1 (`accept`) -> STRICTLY REJECTED (never confirms undelivered inbox or marks awaiting_review!)
      {
        const { env, task, ri, msg, ei } = await setupUndispatchedReconcile('accept');
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-acc', {
            intentId: ei.intentId, action: 'accept', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getTask(task.taskId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }

      // Branch 2 (`abort`) -> unlocks, cancels claimed resumeIntent, clears user_input, AND requeues leased inbox (never stuck leased!)
      {
        const { env, task, ri, msg, uiReq, ei } = await setupUndispatchedReconcile('abort');
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-abort', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('failed');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('cancelled');
        expect(env.orch.store.listUndeliveredAnsweredUserInputs({ taskId: task.taskId }).map((u) => u.inputId)).toContain(uiReq.inputId);
      }

      // Branch 3 (`retry-clean`) -> unlocks, requeues inbox + user_input, preserves task.revision === ri.taskRevision === wg.taskRevision === 1 (NO bumpRevision), AND requeues bound ResumeIntent by exact leaseOwner so runWave delivers acceptedResults + inbox + answer!
      {
        const { env, wave, task, ri, msg, ei } = await setupUndispatchedReconcile('retry');
        const retried = env.orch.reconciliationManager.reconcile('user:op', 'r6-undisp-retry', {
          intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(retried.lockReleased).toBe(true);
        expect(retried.resultingTaskStatus).toBe('ready');
        const updatedTask = env.orch.store.getTask(task.taskId)!;
        const updatedRi = env.orch.store.getResumeIntent(ri.intentId)!;
        const updatedWg = env.orch.store.getWaitGroup(updatedRi.waitGroupId)!;
        expect(updatedTask.revision).toBe(1);
        expect(updatedRi).toMatchObject({
          status: 'queued',
          taskRevision: 1,
        });
        expect(updatedWg.taskRevision).toBe(1);
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });

        const seenPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          seenPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'resumed ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 4 });
        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]).toContain('mode=resume');
        expect(seenPrompts[0]).toContain('CHILD_EV_retry');
        expect(seenPrompts[0]).toContain('[UNDISP_MSG_retry]');
        expect(seenPrompts[0]).toContain('YES_ANSWER');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('confirmed');
      }

      // --- (3) Per-ExecutionIntent metadata isolation: reconciling a later undispatched attempt at rev=1 MUST NOT re-queue or cancel an already-consumed ri1 (WG1) at rev=1! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-meta-iso', goal: 'per-intent meta isolation', budget: env.orch.config.runtime.waveBudget });
        const c1 = env.orch.store.createTask({
          taskId: 't-r6-mi-c1', waveId: wave.waveId, projectId: 'p1', title: 'Child 1', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c1Att = env.orch.store.createAttempt({ taskId: c1.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-mi-c1' });
        env.orch.store.updateAttemptStatus(c1Att.attemptId, 'succeeded');
        const c1Art = env.orch.store.createArtifact({ taskId: c1.taskId, attemptId: c1Att.attemptId, kind: 'report', versionRef: 'c1-v1', evidence: 'C1', checksPassed: true });
        env.orch.store.recordArtifactVerdict(c1Art.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const c2 = env.orch.store.createTask({
          taskId: 't-r6-mi-c2', waveId: wave.waveId, projectId: 'p1', title: 'Child 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const c2Att = env.orch.store.createAttempt({ taskId: c2.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-mi-c2' });
        env.orch.store.updateAttemptStatus(c2Att.attemptId, 'succeeded');
        const c2Art = env.orch.store.createArtifact({ taskId: c2.taskId, attemptId: c2Att.attemptId, kind: 'report', versionRef: 'c2-v1', evidence: 'C2', checksPassed: true });
        env.orch.store.recordArtifactVerdict(c2Art.artifactId, 'accepted', 'agent:p1/pm', 'ok');

        const parent = env.orch.store.createTask({
          taskId: 't-r6-mi-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent multi-WG', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });

        // Step A: WG1 -> ri1 is claimed and consumed normally at rev=1 (remains status='claimed' in DB; its intent meta is cleaned up on completion)
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg1', {
          taskId: parent.taskId, originTurnId: 't-mi-orig1', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig1');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
        const ri1 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        const done1 = await env.orch.dispatchTaskAttempt(parent.taskId, { prompt: 'consume ri1', resumeIntentId: ri1.intentId });
        expect(done1.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');
        expect(getExecutionIntentMetadata(env.orch.store, done1.executionIntent.intentId)).toBeNull();

        // Step B: Same parent STILL at rev=1 registers WG2 -> ri2 queued; later attempt with NO resumeIntentId hits 3x SQLITE_BUSY rollback -> needs_reconciliation!
        env.orch.store.updateTask(parent.taskId, { status: 'ready' });
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, { prompt: () => { throw new Error('boom without ri'); } }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const eiNoRi = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        expect(getExecutionIntentMetadata(env.orch.store, eiNoRi.intentId)).toMatchObject({
          externallyDispatched: false,
          resumeIntentId: null,
        });

        // Reconciling eiNoRi with `retry-clean` MUST NOT touch already-consumed ri1!
        env.orch.reconciliationManager.reconcile('user:op', 'r6-mi-retry-nori', {
          intentId: eiNoRi.intentId, action: 'retry-clean', expectedWriteGeneration: eiNoRi.writeGeneration,
        });
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiNoRi.intentId)).toBeNull();

        // Step C: Now at rev=2, register WG2 -> ri2; ALSO insert a second already-consumed riPrev at rev=2 via normal dispatch, then fail a third attempt WITH ri3 -> retry-clean re-queues ONLY ri3, NEVER touching riPrev!
        const rev2 = env.orch.store.getTask(parent.taskId)!.revision;
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg2', {
          taskId: parent.taskId, originTurnId: 't-mi-orig2', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig2');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri2 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri2.taskRevision).toBe(rev2);
        const done2 = await env.orch.dispatchTaskAttempt(parent.taskId, { prompt: 'consume ri2', resumeIntentId: ri2.intentId });
        expect(done2.terminalEvent.type).toBe('turn.completed');
        expect(env.orch.store.getResumeIntent(ri2.intentId)?.status).toBe('claimed');

        // Now create WG3 -> ri3 at same rev2, fail undispatched with 3x SQLITE_BUSY -> retry-clean re-queues ONLY ri3, leaving ri2 `claimed` at rev2!
        env.orch.store.updateTask(parent.taskId, { status: 'running' });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-mi-wg3', {
          taskId: parent.taskId, originTurnId: 't-mi-orig3', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('t-mi-orig3');
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri3 = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === parent.taskId)!;
        expect(ri3.intentId).not.toBe(ri2.intentId);
        expect(ri3.taskRevision).toBe(rev2);

        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, { prompt: () => { throw new Error('boom ri3'); }, resumeIntentId: ri3.intentId }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const eiRi3 = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        expect(getExecutionIntentMetadata(env.orch.store, eiRi3.intentId)).toMatchObject({
          externallyDispatched: false,
          resumeIntentId: ri3.intentId,
        });
        env.orch.reconciliationManager.reconcile('user:op', 'r6-mi-retry-ri3', {
          intentId: eiRi3.intentId, action: 'retry-clean', expectedWriteGeneration: eiRi3.writeGeneration,
        });
        expect(env.orch.store.getTask(parent.taskId)!.revision).toBe(rev2);
        expect(env.orch.store.getResumeIntent(ri3.intentId)).toMatchObject({ status: 'queued', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'claimed', taskRevision: rev2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'claimed', taskRevision: 1 });
        expect(getExecutionIntentMetadata(env.orch.store, eiRi3.intentId)).toBeNull();
      }

      // --- (4) Dispatched-intent abort marks leased inbox `unknown` (never stuck `leased` and never falsely `queued`) and cleans up executionIntentMeta ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-disp-abort', goal: 'dispatched abort inbox unknown', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: 't-r6-disp-abort', waveId: wave.waveId, projectId: 'p1', title: 'Dispatched abort', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });
        const msg = env.orch.sendChannelMessage({
          scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[DISP_ABORT_INBOX]',
        });
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, { prompt: 'run dispatched', crashPoint: 'after_dispatch_before_result' }),
        ).rejects.toThrow(SimulatedCrashError);
        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId })[0]!;
        expect(ei.status).toBe('dispatched');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toMatchObject({ externallyDispatched: true });

        // Transition crashed dispatched intent to needs_reconciliation while inbox delivery is still `leased`, confirm stop, then abort -> MUST mark leased inbox `unknown` (NOT queued, NOT stuck leased)!
        env.orch.reconciliationManager.markNeedsReconciliation(ei.intentId, 'unknown');
        env.orch.reconciliationManager.reconcile('user:op', 'r6-da-obs', {
          intentId: ei.intentId, action: 'observe', confirmedStopEvidence: 'stopped_partial', expectedWriteGeneration: ei.writeGeneration,
        });
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r6-da-abort', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('failed');
        expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('unknown');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).toBeNull();
      }
    });

    it('[R3-NEW-P1-1] never swallows git ls-files failures in computeDependencyLocksDigest during receipt write or verifyPrepareDepsReceipt', async () => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const makeLsFilesFailGitDir = (dir: string, targetDir: string, failCountRef?: { file: string }) => {
        const fakeGitDir = join(dir, `fake-git-ls-${Math.random().toString(36).slice(2, 6)}`);
        mkdirSync(fakeGitDir, { recursive: true });
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(
          fakeGitPath,
          [
            '#!/usr/bin/env node',
            "const { execFileSync } = require('node:child_process');",
            "const fs = require('node:fs');",
            'const args = process.argv.slice(2);',
            `const isLsFiles = args[0] === 'ls-files' && process.cwd() === ${JSON.stringify(targetDir)};`,
            ...(failCountRef
              ? [
                  `if (isLsFiles) {`,
                  `  const count = fs.existsSync(${JSON.stringify(failCountRef.file)}) ? Number(fs.readFileSync(${JSON.stringify(failCountRef.file)}, 'utf8')) : 0;`,
                  `  fs.writeFileSync(${JSON.stringify(failCountRef.file)}, String(count + 1));`,
                  `  if (count >= 1) { process.stderr.write('git ls-files ETIMEDOUT\\n'); process.exit(124); }`,
                  `}`,
                ]
              : [
                  `if (isLsFiles) { process.stderr.write('git ls-files ETIMEDOUT\\n'); process.exit(124); }`,
                ]),
            `try { execFileSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }); } catch (e) { process.exit(e.status || 1); }`,
          ].join('\n') + '\n',
          'utf8',
        );
        chmodSync(fakeGitPath, 0o755);
        return fakeGitDir;
      };

      // (1) Failure during writePrepareDepsReceipt (2nd ls-files call after installDependencies succeeds) -> MUST NOT write empty-lock digest; transitions to unknown & retains lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 ls-files write fail', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Receipt ls-files fail', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        const counterFile = join(env.dir, 'ls-count.txt');
        const fakeGitDir = makeLsFilesFailGitDir(env.dir, wt.worktreePath, { file: counterFile });
        const origPath = process.env.PATH ?? '';
        process.env.PATH = `${fakeGitDir}:${origPath}`;
        try {
          await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
        } finally {
          process.env.PATH = origPath;
        }
        expect(Number(readFileSync(counterFile, 'utf8'))).toBeGreaterThanOrEqual(2);
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.depsReceipt).toBeNull();
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (2) Failure during verifyPrepareDepsReceipt (even on a repo with ZERO lockfiles where `probeGit ?? ''` would falsely match!) -> depsReceiptValid MUST be false & confirm_completed REJECTED!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 ls-files verify fail', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Verify ls-files fail', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });

        let crashIntentId = '';
        try {
          await env.org.parallel.prepareTask(task.taskId, { crashPoint: 'after_git_before_commit' });
          expect.unreachable();
        } catch (err) {
          crashIntentId = (err as WorktreeSimulatedCrashError).intentId;
        }

        const r1 = await env.restart();
        const pm1 = r1.store.getPrincipal('core/pm')!;
        const op1 = r1.store.getWorktreeOperationIntent(crashIntentId)!;
        expect(op1.phase).toBe('unknown');
        expect(op1.depsReceipt).toBeTruthy();

        const fakeGitDir = makeLsFilesFailGitDir(env.dir, wt.worktreePath);
        const origPath = process.env.PATH ?? '';
        process.env.PATH = `${fakeGitDir}:${origPath}`;
        try {
          const obs = r1.worktreeManager.inspectWorktreeOperation(crashIntentId);
          expect(obs.depsReceiptValid).toBe(false);
          expect(obs.suggestedAction).not.toBe('confirm_completed');
          expectErrorCode(
            () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r6-ls-verify-fail', {
              intentId: crashIntentId, action: 'confirm_completed', expectedWriteGeneration: op1.writeGeneration,
            }),
            'WORKTREE_RECONCILE_MISMATCH',
          );
          expect(r1.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
        } finally {
          process.env.PATH = origPath;
        }

        // With real git restored -> verifyPrepareDepsReceipt passes and confirm_completed releases lock!
        const ok = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r6-ls-verify-ok', {
          intentId: crashIntentId, action: 'confirm_completed', expectedWriteGeneration: op1.writeGeneration,
        });
        expect(ok.lockReleased).toBe(true);
        expect(r1.lockManager.inspect(wt.worktreePath)).toBeNull();
      }

      // (3) Fast-forward A->M then receipt write / ls-files EIO -> phase=unknown, lock held, BOTH confirm_completed AND confirm_aborted REJECTED!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 ff A->M ls-files EIO', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'FF A->M EIO', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const shaA = git(env.root, 'rev-parse', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev' });
        expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(shaA);

        // Advance repo root from A -> M (fast-forward target via autoTree.verify = shaM!)
        writeFileSync(join(env.root, 'packages/core/ff-m.txt'), 'commit M\n');
        git(env.root, 'add', 'packages/core/ff-m.txt');
        git(env.root, 'commit', '-m', 'advance A->M');
        const shaM = git(env.root, 'rev-parse', 'HEAD');
        expect(shaM).not.toBe(shaA);
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev', verify: shaM });

        // Fail ls-files during writePrepareDepsReceipt (2nd ls-files call after git reset/ff A->M and installDependencies!)
        const counterFile = join(env.dir, 'ls-ff-count.txt');
        const fakeGitDir = makeLsFilesFailGitDir(env.dir, wt.worktreePath, { file: counterFile });
        const origPath = process.env.PATH ?? '';
        process.env.PATH = `${fakeGitDir}:${origPath}`;
        try {
          await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
        } finally {
          process.env.PATH = origPath;
        }

        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(op.originalHeadSha).toBe(shaA);
        expect(op.targetVersion).toBe(shaM);
        expect(op.depsReceipt).toBeNull();
        expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(shaM);
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // BOTH confirm_completed (no valid receipt) AND confirm_aborted (HEAD already moved A->M!) MUST be rejected!
        expectErrorCode(
          () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r6-ff-cc', {
            intentId: op.intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_RECONCILE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'r6-ff-ca', {
            intentId: op.intentId, action: 'confirm_aborted', expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_RECONCILE_MISMATCH',
        );
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (4) Non-ENOENT lockfile FS read error (EACCES) MUST fail closed in BOTH writePrepareDepsReceipt AND verifyPrepareDepsReceipt (never hashed as 'missing\\0')!
      {
        const env = makeGitWorkspace();
        writeFileSync(join(env.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
        git(env.root, 'add', 'pnpm-lock.yaml');
        git(env.root, 'commit', '-m', 'track pnpm-lock.yaml');
        const wave = env.org.store.createWave({ goal: 'r6 lockfile EACCES', budget: env.org.config.runtime.waveBudget });
        const tWrite = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'EACCES write', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const tVerify = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'EACCES verify', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;

        // (4a) EACCES during writePrepareDepsReceipt
        const { worktree: wtW } = env.org.worktreeManager.createWorktree(pm, 'auto:' + tWrite.taskId, {
          projectId: 'core', taskId: tWrite.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + tWrite.taskId, { id: wtW.worktreeId, branch: 'refs/heads/dev' });
        const lockW = join(wtW.worktreePath, 'pnpm-lock.yaml');
        // Apply EACCES right inside installDeps (after git status/reset succeed, right before writePrepareDepsReceipt calls computeDependencyLocksDigest!)
        try {
          await expect(
            env.org.parallel.prepareTask(tWrite.taskId, {
              installDeps: async () => {
                chmodSync(lockW, 0o000);
              },
            }),
          ).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
          const opW = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wtW.worktreeId })[0]!;
          expect(opW.phase).toBe('unknown');
          expect(opW.depsReceipt).toBeNull();
          expect(env.org.lockManager.inspect(wtW.worktreePath)?.status).toBe('reconciliation_protected');
        } finally {
          chmodSync(lockW, 0o644);
        }

        // (4b) EACCES during verifyPrepareDepsReceipt
        const { worktree: wtV } = env.org.worktreeManager.createWorktree(pm, 'auto:' + tVerify.taskId, {
          projectId: 'core', taskId: tVerify.taskId, agentId: 'core/pm',
        });
        env.org.store.setSetting('autoTree:' + tVerify.taskId, { id: wtV.worktreeId, branch: 'refs/heads/dev' });
        let crashId = '';
        try {
          await env.org.parallel.prepareTask(tVerify.taskId, { crashPoint: 'after_git_before_commit' });
          expect.unreachable();
        } catch (err) {
          crashId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const r1 = await env.restart();
        const pm1 = r1.store.getPrincipal('core/pm')!;
        const opV = r1.store.getWorktreeOperationIntent(crashId)!;
        const lockV = join(wtV.worktreePath, 'pnpm-lock.yaml');
        chmodSync(lockV, 0o000);
        try {
          const obs = r1.worktreeManager.inspectWorktreeOperation(crashId);
          expect(obs.depsReceiptValid).toBe(false);
          expectErrorCode(
            () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r6-eacces-verify-fail', {
              intentId: crashId, action: 'confirm_completed', expectedWriteGeneration: opV.writeGeneration,
            }),
            'WORKTREE_RECONCILE_MISMATCH',
          );
          expect(r1.lockManager.inspect(wtV.worktreePath)?.status).toBe('reconciliation_protected');
        } finally {
          chmodSync(lockV, 0o644);
        }
        const okV = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r6-eacces-verify-ok', {
          intentId: crashId, action: 'confirm_completed', expectedWriteGeneration: opV.writeGeneration,
        });
        expect(okV.lockReleased).toBe(true);
      }
    });

    it('[R5-NEW-P1-1] releases host-session mutex idempotently by ownerToken so Turn A finally after reclaimExcessIdleWorkers never clobbers Turn B busy state or hasActiveTurn', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r6-owner-token', goal: 'session mutex ownerToken', budget: env.orch.config.runtime.waveBudget });
      const tA = env.orch.store.createTask({
        taskId: 't-r6-turnA', waveId: wave.waveId, projectId: 'p1', title: 'Turn A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      const tB = env.orch.store.createTask({
        taskId: 't-r6-turnB', waveId: wave.waveId, projectId: 'p1', title: 'Turn B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
      });
      const tC = env.orch.store.createTask({
        taskId: 't-r6-turnC', waveId: wave.waveId, projectId: 'p1', title: 'Turn C intruder', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', readOnly: true,
      });

      let turnBStartedResolve!: () => void;
      const turnBStarted = new Promise<void>((r) => { turnBStartedResolve = r; });
      let releaseTurnB!: () => void;
      const turnBGate = new Promise<void>((r) => { releaseTurnB = r; });

      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'run-B') {
          turnBStartedResolve();
          await turnBGate;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
      });

      let turnBPromise: Promise<unknown> | null = null;
      const origReclaim = env.orch.scheduler.reclaimExcessIdleWorkers.bind(env.orch.scheduler);
      let hookedOnce = false;
      env.orch.scheduler.reclaimExcessIdleWorkers = async () => {
        if (!hookedOnce) {
          hookedOnce = true;
          // Turn A has called clearExecution() + safeReleaseLease() and is awaiting reclaimExcessIdleWorkers().
          // Start Turn B on the EXACT SAME hostSessionId BEFORE Turn A enters its `finally { clearExecution(); }`!
          turnBPromise = env.orch.dispatchTaskAttempt(tB.taskId, { prompt: 'run-B' });
          await turnBStarted;
        }
        return origReclaim();
      };

      try {
        // Turn A completes AND runs its entire `finally` block while Turn B is actively in-flight!
        const resA = await env.orch.dispatchTaskAttempt(tA.taskId, { prompt: 'run-A' });
        expect(resA.terminalEvent.type).toBe('turn.completed');
        expect(hookedOnce).toBe(true);
        expect(turnBPromise).toBeTruthy();

        // CRITICAL: Turn A's second clearExecution() MUST NOT have cleared Turn B's session mutex or hasActiveTurn!
        expect(env.orch.isAgentBusy('p1/w1')).toBe(true);
        const residentB = env.orch.scheduler.listResidentSessions().find((s) => s.agentId === 'p1/w1');
        expect(residentB?.hasActiveTurn).toBe(true);

        // Concurrent Turn C on the same session MUST be strictly rejected with SESSION_BUSY (429)!
        await expect(
          env.orch.dispatchTaskAttempt(tC.taskId, { prompt: 'run-C-intruder' }),
        ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });

        // Live steer onto Turn B MUST observe Turn B as owning the active session (accepted, NOT unknown)!
        const steerB = await env.orch.intervene('user:op', 'p1/w1', 'steer-turn-B');
        expect(steerB.status).toBe('accepted');

        // Now let Turn B finish cleanly
        releaseTurnB();
        await turnBPromise;
        expect(env.orch.isAgentBusy('p1/w1')).toBe(false);
        expect(env.orch.scheduler.getStatusSnapshot(env.orch.store).worker.active).toBe(0);
      } finally {
        env.orch.scheduler.reclaimExcessIdleWorkers = origReclaim;
        releaseTurnB();
      }

      // Also verify coordination turn overlap across reclaimExcessIdleWorkers on the same coordinator hostSessionId!
      let coordBStartedResolve!: () => void;
      const coordBStarted = new Promise<void>((r) => { coordBStartedResolve = r; });
      let releaseCoordB!: () => void;
      const coordBGate = new Promise<void>((r) => { releaseCoordB = r; });
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt === 'coord-B') {
          coordBStartedResolve();
          await coordBGate;
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
      });
      let coordBPromise: Promise<unknown> | null = null;
      let coordHooked = false;
      env.orch.scheduler.reclaimExcessIdleWorkers = async () => {
        if (!coordHooked) {
          coordHooked = true;
          coordBPromise = env.orch.dispatchCoordinationTurn('p1/pm', { scope: 'project:p1', prompt: 'coord-B' });
          await coordBStarted;
        }
        return origReclaim();
      };
      try {
        await env.orch.dispatchCoordinationTurn('p1/pm', { scope: 'project:p1', prompt: 'coord-A' });
        expect(coordHooked).toBe(true);
        expect(env.orch.isAgentBusy('p1/pm')).toBe(true);
        await expect(
          env.orch.dispatchCoordinationTurn('p1/pm', { scope: 'project:p1', prompt: 'coord-C-intruder' }),
        ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });
        releaseCoordB();
        await coordBPromise;
        expect(env.orch.isAgentBusy('p1/pm')).toBe(false);
      } finally {
        env.orch.scheduler.reclaimExcessIdleWorkers = origReclaim;
        releaseCoordB();
      }

      // Also cover the public `scheduler.onCapacityReleased` trigger: Turn B starts immediately when Turn A releases its slot (before Turn A's finally) and MUST complete as `turn.completed`!
      {
        const tCapA = env.orch.store.createTask({
          taskId: 't-r6-capA', waveId: wave.waveId, projectId: 'p1', title: 'Cap Turn A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const tCapB = env.orch.store.createTask({
          taskId: 't-r6-capB', waveId: wave.waveId, projectId: 'p1', title: 'Cap Turn B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        });
        const tCapC = env.orch.store.createTask({
          taskId: 't-r6-capC', waveId: wave.waveId, projectId: 'p1', title: 'Cap Turn C', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', readOnly: true,
        });
        let capBStartedResolve!: () => void;
        const capBStarted = new Promise<void>((r) => { capBStartedResolve = r; });
        let releaseCapB!: () => void;
        const capBGate = new Promise<void>((r) => { releaseCapB = r; });
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt === 'cap-run-B') {
            capBStartedResolve();
            await capBGate;
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: ctx.prompt, timestamp: env.clock.now() });
        });
        let capBPromise: Promise<{ readonly terminalEvent: { readonly type: string } }> | null = null;
        let triggeredCap = false;
        const unsubCap = env.orch.scheduler.onCapacityReleased(() => {
          // Ignore the earlier resident-reservation unpin emitted while Turn A is still busy; fire right on Turn A's post-turn capacity release!
          if (triggeredCap || env.orch.isAgentBusy('p1/w1')) return;
          triggeredCap = true;
          capBPromise = env.orch.dispatchTaskAttempt(tCapB.taskId, { prompt: 'cap-run-B' });
        });
        try {
          const resCapA = await env.orch.dispatchTaskAttempt(tCapA.taskId, { prompt: 'cap-run-A' });
          expect(resCapA.terminalEvent.type).toBe('turn.completed');
          expect(triggeredCap).toBe(true);
          expect(capBPromise).toBeTruthy();
          await capBStarted;

          // Turn A has fully exited its `finally`; Turn B MUST still own the busy mutex & hasActiveTurn!
          expect(env.orch.isAgentBusy('p1/w1')).toBe(true);
          expect(env.orch.scheduler.listResidentSessions().find((s) => s.agentId === 'p1/w1')?.hasActiveTurn).toBe(true);
          await expect(
            env.orch.dispatchTaskAttempt(tCapC.taskId, { prompt: 'cap-run-C' }),
          ).rejects.toMatchObject({ code: 'SESSION_BUSY', statusCode: 429 });

          releaseCapB();
          const resCapB = await capBPromise!;
          expect(resCapB.terminalEvent.type).toBe('turn.completed');
          expect(env.orch.isAgentBusy('p1/w1')).toBe(false);
        } finally {
          unsubCap();
          releaseCapB();
        }
      }
    });

    it('[R5-NEW-P1-2] returns awaiting_human + needs_reconciliation + exitCode=2 with non-empty pendingReconciliations when budget exhausts with unclosed merge reacceptance', async () => {
      // --- (1) Turn budget exhausted (`maxTotalTurns=1`) while manual merge reacceptance is pending (`awaiting_review`) + another required task is ready/budget_exhausted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 budget exhausted pending merge reacceptance',
          budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
        });
        const mergedTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Merged task awaiting reacc', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const otherReqTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Other required task', required: true, assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const unrelatedReviewTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Unrelated awaiting_review task', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'awaiting_review',
        });
        const unrelatedAtt = env.org.store.createAttempt({
          taskId: unrelatedReviewTask.taskId, taskRevision: 1, executorAgentId: 'cli/pm', turnId: 't-unrel-1',
        });
        env.org.store.updateAttemptStatus(unrelatedAtt.attemptId, 'succeeded');
        env.org.store.createArtifact({
          taskId: unrelatedReviewTask.taskId, attemptId: unrelatedAtt.attemptId, kind: 'report', versionRef: 'unrel-v1', checksPassed: true, evidence: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-bud-wt1', {
          projectId: 'core', taskId: mergedTask.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/bud1.txt'), 'bud1\n');
        git(wt.worktreePath, 'add', 'packages/core/bud1.txt');
        git(wt.worktreePath, 'commit', '-m', 'bud1');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r6-bud-m1', { worktreeId: wt.worktreeId });
        const artM1 = m1.reacceptanceArtifacts[0]!;

        // Exhaust Wave turn budget (1/1) and call runWave TWICE consecutively -> 0 dispatches and awaiting_human/needs_reconciliation/exitCode=2 BOTH times!
        env.org.store.updateWave(wave.waveId, { totalTurnsUsed: 1 });
        let dispatchedTurns = 0;
        env.setTurnHandler(async (ctx) => {
          dispatchedTurns++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'unexpected', timestamp: env.clock.now() });
        });

        const summary1 = await env.org.runWave(wave.waveId, { maxTicks: 3 });
        const summary2 = await env.org.runWave(wave.waveId, { maxTicks: 3 });
        expect(dispatchedTurns).toBe(0);
        for (const summary of [summary1, summary2]) {
          expect(summary.status).toBe('awaiting_human');
          expect(summary.reason).toBe('needs_reconciliation');
          expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
          expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
          expect(summary.pendingReconciliations.some((r) => r.includes(mergedTask.taskId) && r.includes(artM1.artifactId))).toBe(true);
        }
        // Merged task stays `awaiting_review`, while unrelated awaiting_review task & otherReqTask transition to `budget_exhausted`!
        expect(env.org.store.getTask(mergedTask.taskId)?.status).toBe('awaiting_review');
        expect(env.org.store.getTask(unrelatedReviewTask.taskId)?.status).toBe('budget_exhausted');
        expect(env.org.store.getTask(otherReqTask.taskId)?.status).toBe('budget_exhausted');

        // Once acceptor accepts M1 -> pendingReconciliations clears and Wave settles to required_failed (because otherReqTask exhausted budget)!
        env.org.reviewArtifact(chief, 'r6-bud-acc-m1', { artifactId: artM1.artifactId, verdict: 'accepted' });
        const afterAccept = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(afterAccept.pendingReconciliations).toEqual([]);
        expect(afterAccept.status).toBe('failed');
        expect(afterAccept.reason).toBe('required_failed');
        expect(afterAccept.exitCode).toBe(HEADLESS_EXIT_CODES.FAILED);
      }

      // --- (2) Turn budget exhausted AFTER merge M1 was rejected (`rejected_awaiting_superseding`, `ready` -> `budget_exhausted`) -> MUST STILL return awaiting_human/needs_reconciliation/exitCode=2 + non-empty pendingReconciliations! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 budget exhausted after rejected merge',
          budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
        });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Rejected merge then exhausted', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-bud-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/bud2.txt'), 'bud2\n');
        git(wt.worktreePath, 'add', 'packages/core/bud2.txt');
        git(wt.worktreePath, 'commit', '-m', 'bud2');
        const m2 = env.org.worktreeManager.mergeWorktree(pm, 'r6-bud-m2', { worktreeId: wt.worktreeId });
        env.org.reviewArtifact(chief, 'r6-bud-rej-m2', { artifactId: m2.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        expect(env.org.store.getTask(task.taskId)?.status).toBe('ready');

        env.org.store.updateWave(wave.waveId, { totalTurnsUsed: 1 });
        env.org.budgetTracker.enforceBudgetExhaustion(wave.waveId);
        expect(env.org.store.getTask(task.taskId)?.status).toBe('budget_exhausted');

        const summary = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(task.taskId);
      }

      // --- (3) Duration budget exhausted (`maxDurationMs`) with automatic worktree `auto.verify = M` -> returns awaiting_human/needs_reconciliation/exitCode=2 + non-empty pendingReconciliations! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 duration exhausted autoTree verify',
          budget: { maxTotalTurns: 10, maxDurationMs: 100, maxParallelBranches: 2 },
        });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoTree verify exhausted', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        const headSha = git(env.root, 'rev-parse', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev', verify: headSha });
        env.org.store.updateWave(wave.waveId, { activeDurationMs: 150 });

        env.org.budgetTracker.enforceBudgetExhaustion(wave.waveId);
        const summary = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(headSha);
      }
    });

    it('[R5-NEW-P2-1] refuses to lease originWaveId-bound pm-dm messages during waveId-less direct dispatch (both initial and post-openSession leases) while still delivering non-wave direct pm-dm', async () => {
      const env = makeSimpleEnv();
      const waveA = env.orch.store.createWave({ waveId: 'wv-r6-dm-a', goal: 'Wave A', budget: env.orch.config.runtime.waveBudget });
      env.orch.store.createTask({
        taskId: 't-r6-dm-wa', waveId: waveA.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });

      // (1) Pre-queued wave-bound pm-dm (originWaveId = waveA) + direct non-wave pm-dm (no originWaveId)
      const msgWaveA = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
        body: '[R6_WAVE_A_ONLY_DM]', metadata: { originWaveId: waveA.waveId },
      });
      const msgDirect = env.orch.sendChannelMessage({
        caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
        body: '[R6_DIRECT_NO_WAVE_DM]',
      });

      // (2) Inject a SECOND wave-bound pm-dm mid-openSession to test the post-openSession atomic lease too!
      let msgWaveAMidOpenId = '';
      const origOpen = env.mock.openSession.bind(env.mock);
      let injectedMidOpen = false;
      env.mock.openSession = async (input, signal) => {
        const res = await origOpen(input, signal);
        if (!injectedMidOpen && input.principal.agentId === 'p2/pm') {
          injectedMidOpen = true;
          msgWaveAMidOpenId = env.orch.sendChannelMessage({
            caller: env.p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
            body: '[R6_WAVE_A_MID_OPEN_DM]', metadata: { originWaveId: waveA.waveId },
          }).message.messageId;
        }
        return res;
      };

      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      try {
        // Direct coordination turn WITHOUT waveId -> MUST consume ONLY msgDirect, NEVER msgWaveA or msgWaveAMidOpen!
        await env.orch.dispatchCoordinationTurn('p2/pm', {
          scope: 'pm-dm:p1__p2',
          prompt: 'direct-waveless-pm-dm',
        });
      } finally {
        env.mock.openSession = origOpen;
      }

      expect(injectedMidOpen).toBe(true);
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain('[R6_DIRECT_NO_WAVE_DM]');
      expect(seenPrompts[0]).not.toContain('[R6_WAVE_A_ONLY_DM]');
      expect(seenPrompts[0]).not.toContain('[R6_WAVE_A_MID_OPEN_DM]');
      expect(env.orch.store.getInboxDelivery(msgDirect.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgWaveA.message.messageId, 'p2/pm')?.status).toBe('queued');
      expect(env.orch.store.getInboxDelivery(msgWaveAMidOpenId, 'p2/pm')?.status).toBe('queued');

      // Direct store.leaseInboxDeliveries without waveId ALSO returns empty for originWaveId-bound pm-dm!
      const directStoreLease = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p1__p2'], turnLease: 'direct-lease-1', leaseAttemptId: 'coord:direct-1',
      });
      expect(directStoreLease).toEqual([]);

      // Unconditional canonical pm-dm format & non-self validation: malformed (`pm-dm:p2__p1`, `pm-dm:onlyone`) and self (`pm-dm:p1__p1`) scopes MUST be rejected with OR without waveId/originWaveId!
      const malformedMsg = env.orch.store.appendChannelMessage({
        scopeId: 'pm-dm:p2__p1', fromActor: 'agent:p1/pm', toActor: 'agent:p2/pm', body: '[MALFORMED_PM_DM]',
      });
      env.orch.store.enqueueInboxDelivery({
        messageId: malformedMsg.messageId, recipientAgentId: 'p2/pm', generation: 1, scope: 'pm-dm:p2__p1', body: '[MALFORMED_PM_DM]',
      });
      const selfDmMsg = env.orch.store.appendChannelMessage({
        scopeId: 'pm-dm:p1__p1', fromActor: 'agent:p1/pm', toActor: 'agent:p1/pm', body: '[SELF_PM_DM]', metadata: { originWaveId: waveA.waveId },
      });
      env.orch.store.enqueueInboxDelivery({
        messageId: selfDmMsg.messageId, recipientAgentId: 'p1/pm', generation: 1, scope: 'pm-dm:p1__p1', body: '[SELF_PM_DM]',
      });
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p2__p1'], turnLease: 'mal-direct', leaseAttemptId: 'coord:mal-1',
        }),
      ).toEqual([]);
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p1/pm', generation: 1, scopes: ['pm-dm:p1__p1'], turnLease: 'self-wave', leaseAttemptId: 'coord:self-1', waveId: waveA.waveId,
        }),
      ).toEqual([]);
      expect(
        env.orch.store.leaseInboxDeliveries({
          recipientAgentId: 'p1/pm', generation: 1, scopes: ['pm-dm:p1__p1'], turnLease: 'self-direct', leaseAttemptId: 'coord:self-2',
        }),
      ).toEqual([]);

      // Now run waveA -> delivers & confirms BOTH waveA-bound pm-dm messages!
      await env.orch.runWave(waveA.waveId, { maxTicks: 3 });
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]).toContain('[R6_WAVE_A_ONLY_DM]');
      expect(seenPrompts[1]).toContain('[R6_WAVE_A_MID_OPEN_DM]');
      expect(env.orch.store.getInboxDelivery(msgWaveA.message.messageId, 'p2/pm')?.status).toBe('confirmed');
      expect(env.orch.store.getInboxDelivery(msgWaveAMidOpenId, 'p2/pm')?.status).toBe('confirmed');
    });
  });

  describe('M2 R7 Counterexample Regression Suite (all 6 active defects: R2-NEW-P0, R1-P1-4, R6-NEW-P1-1, R6-NEW-P1-2, R6-NEW-P1-3, R5-NEW-P2-1)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect((caught as { code?: string }).code).toBe(expectedCode);
    };

    it('[R2-NEW-P0] enforces nullable targetBranch on detached HEAD merges AND catches 0->1 dependency adoption during openSession without calling startTurn', async () => {
      // --- (1) Detached HEAD target repository (targetBranch === null): re-attaching a branch after merge M1 MUST block second merge AND direct requireReacceptance ---
      {
        const env = makeGitWorkspace();
        git(env.root, 'checkout', '--detach', 'HEAD');
        const wave = env.org.store.createWave({ goal: 'r7 detached merge targetBranch', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached target task', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm, 'r7-det-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/det-1.txt'), 'detached 1\n');
        git(wt1.worktreePath, 'add', 'packages/core/det-1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'detached 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r7-det-m1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;

        const obs1 = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(obs1).toHaveLength(1);
        expect(obs1[0]!.targetBranch).toBeNull();
        expect(obs1[0]!.requiredCommitShas).toContain(shaM1);

        // Reject M1
        env.org.reviewArtifact(chief, 'r7-det-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Attach a named branch on top of M1 (even though M1 IS an ancestor of HEAD!) -> targetBranch changed from null -> 'refs/heads/attached-drift'!
        git(env.root, 'checkout', '-b', 'attached-drift', shaM1);
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm, 'r7-det-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/det-2.txt'), 'detached 2\n');
        git(wt2.worktreePath, 'add', 'packages/core/det-2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'detached 2');
        const sha2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');

        // Phase-1 pre-merge MUST reject before any Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r7-det-m2', { worktreeId: wt2.worktreeId, approvedSha: sha2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(shaM1);

        // Direct requireReacceptance on the attached branch commit MUST throw MERGE_REACCEPTANCE_MISMATCH!
        writeFileSync(join(env.root, 'packages/core/det-fix-attached.txt'), 'fix on attached\n');
        git(env.root, 'add', 'packages/core/det-fix-attached.txt');
        git(env.root, 'commit', '-m', 'fix on attached');
        const shaAttachedFix = git(env.root, 'rev-parse', 'HEAD');
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt2, shaAttachedFix, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Submitting fix while repo is attached to named branch instead of detached HEAD is ALSO rejected!
        const revAfterRej = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revAfterRej, executorAgentId: 'core/pm', turnId: 'turn-r7-det-fix' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r7-det-sub-attached', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaAttachedFix, checksPassed: true, evidence: 'attached',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // Return to detached HEAD on top of M1 and create fix commit -> succeeds cleanly!
        git(env.root, 'checkout', '--detach', shaM1);
        writeFileSync(join(env.root, 'packages/core/det-fix-ok.txt'), 'fix on detached\n');
        git(env.root, 'add', 'packages/core/det-fix-ok.txt');
        git(env.root, 'commit', '-m', 'fix on detached');
        const shaDetFix = git(env.root, 'rev-parse', 'HEAD');

        const artDetFix = env.org.submitArtifact(pm, 'r7-det-sub-ok', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaDetFix, checksPassed: true, evidence: 'detached fix',
        }).artifact;
        const revDetFix = env.org.reviewArtifact(chief, 'r7-det-acc-ok', { artifactId: artDetFix.artifactId, verdict: 'accepted' });
        expect(revDetFix.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({ status: 'succeeded', exitCode: 0 });
      }

      // --- (2) 0->1 dependency adoption during openSession on a ready task with NO initial adopted targets & NO resumeIntent -> MUST roll back before startTurn (0 startTurn calls, NEVER launches mode=initial!) ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r7-0to1', goal: '0->1 openSession adoption race', budget: env.orch.config.runtime.waveBudget });
        const upPending = env.orch.store.createTask({
          taskId: 't-r7-up-pending', waveId: wave.waveId, projectId: 'p1', title: 'Pending upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'pending',
        });
        const downReady = env.orch.store.createTask({
          taskId: 't-r7-down-ready', waveId: wave.waveId, projectId: 'p1', title: 'Ready downstream', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
        });

        // Create a `requested` dependency (0 adopted initially!) while keeping downReady runnable (`ready`, no resumeIntent!)
        const wg = env.orch.store.createWaitGroup({
          taskId: downReady.taskId, taskRevision: 1, originTurnId: 'turn-prev-0to1', originTurnEnded: true,
          quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const dep = env.orch.store.createDependency({
          waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
          handlerAgentId: 'p1/pm', targetTaskId: upPending.taskId, deadlineAt: null,
        });
        expect(env.orch.store.listDependencies({ requesterTaskId: downReady.taskId }).filter((d) => d.stage === 'adopted')).toHaveLength(0);

        const startedPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          startedPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'should never run', timestamp: env.clock.now() });
        });

        let adoptedDuringOpen = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!adoptedDuringOpen && input.principal.agentId === 'p1/w1') {
            adoptedDuringOpen = true;
            // Explicitly adopt the pending, 0-artifact upstream target while openSession is suspended (0 -> 1)!
            env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r7-0to1-adopt-mid', {
              requestId: dep.requestId, stage: 'adopted',
            });
          }
          return res;
        };

        try {
          await env.orch.runWave(wave.waveId, { maxTicks: 3 });
        } finally {
          env.mock.openSession = origOpen;
        }

        expect(adoptedDuringOpen).toBe(true);
        // CRITICAL: Pre-dispatch transaction caught 0->1 adoption & invalid pending target -> rolled back with ZERO startTurn calls!
        expect(startedPrompts).toHaveLength(0);
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.store.getTask(downReady.taskId)?.status).toBe('ready');

        // Direct dispatchTaskAttempt ALSO rejects with TARGET_TASK_NOT_ACCEPTED and 0 startTurn calls!
        await expect(
          env.orch.dispatchTaskAttempt(downReady.taskId, { prompt: 'must-reject-0to1' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        expect(startedPrompts).toHaveLength(0);
      }

      // --- (3) 0->1 adoption of an ALREADY SUCCEEDED upstream during openSession STILL catches RESUME_TARGET_CHANGED so stale mode=initial prompt never runs! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r7-0to1-succ', goal: '0->1 succeeded adoption race', budget: env.orch.config.runtime.waveBudget });
        const upDone = env.orch.store.createTask({
          taskId: 't-r7-up-done', waveId: wave.waveId, projectId: 'p1', title: 'Succeeded upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const upAtt = env.orch.store.createAttempt({ taskId: upDone.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'turn-up-done' });
        env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
        const upArt = env.orch.store.createArtifact({ taskId: upDone.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'UP_RESULT', checksPassed: true });
        env.orch.store.recordArtifactVerdict(upArt.artifactId, 'accepted', 'agent:chief', 'ok');

        const downReady = env.orch.store.createTask({
          taskId: 't-r7-down-succ', waveId: wave.waveId, projectId: 'p1', title: 'Ready downstream 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
        });
        const wg = env.orch.store.createWaitGroup({
          taskId: downReady.taskId, taskRevision: 1, originTurnId: 'turn-prev-0to1-s', originTurnEnded: true,
          quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const dep = env.orch.store.createDependency({
          waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
          handlerAgentId: 'p1/pm', targetTaskId: upDone.taskId, deadlineAt: null,
        });

        let startTurnCalls = 0;
        env.setTurnHandler(async (ctx) => {
          startTurnCalls++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        let adoptedDuringOpen = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!adoptedDuringOpen && input.principal.agentId === 'p1/w1') {
            adoptedDuringOpen = true;
            env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r7-0to1-adopt-succ', {
              requestId: dep.requestId, stage: 'adopted',
            });
          }
          return res;
        };

        try {
          await expect(
            env.orch.dispatchTaskAttempt(downReady.taskId, { prompt: 'stale initial prompt' }),
          ).rejects.toMatchObject({ code: 'RESUME_TARGET_CHANGED' });
        } finally {
          env.mock.openSession = origOpen;
        }
        expect(adoptedDuringOpen).toBe(true);
        expect(startTurnCalls).toBe(0);
      }
    });

    it('[R1-P1-4] keeps same-revision sibling queued resumes intact, refuses resurrecting cancelled tasks, and validates exact leaseOwner/waitGroup on undispatched retry-clean', async () => {
      const makeBoundUndispatchedScenario = async (suffix: string) => {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r7-p14-${suffix}`, goal: 'r7 p14', budget: env.orch.config.runtime.waveBudget });
        const makeChild = (idx: number) => {
          const c = env.orch.store.createTask({
            taskId: `t-r7-c${idx}-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: `Child ${idx}`, assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
          });
          const att = env.orch.store.createAttempt({ taskId: c.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `t-c${idx}-${suffix}` });
          env.orch.store.updateAttemptStatus(att.attemptId, 'succeeded');
          const art = env.orch.store.createArtifact({ taskId: c.taskId, attemptId: att.attemptId, kind: 'report', versionRef: `v${idx}`, evidence: `EV_${idx}_${suffix}`, checksPassed: true });
          env.orch.store.recordArtifactVerdict(art.artifactId, 'accepted', 'agent:p1/pm', 'ok');
          return c;
        };
        const c1 = makeChild(1);
        const c2 = makeChild(2);
        const parent = env.orch.store.createTask({
          taskId: `t-r7-parent-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Parent', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          status: 'running', targetDir: join(env.dir, 'p1'),
        });

        // Two satisfied WaitGroups in the SAME revision=1 -> two sibling queued ResumeIntents (ri1, ri2)!
        const wg1 = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r7-wg1-${suffix}`, {
          taskId: parent.taskId, originTurnId: `orig1-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
        }).waitGroup;
        const wg2 = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, `r7-wg2-${suffix}`, {
          taskId: parent.taskId, originTurnId: `orig2-${suffix}`, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
        }).waitGroup;
        env.orch.waitGroupEngine.markOriginTurnEnded(`orig1-${suffix}`);
        env.orch.waitGroupEngine.markOriginTurnEnded(`orig2-${suffix}`);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
        env.orch.waitGroupEngine.onTargetTaskSucceeded(c2.taskId);
        const ri1 = env.orch.store.getResumeIntentByTaskAndWaitGroup(parent.taskId, wg1.waitGroupId)!;
        const ri2 = env.orch.store.getResumeIntentByTaskAndWaitGroup(parent.taskId, wg2.waitGroupId)!;
        expect(ri1).toMatchObject({ status: 'queued', taskRevision: 1 });
        expect(ri2).toMatchObject({ status: 'queued', taskRevision: 1 });

        // Claim ri1 and fail pre-dispatch rollback with 3x SQLITE_BUSY -> needs_reconciliation(stopped_clean)!
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(parent.taskId, {
            prompt: () => { throw new Error('pre-dispatch boom'); },
            resumeIntentId: ri1.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const ei = env.orch.store.listExecutionIntents({ taskId: parent.taskId, status: 'needs_reconciliation' })[0]!;
        return { env, wave, parent, wg1, wg2, ri1, ri2, ei };
      };

      // (1) Same-revision sibling queued ResumeIntent `ri2` MUST remain `queued` (NOT cancelled) when `ri1` is recovered via undispatched retry-clean,
      // AND subsequent runWave MUST consume BOTH ri1 & ri2 atomically with both acceptedResults, submit artifact, pass independent review, and end Wave succeeded/0!
      {
        const { env, wave, parent, wg1, wg2, ri1, ri2, ei } = await makeBoundUndispatchedScenario('sibling');
        const retried = env.orch.reconciliationManager.reconcile('user:op', 'r7-sib-retry', {
          intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(retried.lockReleased).toBe(true);
        expect(retried.resultingTaskStatus).toBe('ready');
        expect(env.orch.store.getTask(parent.taskId)?.revision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg1.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getWaitGroup(wg2.waitGroupId)?.taskRevision).toBe(1);
        expect(env.orch.store.getResumeIntent(ri1.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
        // CRITICAL: sibling ri2 at revision 1 was NOT cancelled by bumpRevision and was atomically restored to queued!
        expect(env.orch.store.getResumeIntent(ri2.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });

        const prompts: string[] = [];
        let submittedArtifactId = '';
        env.setTurnHandler(async (ctx) => {
          prompts.push(ctx.prompt);
          const attemptMatch = ctx.prompt.match(/attemptId=([^\s\]]+)/);
          if (attemptMatch && ctx.prompt.includes(`[TASK:${parent.taskId}`)) {
            submittedArtifactId = env.orch.submitArtifact(env.w1, 'r8-sib-sub', {
              taskId: parent.taskId,
              attemptId: attemptMatch[1]!,
              kind: 'report',
              versionRef: 'v-sib-combined',
              evidence: 'combined both accepted results',
              checksPassed: true,
            }).artifact.artifactId;
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(prompts.filter((p) => p.includes(`[TASK:${parent.taskId}`))).toHaveLength(1);
        expect(prompts[0]).toContain('mode=resume');
        expect(prompts[0]).toContain('EV_1_sibling');
        expect(prompts[0]).toContain('EV_2_sibling');
        // Zero leftover queued resumes -> independent PM acceptance succeeds & Wave reaches succeeded/0!
        expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(0);
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        const reviewed = env.orch.reviewArtifact(env.p1Pm, 'r8-sib-accept', {
          artifactId: submittedArtifactId,
          verdict: 'accepted',
        });
        expect(reviewed.taskStatus).toBe('succeeded');
        const sumDone = env.orch.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(sumDone).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      }

      // (2) cancelTask BEFORE reconcile -> task becomes cancelled/rev2 -> retry-clean on old rev1 intent MUST throw ReconcileConflictError & NEVER resurrect task or launch old resume; abort keeps task `cancelled`!
      {
        const { env, wave, parent, ri1, ei } = await makeBoundUndispatchedScenario('cancelled');
        await env.orch.cancelTask('user:op', 'r7-cancel-before-rec', parent.taskId);
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });

        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r7-resurrect-try', {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        // Zero mutation: task still cancelled/rev2, intent still needs_reconciliation, lock still protected, old resume not requeued!
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');

        let starts = 0;
        env.setTurnHandler(async (ctx) => {
          starts++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'bad', timestamp: env.clock.now() });
        });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(starts).toBe(0);

        // Operator finalizes lock release via `abort` -> preserves `cancelled` (NEVER overwrites to `failed`) and cancels bound claimed resume!
        const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r7-abort-cancelled', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(aborted.resultingTaskStatus).toBe('cancelled');
        expect(env.orch.store.getTask(parent.taskId)).toMatchObject({ status: 'cancelled', revision: 2 });
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('cancelled');
      }

      // Aborting also validates the entire batch before releasing the first lease.
      {
        const { env, ri1, ri2, parent, ei } = await makeBoundUndispatchedScenario('abort-lease');
        const store = env.orch.store;
        const owner = store.getResumeIntentLeaseOwner(ri1.intentId);
        expect(owner).toBeTruthy();
        store.requeueResumeIntent(ri2.intentId);
        store.claimResumeIntent(ri2.intentId, 'other', { taskId: parent.taskId, taskRevision: 1 });
        expect(() => env.orch.reconciliationManager.reconcile('user:op', 'abort-lease', {
          intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration,
        })).toThrow(ReconcileConflictError);
        expect(store.getResumeIntentLeaseOwner(ri1.intentId)).toBe(owner);
        expect(store.getResumeIntentLeaseOwner(ri2.intentId)).toBe('other');
        expect(store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }

      // (3) Claimed resume's lease_owner mismatch against intentMeta.leaseId -> retry-clean MUST throw ReconcileConflictError with ZERO mutation!
      {
        const { env, parent, ri1, ei } = await makeBoundUndispatchedScenario('lease');
        // Mutate lease_owner in DB to simulate a mismatched lease holder!
        env.orch.store.requeueResumeIntent(ri1.intentId);
        env.orch.store.claimResumeIntent(ri1.intentId, 'lease-other-owner', { taskId: parent.taskId, taskRevision: 1 });
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');

        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', 'r7-bad-lease-retry', {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);

        // Zero mutation: intent still needs_reconciliation, lock still protected, metadata intact, resume still claimed by lease-other-owner!
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
        expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).not.toBeNull();
        expect(env.orch.store.getResumeIntent(ri1.intentId)?.status).toBe('claimed');
        expect(env.orch.store.getResumeIntentLeaseOwner(ri1.intentId)).toBe('lease-other-owner');
      }
    });

    it('[R6-NEW-P1-1] strictly validates reconcile.execute action, confirmedStopEvidence, and expectedWriteGeneration at schema and core layers with zero mutation on invalid input', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r7-rec-val', goal: 'r7 reconcile validation', budget: env.orch.config.runtime.waveBudget });
      const child = env.orch.store.createTask({
        taskId: 't-r7-rv-c', waveId: wave.waveId, projectId: 'p1', title: 'C', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const cAtt = env.orch.store.createAttempt({ taskId: child.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 't-rv-c' });
      env.orch.store.updateAttemptStatus(cAtt.attemptId, 'succeeded');
      const cArt = env.orch.store.createArtifact({ taskId: child.taskId, attemptId: cAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'RV_EV', checksPassed: true });
      env.orch.store.recordArtifactVerdict(cArt.artifactId, 'accepted', 'agent:p1/pm', 'ok');

      const task = env.orch.store.createTask({
        taskId: 't-r7-rv-p', waveId: wave.waveId, projectId: 'p1', title: 'P', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        status: 'running', targetDir: join(env.dir, 'p1'),
      });
      env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r7-rv-wg', {
        taskId: task.taskId, originTurnId: 't-rv-orig', quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', targetTaskId: child.taskId }],
      });
      env.orch.waitGroupEngine.markOriginTurnEnded('t-rv-orig');
      env.orch.waitGroupEngine.onTargetTaskSucceeded(child.taskId);
      const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === task.taskId)!;
      const msg = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'agent:p1/pm', toAgentId: 'p1/w1', body: '[R7_REC_VAL_MSG]',
      });

      // Trigger 3x SQLITE_BUSY -> needs_reconciliation(stopped_clean) with protected lock + metadata + claimed resume + leased inbox!
      const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
      env.orch.store.updateExecutionIntent = (id, patch) => {
        if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
        return origUpdateEi(id, patch);
      };
      await expect(
        env.orch.dispatchTaskAttempt(task.taskId, { prompt: () => { throw new Error('boom'); }, resumeIntentId: ri.intentId }),
      ).rejects.toThrow(/SQLITE_BUSY/);
      env.orch.store.updateExecutionIntent = origUpdateEi;
      const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;

      // Layer 1 (Protocol Schema): rejects misspelled action, bad confirmedStopEvidence, non-integer/non-positive expectedWriteGeneration, blank intentId
      const badPayloads: Array<Record<string, unknown>> = [
        { intentId: ei.intentId, action: 'retry_clean', expectedWriteGeneration: ei.writeGeneration },
        { intentId: ei.intentId, action: 'observe', confirmedStopEvidence: 'done' },
        { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: 1.5 },
        { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: 0 },
        { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: -1 },
        { intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: '1' },
        { intentId: '   ', action: 'retry-clean' },
      ];
      for (const bad of badPayloads) {
        expect(ReconcileExecuteParamsSchema.safeParse(bad).success).toBe(false);
        expect(DaemonRpcRequestSchema.safeParse({ id: 1, method: 'reconcile.execute', params: bad }).success).toBe(false);
      }

      // Layer 3 (Core ReconciliationManager.reconcile & reconcileAsync): rejects all invalid inputs with INVALID_INPUT(400) & ZERO state mutation!
      for (const [idx, bad] of badPayloads.entries()) {
        expectErrorCode(
          () => env.orch.reconciliationManager.reconcile('user:op', `r7-bad-sync-${idx}`, bad as never),
          'INVALID_INPUT',
        );
        await expect(
          env.orch.reconciliationManager.reconcileAsync('user:op', `r7-bad-async-${idx}`, bad as never),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT', statusCode: 400 });
      }
      // Verify ZERO mutation: intent still needs_reconciliation, lock still protected, metadata intact, resume still claimed, inbox still leased!
      expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
      expect(env.orch.store.getTask(task.taskId)?.status).toBe('needs_reconciliation');
      expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      expect(getExecutionIntentMetadata(env.orch.store, ei.intentId)).not.toBeNull();
      expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');
      expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')?.status).toBe('leased');

      // Reusing the SAME commandId with the corrected action='retry-clean' succeeds because validation ran BEFORE idempotency persistence!
      const recovered = env.orch.reconciliationManager.reconcile('user:op', 'r7-bad-sync-0', {
        intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
      });
      expect(recovered.lockReleased).toBe(true);
      expect(recovered.resultingTaskStatus).toBe('ready');
      expect(env.orch.store.getTask(task.taskId)?.revision).toBe(1);
      expect(env.orch.store.getResumeIntent(ri.intentId)).toMatchObject({ status: 'queued', taskRevision: 1 });
      expect(env.orch.store.getInboxDelivery(msg.message.messageId, 'p1/w1')).toMatchObject({ status: 'queued', turnLease: null });
    });

    it('[R6-NEW-P1-2] shares untrimmed listDependencyLockfiles across installer and receipt AND fails closed to unknown on non-ENOENT package.json errors', async () => {
      // --- (1) Leading-space directory `' pkg/package-lock.json'` (first in sorted ls-files -z) MUST NOT be trimmed; installer MUST spawn npm in `' pkg'`! ---
      {
        const env = makeGitWorkspace();
        const spacedDir = join(env.root, ' pkg');
        mkdirSync(spacedDir, { recursive: true });
        writeFileSync(join(spacedDir, 'package.json'), JSON.stringify({ name: 'spaced-pkg', version: '1.0.0' }) + '\n');
        writeFileSync(join(spacedDir, 'package-lock.json'), JSON.stringify({ name: 'spaced-pkg', lockfileVersion: 3, packages: {} }) + '\n');
        git(env.root, 'add', ' pkg/package.json', ' pkg/package-lock.json');
        git(env.root, 'commit', '-m', 'add leading-space lockfile package');

        const locks = listDependencyLockfiles(env.root);
        expect(locks).toEqual([' pkg/package-lock.json']);

        const wave = env.org.store.createWave({ goal: 'r7 leading space lockfile', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Leading space prepare', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r7-sp-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/named',
        });
        const branchRef = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: branchRef });

        const binDir = join(env.dir, 'fake-npm-spaced');
        mkdirSync(binDir, { recursive: true });
        const logFile = join(env.dir, 'npm-spaced-cwds.log');
        const npmBin = join(binDir, 'npm');
        writeFileSync(
          npmBin,
          `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(logFile)}, process.cwd() + '\\n');\nprocess.exit(0);\n`,
          'utf8',
        );
        chmodSync(npmBin, 0o755);

        const origPath = process.env.PATH ?? '';
        process.env.PATH = `${binDir}:${origPath}`;
        try {
          await env.org.parallel.prepareTask(task.taskId);
        } finally {
          process.env.PATH = origPath;
        }

        expect(existsSync(logFile)).toBe(true);
        const invokedCwds = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
        expect(invokedCwds.length).toBeGreaterThanOrEqual(1);
        expect(invokedCwds[0]!.endsWith('/ pkg')).toBe(true);
        const auto = env.org.parallel.state(task.taskId);
        expect(auto?.prepared).toBe(wt.baseCommitSha);
      }

      // --- (2) Non-ENOENT error (real OS EACCES) when checking package.json MUST fail closed to `unknown` & preserve directory lock (NOT skip and mark completed)! ---
      if (process.getuid && process.getuid() !== 0) {
        const env = makeGitWorkspace();
        mkdirSync(join(env.root, 'a-first'), { recursive: true });
        mkdirSync(join(env.root, 'b-second'), { recursive: true });
        writeFileSync(join(env.root, 'a-first/package.json'), '{"name":"a"}\n');
        writeFileSync(join(env.root, 'a-first/package-lock.json'), '{"name":"a","lockfileVersion":3,"packages":{}}\n');
        writeFileSync(join(env.root, 'b-second/package.json'), '{"name":"b"}\n');
        writeFileSync(join(env.root, 'b-second/package-lock.json'), '{"name":"b","lockfileVersion":3,"packages":{}}\n');
        git(env.root, 'add', 'a-first', 'b-second');
        git(env.root, 'commit', '-m', 'add two packages for EACCES test');

        const wave = env.org.store.createWave({ goal: 'r7 package.json EACCES', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'EACCES package.json', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r7-eacces-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/named',
        });
        const branchRef = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: branchRef });

        const targetBDir = join(wt.worktreePath, 'b-second');
        const binDir = join(env.dir, 'fake-npm-eacces');
        mkdirSync(binDir, { recursive: true });
        const npmBin = join(binDir, 'npm');
        // After installing a-first, revoke search permission on b-second so statSync('b-second/package.json') throws REAL OS EACCES!
        writeFileSync(
          npmBin,
          `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst path = require('node:path');\nif (path.basename(process.cwd()) === 'a-first') { fs.chmodSync(${JSON.stringify(targetBDir)}, 0o000); }\nprocess.exit(0);\n`,
          'utf8',
        );
        chmodSync(npmBin, 0o755);

        const origPath = process.env.PATH ?? '';
        process.env.PATH = `${binDir}:${origPath}`;
        try {
          await expect(env.org.parallel.prepareTask(task.taskId)).rejects.toMatchObject({
            code: 'WORKTREE_OPERATION_UNKNOWN',
          });
          const op = env.org.store.listWorktreeOperationIntents({ worktreeId: wt.worktreeId })[0]!;
          expect(op.phase).toBe('unknown');
          expect(op.outcomeNote ?? '').toMatch(/EACCES|permission denied/i);
          expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
          expect(env.org.parallel.state(task.taskId)?.prepared).toBeUndefined();
        } finally {
          process.env.PATH = origPath;
          try { chmodSync(targetBDir, 0o755); } catch { /* ignore */ }
        }
      }
    });

    it('[R6-NEW-P1-3] validates agent:* sender identity & binds originWaveId in direct sendChannelMessage calls even when caller is omitted', async () => {
      const env = makeSimpleEnv();
      const waveA = env.orch.store.createWave({ waveId: 'wv-r7-send-a', goal: 'Wave A send', budget: env.orch.config.runtime.waveBudget });
      env.orch.store.createTask({
        taskId: 't-r7-send-wa', waveId: waveA.waveId, projectId: 'p1', title: 'Wait A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'waiting_dependency',
      });

      // (1) Omitting `caller` with `fromActor: 'agent:p1/pm'` sending pm-dm to SELF (`toAgentId: 'p1/pm'`) -> REJECTED with PolicyForbiddenError & zero queued delivery!
      expect(() =>
        env.orch.sendChannelMessage({
          scopeId: 'pm-dm:p1__p2',
          fromActor: 'agent:p1/pm',
          toAgentId: 'p1/pm',
          body: '[FORBIDDEN_SELF_PM_DM_NO_CALLER]',
        }),
      ).toThrow(PolicyForbiddenError);
      expect(env.orch.store.listInboxDeliveries({ recipientAgentId: 'p1/pm', scope: 'pm-dm:p1__p2' })).toHaveLength(0);
      expect(env.orch.store.listChannelMessages('pm-dm:p1__p2')).toHaveLength(0);

      // Unknown agent sender & caller impersonation are also strictly rejected!
      expect(() =>
        env.orch.sendChannelMessage({
          scopeId: 'council',
          fromActor: 'agent:ghost/pm',
          toAgentId: 'p2/pm',
          body: 'ghost',
        }),
      ).toThrow(PolicyForbiddenError);
      expect(() =>
        env.orch.sendChannelMessage({
          caller: env.p1Pm,
          scopeId: 'pm-dm:p1__p2',
          fromActor: 'agent:p2/pm',
          toAgentId: 'p2/pm',
          body: 'spoofed',
        }),
      ).toThrow(PolicyForbiddenError);

      // (2) Inside active Wave `wa`, direct `sendChannelMessage` omitting `caller` & omitting `metadata.originWaveId` MUST bind `originWaveId = waveA.waveId`!
      let sentMsgId = '';
      const seenPrompts: string[] = [];
      env.setTurnHandler(async (ctx) => {
        seenPrompts.push(ctx.prompt);
        if (ctx.prompt === 'p1-pm-in-wa') {
          const res = env.orch.sendChannelMessage({
            scopeId: 'pm-dm:p1__p2',
            fromActor: 'agent:p1/pm',
            toAgentId: 'p2/pm',
            body: '[R7_AUTO_BOUND_ORIGIN_WAVE_DM]',
          });
          sentMsgId = res.message.messageId;
          expect(res.message.metadata.originWaveId).toBe(waveA.waveId);
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      await env.orch.dispatchCoordinationTurn('p1/pm', {
        waveId: waveA.waveId,
        scope: 'project:p1',
        prompt: 'p1-pm-in-wa',
      });
      expect(sentMsgId).toBeTruthy();
      expect(env.orch.store.getChannelMessage(sentMsgId)?.metadata.originWaveId).toBe(waveA.waveId);

      // WaveId-less direct coordination turn MUST NOT lease or confirm the waveA-bound pm-dm!
      await env.orch.dispatchCoordinationTurn('p2/pm', {
        scope: 'pm-dm:p1__p2',
        prompt: 'p2-waveless-must-not-lease',
      });
      expect(seenPrompts[1]).not.toContain('[R7_AUTO_BOUND_ORIGIN_WAVE_DM]');
      expect(env.orch.store.getInboxDelivery(sentMsgId, 'p2/pm')?.status).toBe('queued');

      // Specifying waveId=waveA consumes & confirms it!
      await env.orch.dispatchCoordinationTurn('p2/pm', {
        waveId: waveA.waveId,
        scope: 'pm-dm:p1__p2',
        prompt: 'p2-in-wa-consumes',
      });
      expect(seenPrompts[2]).toContain('[R7_AUTO_BOUND_ORIGIN_WAVE_DM]');
      expect(env.orch.store.getInboxDelivery(sentMsgId, 'p2/pm')?.status).toBe('confirmed');

      // (3) Legitimate non-agent `user:op` and `agent:chief` direct calls without `caller` still work!
      const userMsg = env.orch.sendChannelMessage({
        scopeId: 'project:p1', fromActor: 'user:op', toAgentId: 'p1/pm', body: '[USER_OK]',
      });
      expect(userMsg.delivery?.status).toBe('queued');
      const chiefMsg = env.orch.sendChannelMessage({
        scopeId: 'council', fromActor: 'agent:chief', toAgentId: 'p1/pm', body: '[CHIEF_OK]',
      });
      expect(chiefMsg.delivery?.status).toBe('queued');
    });

    it('[R5-NEW-P2-1] filters waveProjectIds on originWaveId-less pm-dm deliveries in leaseInboxDeliveries even when waveId is omitted', () => {
      const env = makeSimpleEnv();
      const sent = env.orch.sendChannelMessage({
        caller: env.p1Pm,
        scopeId: 'pm-dm:p1__p2',
        fromActor: 'agent:p1/pm',
        toAgentId: 'p2/pm',
        body: '[R7_NO_ORIGIN_WAVE_PROJECT_FILTER]',
      });
      expect(sent.message.metadata.originWaveId).toBeUndefined();
      expect(sent.delivery?.status).toBe('queued');

      // Omitting waveId while passing unrelated waveProjectIds={'p3'} MUST return [] and keep queued!
      const unrelated = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm',
        generation: 1,
        scopes: ['pm-dm:p1__p2'],
        turnLease: 'turn-r7-unrel',
        leaseAttemptId: 'coord:r7-unrel',
        waveProjectIds: new Set(['p3']),
      });
      expect(unrelated).toEqual([]);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p2/pm')?.status).toBe('queued');

      // Omitting waveId while passing matching waveProjectIds={'p1'} MUST lease normally!
      const matched = env.orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm',
        generation: 1,
        scopes: ['pm-dm:p1__p2'],
        turnLease: 'turn-r7-match',
        leaseAttemptId: 'coord:r7-match',
        waveProjectIds: new Set(['p1']),
      });
      expect(matched).toHaveLength(1);
      expect(matched[0]!.messageId).toBe(sent.message.messageId);
      expect(env.orch.store.getInboxDelivery(sent.message.messageId, 'p2/pm')?.status).toBe('leased');
    });
  });

  describe('M2 R8 Counterexample Regression Suite (all 7 sub-gaps of R2-NEW-P0 & R1-P1-4)', () => {
    const expectErrorCode = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect((caught as { code?: string }).code).toBe(expectedCode);
    };

    it('[R2-NEW-P0 #1] persists task-level merge reacceptance obligation for automatic worktrees AND preserves it across cleanupWorktree(deleteBranch=false, force=false)', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r8 autoTree cleanup keeps obligation', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'AutoTree merge verify', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const worker = env.org.store.getPrincipal('core/named')!;
      const branchRef = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');

      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-auto-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/named',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/r8-auto.txt'), 'auto change\n');
      git(wt.worktreePath, 'add', 'packages/core/r8-auto.txt');
      git(wt.worktreePath, 'commit', '-m', 'auto branch commit');
      const shaBranch = git(wt.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: branchRef, approved: shaBranch });

      // Merge automatic worktree -> invokes requireReacceptance(M) inside autoTree branch!
      const merged = env.org.worktreeManager.mergeWorktree(pm, 'r8-auto-merge', {
        worktreeId: wt.worktreeId, approvedSha: shaBranch,
      });
      expect(merged.merged).toBe(true);
      const shaM = merged.mergedCommitSha!;
      const shaFirstParent = git(env.root, 'rev-parse', `${shaM}^1`);

      // Verify durable task-level merge obligation was persisted alongside autoTree.verify!
      const obsAfterMerge = getMergeReacceptanceObligations(env.org.store, task.taskId);
      expect(obsAfterMerge).toHaveLength(1);
      expect(obsAfterMerge[0]!.status).toBe('awaiting_verification_submission');
      expect(obsAfterMerge[0]!.mergedCommitSha).toBe(shaM);
      expect(obsAfterMerge[0]!.targetBranch).toBe(branchRef);
      expect(findPendingMergeReacceptanceForTask(env.org.store, env.org.store.getTask(task.taskId)!)).not.toBeNull();

      // Remove disk checkout & private branch, then call cleanupWorktree(deleteBranch=false, force=false)
      git(env.root, 'worktree', 'remove', '--force', wt.worktreePath);
      git(env.root, 'branch', '-D', wt.branchName);
      const cleaned = env.org.worktreeManager.cleanupWorktree(pm, 'r8-auto-cleanup', {
        worktreeId: wt.worktreeId, deleteBranch: false, force: false,
      });
      expect(cleaned.worktree.status).toBe('removed');
      expect(env.org.store.getSetting('autoTree:' + task.taskId)).toBeUndefined();

      // CRITICAL: task-level merge reacceptance obligation MUST survive cleanup!
      const taskAfterCleanup = env.org.store.getTask(task.taskId)!;
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(1);
      expect(findPendingMergeReacceptanceForTask(env.org.store, taskAfterCleanup)).not.toBeNull();

      // Submitting old first parent M^1 MUST be rejected at submitArtifact!
      const verifyAtt = env.org.store.createAttempt({
        taskId: task.taskId, taskRevision: taskAfterCleanup.revision, executorAgentId: worker.agentId, turnId: 'r8-auto-att-1',
      });
      env.org.store.updateAttemptStatus(verifyAtt.attemptId, 'succeeded');
      expectErrorCode(
        () => env.org.submitArtifact(worker, 'r8-auto-sub-parent', {
          taskId: task.taskId, attemptId: verifyAtt.attemptId, kind: 'git_commit', versionRef: shaFirstParent, checksPassed: true, evidence: 'stale parent',
        }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );

      // Even if a stale M^1 artifact is injected into the store directly, reviewArtifact(accepted) MUST reject & Wave MUST NOT return succeeded/0!
      const injectedBadArt = env.org.store.createArtifact({
        taskId: task.taskId, attemptId: verifyAtt.attemptId, kind: 'git_commit', versionRef: shaFirstParent, checksPassed: true, evidence: 'injected parent',
      });
      env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
      expectErrorCode(
        () => env.org.reviewArtifact(pm, 'r8-auto-rev-bad', { artifactId: injectedBadArt.artifactId, verdict: 'accepted' }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(env.org.store.getTask(task.taskId)?.status).not.toBe('succeeded');
      const sumBefore = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(sumBefore.status).not.toBe('succeeded');
      expect(sumBefore.exitCode).not.toBe(0);

      // Rejecting the bad candidate transitions obligation to rejected_awaiting_superseding while preserving it!
      env.org.reviewArtifact(pm, 'r8-auto-rej-bad', { artifactId: injectedBadArt.artifactId, verdict: 'rejected', note: 'need merged M' });
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)[0]!.status).toBe('rejected_awaiting_superseding');

      // Submitting & accepting a legitimate unified candidate covering M clears the obligation & completes the Wave cleanly!
      const taskRev2 = env.org.store.getTask(task.taskId)!;
      const goodAtt = env.org.store.createAttempt({
        taskId: task.taskId, taskRevision: taskRev2.revision, executorAgentId: worker.agentId, turnId: 'r8-auto-att-2',
      });
      env.org.store.updateAttemptStatus(goodAtt.attemptId, 'succeeded');
      const goodArt = env.org.submitArtifact(worker, 'r8-auto-sub-m', {
        taskId: task.taskId, attemptId: goodAtt.attemptId, kind: 'git_commit', versionRef: shaM, checksPassed: true, evidence: 'verified M',
      }).artifact;
      const accepted = env.org.reviewArtifact(pm, 'r8-auto-acc-m', { artifactId: goodArt.artifactId, verdict: 'accepted' });
      expect(accepted.taskStatus).toBe('succeeded');
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
      expect(findPendingMergeReacceptanceForTask(env.org.store, env.org.store.getTask(task.taskId)!)).toBeNull();
      expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({
        status: 'succeeded', exitCode: 0, pendingReconciliations: [],
      });
    });

    it('[R2-NEW-P0 #2] enforces live readGitBranchState over explicit targetBranch, strict single-root/.every multi-branch rejection, and full 40-char lowercase OID forbidden set', () => {
      // --- (2a) Explicit targetBranch: null NEVER bypasses live readGitBranchState when repo is re-attached to a named branch ---
      {
        const env = makeGitWorkspace();
        git(env.root, 'checkout', '--detach', 'HEAD');
        const wave = env.org.store.createWave({ goal: 'r8 explicit targetBranch bypass', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached rebind guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm, 'r8-2a-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/r8-2a.txt'), 'v1\n');
        git(wt1.worktreePath, 'add', 'packages/core/r8-2a.txt');
        git(wt1.worktreePath, 'commit', '-m', 'r8-2a v1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r8-2a-m1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;
        env.org.reviewArtifact(chief, 'r8-2a-rej', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Attach a named branch on top of M1 and create a new commit
        git(env.root, 'checkout', '-b', 'named-reattach', shaM1);
        writeFileSync(join(env.root, 'packages/core/r8-2a-fix.txt'), 'attached fix\n');
        git(env.root, 'add', 'packages/core/r8-2a-fix.txt');
        git(env.root, 'commit', '-m', 'r8-2a attached fix');
        const shaAttached = git(env.root, 'rev-parse', 'HEAD');

        const revBefore = env.org.store.getTask(task.taskId)!.revision;
        const artCountBefore = env.org.store.listArtifacts(task.taskId).length;
        // Explicitly passing `{ targetBranch: null }` MUST be rejected by live readGitBranchState -> NO rev bump, NO new artifact!
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt1, shaAttached, 'core/pm', true, { targetBranch: null }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)!.revision).toBe(revBefore);
        expect(env.org.store.listArtifacts(task.taskId)).toHaveLength(artCountBefore);

        expectErrorCode(
          () => upsertMergeReacceptanceObligation(env.org.store, task.taskId, {
            worktreeId: wt1.worktreeId, repoRoot: env.root, targetBranch: null,
            mergedCommitSha: shaAttached, requiredCommitShas: [shaAttached],
            attemptId: 'att-bad', artifactId: 'art-bad', taskRevision: revBefore,
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => assertMergeTargetMatchesObligations(env.org.store, task.taskId, {
            repoRoot: env.root, targetBranch: null, headCommitSha: shaAttached,
          }),
          'TARGET_BRANCH_CHANGED',
        );
      }

      // --- (2b) Conflicting multi-branch obligations (`null` + current branch) AND conflicting multi-repoRoot obligations reject consistently at ALL entry points ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r8 conflicting branch obligations', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Conflicting obligations', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;
        const currentBranch = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        const headSha = git(env.root, 'rev-parse', 'HEAD');

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-2b-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r8-2b.txt'), 'change\n');
        git(wt.worktreePath, 'add', 'packages/core/r8-2b.txt');
        git(wt.worktreePath, 'commit', '-m', 'r8-2b change');
        const shaWt = git(wt.worktreePath, 'rev-parse', 'HEAD');

        // Seed TWO conflicting obligations on the SAME repo: one detached (null) and one attached (currentBranch)
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            obligationId: 'r8-ob-detached', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: null,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
          {
            obligationId: 'r8-ob-attached', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: currentBranch,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
        ]);

        // 1. Pre-merge check rejects BEFORE Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r8-2b-merge', { worktreeId: wt.worktreeId, approvedSha: shaWt }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(headSha);

        // 2. submitArtifact rejects!
        const att = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'r8-2b-t1' });
        env.org.store.updateAttemptStatus(att.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2b-sub', {
            taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'ok',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // 3. reviewArtifact(accepted) rejects!
        const seededArt = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'seeded',
        });
        env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2b-rev', { artifactId: seededArt.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // 4. reconcileMergeReacceptanceOnAcceptance rejects & leaves both obligations intact!
        expectErrorCode(
          () => reconcileMergeReacceptanceOnAcceptance(env.org.store, env.org.store.getTask(task.taskId)!, seededArt),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(2);

        // 5. Conflicting multi-repoRoot obligations ALSO rejected consistently!
        const envOther = makeGitWorkspace();
        const otherHead = git(envOther.root, 'rev-parse', 'HEAD');
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            obligationId: 'r8-ob-root1', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: currentBranch,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
          {
            obligationId: 'r8-ob-root2', worktreeId: 'wt-other', repoRoot: envOther.root, targetBranch: currentBranch,
            mergedCommitSha: otherHead, requiredCommitShas: [otherHead], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
        ]);
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2b-sub-multiroot', {
            taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'multiroot',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2b-rev-multiroot', { artifactId: seededArt.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
      }

      // --- (2c) Abbreviated SHA in forbiddenVersionRefs CANNOT be bypassed by full 40-char lowercase/uppercase or other prefix ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r8 40-char OID forbidden set', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Forbidden OID normalization', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Prior artifact submitted with 10-char abbreviated SHA before merge
        const baseFull = git(env.root, 'rev-parse', 'HEAD');
        const att0 = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'r8-2c-t0' });
        env.org.store.updateAttemptStatus(att0.attemptId, 'succeeded');
        env.org.submitArtifact(pm, 'r8-2c-sub0', {
          taskId: task.taskId, attemptId: att0.attemptId, kind: 'git_commit', versionRef: baseFull.slice(0, 10), checksPassed: true, evidence: 'short base',
        });

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-2c-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r8-2c.txt'), 'm1\n');
        git(wt.worktreePath, 'add', 'packages/core/r8-2c.txt');
        git(wt.worktreePath, 'commit', '-m', 'r8-2c m1');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r8-2c-m1', { worktreeId: wt.worktreeId });
        const shaM1 = m1.mergedCommitSha!;
        // Stored forbiddenVersionRefs MUST already normalize the 10-char base SHA to full 40-char lowercase OID!
        const storedObs = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(storedObs[0]!.forbiddenVersionRefs).toContain(baseFull.toLowerCase());

        // Reject M1, create descendant commit F on top of M1 (NOT a strict ancestor of M1 -> ONLY forbiddenVersionRefs guards F!),
        // and inject a legacy 10-char abbreviated SHA of F into forbiddenVersionRefs!
        env.org.reviewArtifact(chief, 'r8-2c-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        writeFileSync(join(env.root, 'packages/core/r8-2c-f.txt'), 'forbidden fix F\n');
        git(env.root, 'add', 'packages/core/r8-2c-f.txt');
        git(env.root, 'commit', '-m', 'r8-2c forbidden fix F');
        const shaF = git(env.root, 'rev-parse', 'HEAD');
        const curObs = getMergeReacceptanceObligations(env.org.store, task.taskId);
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            ...curObs[0]!,
            forbiddenVersionRefs: [...(curObs[0]!.forbiddenVersionRefs ?? []), shaF.slice(0, 10)],
          },
        ]);

        const revNow = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revNow, executorAgentId: 'core/pm', turnId: 'r8-2c-fix' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');

        // Full 40-char lowercase, full 40-char UPPERCASE, and 8-char prefix of F MUST ALL be rejected!
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-full-lower', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toLowerCase(), checksPassed: true, evidence: 'bypass full',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-full-upper', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toUpperCase(), checksPassed: true, evidence: 'bypass upper',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-short8', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.slice(0, 8), checksPassed: true, evidence: 'bypass short8',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt, shaF.toLowerCase(), 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        const injectedF = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toLowerCase(), checksPassed: true, evidence: 'injected F',
        });
        env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2c-rev-f', { artifactId: injectedF.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)?.status).not.toBe('succeeded');

        // A genuinely new commit F2 on top of F (NOT forbidden) passes cleanly!
        writeFileSync(join(env.root, 'packages/core/r8-2c-f2.txt'), 'clean fix F2\n');
        git(env.root, 'add', 'packages/core/r8-2c-f2.txt');
        git(env.root, 'commit', '-m', 'r8-2c clean fix F2');
        const shaF2 = git(env.root, 'rev-parse', 'HEAD');
        const artF2 = env.org.submitArtifact(pm, 'r8-2c-sub-f2', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF2, checksPassed: true, evidence: 'clean F2',
        }).artifact;
        const accF2 = env.org.reviewArtifact(chief, 'r8-2c-rev-f2', { artifactId: artF2.artifactId, verdict: 'accepted' });
        expect(accF2.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
        expect(shaM1).toBeTruthy();
      }
    });

    it.each(['merged', 'removed', 'no-op'])('[R2-NEW-P0 #3] checks sibling obligations before git merge (%s), without unknown intents or leftover locks', (scenario) => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r8 sibling pre-merge check', budget: env.org.config.runtime.waveBudget });
      const tSib = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Merged sibling', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const tMain = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Primary merge task', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const baseSha = git(env.root, 'rev-parse', 'HEAD');

      // Merge sibling task tSib into `dev` -> tSib now holds unclosed merge obligation `shaMSib`
      const { worktree: wtSib } = env.org.worktreeManager.createWorktree(pm, 'r8-sib-wt1', {
        projectId: 'core', taskId: tSib.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wtSib.worktreePath, 'packages/core/r8-sib.txt'), 'sibling change\n');
      git(wtSib.worktreePath, 'add', 'packages/core/r8-sib.txt');
      git(wtSib.worktreePath, 'commit', '-m', 'sibling change');
      const mSib = env.org.worktreeManager.mergeWorktree(pm, 'r8-sib-m1', { worktreeId: wtSib.worktreeId });
      expect(mSib.merged).toBe(true);
      expect(getMergeReacceptanceObligations(env.org.store, tSib.taskId)).toHaveLength(1);

      if (scenario === 'removed') {
        env.org.worktreeManager.cleanupWorktree(pm, 'r8-sib-clean', { worktreeId: wtSib.worktreeId, deleteBranch: false });
        expect(env.org.store.getWorktreeRecord(wtSib.worktreeId)?.status).toBe('removed');
      }
      if (scenario === 'no-op') {
        const [ob] = getMergeReacceptanceObligations(env.org.store, tSib.taskId);
        saveMergeReacceptanceObligations(env.org.store, tSib.taskId, [
          { ...ob!, forbiddenVersionRefs: [mSib.mergedCommitSha!.slice(0, 10)] },
        ]);
      } else {
        git(env.root, 'reset', '--hard', baseSha);
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(baseSha);
      }

      // Create primary task worktree wtMain and commit a change
      const { worktree: wtMain } = env.org.worktreeManager.createWorktree(pm, 'r8-sib-wt2', {
        projectId: 'core', taskId: tMain.taskId, agentId: 'core/named',
      });
      if (scenario !== 'no-op') {
        writeFileSync(join(wtMain.worktreePath, 'packages/core/r8-main.txt'), 'main change\n');
        git(wtMain.worktreePath, 'add', 'packages/core/r8-main.txt');
        git(wtMain.worktreePath, 'commit', '-m', 'main change');
      }

      const intentsBefore = env.org.store.listWorktreeOperationIntents().length;
      const reflogBefore = git(env.root, 'reflog', '--format=%H');

      // Merging wtMain MUST fail BEFORE executing any Git merge with MERGE_REACCEPTANCE_MISMATCH!
      expectErrorCode(
        () => env.org.worktreeManager.mergeWorktree(pm, 'r8-sib-m2', { worktreeId: wtMain.worktreeId }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(git(env.root, 'rev-parse', 'HEAD')).toBe(scenario === 'no-op' ? mSib.mergedCommitSha : baseSha);
      expect(git(env.root, 'reflog', '--format=%H')).toBe(reflogBefore);
      expect(env.org.store.listWorktreeOperationIntents()).toHaveLength(intentsBefore);
      expect(env.org.store.listWorktreeOperationIntents({ phase: 'unknown' })).toHaveLength(0);
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
      expect(env.org.lockManager.inspect(wtMain.worktreePath)).toBeNull();
      expect(env.org.store.getWorktreeRecord(wtMain.worktreeId)?.status).toBe('active');
    });

    it('[R2-NEW-P0 #4] closes 0->1 dependency adoption race during reserve() wait so initial dispatch yields cleanly to mode=resume with full acceptedResults', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-reserve-race', goal: '0->1 reserve race', budget: env.orch.config.runtime.waveBudget });
      const upDone = env.orch.store.createTask({
        taskId: 't-r8-up-done', waveId: wave.waveId, projectId: 'p1', title: 'Accepted upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const upAtt = env.orch.store.createAttempt({ taskId: upDone.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'r8-up-turn' });
      env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
      const upArt = env.orch.store.createArtifact({ taskId: upDone.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'v-up', evidence: 'UP_R8_RESERVE_RESULT', checksPassed: true });
      env.orch.store.recordArtifactVerdict(upArt.artifactId, 'accepted', 'agent:chief', 'ok');

      const downReady = env.orch.store.createTask({
        taskId: 't-r8-down-ready', waveId: wave.waveId, projectId: 'p1', title: 'Downstream ready', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
      });
      const wg = env.orch.store.createWaitGroup({
        taskId: downReady.taskId, taskRevision: 1, originTurnId: 'r8-orig', originTurnEnded: true,
        quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
      });
      const dep = env.orch.store.createDependency({
        waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
        handlerAgentId: 'p1/pm', targetTaskId: upDone.taskId, deadlineAt: null,
      });

      const startedPrompts: string[] = [];
      let submittedArtifactId = '';
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt.includes(`[TASK:${downReady.taskId}`)) {
          startedPrompts.push(ctx.prompt);
          const m = ctx.prompt.match(/attemptId=([^\s\]]+)/);
          submittedArtifactId = env.orch.submitArtifact(env.w1, 'r8-res-sub', {
            taskId: downReady.taskId,
            attemptId: m![1]!,
            kind: 'report',
            versionRef: 'v-down-resumed',
            evidence: 'used UP_R8_RESERVE_RESULT',
            checksPassed: true,
          }).artifact.artifactId;
        } else if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]') && submittedArtifactId) {
          env.orch.reviewArtifact(env.p1Pm, 'r8-res-acc', {
            artifactId: submittedArtifactId, verdict: 'accepted',
          });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      // Intercept reserveResidentSlot (simulating resident slot wait while attempt=0) and adopt the requested upstream mid-reserve!
      let adoptedDuringReserve = false;
      let attemptsAtReserveTime = -1;
      const origReserve = env.orch.scheduler.reserveResidentSlot.bind(env.orch.scheduler);
      env.orch.scheduler.reserveResidentSlot = async (hostSessionId, role) => {
        const unpin = await origReserve(hostSessionId, role);
        if (!adoptedDuringReserve && hostSessionId.endsWith(':p1/w1')) {
          adoptedDuringReserve = true;
          attemptsAtReserveTime = env.orch.store.listAttempts(downReady.taskId).length;
          env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-adopt-in-reserve', {
            requestId: dep.requestId, stage: 'adopted',
          });
        }
        return unpin;
      };

      try {
        const summary = await env.orch.runWave(wave.waveId, { maxTicks: 8 });
        expect(adoptedDuringReserve).toBe(true);
        expect(attemptsAtReserveTime).toBe(0);
        // CRITICAL: initial dispatch yielded cleanly at claim time -> ONLY mode=resume ever ran with full acceptedResults!
        expect(startedPrompts).toHaveLength(1);
        expect(startedPrompts[0]).not.toContain('mode=initial');
        expect(startedPrompts[0]).toContain('mode=resume');
        expect(startedPrompts[0]).toContain('UP_R8_RESERVE_RESULT');
        expect(submittedArtifactId).toBeTruthy();
        expect(env.orch.store.getTask(downReady.taskId)?.status).toBe('succeeded');
        expect(summary).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
      } finally {
        env.orch.scheduler.reserveResidentSlot = origReserve;
      }
    });

    it.each(['mid-turn', 'after-turn'])('[R1-P1-4 #1] wakes a task on the second same-revision ResumeIntent (%s) and accepts the final artifact', async (arrival) => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-midturn-ri2', goal: 'mid-turn ri2 arrival', budget: env.orch.config.runtime.waveBudget });
      const makeDoneChild = (idx: number) => {
        const c = env.orch.store.createTask({
          taskId: `t-r8-mt-c${idx}`, waveId: wave.waveId, projectId: 'p1', title: `Child ${idx}`, assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const att = env.orch.store.createAttempt({ taskId: c.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: `r8-mt-ct${idx}` });
        env.orch.store.updateAttemptStatus(att.attemptId, 'succeeded');
        const art = env.orch.store.createArtifact({ taskId: c.taskId, attemptId: att.attemptId, kind: 'report', versionRef: `v${idx}`, evidence: `MIDTURN_EV_${idx}`, checksPassed: true });
        env.orch.store.recordArtifactVerdict(art.artifactId, 'accepted', 'agent:p1/pm', 'ok');
        return c;
      };
      const c1 = makeDoneChild(1);
      const c2 = makeDoneChild(2);
      const parent = env.orch.store.createTask({
        taskId: 't-r8-mt-parent', waveId: wave.waveId, projectId: 'p1', title: 'Parent midturn', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
      });

      // WG1 satisfies BEFORE Turn 1 -> ri1 queued; WG2 stays collecting (`requested` dep on c2, originTurnEnded=true)!
      env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r8-mt-wg1', {
        taskId: parent.taskId, originTurnId: 'r8-mt-orig1', quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', targetTaskId: c1.taskId }],
      });
      const wg2Req = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r8-mt-wg2', {
        taskId: parent.taskId, originTurnId: 'r8-mt-orig2', quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'p1/pm', targetTaskId: c2.taskId }],
      });
      env.orch.waitGroupEngine.markOriginTurnEnded('r8-mt-orig1');
      env.orch.waitGroupEngine.markOriginTurnEnded('r8-mt-orig2');
      env.orch.waitGroupEngine.onTargetTaskSucceeded(c1.taskId);
      expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(1);

      const workerPrompts: string[] = [];
      let latestArtId = '';
      let turn1Observed = false;
      env.setTurnHandler(async (ctx) => {
        if (ctx.prompt.includes(`[TASK:${parent.taskId}`)) {
          workerPrompts.push(ctx.prompt);
          const attemptId = ctx.prompt.match(/attemptId=([^\s\]]+)/)![1]!;
          if (!turn1Observed) {
            turn1Observed = true;
            if (arrival === 'mid-turn') {
              env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-mt-adopt-c2', {
                requestId: wg2Req.dependencies[0]!.requestId, stage: 'adopted',
              });
              expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(1);
              env.orch.store.updateTask(parent.taskId, { status: 'running' });
            }
            env.orch.submitArtifact(env.w1, 'r8-mt-sub-1', {
              taskId: parent.taskId, attemptId, kind: 'report', versionRef: 'v-turn1', evidence: 'partial 1', checksPassed: true,
            });
          } else {
            latestArtId = env.orch.submitArtifact(env.w1, 'r8-mt-sub-2', {
              taskId: parent.taskId, attemptId, kind: 'report', versionRef: 'v-turn2', evidence: 'complete 1+2', checksPassed: true,
            }).artifact.artifactId;
          }
        } else if (ctx.prompt.includes('[COORD:REVIEW_ARTIFACT]') && latestArtId) {
          env.orch.reviewArtifact(env.p1Pm, 'r8-mt-acc-2', { artifactId: latestArtId, verdict: 'accepted' });
        }
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
      });

      if (arrival === 'after-turn') {
        await env.orch.runWave(wave.waveId, { maxTicks: 1 });
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('awaiting_review');
        env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r8-late-c2', {
          requestId: wg2Req.dependencies[0]!.requestId, stage: 'adopted',
        });
        expect(env.orch.store.getTask(parent.taskId)?.status).toBe('ready');
      }
      const summary = await env.orch.runWave(wave.waveId, { maxTicks: 8 });
      expect(workerPrompts).toHaveLength(2);
      expect(workerPrompts[0]).toContain('MIDTURN_EV_1');
      expect(workerPrompts[1]).toContain('MIDTURN_EV_1');
      expect(workerPrompts[1]).toContain('MIDTURN_EV_2');
      expect(env.orch.store.listResumeIntents('queued').filter((r) => r.taskId === parent.taskId)).toHaveLength(0);
      expect(env.orch.store.getTask(parent.taskId)?.status).toBe('succeeded');
      expect(summary).toMatchObject({ status: 'succeeded', exitCode: 0, pendingReconciliations: [] });
    });

    it('[R1-P1-4 #2] verifies attempt.taskId ownership and legal attempt.status before any reconciliation mutation or markNeedsReconciliation', async () => {
      const env = makeSimpleEnv();
      const wave = env.orch.store.createWave({ waveId: 'wv-r8-att-guard', goal: 'attempt ownership & status guard', budget: env.orch.config.runtime.waveBudget });
      const taskA = env.orch.store.createTask({
        taskId: 't-r8-att-a', waveId: wave.waveId, projectId: 'p1', title: 'Task A', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
        targetDir: join(env.dir, 'p1'),
      });
      const taskB = env.orch.store.createTask({
        taskId: 't-r8-att-b', waveId: wave.waveId, projectId: 'p1', title: 'Task B', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'succeeded',
      });
      const attB = env.orch.store.createAttempt({ taskId: taskB.taskId, taskRevision: 1, executorAgentId: 'p1/w1', turnId: 'r8-att-b-turn' });
      env.orch.store.updateAttemptStatus(attB.attemptId, 'succeeded');

      // Put Task A into needs_reconciliation(stopped_clean) with protected lock
      const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
      env.orch.store.updateExecutionIntent = (id, patch) => {
        if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
        return origUpdateEi(id, patch);
      };
      await expect(
        env.orch.dispatchTaskAttempt(taskA.taskId, { prompt: () => { throw new Error('boom'); } }),
      ).rejects.toThrow(/SQLITE_BUSY/);
      env.orch.store.updateExecutionIntent = origUpdateEi;

      const eiA = env.orch.store.listExecutionIntents({ taskId: taskA.taskId, status: 'needs_reconciliation' })[0]!;
      const realAttAId = eiA.attemptId;

      // Corrupt eiA to point to Task B's same-revision `succeeded` attempt `attB`!
      const rawDb = (env.orch.store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
      rawDb.prepare(`UPDATE execution_intents SET attempt_id = ? WHERE intent_id = ?`).run(attB.attemptId, eiA.intentId);

      // 1. markNeedsReconciliation MUST reject mismatched attempt.taskId without touching attB!
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).toThrow(ReconcileConflictError);
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');

      // 2. ALL three terminal actions (`retry-clean`, `accept`, `abort`) MUST throw ReconcileConflictError with ZERO mutation!
      for (const action of ['retry-clean', 'accept', 'abort'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-cross-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      expect(env.orch.store.getAttempt(attB.attemptId)?.status).toBe('succeeded');
      expect(env.orch.store.getExecutionIntent(eiA.intentId)?.status).toBe('needs_reconciliation');
      expect(env.orch.store.getTask(taskA.taskId)?.status).toBe('needs_reconciliation');
      expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');

      // 3. Restore realAttAId and test illegal SAME-task attempt statuses:
      rawDb.prepare(`UPDATE execution_intents SET attempt_id = ? WHERE intent_id = ?`).run(realAttAId, eiA.intentId);
      // (a) `succeeded` attempt MUST block retry-clean, accept, AND abort!
      env.orch.store.updateAttemptStatus(realAttAId, 'succeeded');
      expect(() => env.orch.reconciliationManager.markNeedsReconciliation(eiA.intentId, 'stopped_clean')).toThrow(ReconcileConflictError);
      for (const action of ['retry-clean', 'accept', 'abort'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-succ-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      expect(env.orch.store.getAttempt(realAttAId)?.status).toBe('succeeded');
      expect(env.orch.store.getExecutionIntent(eiA.intentId)?.status).toBe('needs_reconciliation');
      // (b) `failed` attempt MUST block retry-clean & accept, while allowing `abort`!
      env.orch.store.updateAttemptStatus(realAttAId, 'failed');
      for (const action of ['retry-clean', 'accept'] as const) {
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-fail-${action}`, {
            intentId: eiA.intentId, action, expectedWriteGeneration: eiA.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
      }
      const aborted = env.orch.reconciliationManager.reconcile('user:op', 'r8-fail-abort', {
        intentId: eiA.intentId, action: 'abort', expectedWriteGeneration: eiA.writeGeneration,
      });
      expect(aborted.lockReleased).toBe(true);
      expect(aborted.resultingTaskStatus).toBe('failed');
    });

    it('[R1-P1-4 #3] never fabricates satisfied status in recoverOnStartup for collecting WaitGroups with deps=[] (originTurnEnded=false or true)', async () => {
      for (const originTurnEnded of [false, true] as const) {
        const suffix = originTurnEnded ? 'ended' : 'open';
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: `wv-r8-rec-${suffix}`, goal: 'no fake satisfied', budget: env.orch.config.runtime.waveBudget });
        const task = env.orch.store.createTask({
          taskId: `t-r8-rec-${suffix}`, waveId: wave.waveId, projectId: 'p1', title: 'Corrupt WG task', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
          targetDir: join(env.dir, 'p1'),
        });

        // Inject anomalous collecting WaitGroup (threshold=1, deps=[], originTurnEnded=false/true) + ResumeIntent!
        const wg = env.orch.store.createWaitGroup({
          taskId: task.taskId, taskRevision: 1, originTurnId: `r8-rec-orig-${suffix}`,
          originTurnEnded, quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const { intent: ri } = env.orch.store.insertUniqueResumeIntent({
          taskId: task.taskId, waitGroupId: wg.waitGroupId, taskRevision: 1,
        });
        expect(env.orch.store.getWaitGroup(wg.waitGroupId)?.status).toBe('collecting');

        // Claim ri on an undispatched reconciling ExecutionIntent (3x SQLITE_BUSY rollback)
        const origUpdateEi = env.orch.store.updateExecutionIntent.bind(env.orch.store);
        env.orch.store.updateExecutionIntent = (id, patch) => {
          if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
          return origUpdateEi(id, patch);
        };
        await expect(
          env.orch.dispatchTaskAttempt(task.taskId, {
            prompt: () => { throw new Error('boom'); },
            resumeIntentId: ri.intentId,
          }),
        ).rejects.toThrow(/SQLITE_BUSY/);
        env.orch.store.updateExecutionIntent = origUpdateEi;
        const ei = env.orch.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0]!;

        // 1. BEFORE recoverOnStartup: retry-clean MUST reject with ReconcileConflictError!
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-pre-rec-${suffix}`, {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);

        // 2. Run recoverOnStartup -> MUST NOT fabricate status='satisfied' and MUST preserve originTurnEnded!
        env.orch.waitGroupEngine.recoverOnStartup();
        const wgAfter = env.orch.store.getWaitGroup(wg.waitGroupId)!;
        expect(wgAfter.status).not.toBe('satisfied');
        expect(wgAfter.status).toBe('unreachable');
        expect(wgAfter.originTurnEnded).toBe(originTurnEnded);
        // Orphaned/claimed ri for unsatisfied WaitGroup MUST NOT be silently re-queued!
        expect(env.orch.store.getResumeIntent(ri.intentId)?.status).toBe('claimed');

        // 3. AFTER recoverOnStartup: retry-clean MUST STILL reject with ReconcileConflictError!
        expect(() =>
          env.orch.reconciliationManager.reconcile('user:op', `r8-post-rec-${suffix}`, {
            intentId: ei.intentId, action: 'retry-clean', expectedWriteGeneration: ei.writeGeneration,
          }),
        ).toThrow(ReconcileConflictError);
        expect(env.orch.store.getExecutionIntent(ei.intentId)?.status).toBe('needs_reconciliation');
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))?.status).toBe('reconciliation_protected');
      }
    });
  });
});
