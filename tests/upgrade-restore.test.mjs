import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addGoal, bin, cli, goals, lab } from './fixtures/upgrade-lab.mjs';

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Not even the owner may rename a file with Finder's lock. On Linux that takes root, but a mount point stays as well.
const linux = process.platform === 'linux';
const lock = (path, on) => linux || spawnSync('/usr/bin/chflags', [on ? 'uchg' : 'nouchg', path]);
const upgradeWith = (box, path) => !linux ? box.run('upgrade') : spawnSync('bwrap', ['--unshare-user', '--dev-bind', '/', '/',
  '--bind', path, path, process.execPath, bin, 'upgrade'], { env: box.env, cwd: box.cwd, encoding: 'utf8', timeout: 12000 });

test('a restore needs no room, goes on where it stopped, and keeps whole what it cannot restore', (t) => {
  const box = lab(t), { ok, run, file } = box;
  const names = ['moved', 'locked', 'plain', 'still', 'done', 'walfail'];
  for (const name of names) ok('status', '--workspace', name);
  ok('upgrade', '--package', box.makeRelease('1.0.0'));
  box.stop();
  const live = (name) => file('workspaces', name, 'state.sqlite'), from = realpathSync(file('versions/current'));
  const id = 'cut', saved = (name, end = '') => file('versions', '.backup-' + id, 'workspaces', name, 'state.sqlite' + end), files = {};
  for (const name of names) {
    mkdirSync(dirname(saved(name)), { recursive: true });
    cpSync(live(name), saved(name));
    files['workspaces/' + name + '/state.sqlite'] = sha256(saved(name));
    if (name !== 'still') addGoal(live(name), 'new work');
  }
  // A restore was cut off just after it had moved the present database aside, and its backup has gone since.
  renameSync(live('moved'), live('moved') + '.' + id + '.replaced');
  rmSync(saved('moved'));
  // Two folders that take no changes. In one of them nothing has to change.
  chmodSync(dirname(live('locked')), 0o500);
  chmodSync(dirname(live('still')), 0o500);
  // An earlier run restored this one already, and the old version has written to it since. Its backup has gone.
  rmSync(saved('done'));
  // The saved -wal cannot move after the database has, so the database has to go back as well.
  writeFileSync(saved('walfail', '-wal'), 'saved wal');
  files['workspaces/walfail/state.sqlite-wal'] = sha256(saved('walfail', '-wal'));
  lock(saved('walfail', '-wal'), true);
  const inode = statSync(saved('plain')).ino;
  writeFileSync(file('upgrade-transaction.json'), JSON.stringify({ id, from, to: from, workspaces: names, files, phase: 'saved', restored: ['done'] }));
  const said = upgradeWith(box, saved('walfail', '-wal'));
  for (const name of ['locked', 'still']) chmodSync(dirname(live(name)), 0o700);
  lock(saved('walfail', '-wal'), false);
  const text = said.stdout + said.stderr;
  assert.match(text, /已回滚到 1\.0\.0，已恢复 3 个工作区/);
  assert.match(text, /工作区 moved 的备份已损坏或缺失；工作区 locked 无法写入（EACCES）；工作区 walfail 无法写入（(?:EPERM|EBUSY)），保留了现有数据库/);
  // Nothing had to change in this one, so it is back. It just cannot open in its sealed folder, and waits for nobody.
  assert.match(text, /工作区 still 回滚后未能打开/);
  box.stop();
  // The saved file took the name of the present one. Nothing was copied.
  assert.equal(statSync(live('plain')).ino, inode);
  assert.deepEqual(goals(live('plain')), []);
  assert.deepEqual(goals(live('plain') + '.cut.replaced'), ['new work']);
  for (const [name, expected] of [['moved', ['new work']], ['locked', ['new work']], ['walfail', ['new work']], ['done', ['new work']], ['still', []]]) {
    ok('status', '--workspace', name);
    assert.deepEqual(goals(live(name)), expected, name);
  }
  assert.equal(existsSync(live('moved') + '.cut.replaced'), false);
  // The saved -wal is still in the backup, and not next to the present database, which SQLite may give a -wal of its own.
  const wal = live('walfail') + '-wal';
  assert.notEqual(existsSync(wal) && readFileSync(wal, 'utf8'), 'saved wal');
  assert.equal(readFileSync(saved('walfail', '-wal'), 'utf8'), 'saved wal');
  assert.deepEqual(goals(saved('walfail')), []);
  // A failed upgrade lets nothing go that an earlier rollback moved aside.
  assert.notEqual(run('upgrade', '--package', box.makeRelease('2.0.0', { probe: 'process.exit(1)' })).status, 0);
  assert.deepEqual(goals(live('plain') + '.cut.replaced'), ['new work']);
  // Where only such a database is left, no new and empty one takes its place.
  box.stop();
  renameSync(live('moved'), live('moved') + '.other.replaced');
  writeFileSync(live('moved') + '-shm.other.replaced', '');
  const refused = run('status', '--workspace', 'moved').stderr;
  // It names the database itself, not its -shm file.
  assert.match(refused, /只有升级回滚时移开的 \S+\/state\.sqlite\.[^\s/]+\.replaced。/);
  assert.equal(existsSync(live('moved')), false);
});

test('no ordinary service starts while an upgrade holds the databases, and one that runs anyway can be stopped', (t) => {
  const box = lab(t), { ok, run, file } = box;
  ok('status', '--workspace', 'one');
  box.stop();
  // A recovery that has just begun: its record is there and its process runs.
  const worker = join(box.root, 'upgrade', 'worker.js');
  mkdirSync(dirname(worker));
  writeFileSync(worker, 'setTimeout(() => {}, 30000);');
  const holder = spawn(process.execPath, [worker], { stdio: 'ignore' });
  t.onTestFinished(() => holder.kill('SIGKILL'));
  writeFileSync(file('upgrade.lock'), String(holder.pid));
  writeFileSync(file('upgrade-transaction.json'), JSON.stringify({ id: 'x', from: '/nowhere', to: '/nowhere', workspaces: [], phase: 'saved' }));
  for (let i = 0; i < 50 && !spawnSync('ps', ['-o', 'command=', '-p', String(holder.pid)], { encoding: 'utf8' }).stdout.includes('worker.js'); i++) pause(20);
  assert.match(run('status', '--workspace', 'one').stderr, /正在切换版本/);
  assert.equal(existsSync(file('daemon.pid')), false);
  // An older version started one all the same. Everything else waits for the recovery, but stopping is allowed.
  holder.kill('SIGKILL');
  const daemon = spawn(process.execPath, [join(cli, 'dist/local-daemon.js'), box.home], { env: box.env, detached: true, stdio: 'ignore' });
  daemon.unref();
  for (let i = 0; i < 100 && !existsSync(file('daemon.sock')); i++) pause(50);
  assert.match(run('status', '--workspace', 'one').stderr, /agora upgrade/);
  ok('daemon', 'stop');
  assert.equal(existsSync(file('daemon.pid')), false);
});
