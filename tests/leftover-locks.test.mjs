import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cli, lab } from './fixtures/upgrade-lab.mjs';

test('leftover and damaged lock files do not keep the service or an upgrade from starting', (t) => {
  const box = lab(t), { ok, run, file } = box;
  ok('status', '--workspace', 'one');
  box.stop();
  // Left by a crash between creating and writing, or by a number that belongs to another program after a restart.
  for (const [name, content] of [['daemon.pid', ''], ['daemon.pid', String(process.pid)], ['daemon.pid', '1'], ['daemon.pid', 'x'], ['upgrade.json', '']]) {
    writeFileSync(file(name), content);
    ok('status', '--workspace', 'one');
    const pid = readFileSync(file('daemon.pid'), 'utf8');
    assert.notEqual(pid, content);
    // A second start finds the running one and leaves it alone.
    const second = spawnSync(process.execPath, [join(cli, 'dist/local-daemon.js'), box.home], { env: box.env, timeout: 6000 });
    assert.equal(second.status, 0);
    assert.equal(readFileSync(file('daemon.pid'), 'utf8'), pid);
    box.stop();
  }
  // A leftover without write permission, as a restored backup may leave it.
  writeFileSync(file('daemon.pid'), '999999');
  chmodSync(file('daemon.pid'), 0o400);
  ok('status', '--workspace', 'one');
  assert.notEqual(readFileSync(file('daemon.pid'), 'utf8'), '999999');
  box.stop();
  for (const [content, version] of [['', '1.0.0'], [String(process.pid), '1.1.0']]) {
    writeFileSync(file('upgrade.lock'), content);
    ok('upgrade', '--package', box.makeRelease(version));
    assert.equal(ok('--version'), version);
  }
  box.stop();
  assert.deepEqual(readdirSync(box.home).filter((name) => /\.\d+(\.old|\.tmp)?$/.test(name)), []);
});

test('of many starts at the same moment exactly one gets the lock, also over a leftover', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agclaim-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const claimer = join(dir, 'claimer.mjs');
  // The winner keeps its lock until every other start has decided.
  writeFileSync(claimer, `
    const { existsSync, writeFileSync } = await import('node:fs');
    const { claimLock } = await import(${JSON.stringify(pathToFileURL(join(cli, 'dist/upgrade/state.js')).href)});
    const [path, own] = process.argv.slice(2);
    if (own) writeFileSync(path, String(process.pid));
    // An older version holds the file alone, without the kernel's lock.
    if (own === 'older') {
      console.log('holding');
      for (let i = 0; i < 500 && !existsSync(path + '.done'); i++) await new Promise((r) => setTimeout(r, 20));
      process.exit(0);
    }
    const won = claimLock(path, 'claimer.mjs');
    console.log(won ? 'won' : 'lost');
    for (let i = 0; won && !own && i < 500 && !existsSync(path + '.done'); i++) await new Promise((r) => setTimeout(r, 20));
  `);
  // Every start must be over before the directory goes. One that never sees its signal waits ten seconds.
  const exits = [];
  const started = (child) => (exits.push(new Promise((resolve) => child.once('exit', resolve))), child);
  const claim = (path) => new Promise((resolve) => {
    const child = started(spawn(process.execPath, [claimer, path], { stdio: ['ignore', 'pipe', 'inherit'] }));
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('lost')) resolve('lost');
      if (out.includes('won')) resolve('won');
    });
    child.once('exit', () => resolve(out.trim() || 'failed'));
  });
  for (let round = 0; round < 12; round++) {
    const lock = join(dir, 'round' + round + '.pid');
    // Left by a process that is gone, and its number belongs to another program by now. Telling that takes a moment.
    writeFileSync(lock, round % 2 ? String(process.pid) : '999999');
    const results = await Promise.all(Array.from({ length: 8 }, () => claim(lock)));
    writeFileSync(lock + '.done', '');
    assert.deepEqual(results.filter((r) => r !== 'lost'), ['won'], 'round ' + round);
  }
  // A leftover that holds the new process's own number holds nothing either.
  const own = spawnSync(process.execPath, [claimer, join(dir, 'own.pid'), 'own'], { encoding: 'utf8' });
  assert.equal(own.stdout.trim(), 'won');
  assert.equal(existsSync(join(dir, 'own.pid.done')), false);
  // While a process of an older version runs, the lock is its own.
  const older = join(dir, 'older.pid');
  const holder = started(spawn(process.execPath, [claimer, older, 'older'], { stdio: ['ignore', 'pipe', 'inherit'] }));
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  assert.equal(await claim(older), 'lost');
  writeFileSync(older + '.done', '');
  await Promise.all(exits);
});
