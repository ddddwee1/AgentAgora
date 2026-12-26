// A Git that cannot start, for example because no file descriptor is left, fails the call and leaves the Daemon running.
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitAsync, readGitLimited } from '../worktree/git.js';

const state = vi.hoisted(() => ({ fail: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      if (!state.fail) return real.spawn(...args);
      // As Node answers when no file descriptor is left: no pipes and no process, and the error on the next tick.
      const child = Object.assign(new EventEmitter(), {
        stdin: null, stdout: null, stderr: null, pid: undefined, exitCode: null, signalCode: null, kill: () => false,
      });
      process.nextTick(() => child.emit('error', Object.assign(new Error('spawn git EMFILE'), { code: 'EMFILE', syscall: 'spawn git' })));
      return child;
    },
  };
});

describe('a Git that cannot start', () => {
  afterEach(() => { state.fail = false; });

  it('fails a call of the Git runner with the reason, and throws nothing past it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-fd-'));
    state.fail = true;
    await expect(gitAsync(dir, ['status'])).rejects.toMatchObject({ code: 'EMFILE' });
    await expect(readGitLimited(dir, ['diff'], 1024)).rejects.toMatchObject({ code: 'EMFILE' });
    state.fail = false;
    // Git starts again once descriptors are free.
    await expect(gitAsync(dir, ['--version'])).resolves.toMatch(/^git version/);
  });
});
