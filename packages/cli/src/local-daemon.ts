import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { claimDaemon, versionOf } from './upgrade/state.js';
import { delimiter, join } from 'node:path';
import { AgoraDaemonServer } from '@agora/daemon';
import { AgyAcpAdapter, ClaudeCodeAdapter, CodexAppServerAdapter, claudeSessionVariables } from '@agora/adapters';
import { type AgoraOrchestrator, openWorkspace, reopenWorkspace, validName } from '@agora/core';
import { describeError, log, setLogSink } from '@agora/protocol';
import { daemonLogSink } from './daemon-log.js';

// Started from a Claude Code session, the service carries that session's id and the socket and token of its messages.
// Engines, Git and every command a member runs would inherit them: they go.
for (const name of claudeSessionVariables(process.env)) delete process.env[name];

const home = process.argv[2]!;
setLogSink(daemonLogSink(join(home, 'daemon.log')));
const lock = join(home, 'daemon.pid');
const workspaces = join(home, 'workspaces');
process.umask(0o077);
mkdirSync(workspaces, { recursive: true });

function installed(binary: string) {
  return (process.env.PATH ?? '').split(delimiter).some(dir => {
    try { accessSync(join(dir, binary), constants.X_OK); return true; } catch { return false; }
  });
}

if (!claimDaemon(home)) process.exit(0);
process.on('exit', () => {
  if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true });
});
const noEngine = 'Install codex, agy or claude, then run agora doctor';
const loaded: AgoraOrchestrator[] = [];
const database = (workspaceId: string) => join(workspaces, workspaceId, 'state.sqlite');
/** A database that a rollback moved aside, where the workspace has none any more. A new, empty one would hide it. */
const leftAside = (workspaceId: string) => {
  if (existsSync(database(workspaceId))) return;
  let names: string[];
  try { names = readdirSync(join(workspaces, workspaceId)).filter((name) => name.endsWith('.replaced')); }
  catch { return undefined; }
  // The database itself rather than its -wal or -shm file, which belong next to it under their own names.
  return names.find((name) => name.startsWith('state.sqlite.')) ?? names[0];
};
function load(workspaceId: string, rootDir: string, configFile?: string) {
  const dbPath = database(validName(workspaceId, 'workspace ID'));
  const existing = existsSync(dbPath), aside = leftAside(workspaceId);
  if (aside) throw new Error(`工作区 ${workspaceId} 没有数据文件，只有升级回滚时移开的 ${join(workspaces, workspaceId, aside)}。` +
    '确认后把数据库改回 state.sqlite，同一次移开的 -wal 文件改回 state.sqlite-wal，即可继续使用；要从头开始，先移走这些文件。');
  const providers = {
    ...(installed('codex') ? { 'codex-app-server': new CodexAppServerAdapter() } : {}),
    ...(installed('agy') ? { 'agy-acp': new AgyAcpAdapter() } : {}),
    // The local Claude Code, with the user's own sign-in.
    ...(installed('claude') ? { 'claude-code': new ClaudeCodeAdapter() } : {}),
  };
  if (!Object.keys(providers).length) throw new Error(noEngine);
  try {
    // A data file that is already there is only ever reopened. Its project does not depend on where a command is typed.
    const org = existing ? reopenWorkspace({ workspaceId, dbPath, providers })
      : openWorkspace({ workspaceId, dbPath, rootDir, configFile, providers });
    loaded.push(org);
    return org;
  } catch (error) {
    if (!existing) throw error;
    throw new Error(`工作区 ${workspaceId} 无法打开 · ${error instanceof Error ? error.message : String(error)} · 数据文件 ${dbPath}。其他工作区不受影响。`,
      { cause: error });
  }
}

let stopping = false;
const daemon = new AgoraDaemonServer({
  upgradeId: process.argv[3], release: versionOf(),
  socketPath: join(home, 'daemon.sock'), openWorkspace: load, onStop: () => void shutdown(),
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
const saved = readdirSync(workspaces).filter(id => existsSync(database(id)) || leftAside(id));
// A PATH without engines is a fault of this process, not of a workspace. End here, so that a start from another shell can work.
if (saved.length && !installed('codex') && !installed('agy') && !installed('claude')) throw new Error(noEngine);
for (const id of saved) {
  try {
    daemon.registerWorkspace(load(id, home));
  } catch (error) {
    daemon.markUnavailable(id, error);
    log('error', 'workspace', describeError(error));
  }
}
await daemon.start();
