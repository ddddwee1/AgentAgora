import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemoteSession } from '../packages/cli/dist/tui/remote.js';
import { deployment, preferences, setAutomatic } from '../packages/cli/dist/upgrade/targets.js';
import { baseline, publish } from '../packages/cli/dist/upgrade/publish.js';
import { bundleRemote, verifyRelay } from '../packages/cli/dist/upgrade/relay.js';
import { snapshot } from '../packages/cli/dist/upgrade/prepare.js';

const bin = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agora-delivery-')));
  const home = join(tmp, 'home'), source = join(tmp, 'source'), repository = join(tmp, 'upstream');
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = home;
  t.after(() => {
    if (previous) process.env.AGORA_HOME = previous;
    else delete process.env.AGORA_HOME;
    rmSync(tmp, { recursive: true, force: true });
  });
  mkdirSync(home);
  mkdirSync(join(source, 'packages/cli/src'), { recursive: true });
  mkdirSync(join(source, 'scripts'));
  const write = (name, contents) => writeFileSync(join(source, name), contents);
  write('package.json', '{"name":"agent-agora","version":"1.0.0"}');
  write('packages/cli/src/bin.ts', '');
  write('scripts/release.mjs', '');
  write('README.md', 'one');
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'unit@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'initial');
  git('init', '--bare', '-q', repository);
  git('remote', 'add', 'origin', repository);
  git('push', '-q', 'origin', 'HEAD:main');
  const target = { source, repository, branch: 'main', ssh: 'demo', site: 'https://demo.invalid' };
  writeFileSync(join(home, 'deploy.json'), JSON.stringify({ ...target, repository: 'https://github.com/example/test.git' }), { mode: 0o600 });
  return { home, tmp, target, source, git, write };
}

test('a verified delivery is published once, preserving the index and rejecting unrelated history', t => {
  const { git, target, source, write } = fixture(t);
  const start = baseline(source, true);
  write('README.md', 'two');
  write('scripts/new.mjs', 'export {};');
  const hash = snapshot(source);
  const check = () => assert.equal(snapshot(source), hash);
  const next = publish(target, start, check, '1.0.1', start);
  assert.notEqual(next, start.head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'origin/main'), next);
  assert.equal(publish(target, baseline(source), check, '1.0.1'), next);
  assert.throws(() => publish(target, baseline(source), check, '1.0.1', start), /未发布/);
  write('scripts/private.key', 'fixture');
  assert.throws(() => publish(target, baseline(source), () => {}, '1.0.2'), /私密/);
  git('add', '.');
  assert.throws(() => baseline(source), /本机改动/);
  assert.equal(git('diff', '--cached', '--name-only'), 'scripts/private.key');
  git('commit', '-qm', 'private');
  git('rm', '-q', 'scripts/private.key');
  git('commit', '-qm', 'revert');
  assert.throws(() => publish(target, baseline(source), () => {}, '1.0.2'), /私密/);
  assert.equal(git('rev-parse', 'origin/main'), next);
});

test('automatic release follows the bound workspace and only a successful new write delivery', async t => {
  const { source, write, git } = fixture(t);
  const notices = [], calls = [];
  assert.equal(preferences(source, 'demo').automatic, false);
  assert.equal(deployment(join(source, 'packages')), undefined);
  const chief = { agentId: 'chief', running: false };
  const store = { getViewState: () => ({ workspaceId: 'demo', orgNodes: [chief] }), note: (_, value) => notices.push(value) };
  const host = new RemoteSession(store, {}, async args => {
    if (args[1] === 'edit') {
      chief.running = true;
      await host.perform(['auto', 'clarification'], 'chief');
      chief.running = false;
      write('README.md', 'two');
    }
    if (args[1] === 'clarification') return {ok:true,message:'已送达'};
    return { ok: args[1] !== 'fail', delivered: !['chat', 'pause'].includes(args[1]) };
  }, undefined, source);
  host.upgrade = async (...args) => calls.push(args);
  const run = (...args) => host.perform(args, 'chief');
  await run('upgrade', 'auto', 'on');
  assert.equal(preferences(source, 'demo').automatic, true);
  assert.equal(preferences(source, 'other').automatic, false);
  assert.doesNotMatch(JSON.stringify(host.settings()), /"ssh"|"path"|"key"/);
  await run('auto', 'chat');
  await run('auto', 'fail');
  await run('auto', 'pause');
  await run('auto', 'no-change');
  await run('auto', '--read-only', 'inspect');
  await run('auto', '--read-only=true', 'inspect');
  await run('auto', '--wave', 'old');
  await run('auto', '--wave=old');
  assert.equal(calls.length, 0);
  await run('auto', 'edit');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'full');
  assert.equal(calls[0][1].baseline.head, git('rev-parse', 'HEAD'));
  assert.equal(calls[0][1].expected, snapshot(source));
  await run('auto', 'edit');
  assert.match(notices.at(-1), /本机改动/);
  assert.equal(calls.length, 1);
  setAutomatic(source, 'demo', false);
  assert.equal(host.automatic(), false);
  await assert.rejects(run('upgrade', 'other'), /升级范围/);
});

test('remote-only upgrade restores the relay if cutover fails and never alters Git or the local install', t => {
  const { home, tmp, source, git } = fixture(t);
  for (const file of ['public', 'server.mjs', 'auth.mjs', '.dockerignore', 'Dockerfile', 'package.json', 'package-lock.json', 'compose.yaml'])
    cpSync(join(root, 'remote', file), join(source, 'remote', file), { recursive: true });
  const before = git('rev-parse', 'HEAD');
  writeFileSync(join(tmp, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(tmp, 'npm'), '#!/bin/sh\nmkdir -p "$2/node_modules" && touch "$2/node_modules/marked.js"\n', { mode: 0o700 });
  writeFileSync(join(tmp, 'ssh'), `#!/bin/sh
case "$*" in
  *tar*) cat >/dev/null; exit 0;;
esac
script=$(cat)
case "$script" in
  *'compose build'*) echo stage ;;
  *'exit 43'*) echo switch; exit 1 ;;
  *'exit 45'*) echo rollback ;;
  *) exit 99 ;;
esac >>"$AGORA_HOME/events"
`, { mode: 0o700 });
  const cli = (...args) => spawnSync(process.execPath, [bin, 'upgrade', ...args], {
    encoding: 'utf8', cwd: source, env: { ...process.env, PATH: tmp + ':' + process.env.PATH },
  });
  assert.equal(cli('--full', '--remote').status, 1);
  assert.equal(cli('--package', 'x', '--full').status, 1);
  assert.equal(cli('--remote').status, 1);
  assert.match(cli('status').stdout, /已恢复原 Remote/);
  assert.equal(readFileSync(join(home, 'events'), 'utf8'), 'stage\nswitch\nrollback\n');
  assert.equal(existsSync(join(home, 'relay-transaction.json')), false);
  assert.equal(existsSync(join(home, 'versions/current')), false);
  assert.equal(git('rev-parse', 'HEAD'), before);
});

test('the public deployment check compares the build identifier and the bytes of every page asset', async t => {
  const target = { site: 'https://demo.invalid', ssh: 'demo' };
  const bundle = bundleRemote(root, target);
  const web = 'a'.repeat(64);
  const files = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    if (path === '/api/version') return Response.json({ version: bundle.version, build: bundle.build, web });
    const name = path === '/' ? 'index.html' : path.slice(1);
    files.push(name);
    const data = readFileSync(join(root, 'remote/public', name));
    return new Response(name === 'index.html' ? data.toString().replace('__AGORA_WEB__', web) : data);
  });
  assert.equal(await verifyRelay(target, bundle), web);
  assert.deepEqual(files.sort(), Object.keys(bundle.assets).sort());
});
