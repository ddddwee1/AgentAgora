// How the Git runner answers a missing Git, too much output, pipes held open, the time limit and a detached HEAD.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitAsync, gitReason, readGitBranchStateAsync } from '../worktree/git.js';

const fakeGit = (body: string[]) => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-git-'));
  writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', ...body, ''].join('\n'), { mode: 0o755 });
  execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
  return bin;
};
const withPath = async <T>(bin: string, work: () => Promise<T>) => {
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  try { return await work(); } finally { process.env.PATH = path; }
};

it('reports a missing git as a refusal, not a crash', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'no-git-'));
  const path = process.env.PATH;
  process.env.PATH = empty;
  try {
    const error = await gitAsync(empty, ['status']).then(() => null, (e) => e);
    expect(error.code).toBe('ENOENT');
    const state = await readGitBranchStateAsync(empty);
    expect(state.ok).toBe(false);
  } finally { process.env.PATH = path; }
});

it('stops Git whose output passes the limit', async () => {
  const bin = fakeGit(['yes x | head -c 200000']);
  const error = await withPath(bin, () => gitAsync(bin, ['log'], 20_000, 1000).then(() => null, (e) => e));
  expect(error.code).toBe('ENOBUFS');
});

it('answers when Git exits although a process it started keeps the output open', async () => {
  const bin = fakeGit(['(sleep 6) &', 'echo answered']);
  const started = Date.now();
  const text = await withPath(bin, () => gitAsync(bin, ['status']));
  expect(text).toBe('answered');
  expect(Date.now() - started).toBeLessThan(4000);
});

it('stops Git and what it started at the time limit', async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'late-')), 'late');
  const bin = fakeGit(['sh -c "sleep 3; touch ' + marker + '" &', 'wait']);
  const error = await withPath(bin, () => gitAsync(bin, ['commit'], 500).then(() => null, (e) => e));
  expect(error.code).toBe('ETIMEDOUT');
  await new Promise((r) => setTimeout(r, 3500));
  expect(execFileSync('sh', ['-c', 'test -e ' + marker + ' && echo exists || echo absent'], { encoding: 'utf8' }).trim()).toBe('absent');
}, 15_000);

it('tells a detached HEAD apart from a failure', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'detached-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
  execFileSync('git', ['checkout', '-q', '--detach'], { cwd: repo });
  const state = await readGitBranchStateAsync(repo);
  expect(state).toEqual({ ok: true, detached: true, branch: null });
});
