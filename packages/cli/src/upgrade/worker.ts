import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgoraDaemonClient } from '@agora/daemon';
import { daemonOwner, startLocalDaemon, stopLocalDaemon } from '../startup.js';
import { acquireLock } from './control.js';
import { baseline, publish, reviewPublication } from './publish.js';
import { deployment, preferences, targetKey, upgradeMode, type Deployment } from './targets.js';
import { stageRelay, switchRelay, verifyRelay, rollbackRelay, type RelayBundle } from './relay.js';
import { prepare, type Report, type UpgradeInput } from './prepare.js';
import {
  activeRoot,
  atomicFile,
  currentLink,
  homePath,
  lockPath,
  releaseRoot,
  versionOf,
  type UpgradeProgress,
} from './state.js';

const home = homePath();
const socket = join(home, 'daemon.sock');
const journal = join(home, 'upgrade-transaction.json');
const relayJournal = join(home, 'relay-transaction.json');
const id = process.argv[2]!;
const input: UpgradeInput = JSON.parse(process.argv[3]!);
const progress: UpgradeProgress = {
  id,
  mode: 'source' in input ? input.mode ?? 'local' : 'local',
  phase: 'build',
  message: '准备升级',
  from: versionOf(),
  started: Date.now(),
};
const report: Report = (phase, message, to) => {
  if (to) progress.to = to;
  Object.assign(progress, { phase, message });
  atomicFile(join(home, 'upgrade.json'), progress);
};
const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
type Ping = { release: string; pid: number; staged?: string; workspaces: string[]; unavailable?: Record<string, string> };
type Transaction = {
  id: string;
  from: string;
  to: string;
  workspaces: string[];
  /** Did not open under the previous version. Backed up as well, because the next one may open and change it. */
  unavailable?: string[];
  commit?: string;
  phase: 'drained' | 'saved' | 'committed' | 'restored';
};
async function withClient<T>(fn: (client: AgoraDaemonClient) => Promise<T>, timeout = 25000) {
  const client = new AgoraDaemonClient(socket);
  const deadline = timeout ? setTimeout(() => client.close(), timeout) : undefined;
  try {
    await client.connect();
    return await fn(client);
  } finally {
    clearTimeout(deadline);
    client.close();
  }
}

function pointAt(root: string) {
  const link = currentLink();
  const temp = link + '-' + id;
  symlinkSync(root, temp, 'dir');
  renameSync(temp, link);
}

// Copy closed SQLite files only. No turn can start between this snapshot and activation.
function checkpoint(tx: Transaction, restore: boolean) {
  const backup = join(home, 'versions', '.backup-' + tx.id);
  if (daemonOwner()) throw new Error('数据库仍由后台进程占用');
  const copy = (path: string) => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const live = join(home, path + suffix);
      const saved = join(backup, path + suffix);
      if (restore) {
        if (existsSync(saved)) copyFileSync(saved, live);
        else if (suffix) rmSync(live, { force: true });
      } else if (existsSync(live)) {
        mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
        copyFileSync(live, saved);
      }
    }
    if (!existsSync(join(backup, path)))
      throw new Error('工作区数据库备份不完整');
  };
  for (const w of tx.workspaces) copy(join('workspaces', w, 'state.sqlite'));
  for (const w of tx.unavailable ?? []) {
    try { copy(join('workspaces', w, 'state.sqlite')); }
    catch { /* A file that cannot be copied could not be changed either. It must not hold back the others. */ }
  }
}

async function stopCandidate(tx: Transaction) {
  const pid = Number(daemonOwner());
  if (!pid) return;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    if (Number(daemonOwner()) === pid) unlinkSync(join(home, 'daemon.pid'));
    return;
  }
  await withClient(async (client) => {
    const ping = await client.request<Ping>('daemon.ping');
    if (ping.pid !== pid || ping.staged !== tx.id) throw new Error('当前后台并非待验证进程，已保留数据');
    await stopLocalDaemon(client, tx.id);
  });
}

async function check(root: string, tx: Transaction) {
  await startLocalDaemon(socket, { id: tx.id, root });
  const log = openSync(join(home, 'upgrade.log'), 'a', 0o600);
  try {
    execFileSync(process.execPath, [join(root, 'dist/upgrade/probe.js'), tx.id], {
      stdio: ['ignore', log, log],
      timeout: 20000,
    });
  } catch {
    throw new Error('新版界面或数据库自检失败');
  } finally {
    closeSync(log);
  }
  const ping = await withClient((c) => c.request<Ping>('daemon.ping'));
  const lost = tx.workspaces.find((w) => !ping.workspaces.includes(w));
  if (lost) throw new Error(ping.unavailable?.[lost] ?? '工作区 ' + lost + ' 未能打开');
  // One that did not open before may open again under this version.
  const known = [...tx.workspaces, ...tx.unavailable ?? []];
  if (ping.staged !== tx.id || ping.release !== versionOf(root) || ping.workspaces.some((w) => !known.includes(w)))
    throw new Error('后台版本或工作区清单不匹配');
}

async function activate(tx: Transaction, rollback: boolean) {
  const root = rollback ? tx.from : tx.to;
  pointAt(root);
  // An interrupted acknowledgment after this point must never restore a stale DB over new work.
  tx.phase = rollback ? 'restored' : 'committed';
  atomicFile(journal, tx);
  if (!rollback && existsSync(relayJournal)) unlinkSync(relayJournal);
  await finish(tx);
}

async function finish(tx: Transaction) {
  const restored = tx.phase === 'restored';
  const root = restored ? tx.from : tx.to;
  await startLocalDaemon(socket, { id: tx.id, root });
  const count = await withClient(async (client) => {
    const ping = await client.request<Ping>('daemon.ping');
    if (ping.release !== versionOf(root)) throw new Error('后台版本已改变');
    if (!ping.staged) return 0;
    const result = await client.request<{ resumed: number }>('daemon.upgrade', { action: 'activate', id: tx.id });
    return result.resumed;
  });
  progress.reload = true;
  const detail = '，已恢复 ' + tx.workspaces.length + ' 个工作区，续跑 ' + count + ' 个目标';
  report(
    restored ? 'failed' : 'done',
    (restored ? '升级失败，已回滚到 ' : '已升级到 ') + versionOf(root) + detail,
  );
  unlinkSync(journal);
  rmSync(join(home, 'versions', '.backup-' + tx.id), { recursive: true, force: true });
}

async function recover(tx: Transaction) {
  if (tx.phase === 'committed' || tx.phase === 'restored') return finish(tx);
  if (tx.phase === 'drained' && daemonOwner()) {
    // Interrupted between recording the plan and stopping the old daemon.
    const original = await withClient(async (c) => {
      const info = await c.request<Ping>('daemon.ping');
      if (info.staged || info.release !== versionOf(tx.from)) return false;
      await c.request('daemon.upgrade', { action: 'abort', id: tx.id });
      return true;
    }).catch(() => false);
    if (original) {
      unlinkSync(journal);
      report('failed', '已取消中断的升级，原版本继续运行');
      return;
    }
  }
  report('rollback', '正在恢复上一个版本和原工作区');
  await stopCandidate(tx);
  if (tx.phase === 'saved') checkpoint(tx, true);
  await check(tx.from, tx);
  await activate(tx, true);
}

type PendingRelay = { id: string; source: string; key: string; commit?: string };

function undoRelay(committed?: string) {
  if (!existsSync(relayJournal)) return;
  const pending: PendingRelay = JSON.parse(readFileSync(relayJournal, 'utf8'));
  progress.commit ??= pending.commit;
  if (pending.id !== committed) {
    report('rollback', '正在恢复原 Remote 镜像和网页');
    const dest = deployment(pending.source);
    if (!dest || targetKey(dest, '') !== pending.key) throw new Error('恢复目标已改变，请核对本机 deploy.json');
    rollbackRelay(dest, pending.id);
  }
  unlinkSync(relayJournal);
}

async function deploy(dest: Deployment, bundle: RelayBundle) {
  report('deploy', '正在切换 Remote 容器，网页将自动重连');
  atomicFile(relayJournal, { id, source: dest.source, key: targetKey(dest, ''), commit: progress.commit });
  switchRelay(dest, id);
  report('verify', '正在从公网核验服务版本、网页和静态资源');
  await verifyRelay(dest, bundle);
  progress.remoteVersion = bundle.version;
}

async function restore(tx?: Transaction, cause?: unknown) {
  progress.commit ??= tx?.commit;
  let remoteFailure = false;
  try { undoRelay(tx?.phase === 'committed' ? tx.id : undefined); }
  catch { remoteFailure = true; }
  if (tx) await recover(tx);
  if (tx && cause && progress.phase === 'failed') report('failed', describe(cause) + ' · ' + progress.message);
  if (remoteFailure) throw new Error('远端回滚未确认，已保留恢复记录');
  if (!tx) report('failed', (cause ? describe(cause) : '检测到中断的部署') + '，已恢复原 Remote');
}

async function upgrade() {
  if (existsSync(journal) || existsSync(relayJournal)) {
    const tx: Transaction | undefined = existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : undefined;
    await restore(tx);
    return;
  }
  if (activeRoot() !== releaseRoot) throw new Error('终端版本已改变，请重新发起升级');
  const mode = upgradeMode(progress.mode);
  const dest = 'source' in input && mode !== 'local' ? deployment(input.source) : undefined;
  if (mode !== 'local' && !dest) throw new Error('请先在本机配置当前仓库的 deploy.json');
  const start = dest && mode === 'full' ? baseline(dest.source) : undefined;
  if (dest && start && 'source' in input) reviewPublication(dest, start, input.baseline);
  const target = prepare(input, report, dest);
  target.verify();
  let authorized = target.verify;
  if (dest && target.bundle && 'source' in input) {
    authorized = () => {
      const current = preferences(input.source, input.workspace);
      if (!current.enabled || current.key !== (input.targetKey ?? targetKey(dest, input.workspace ?? '')) ||
          (input.automatic && !current.automatic)) throw new Error('部署设置已更改，本次未继续发布');
      target.verify();
    };
    authorized();
    report('stage', '正在构建远端候选镜像并独立检查');
    stageRelay(dest, id, target.bundle);
    authorized();
    if (start) {
      report('publish', '正在检查待发布文件、提交并推送 GitHub');
      progress.commit = publish(dest, start, authorized, target.version, input.baseline);
    }
  }
  if (!target.local) {
    if (!dest || !target.bundle) {
      report('done', '当前版本已包含全部变更');
      return;
    }
    try {
      authorized();
      await deploy(dest, target.bundle);
      unlinkSync(relayJournal);
      report('done', (mode === 'full' ? '完整升级完成，本机已是当前版本' : '远端部署完成，本机未重启') + '，Remote ' + target.bundle.version);
    } catch (error) {
      if (!existsSync(relayJournal)) throw error;
      await restore(undefined, error);
    }
    return;
  }
  await startLocalDaemon(socket);
  report('drain', '等待所有工作区的当前轮次结束，仍可审批');
  const tx: Transaction = { id, from: releaseRoot, to: target.root, workspaces: [], phase: 'drained', commit: progress.commit };
  await withClient(async (client) => {
    const info = await client.request<Ping>('daemon.ping');
    if (info.release !== versionOf()) throw new Error('后台版本与当前终端不匹配，请先重启空闲服务');
    tx.unavailable = Object.keys(info.unavailable ?? {});
    try {
      for (;;) {
        const drained = await client.request<{ ready: boolean; workspaces: string[] }>('daemon.upgrade', {
          id,
          action: 'drain',
        });
        if (drained.ready) {
          tx.workspaces = drained.workspaces;
          break;
        }
        await sleep(300);
      }
      authorized();
      report('switch', '正在保存检查点并重启本机服务');
      atomicFile(journal, tx);
      await stopLocalDaemon(client, id);
    } catch (error) {
      if (Number(daemonOwner()) === info.pid) {
        await client
          .request('daemon.upgrade', { id, action: 'abort' })
          .then(() => rmSync(journal, { force: true }))
          .catch(() => {});
      }
      throw error;
    }
  }, 0);
  try {
    checkpoint(tx, false);
    tx.phase = 'saved';
    atomicFile(journal, tx);
    report('check', '正在验证新版服务、数据库和终端界面');
    await check(target.root, tx);
    if (dest && target.bundle) {
      authorized();
      await deploy(dest, target.bundle);
    }
    await activate(tx, false);
  } catch (error) {
    const log = openSync(join(home, 'upgrade.log'), 'a', 0o600);
    try {
      writeFileSync(log, '\n' + describe(error) + '\n');
    } finally {
      closeSync(log);
    }
    await restore(tx, error);
  }
}

try {
  acquireLock();
} catch (err) {
  process.send?.({ error: describe(err) });
  process.exitCode = 1;
}
if (!process.exitCode) {
  try {
    report('build', '正在准备升级');
    process.send?.({ accepted: true });
    if (process.connected) {
      await new Promise<void>((resolve) => {
        process.once('disconnect', resolve);
        process.disconnect!();
      });
    }
    await upgrade();
  } catch (err) {
    report('failed', '升级未完成 · ' + describe(err) + (existsSync(journal) || existsSync(relayJournal) ? '。请运行 agora upgrade 恢复' : ''));
    process.exitCode = 1;
  } finally {
    unlinkSync(lockPath());
  }
}
