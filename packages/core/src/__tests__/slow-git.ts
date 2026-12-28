// Git that takes its time over a commit, as a signing key or a filter makes it. Agora runs Git without the repository's
// hooks, so a test that needs a slow commit puts this stand-in first on PATH, for the rest of the test.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * Commits in `repo` run these shell lines in the top folder of the repository: `before` ahead of the commit, which stops
 * when the last of them fails, and `after` once it is made. `git` in the lines is the real one.
 */
export function slowGit(repo: string, { before = [], after = [] }: { readonly before?: readonly string[]; readonly after?: readonly string[] }) {
  const bin = mkdtempSync(join(tmpdir(), 'agora-slow-git-'));
  const top = JSON.stringify(realpathSync(repo));
  const script = ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'real=' + JSON.stringify(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()),
    'git() { "$real" "$@"; }',
    // Agora's commit is the one that names its files after `commit --only`.
    'case " $* " in *" commit --only "*) ;; *) exec "$real" "$@" ;; esac',
    '( cd ' + top, ...before, ') || exit $?', '"$real" "$@" || exit $?', '( cd ' + top, ...after, ')', 'exit 0', ''];
  writeFileSync(join(bin, 'git'), script.join('\n'), { mode: 0o755 });
  // macOS checks a new executable on its first run, which can take longer than the waits of a test.
  execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  onTestFinished(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });
}
