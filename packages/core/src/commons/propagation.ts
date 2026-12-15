import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface TombstonePropagationStatus {
  readonly propagated: boolean;
  readonly committed: boolean;
  readonly pushed: boolean;
  readonly retryable: boolean;
  readonly remote: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly error?: string;
}

export function gitCommands(cwd: string, env = process.env) {
  const run = (args: readonly string[]) => execFileSync('git', args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
  }).trim();
  const probe = (...args: string[]) => {
    try {
      return run(args);
    } catch {
      return null;
    }
  };
  const remote = (configured: string) => configured || (probe('remote')?.split(/\s+/).includes('origin') ? 'origin' : '');
  const branch = () => probe('rev-parse', '--abbrev-ref', 'HEAD') ?? '';
  return { run, probe, remote, branch };
}

export function propagateTombstoneToGit(
  commonsDir: string, gitRemote: string,
  tombstoneAbsPath: string,
  commitMessage: string,
  options?: { readonly remote?: string; readonly branch?: string },
): TombstonePropagationStatus {
  let resolvedBranch = '';
  let resolvedRemote = '';
  let committed = false;
  let commitSha: string | null = null;
  const failure = (error: string, retryable = true): TombstonePropagationStatus => ({
    propagated: false, committed, pushed: false, retryable, remote: resolvedRemote || null,
    branch: resolvedBranch || null, commitSha, error,
  });
  if (!existsSync(join(commonsDir, '.git'))) {
    return failure('Commons directory is not a Git repository; revocation applied locally only', false);
  }

  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'AgentAgora',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agora@local',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'AgentAgora',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agora@local',
  };
  const { run: runGit, probe, remote, branch } = gitCommands(commonsDir, gitEnv);
  const relPath = relative(commonsDir, tombstoneAbsPath).replace(/\\/g, '/');
  resolvedRemote = remote(options?.remote?.trim() || gitRemote);
  const currentBranch = branch();
  let historyConfirmed = false;
  const requestedBranch = options?.branch?.trim() ?? '';
  resolvedBranch = requestedBranch || (currentBranch && currentBranch !== 'HEAD' ? currentBranch : '');

  // G1b: Refuse false-positive push when HEAD is detached or current branch != target branch!
  if (resolvedRemote) {
    if (!currentBranch || currentBranch === 'HEAD') {
      return failure(`Detached HEAD cannot propagate revocation to "${resolvedRemote}/${resolvedBranch || 'default'}"; checkout target branch and retry`);
    }
    if (requestedBranch && currentBranch !== requestedBranch) {
      return failure(`Current Git branch "${currentBranch}" does not match target revocation branch "${requestedBranch}"; local revocation active, switch to "${requestedBranch}" and retry`);
    }

    // Only push a verified fast-forward range consisting entirely of this tombstone.
    const ref = 'refs/heads/' + resolvedBranch;
    const lines = (raw: string) => raw.split('\n').map(line => line.trim()).filter(Boolean);
    const listing = probe('ls-remote', '--refs', resolvedRemote, ref);
    const base = listing && lines(listing).find(line => line.endsWith('\t' + ref))?.split('\t')[0]?.trim();
    if (base) {
      try {
        runGit(['merge-base', '--is-ancestor', base, 'HEAD']);
        for (const sha of lines(runGit(['rev-list', base + '..HEAD']))) {
          const files = lines(runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-m', sha]));
          if (!files.length || files.some(file => file !== relPath)) {
            return failure(`Local branch "${currentBranch}" has unpushed unrelated commit(s) ahead of "${resolvedRemote}/${resolvedBranch}"; refusing to push unrelated commits alongside revocation tombstone`);
          }
        }
        historyConfirmed = true;
      } catch {
        // Missing ancestry or unreadable history still permits a local commit.
      }
    }
  }

  try {
    runGit(['add', '--', relPath]);
    const stagedForTombstone = runGit(['diff', '--cached', '--name-only', '--', relPath]);
    if (stagedForTombstone.length > 0) {
      runGit(['commit', '--only', '-m', commitMessage, '--', relPath]);
    }
    committed = true;
    commitSha = probe('rev-parse', 'HEAD');
  } catch (err) {
    return failure(`Failed to commit revocation tombstone: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!resolvedRemote) {
    return failure('No Git remote configured; tombstone committed locally only', false);
  }

  if (!historyConfirmed) {
    return failure(`Cannot verify target remote branch "${resolvedRemote}/${resolvedBranch || '(unknown)'}" and outgoing commit range; local revocation is active without pushing`);
  }

  try {
    const pushRefspec = resolvedBranch ? `HEAD:refs/heads/${resolvedBranch}` : 'HEAD';
    runGit(['push', resolvedRemote, pushRefspec]);
    // Verify the pushed commit tree actually contains this tombstone file before reporting `propagated: true`!
    const verifiedInTree = runGit(['ls-tree', '-r', '--name-only', 'HEAD', '--', relPath]);
    if (verifiedInTree !== relPath) {
      return failure(`Pushed commit does not contain tombstone "${relPath}"`);
    }
    return {
      propagated: true,
      committed,
      pushed: true,
      retryable: false,
      remote: resolvedRemote,
      branch: resolvedBranch || null,
      commitSha,
    };
  } catch (err) {
    return failure(`Local revocation active, but failed to push tombstone to "${resolvedRemote}": ${err instanceof Error ? err.message : String(err)}`);
  }
}
