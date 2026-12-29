import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { claimDaemon, versionOf } from './upgrade/state.js';
import { join } from 'node:path';
import { AgoraDaemonServer } from '@agora/daemon';
import { claudeSessionVariables, QuotaMonitor } from '@agora/adapters';
import { type AgoraOrchestrator, openWorkspace, reopenWorkspace, validName } from '@agora/core';
import { describeError, log, setLogSink } from '@agora/protocol';
import { installed, installedProviders } from './workspace-providers.js';
import { recoverSwitch, workspaceSwitch } from './workspace-switch.js';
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



if (!claimDaemon(home)) process.exit(0);
process.on('exit', () => {
  if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true });
});
const noEngine = 'Install codex, agy or claude, then run agora doctor';
const loaded=new Map<string,AgoraOrchestrator>();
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
function load(workspaceId: string, rootDir: string, configFile?: string, switching=false) {
  if(!switching) recoverSwitch(home,workspaceId);
  const dbPath = database(validName(workspaceId, 'workspace ID'));
  const existing = existsSync(dbPath), aside = leftAside(workspaceId);
  if (aside) throw new Error(`工作区 ${workspaceId} 没有数据文件，只有升级回滚时移开的 ${join(workspaces, workspaceId, aside)}。` +
    '确认后把数据库改回 state.sqlite，同一次移开的 -wal 文件改回 state.sqlite-wal，即可继续使用；要从头开始，先移走这些文件。');
  const providers=installedProviders();
  if (!Object.keys(providers).length) throw new Error(noEngine);
  try {
    // A data file that is already there is only ever reopened. Its project does not depend on where a command is typed.
    const org = existing ? reopenWorkspace({ workspaceId, dbPath, providers })
      : openWorkspace({ workspaceId, dbPath, rootDir, configFile, providers });
    loaded.set(workspaceId,org);
    return org;
  } catch (error) {
    if (!existing) throw error;
    throw new Error(`工作区 ${workspaceId} 无法打开 · ${error instanceof Error ? error.message : String(error)} · 数据文件 ${dbPath}。其他工作区不受影响。`,
      { cause: error });
  }
}

const quota = new QuotaMonitor(adapter => installed({
  'codex-app-server': 'codex', 'agy-acp': 'agy', 'claude-code': 'claude',
}[adapter]));
let stopping = false;
const daemon = new AgoraDaemonServer({
  upgradeId: process.argv[3], release: versionOf(), accountQuota: quota.get,
  switchWorkspace:workspaceSwitch(home,(id,root)=>load(id,root,undefined,true),loaded),
  socketPath: join(home, 'daemon.sock'), openWorkspace: load, onStop: () => void shutdown(),
});
async function shutdown() {
  if (stopping) return;
  stopping = true;
  quota.close();
  await daemon.stop();
  await Promise.all([...loaded.values()].map(ws => ws.shutdown()));
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
// Rebuild all workspace locks before the first new dispatch.
const saved = readdirSync(workspaces).filter(id => existsSync(database(id)) || leftAside(id) ||
  ['switch.json','previous.sqlite'].some(file=>existsSync(join(workspaces,id,file))));
// A PATH without engines is a fault of this process, not of a workspace. End here, so that a start from another shell can work.
if (saved.length && !Object.keys(installedProviders()).length) throw new Error(noEngine);
for (const id of saved) {
  try {
    daemon.registerWorkspace(load(id, home));
  } catch (error) {
    daemon.markUnavailable(id, error);
    log('error', 'workspace', describeError(error));
  }
}
await daemon.start();
