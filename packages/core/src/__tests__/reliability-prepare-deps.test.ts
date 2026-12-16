import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorktreeSimulatedCrashError } from '../index.js';
import { listDependencyLockfiles } from '../worktree/git.js';
import { makeGitWorkspace, git, expectErrorCode } from './reliability-fixtures.js';

describe('prepare deps', () => {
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
});
