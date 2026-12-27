import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemoteSession } from '../packages/cli/dist/tui/remote.js';
import { deployment, preferences, setAutomatic } from '../packages/cli/dist/upgrade/targets.js';
import { baseline, checkPublicFile, publish, reviewPublication } from '../packages/cli/dist/upgrade/publish.js';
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

test('refuses private content in common forms before anything is built, and names the line but not the value', t => {
  const { home, git, target, source, write } = fixture(t);
  // Joined here, so that the check also accepts this file.
  const r = (n, set = 'aB3dE6gH9jK2mN5pQ8') => Array.from({ length: n }, (_, i) => set[(i * 7 + 3) % set.length]).join('');
  const hex = n => r(n, '0123456789abcdef'), pass = 'pass' + 'word', tok = 'to' + 'ken', key = 'ke' + 'y';
  const samples = [
    ['scripts/a.mjs', `const ${pass} = "${r(16)}";`], ['scripts/a.json', `{"${pass}": "${r(16)}"}`], ['scripts/a.json', `{ "bot_${tok}": "${r(20)}" }`],
    ['scripts/a.yaml', `  db_${pass}: ${r(16)}`], ['scripts/run.sh', `export API_${tok.toUpperCase()}=${r(32)}`], ['remote/Dockerfile', `ENV SERVICE_API_${key.toUpperCase()}=${r(24)}`],
    ['scripts/a.mjs', `const api${key[0].toUpperCase() + key.slice(1)} = \`${r(32)}\`;`], ['scripts/a.sh', 'AK' + 'IA' + r(16, 'ABCDEFG234567')], ['scripts/a.mjs', 'AI' + 'za' + r(35)],
    ['scripts/a.mjs', 'xo' + 'xb-' + r(12, '0123456789') + '-' + r(24)], ['scripts/a.sh', 'np' + 'm_' + r(36)], ['scripts/a.sh', 'gl' + 'pat-' + r(20)], ['scripts/a.sh', 'gh' + 'p_' + r(36)],
    ['scripts/a.sh', 'ey' + 'J' + r(20) + '.ey' + 'J' + r(30) + '.' + r(43)], ['scripts/a.sh', `curl -H "Authorization: Bea` + `rer ${r(40)}"`],
    ['scripts/a.sh', 'postgres:' + '//app:' + r(12) + '@db.example/x'], ['docs/a.md', 'pairing ' + r(43)], ['remote/other.json', `{"verifier":` + `"${hex(128)}"}`],
    ['docs/a.md', '/Us' + 'ers/alice/x'], ['docs/a.md', '/ho' + 'me/alice/x'], ['docs/a.md', '-----BEGIN ' + 'PRIVATE KEY-----'],
    ['scripts/a.yaml', `${pass}: Tr0ub4dor` + '&3horse'], ['scripts/a.yaml', `${pass}: P@ss` + 'w0rd!2024'], ['scripts/a.sh', `API_${tok.toUpperCase()}=${r(32)} node x.js`],
    ['scripts/a.sh', `mysql --${pass}=${r(16)} -e 1`], ['scripts/a.mjs', `{ pass: 'P@ss` + `w0rd!2024' }`], ['scripts/a.sh', `curl -u admin:${r(16)} https://db.example`], ['remote/compose.yaml', `      - DB_${pass.toUpperCase()}=${r(16)}`],
    ['docs/a.md', '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----'], ['scripts/a.mjs', `const pwd = '${r(16)}';`], ['scripts/a.mjs', `auth: { pass: '${r(16)}' }`],
    ['docs/a.md', r(43, 'aB3+E6gH9jK2/N5pQ8') + '='], ['scripts/a.yaml', 'client-ke' + 'y-data: LS0t' + r(60)],
    ['scripts/a.sh', 'pairing=' + r(43)], ['docs/a.md', 'wss://relay.example/agent?ke' + 'y=' + r(43)],
  ];
  for (const [path, line] of samples) {
    const text = 'first line\n\n' + line + '\n';
    assert.throws(() => checkPublicFile(path, text, 'demo'), error => {
      assert.match(error.message, new RegExp('私密.*' + path.replace(/[.]/g, '\\.') + ' 第 3 行（'), line);
      assert.ok(!error.message.includes(r(12)), 'shows no value');
      return true;
    });
  }
  for (const text of [`fetch(url, { credentials: 'same-origin' });`, `${tok}_endpoint: 'https://login.example/oauth2/${tok}',`, `const ${tok} = \`user:\${id}:\${session}\`;`,
    '<Link to="/ho' + 'me/dashboard/">', 'WORKDIR /ho' + 'me/app/', 'convertISO8601DateStringToLocalizedDateTime()', '### Basic\n\npackages/cli/src/tui/launcher.ts', 'Bea' + 'rer authentication-header'])
    checkPublicFile('scripts/a.mjs', text + '\n', 'demo');
  for (const text of ['SORT_KEY=created_at_2026 node x.js', 'PRIMARY_KEY=user_id_12345', `curl -u user:${pass}123 http://127.0.0.1:8080/x`,
    `agora auto --${tok}=abc1234567 x`, `{ pass: 'render-pass-2' }`])
    checkPublicFile('scripts/a.sh', text + '\n', 'demo');
  for (const text of [`${tok}: string`, `const ${tok} = authority.issue(member);`, `${pass}: <your ${pass}>`, `API_${tok.toUpperCase()}=$OTHER`, 'usedTo' + 'kens: "estimated_from_last"', 'Bea' + 'rer ${value}'])
    checkPublicFile('scripts/a.yaml', text + '\n', 'demo');

  const before = git('rev-parse', 'origin/main');
  write('scripts/a.sh', samples[4][1]);
  mkdirSync(join(source, 'docs'));
  write('docs/a.md', 'server.example.com');
  assert.throws(() => reviewPublication({ ...target, ssh: 'me@server.example.com' }, baseline(source)), /docs\/a\.md 第 1 行（部署服务器地址）；scripts\/a\.sh 第 1 行（密码或令牌）/);
  assert.equal(git('rev-parse', 'origin/main'), before);
  assert.equal(git('diff', '--cached', '--name-only'), '');

  // Corrected in a later commit. The earlier one would still be published.
  git('add', '.');
  git('commit', '-qm', 'first');
  const commit = git('rev-parse', '--short=7', 'HEAD');
  write('scripts/a.sh', 'true');
  write('docs/a.md', 'fine');
  git('commit', '-qam', 'second');
  assert.throws(() => reviewPublication(target, baseline(source)), new RegExp('核对 提交 ' + commit + ' scripts/a\\.sh 第 1 行（密码或令牌）。推送会公开每个提交'));
  // The pairing key of this computer, whatever it looks like.
  const own = 'plain-words-that-look-like-nothing-special-at';
  writeFileSync(join(home, 'remote.key'), own + '\n');
  assert.throws(() => checkPublicFile('docs/a.md', 'one\nkey ' + own, 'demo'), /docs\/a\.md 第 2 行（Remote 配对密钥）/);
});

test('accepts every source file of this repository', () => {
  const files = ['packages', 'tests', 'docs', 'scripts', 'remote'].flatMap(top => readdirSync(join(root, top), { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => relative(root, join(f.parentPath, f.name))))
    .filter(f => !/(?:^|\/)(?:node_modules|dist|\.[^/]+|_audit)\/|tsbuildinfo$|\.DS_Store$/.test(f));
  assert.ok(files.length > 200);
  for (const file of files) checkPublicFile(file, readFileSync(join(root, file), 'utf8'), 'demo');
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
  for (const file of ['public', 'server.mjs', 'auth.mjs', 'accounts.mjs', 'admin.mjs', '.dockerignore', 'Dockerfile', 'package.json', 'package-lock.json', 'compose.yaml'])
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
