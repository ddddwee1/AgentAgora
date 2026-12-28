import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { lab } from './fixtures/upgrade-lab.mjs';

const lock = (path, on) => spawnSync('/usr/bin/chflags', [on ? 'uchg' : 'nouchg', path]);

test('tidying up after an upgrade never keeps the workspaces waiting', (t) => {
  const box = lab(t), { ok, file } = box;
  for (const name of ['one', 'locked', 'sealed', 'gone']) ok('status', '--workspace', name);
  ok('upgrade', '--package', box.makeRelease('1.0.0'));
  box.stop();
  const live = (name) => file('workspaces', name, 'state.sqlite');
  // Locked in Finder: its backup is a clone and would carry the lock.
  lock(live('locked'), true);
  // A database that an earlier rollback moved aside, in a folder that takes no changes now.
  writeFileSync(live('sealed') + '.old.replaced', '');
  chmodSync(dirname(live('sealed')), 0o500);
  // A workspace that has only such a database left keeps it.
  renameSync(live('gone'), live('gone') + '.old.replaced');
  const said = ok('upgrade', '--package', box.makeRelease('2.0.0'));
  assert.match(said, /已升级到 2\.0\.0/);
  assert.match(said, /未能删除 \S+sealed\/state\.sqlite\.old\.replaced，可以手动删除/);
  assert.doesNotMatch(said, /未能删除备份/);
  assert.equal(ok('--version'), '2.0.0');
  assert.equal(existsSync(file('upgrade-transaction.json')), false);
  assert.deepEqual(readdirSync(file('versions')).filter((name) => name.startsWith('.backup-')), []);
  assert(existsSync(live('gone') + '.old.replaced'));
  ok('status', '--workspace', 'one');
});

test('a damaged record of a Remote deployment stops nothing', (t) => {
  const box = lab(t), { ok, run, file } = box;
  ok('status', '--workspace', 'one');
  box.stop();
  writeFileSync(file('relay-transaction.json'), '');
  const said = run('upgrade');
  assert.match(said.stdout + said.stderr, /Remote 的部署记录已损坏，另存为 \S+relay-transaction\.json\.damaged。Remote 未做改动/);
  assert.equal(existsSync(file('relay-transaction.json')), false);
  assert(existsSync(file('relay-transaction.json.damaged')));
  ok('status', '--workspace', 'one');
  ok('upgrade', '--package', box.makeRelease('1.0.0'));
  assert.equal(ok('--version'), '1.0.0');
});
