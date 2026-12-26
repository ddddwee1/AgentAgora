// Git that takes its time, as a project's hooks often make it. Agora runs Git without the repository's hooks, so a
// test that needs a slow commit or merge puts this stand-in first on PATH, for the rest of the test.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

type Step = { readonly before?: readonly string[]; readonly after?: readonly string[] };

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/**
 * Commits and merges in `repo` run these shell lines in the top folder of their work tree: `before` ahead of the
 * command, as a pre-commit hook does, and `after` once it has succeeded, as a post-merge hook does. `git` in the lines
 * is the real one. Returns the real Git, for a test that must reach it.
 */
export function slowGit(repo: string, steps: { readonly commit?: Step; readonly merge?: Step }): string {
  const bin = mkdtempSync(join(tmpdir(), 'agora-slow-git-'));
  const common = realpathSync(join(repo, '.git'));
  // As a hook script runs: line by line, ending with the status of the last. One that runs ahead and fails stops the
  // command; the status of one that runs after it is ignored.
  const run = (lines: readonly string[] | undefined, ahead: boolean) => !lines?.length ? [':'] :
    ['( cd "$top" || exit 1', ...lines, ')' + (ahead ? '; s=$?; [ $s = 0 ] || exit $s' : ' || :')];
  const script = ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'real=' + JSON.stringify(realGit), 'git() { "$real" "$@"; }',
    // The command is the first word after Git's own options.
    'sub=; skip=', 'for a in "$@"; do', '  if [ -n "$skip" ]; then skip=; continue; fi',
    '  case "$a" in -c|-C|--git-dir|--work-tree|--namespace|--exec-path|--config-env) skip=1 ;; -*) ;; *) sub=$a; break ;; esac', 'done',
    'mine=; top=',
    // Ending a merge that stopped is no merge: no post-merge hook runs for it.
    'case " $* " in *" --abort "*|*" --quit "*|*" --continue "*) [ "$sub" = merge ] && sub= ;; esac',
    'case "$sub" in commit|merge)',
    '  here=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && here=$(cd "$here" && pwd -P)',
    '  [ "$here" = ' + JSON.stringify(common) + ' ] && mine=$sub && top=$(git rev-parse --show-toplevel) ;;', 'esac',
    'if [ "$mine" = commit ]; then', ...run(steps.commit?.before, true), 'fi',
    'if [ "$mine" = merge ]; then', ...run(steps.merge?.before, true), 'fi',
    '"$real" "$@"; status=$?', '[ $status = 0 ] || exit $status',
    'if [ "$mine" = commit ]; then', ...run(steps.commit?.after, false), 'fi',
    'if [ "$mine" = merge ]; then', ...run(steps.merge?.after, false), 'fi', ''];
  writeFileSync(join(bin, 'git'), script.join('\n'), { mode: 0o755 });
  // macOS checks a new executable on its first run, which can take longer than the waits of a test.
  execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  onTestFinished(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });
  return realGit;
}
