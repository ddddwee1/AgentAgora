import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const cli = fileURLToPath(new URL('../../packages/cli/', import.meta.url));
export const bin = join(cli, 'dist/bin.js');

// The compiled CLI with a home of its own. `probe` replaces the check that a new version has to pass, `after` runs once it has passed.
export function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'agup-'));
  const home = join(root, 'h');
  const cwd = join(root, 'app');
  mkdirSync(cwd);
  // Stand-ins for every engine, and a home of its own: no real engine starts, and none sees the user's accounts.
  for (const engine of ['codex', 'agy', 'claude']) writeFileSync(join(root, engine), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  mkdirSync(join(root, 'home'));
  const env = { ...process.env, NODE_NO_WARNINGS: '1', AGORA_HOME: home, HOME: join(root, 'home'), PATH: root + ':' + process.env.PATH };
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
  t.onTestFinished(() => {
    // Never leave a daemon behind, whatever failed above.
    if (existsSync(home)) chmodSync(home, 0o700);
    // Whatever a test locked or sealed, nothing may stay behind.
    spawnSync('/usr/bin/chflags', ['-R', 'nouchg', root]);
    spawnSync('/bin/chmod', ['-R', 'u+rwX', root]);
    const pid = existsSync(join(home, 'daemon.pid')) && Number(readFileSync(join(home, 'daemon.pid'), 'utf8'));
    if (pid > 1 && pid !== process.pid) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  // Use the exact compiled CLI, with its test checkout dependencies, in a temporary release.
  const makeRelease = (version, { probe, after = '' } = {}) => {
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
        build: createHash('sha256').update(version).digest('hex'),
      }),
    );
    const check = join(dir, 'dist/upgrade/probe.js');
    writeFileSync(check, (probe ?? readFileSync(check, 'utf8')) + '\n' + after);
    const archive = dir + '.tar.gz';
    execFileSync('tar', ['-czf', archive, '-C', root, basename(dir)], { env: { ...env, COPYFILE_DISABLE: '1' } });
    return archive;
  };
  return { root, home, cwd, env, run, ok, stop, makeRelease, file: (...names) => join(home, ...names) };
}

// Goals of a workspace, read without the daemon.
export const goals = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT goal FROM waves ORDER BY created_at').all().map((row) => row.goal); } finally { db.close(); }
};
export const addGoal = (path, goal) => {
  const db = new DatabaseSync(path);
  try {
    const { workspace_id: workspace } = db.prepare('SELECT workspace_id FROM projects LIMIT 1').get();
    const columns = db.prepare('PRAGMA table_info(waves)').all().filter((column) => column.notnull && column.dflt_value === null);
    const given = { workspace_id: workspace, wave_id: 'wave-' + goal, goal, status: 'succeeded' };
    db.prepare(`INSERT INTO waves (${columns.map((column) => column.name)}) VALUES (${columns.map(() => '?')})`)
      .run(...columns.map(({ name, type }) => given[name] ?? (type === 'INTEGER' ? 1 : '')));
  } finally { db.close(); }
};
