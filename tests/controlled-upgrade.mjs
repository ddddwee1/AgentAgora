import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/', import.meta.url));
const bin = join(cli, 'dist/bin.js');
test('managed upgrade keeps multiple workspaces next to a damaged one, skips identical builds and rolls back a failed boot', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agup-'));
  const home = join(root, 'h');
  const cwd = join(root, 'app');
  mkdirSync(cwd);
  writeFileSync(join(root, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = { ...process.env, NODE_NO_WARNINGS: '1', AGORA_HOME: home, PATH: root + ':' + process.env.PATH };
  const run = (...args) =>
    spawnSync(process.execPath, [bin, ...args], { env, cwd, encoding: 'utf8', timeout: 12000 });
  const ok = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout.trim();
  };
  // An engine start that is just being tried refuses the stop for a moment.
  const stop = () => {
    for (let i = 0; i < 20 && run('daemon', 'stop').status; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    assert.equal(existsSync(join(home, 'daemon.pid')), false);
  };
  t.after(() => {
    // Never leave a daemon behind, whatever failed above.
    if (existsSync(join(home, 'daemon.pid'))) process.kill(Number(readFileSync(join(home, 'daemon.pid'), 'utf8')), 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  // Use the exact compiled CLI, with its test checkout dependencies, in a temporary release.
  const makeRelease = (version, broken) => {
    const dir = join(root, 'agent-agora-' + version);
    mkdirSync(dir);
    cpSync(join(cli, 'dist'), join(dir, 'dist'), { recursive: true });
    symlinkSync(join(cli, 'node_modules'), join(dir, 'node_modules'), 'dir');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@agora/cli', type: 'module', version }));
    writeFileSync(
      join(dir, 'agora-release.json'),
      JSON.stringify({
        version,
        platform: process.platform,
        arch: process.arch,
        build: (broken ? 'b' : 'a').repeat(64),
      }),
    );
    if (broken)
      writeFileSync(join(dir, 'dist/upgrade/probe.js'), 'throw new Error("failed candidate health check")');
    const archive = dir + '.tar.gz';
    execFileSync('tar', ['-czf', archive, '-C', root, basename(dir)], { env: { ...env, COPYFILE_DISABLE: '1' } });
    return archive;
  };

  ok('init', '--workspace', 'one');
  ok('init', '--workspace', 'two');
  ok('model', 'set', 'chief', 'codex-app-server', 'custom', '--effort', 'high', '--workspace', 'two');
  const damaged = join(home, 'workspaces/damaged/state.sqlite');
  mkdirSync(dirname(damaged));
  writeFileSync(damaged, 'no database header here, only text that somebody would like to keep');
  // The engine above cannot start, so this goal is waiting for its next try when the upgrade begins and when the daemon stops.
  spawnSync(process.execPath, [bin, 'auto', 'work', '--chief', '--workspace', 'one'], { env, cwd, timeout: 2500 });
  const a = makeRelease('1.0.0', false);
  assert.match(ok('upgrade', '--package', a), /续跑 1 个目标/);
  assert.equal(ok('--version'), '1.0.0');
  const pointer = join(home, 'versions/current');
  const before = realpathSync(pointer);
  const pid = readFileSync(join(home, 'daemon.pid'), 'utf8');
  ok('upgrade', '--package', a);
  assert.equal(readFileSync(join(home, 'daemon.pid'), 'utf8'), pid);
  chmodSync(damaged, 0o444);
  const b = makeRelease('1.1.0', true);
  assert.equal(run('upgrade', '--package', b).status, 1);
  assert.match(ok('upgrade', 'status'), /回滚/);
  assert.equal(ok('--version'), '1.0.0');
  assert.equal(realpathSync(pointer), before);
  const list = JSON.parse(ok('workspace', 'list'));
  assert.deepEqual(list.workspaces.sort(), ['one', 'two']);
  assert.match(list.unavailable.damaged, /damaged 无法打开/);
  assert.match(readFileSync(damaged, 'utf8'), /^no database header/);
  const models = JSON.parse(ok('model', 'list', '--workspace', 'two'));
  assert.equal(models.find((m) => m.agentId === 'chief').model, 'custom');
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
  t.after(async () => {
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
