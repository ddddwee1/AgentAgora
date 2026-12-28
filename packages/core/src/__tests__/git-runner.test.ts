// How Agora runs Git: whatever Git does or fails to do, the Daemon gets an answer in time and goes on.
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { gitAsync, readGitLimited, runGit } from '../git/git.js';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const failing = (work: Promise<unknown>) => work.then(() => { throw new Error('expected a failure'); }, (error: Error & { code?: string }) => error);
const path = process.env.PATH;
let bin: string;

// A stand-in for Git that does what its first argument says.
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'agora-fake-git-'));
  writeFileSync(join(bin, 'git'), `#!/bin/sh
d=$(dirname "$0")
case "$1" in
  locks) echo "locks=$GIT_OPTIONAL_LOCKS" ;;
  quick) echo answered ;;
  leaves-a-child) sleep 6 & echo answered ;;
  loud) yes x | head -c 200000 ;;
  loud-and-deaf) trap '' TERM; head -c 3000000 /dev/zero; sleep 5 ;;
  slow) (sleep 2; touch "$d/finished") & trap 'echo asked > "$d/slow"; exit 0' TERM; wait ;;
  slow-read) sleep 6 & trap 'echo asked > "$d/slow-read"; exit 0' TERM; wait ;;
esac
`, { mode: 0o755 });
  // macOS checks a new executable on its first run, which can take longer than the limits below.
  execFileSync(join(bin, 'git'));
  process.env.PATH = bin + ':' + path;
});
afterAll(() => { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); });

describe.concurrent('Git at its limits', () => {
  it('is stopped at the time limit with what it started, and asked first, so that it can remove its lock files', async () => {
    expect(await failing(gitAsync(bin, ['slow'], 500))).toMatchObject({ code: 'ETIMEDOUT' });
    expect(readFileSync(join(bin, 'slow'), 'utf8').trim()).toBe('asked');
    // What Git started would have finished by now.
    await sleep(2200);
    expect(existsSync(join(bin, 'finished'))).toBe(false);
  });

  it('is stopped while it reads as well, although something it started keeps the output open', async () => {
    const started = performance.now();
    expect((await failing(readGitLimited(bin, ['slow-read'], 1024, 1024 * 1024, 1000))).message).toBe('git slow-read 超过 1 秒没有完成，已停止');
    expect(performance.now() - started).toBeLessThan(5000);
    expect(readFileSync(join(bin, 'slow-read'), 'utf8').trim()).toBe('asked');
  });

  it('has answered once it exits, although something it started keeps the output open', async () => {
    const started = performance.now();
    expect(await gitAsync(bin, ['leaves-a-child'])).toBe('answered');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('gives a reader the answer then too', async () => {
    expect(await readGitLimited(bin, ['leaves-a-child'], 1024, 1024 * 1024, 1000)).toMatchObject({ text: 'answered', truncated: false });
  });

  it('is stopped when it writes too much. A reader keeps the start, even of a Git that ignores the polite stop', async () => {
    expect(await failing(gitAsync(bin, ['loud'], 20_000, 1000))).toMatchObject({ code: 'ENOBUFS' });
    expect(await readGitLimited(bin, ['loud-and-deaf'], 1024, 1024 * 1024, 1000)).toMatchObject({ truncated: true, more: true });
  });
});

it('counts a Git that exited while the event loop was busy as finished, not as late', async () => {
  const reading = Promise.all([gitAsync(bin, ['quick'], 300), readGitLimited(bin, ['quick'], 1024, 1024 * 1024, 300)]);
  // The Daemon is busy past the time limit; Git has long finished.
  const until = performance.now() + 700;
  while (performance.now() < until) { /* busy */ }
  expect(await reading).toMatchObject(['answered', { text: 'answered', truncated: false }]);
});

it('lets Git only look, without taking the index for a moment, so that a commit beside it finds the index free', async () => {
  expect([runGit(bin, ['locks']), await gitAsync(bin, ['locks']), (await readGitLimited(bin, ['locks'], 1024)).text])
    .toEqual(['locks=0', 'locks=0', 'locks=0']);
});

it('reports a Git that is missing or cannot start, throws nothing past the call, and works again after', async () => {
  process.env.PATH = join(bin, 'empty');
  try { expect(await failing(gitAsync(bin, ['quick']))).toMatchObject({ code: 'ENOENT' }); } finally { process.env.PATH = bin + ':' + path; }
  state.fail = true;
  try {
    expect(await failing(gitAsync(bin, ['quick']))).toMatchObject({ code: 'EMFILE' });
    expect(await failing(readGitLimited(bin, ['quick'], 1024))).toMatchObject({ code: 'EMFILE' });
  } finally { state.fail = false; }
  expect(await gitAsync(bin, ['quick'])).toBe('answered');
});
