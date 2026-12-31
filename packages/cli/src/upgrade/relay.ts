import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Deployment } from './targets.js';
import { checkPublicFile } from './publish.js';

export interface RelayBundle {
  archive: Buffer;
  version: string;
  build: string;
  assets: Record<string, string>;
}

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

// Capture deployment inputs before package installation or build scripts can change them.
export function bundleRemote(root: string, target: Deployment): RelayBundle {
  const dir = join(root, 'remote');
  const version: string = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
  const files = ['Dockerfile', '.dockerignore', 'compose.yaml', 'package.json', 'package-lock.json',
    'auth.mjs', 'server.mjs', 'accounts.mjs', 'admin.mjs', 'grants.mjs', 'agent-api.mjs'];
  const assets: Record<string, string> = {};
  const digest = createHash('sha256');
  for (const item of readdirSync(join(dir, 'public'), { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue;
    if (!item.isFile() || !/^[\w.-]+$/.test(item.name)) throw new Error('不支持的网页资源文件');
    const name = join(item.parentPath, item.name).slice(dir.length + 1);
    files.push(name);
  }
  for (const path of files.sort()) {
    const data = readFileSync(join(dir, path));
    checkPublicFile('remote/' + path, data.toString(), target.ssh);
    digest.update(path).update('\0').update(hash(data));
    if (path.startsWith('public/')) assets[path.slice(7)] = hash(data);
  }
  const archive = execFileSync('tar', ['-czf', '-', ...files], {
    cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 32 * 1024 * 1024,
  });
  return { archive, version, assets, build: digest.digest('hex') };
}

function ssh(target: Deployment, script: string, data?: Buffer) {
  try {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=12', target.ssh, data ? script : 'bash -se'], {
      input: data ?? script, encoding: 'utf8', timeout: 6 * 60_000, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const code = (error as { status?: number }).status;
    throw new Error('Remote 部署命令失败' + (code ? '（' + code + '）' : '') + '，请核对 SSH、Docker 和服务器构建日志');
  }
}

function paths(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效的发布记录');
  return [
    'set -euo pipefail',
    'base=/opt/agent-agora',
    'next=/opt/agent-agora-next-' + id,
    'old=/opt/agent-agora-before-' + id,
    'auth=/etc/agent-agora/remote.json',
    'accounts=/var/lib/agora-accounts/accounts.sqlite',
    'exec 9>/opt/.agent-agora-deploy.lock',
    'flock -w 25 9',
    'compose() { if grep -qx "AGORA_ACCOUNTS=$accounts" .env; then AGORA_AUTH_FILE=/dev/null docker compose -p agent-agora "$@"; else AGORA_AUTH_FILE="$auth" docker compose -p agent-agora "$@"; fi; }',
    'start() { compose up -d --no-build --no-deps --force-recreate --wait --wait-timeout 60 remote; }',
    'current() { docker inspect -f "{{.Id}}" agent-agora-remote-1; }',
  ].join('\n') + '\n';
}

export function stageRelay(target: Deployment, id: string, bundle: RelayBundle) {
  const setup = paths(id);
  const next = '/opt/agent-agora-next-' + id;
  ssh(target, 'set -e; mkdir -m 755 ' + next + '; cd ' + next + '; tar -xzf -', bundle.archive);
  ssh(target, setup + [
    'test -d "$base" && test ! -e "$old" || exit 41',
    'mode=$(docker inspect -f \'' + '{{range .Config.Env}}{{println .}}{{end}}' + '\' agent-agora-remote-1 | sed -n "s/^AGORA_ACCOUNTS=//p")',
    'if test -n "$mode"; then test "$mode" = "$accounts" || exit 41; auth=/dev/null; else test -r "$auth" && ! grep -q "^AGORA_ACCOUNTS=." "$base/.env" || exit 41; fi',
    'cd "$next"',
    'current > .previous',
    'printf "%s\\n" "' + id + '" > .deployment',
    'printf "%s\\n" "AGORA_IMAGE_TAG=release-' + id + '" "AGORA_ORIGIN=' + target.site +
      '" "AGORA_RELEASE_ID=' + bundle.build + '" >.env',
    'if test -n "$mode"; then printf "%s\\n" "AGORA_ACCOUNTS=$accounts" >>.env; fi',
    'compose config -q',
    'compose build remote > .build.log 2>&1 || exit 42',
    'image=agent-agora-remote:release-' + id,
    'docker run --rm -i --network none --read-only --cap-drop ALL --tmpfs /tmp:rw,nosuid,nodev,size=8m -e MODE="$mode" -v "$auth:/run/secrets/agora.json:ro" --entrypoint node "$image" --input-type=module - <<\'JS\'',
    "import { createRelay } from './server.mjs';",
    "import { readFileSync } from 'node:fs';",
    "import { once } from 'node:events';",
    "import { Accounts } from './accounts.mjs';",
    "const origin='" + target.site + "', database='/tmp/test.sqlite';",
    "new Accounts(database, origin, true).close();",
    "const relay = createRelay(process.env.MODE ? {origin,database} : {origin,config:JSON.parse(readFileSync('/run/secrets/agora.json','utf8'))});",
    "relay.server.listen(0,'127.0.0.1'); await once(relay.server,'listening');",
    "const url = 'http://127.0.0.1:' + relay.server.address().port;",
    "try { for (const [p, status] of [['/health',204],['/api/session',401],['/api/version',200],['/app.js',200]]) {",
    "  if ((await fetch(url+p)).status !== status) throw Error(p);",
    "} } finally { relay.stop(); }",
    'JS',
  ].join('\n') + '\n');
}

export function switchRelay(target: Deployment, id: string) {
  ssh(target, paths(id) + [
    'test ! -e "$old" && test "$(current)" = "$(cat "$next/.previous")" || exit 43',
    'mv "$base" "$old"',
    'mv "$next" "$base" || { mv "$old" "$base"; exit 44; }',
    'cd "$base"',
    'start',
    'curl --fail --max-time 10 -sS http://127.0.0.1:12212/health -o /dev/null',
  ].join('\n') + '\n');
}

export function rollbackRelay(target: Deployment, id: string) {
  ssh(target, paths(id) + [
    // The directory marker prevents an interrupted operation from replacing a later deployment.
    'if test -d "$old"; then',
    '  if test -d "$base"; then',
    '    test "$(cat "$base/.deployment")" = "' + id + '" || exit 45',
    '    mv "$base" "$next"',
    '  fi',
    '  touch "$next/.restore"',
    '  mv "$old" "$base"',
    'elif ! test -d "$next"; then exit 46;',
    'elif test -f "$next/.deployment" && ! test -f "$next/.restore"; then exit 0; fi',
    'cd "$base"',
    'if test "$(current || true)" != "$(cat "$next/.previous")"; then start; fi',
    'curl --fail --max-time 10 -sS http://127.0.0.1:12212/health -o /dev/null',
  ].join('\n') + '\n');
}

export async function verifyRelay(target: Deployment, bundle: RelayBundle) {
  const get = async (path: string) => {
    const r = await fetch(target.site + path, { redirect: 'error', headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const info = JSON.parse((await get('/api/version')).toString());
      if (info.version !== bundle.version || info.build !== bundle.build || !/^[a-f0-9]{64}$/.test(info.web)) throw new Error();
      await Promise.all(Object.entries(bundle.assets).map(async ([name, expected]) => {
        const body = await get(name === 'index.html' ? '/' : '/' + name);
        const original = name === 'index.html' ? Buffer.from(body.toString().replace(info.web, '__AGORA_WEB__')) : body;
        if (hash(original) !== expected) throw new Error();
      }));
      return info.web as string;
    } catch {
      if (attempt < 3) await sleep(1200);
    }
  }
  throw new Error('公网 Remote 版本或网页文件与本次构建不一致');
}
