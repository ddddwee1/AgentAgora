// Review probe: a commit that times out after HEAD moved, though not by the commit itself.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

describe('zz-review: commit timeout', () => {
  it('does not count a commit as made when only the hook moved HEAD before Git was stopped', () => {
    const env = makeGitWorkspace();
    // A pre-commit hook that records something in a commit of its own, then runs too long.
    writeFileSync(join(env.root, '.git/hooks/pre-commit'), ['#!/bin/sh',
      'git -c core.hooksPath=/dev/null commit -q --allow-empty -m "hook: bump build number" >/dev/null 2>&1',
      'sleep 25', ''].join('\n'));
    chmodSync(join(env.root, '.git/hooks/pre-commit'), 0o755);
    writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
    const before = git(env.root, 'rev-parse', 'HEAD');
    let result: unknown, error: unknown;
    const started = Date.now();
    try { result = env.org.worktreeManager.commit('core', ['new.txt'], 'add new file', 'user:cli'); } catch (e) { error = e; }
    console.log('[after', Date.now() - started, 'ms] result=', JSON.stringify(result ?? null), 'error=', error instanceof Error ? error.message.slice(0, 120) : null);
    console.log('[HEAD]', before.slice(0, 8), '->', git(env.root, 'rev-parse', 'HEAD').slice(0, 8), 'subject=', git(env.root, 'log', '-1', '--format=%s'),
      'new.txt in HEAD?', git(env.root, 'ls-tree', '--name-only', 'HEAD', 'new.txt') || 'no', '| status=', JSON.stringify(git(env.root, 'status', '--porcelain', 'new.txt')));
    expect(error).toBeDefined();
  }, 60_000);
});
