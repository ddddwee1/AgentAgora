import { conflict } from '../support.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { WorktreeRecord } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'AgentAgora',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agora@local',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'AgentAgora',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agora@local',
};

export function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }).trim();
}

function probe(dir: string, args: string[]) {
  try {
    return runGit(dir, args);
  } catch {
    return null;
  }
}

export function alreadyMerged(wt: WorktreeRecord) {
  const { repoRoot, worktreePath, branchName, headCommitSha } = wt;
  const present = existsSync(worktreePath);
  const dirty = present && runGit(worktreePath, ['status', '--porcelain']);
  const head = probe(present ? worktreePath : repoRoot, ['rev-parse', present ? 'HEAD' : branchName]);
  const ahead = probe(repoRoot, ['rev-list', '--count', 'HEAD..' + branchName]);
  return !dirty && (head ?? headCommitSha) === headCommitSha && Number(ahead) === 0;
}

export function verifyRemoval(wt: WorktreeRecord, checkBranch: () => void) {
  const { worktreePath, repoRoot, branchName, worktreeId } = wt;
  const unmerged = (message: string) => new AgoraCoreError('WORKTREE_UNMERGED', 409, message);
  if (existsSync(worktreePath)) {
    checkBranch();
    if (runGit(worktreePath, ['status', '--porcelain'])) conflict('WORKTREE_DIRTY',
      `Worktree "${worktreeId}" has uncommitted or untracked changes; commit/merge them first or pass force=true to explicitly discard`);
  }
  if (wt.status === 'conflict') {
    throw unmerged(`Worktree "${worktreeId}" has unresolved merge conflicts; resolve/merge or pass force=true to explicitly discard`);
  }
  // Historical merge status is insufficient. Require live Git reachability.
  const branch = probe(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName]) !== null;
  if (!branch && !existsSync(worktreePath)) return;
  const ref = branch ? branchName : probe(worktreePath, ['rev-parse', 'HEAD']);
  const count = ref === null ? null : probe(repoRoot, ['rev-list', '--count', 'HEAD..' + ref]);
  const ahead = count === null ? -1 : Number(count);
  if (count === null || (branch && (!Number.isFinite(ahead) || ahead < 0))) {
    const subject = branch ? `branch "${branchName}" is fully merged` : 'commits are merged';
    throw unmerged(`Cannot verify whether worktree "${worktreeId}" ${subject}; preserving worktree (pass force=true to discard)`);
  }
  if (!Number.isFinite(ahead) || ahead > 0) {
    const detail = branch ? `branch "${branchName}" has ${ahead}` : `HEAD "${ref}" has`;
    throw unmerged(`Worktree "${worktreeId}" ${detail} unmerged commit(s); merge first or pass force=true to explicitly discard`);
  }
}
