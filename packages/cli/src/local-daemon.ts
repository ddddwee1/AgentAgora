import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { versionOf } from './upgrade/state.js';
import { delimiter, join } from 'node:path';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgyAcpAdapter, CodexAppServerAdapter } from '@agora/adapters';
import { type AgoraOrchestrator, openWorkspace, validName } from '@agora/core';

const home = process.argv[2]!;
const lock = join(home, 'daemon.pid');
const workspaces = join(home, 'workspaces');
process.umask(0o077);
mkdirSync(workspaces, { recursive: true });

function installed(binary: string) {
  return (process.env.PATH ?? '').split(delimiter).some(dir => {
    try { accessSync(join(dir, binary), constants.X_OK); return true; } catch { return false; }
  });
}

function claim() {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const pid = Number(readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) process.exit(0);
    try { process.kill(pid, 0); process.exit(0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    rmSync(lock, { force: true });
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  }
  process.on('exit', () => {
    if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true });
  });
}

claim();
const loaded: AgoraOrchestrator[] = [];
function load(workspaceId: string, rootDir: string, configFile?: string) {
  const dbPath = join(workspaces, validName(workspaceId, 'workspace ID'), 'state.sqlite');
  const providers = {
    ...(installed('codex') ? { 'codex-app-server': new CodexAppServerAdapter() } : {}),
    ...(installed('agy') ? { 'agy-acp': new AgyAcpAdapter() } : {}),
  };
  if (!Object.keys(providers).length) throw new Error('Install codex or agy, then run agora doctor');
  const org = openWorkspace({ workspaceId, dbPath, rootDir, configFile, providers });
  loaded.push(org);
  return org;
}

let stopping = false;
const daemon = new AgoraDaemonServer({
  upgradeId: process.argv[3], release: versionOf(),
  socketPath: join(home, 'daemon.sock'), openWorkspace: load, onStop: () => void shutdown(),
  commonsDir: process.env.AGORA_COMMONS_DIR ?? join(home, 'commons'),
});
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await daemon.stop();
  await Promise.all(loaded.map(ws => ws.shutdown()));
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
// Rebuild all workspace locks before the first new dispatch.
for (const id of readdirSync(workspaces)) {
  if (existsSync(join(workspaces, id, 'state.sqlite'))) daemon.registerWorkspace(load(id, home));
}
await daemon.start();
