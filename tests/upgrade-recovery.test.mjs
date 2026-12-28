import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bin, goals, addGoal, lab } from './fixtures/upgrade-lab.mjs';

const work = (box, text) => spawnSync(process.execPath, [bin, 'auto', text, '--no-repo-write', '--workspace', 'one'], { env: box.env, cwd: box.cwd, timeout: 1500 });

test('an upgrade that cannot record its last step goes back, and no later recovery replaces new work', (t) => {
  const box = lab(t), { ok, run, file } = box;
  ok('status', '--workspace', 'one');
  work(box, 'old work');
  ok('upgrade', '--package', box.makeRelease('1.0.0'));
  // The disk is full from the moment the new version has passed its checks.
  const full = `(await import('node:fs')).chmodSync(${JSON.stringify(box.home)}, 0o500);`;
  const failed = run('upgrade', '--package', box.makeRelease('2.0.0', { after: full }));
  assert.notEqual(failed.status, 0);
  chmodSync(box.home, 0o700);
  // Nobody gets work into a version whose use is not on record.
  assert.match(run('auto', 'new work', '--no-repo-write', '--workspace', 'one', '--socket', file('daemon.sock')).stderr, /自检/);
  assert.match(run('status', '--workspace', 'one').stderr, /agora upgrade/);
  assert.match(run('upgrade').stdout + run('upgrade', 'status').stdout, /回滚到 1\.0\.0/);
  assert.equal(ok('--version'), '1.0.0');
  ok('status', '--workspace', 'one');
  work(box, 'new work');
  box.stop();
  assert.deepEqual(goals(file('workspaces/one/state.sqlite')), ['old work', 'new work']);
  assert.equal(existsSync(file('upgrade-transaction.json')), false);
});

test('a recovery checks each backup before it touches the database, and keeps what it replaces', (t) => {
  const box = lab(t), { ok, run, file } = box;
  const names = ['emptied', 'shortened', 'missing', 'intact'];
  for (const name of names) ok('status', '--workspace', name);
  ok('upgrade', '--package', box.makeRelease('1.0.0'));
  box.stop();
  const live = (name) => file('workspaces', name, 'state.sqlite'), from = realpathSync(file('versions/current'));
  // The state after a power cut during the check of a new version, which has already changed every database.
  const interrupted = (id, damage, extra = {}) => {
    const files = {}, saved = (name) => file('versions', '.backup-' + id, 'workspaces', name, 'state.sqlite');
    for (const name of names) {
      mkdirSync(dirname(saved(name)), { recursive: true });
      cpSync(live(name), saved(name));
      files['workspaces/' + name + '/state.sqlite'] = createHash('sha256').update(readFileSync(saved(name))).digest('hex');
      addGoal(live(name), id);
    }
    damage(saved);
    writeFileSync(file('upgrade-transaction.json'), JSON.stringify({ id, from, to: from, workspaces: names, files, phase: 'saved', ...extra }));
    const { stdout, stderr } = run('upgrade');
    for (const name of names) ok('status', '--workspace', name);
    box.stop();
    return stdout + stderr;
  };
  const said = interrupted('first', (saved) => {
    writeFileSync(saved('emptied'), ''); // For SQLite this is a valid, empty database.
    truncateSync(saved('shortened'), 8192);
    rmSync(saved('missing'));
  });
  assert.match(said, /已回滚.*emptied、shortened、missing 的备份已损坏/);
  for (const name of names.slice(0, 3)) assert.deepEqual(goals(live(name)), ['first'], name);
  assert.deepEqual(goals(live('intact')), []);
  assert.deepEqual(goals(live('intact') + '.first.replaced'), ['first']);
  assert(existsSync(file('versions/.backup-first')), 'kept, because it was not used');

  // Up to 0.22.5 a new version could be in use while the record still said that it was being checked.
  const older = file('older');
  cpSync(from, older, { recursive: true, verbatimSymlinks: true });
  assert.match(interrupted('second', () => {}, { from: older }), /已升级到/);
  assert.deepEqual(goals(live('intact')), ['second']);
  assert.equal(existsSync(live('intact') + '.first.replaced'), false, 'only the latest one is kept');
  assert.equal(existsSync(file('versions/.backup-second')), false);

  writeFileSync(file('upgrade-transaction.json'), '');
  assert.match(run('upgrade').stdout, /升级记录已损坏/);
  ok('status', '--workspace', 'intact');
  assert.deepEqual(goals(live('intact')), ['second']);
});

