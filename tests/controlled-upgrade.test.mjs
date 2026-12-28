import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bin, lab } from './fixtures/upgrade-lab.mjs';

test('managed upgrade keeps multiple workspaces next to a damaged one, skips identical builds and rolls back a failed boot', (t) => {
  const { home, cwd, env, run, ok, stop, makeRelease } = lab(t);
  ok('status', '--workspace', 'one');
  ok('status', '--workspace', 'two');
  ok('model', 'set', 'chief', 'codex-app-server', 'custom', '--effort', 'high', '--workspace', 'two');
  const damaged = join(home, 'workspaces/damaged/state.sqlite');
  mkdirSync(dirname(damaged));
  writeFileSync(damaged, 'no database header here, only text that somebody would like to keep');
  // The engine above cannot start, so this goal is waiting for its next try when the upgrade begins and when the daemon stops.
  spawnSync(process.execPath, [bin, 'auto', 'work', '--no-repo-write', '--workspace', 'one'], { env, cwd, timeout: 2500 });
  const a = makeRelease('1.0.0');
  assert.match(ok('upgrade', '--package', a), /续跑 1 个目标/);
  assert.equal(ok('--version'), '1.0.0');
  const pointer = join(home, 'versions/current');
  const before = realpathSync(pointer);
  const pid = readFileSync(join(home, 'daemon.pid'), 'utf8');
  ok('upgrade', '--package', a);
  assert.equal(readFileSync(join(home, 'daemon.pid'), 'utf8'), pid);
  chmodSync(damaged, 0o444);
  const b = makeRelease('1.1.0', { probe: 'throw new Error("failed candidate health check")' });
  assert.equal(run('upgrade', '--package', b).status, 1);
  assert.match(ok('upgrade', 'status'), /回滚/);
  assert.equal(ok('--version'), '1.0.0');
  assert.equal(realpathSync(pointer), before);
  const list = JSON.parse(ok('workspace'));
  assert.deepEqual(list.workspaces.sort(), ['one', 'two']);
  assert.match(list.unavailable.damaged, /damaged 无法打开/);
  assert.match(readFileSync(damaged, 'utf8'), /^no database header/);
  const { members } = JSON.parse(ok('model', '--workspace', 'two'));
  assert.equal(members.find((m) => m.agentId === 'chief').model, 'custom');
  assert.equal(existsSync(join(home, 'upgrade-transaction.json')), false);
  assert.equal(existsSync(join(home, 'upgrade.lock')), false);
  stop();
  assert.doesNotMatch(readFileSync(join(home, 'daemon.log'), 'utf8'), /database is not open/);
});

test('background submission returns during the build and refuses concurrent requests', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agbg-'));
  const home = join(root, 'private');
  const lock = join(home, 'upgrade.lock');
  const gate = join(root, 'continue');
  const env = {
    ...process.env,
    AGORA_HOME: home,
    AGORA_TEST_GATE: gate,
    PATH: root + ':' + process.env.PATH,
    NODE_NO_WARNINGS: '1',
  };
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: 'utf8', timeout: 6000 });
  const wait = async () => {
    for (let step = 0; step < 100 && existsSync(lock); step++) await new Promise((ok) => setTimeout(ok, 50));
  };
  t.onTestFinished(async () => {
    writeFileSync(gate, '');
    await wait();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'packages/cli/src'), { recursive: true });
  writeFileSync(join(root, 'scripts/release.mjs'), '');
  writeFileSync(join(root, 'packages/cli/src/bin.ts'), '');
  writeFileSync(join(root, 'package.json'), '{"name":"agent-agora","version":"1.0.0"}');
  writeFileSync(
    join(root, 'pnpm'),
    [
      '#!/bin/sh',
      'n=0',
      'while [ ! -f "$AGORA_TEST_GATE" ] && [ "$n" -lt 60 ]; do',
      '  sleep .1; n=$((n+1))',
      'done',
      'exit 1',
    ].join('\n'),
    { mode: 0o700 },
  );
  execFileSync('git', ['init', '-q'], { cwd: root });
  const submitted = run('upgrade', '--background');
  assert.equal(submitted.status, 0, submitted.stderr);
  assert(existsSync(lock));
  const duplicate = run('upgrade', '--background');
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /已有升级/);
  writeFileSync(gate, '');
  await wait();
  assert.equal(JSON.parse(run('upgrade', 'status', '--json').stdout).phase, 'failed');
  assert.equal(existsSync(join(home, 'versions/current')), false);
});
