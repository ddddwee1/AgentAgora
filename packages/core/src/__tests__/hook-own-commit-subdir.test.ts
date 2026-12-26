// The index after a hook commit, in a project that is a directory of a larger repository (a monorepo package).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '../index.js';
import { gitLimits } from '../worktree/git.js';
import { git } from './reliability-fixtures.js';

describe('follow() when the project is a directory of the repository', () => {
  const limit = gitLimits.hooks;
  beforeEach(() => { gitLimits.hooks = 1500; });
  afterEach(() => { gitLimits.hooks = limit; });

  it('leaves no staged change behind for a file that the hook commit took', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-subdir-')));
    const repo = join(dir, 'mono'), app = join(repo, 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'agora.config.yaml'), ['projects:', '  app:', '    rootDir: .',
      '    pm: { adapter: codex-app-server, model: lead, effort: high }'].join('\n') + '\n');
    writeFileSync(join(app, 'README.md'), 'init\n');
    writeFileSync(join(app, 'BUILD'), '1\n');
    git(repo, 'init', '-b', 'dev');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'initial');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-sub', rootDir: app, dbPath: join(dir, 'state.sqlite'),
      configFile: join(app, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
    // The hook bumps a build number in a commit of its own, through the index Git gave it, and runs past the limit.
    const hook = join(repo, '.git/hooks/pre-commit');
    writeFileSync(hook, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'echo 2 > app/BUILD', 'git add app/BUILD',
      'git -c core.hooksPath=/dev/null commit -q -m "hook: bump build number"', 'sleep 4', ''].join('\n'), { mode: 0o755 });
    execFileSync(hook, { env: { ...process.env, WARM: '1' } });
    writeFileSync(join(app, 'README.md'), 'changed by the member\n');
    const error = await org.worktreeManager.commit('app', ['README.md'], 'update readme', 'user:cli').then(() => null, (e) => e);
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    // Nothing should be left staged that would undo the hook's commit in the user's next commit.
    expect(git(repo, 'diff', '--cached', '--name-status')).toBe('');
  }, 20_000);
});
