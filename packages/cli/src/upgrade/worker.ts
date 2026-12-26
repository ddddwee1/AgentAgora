import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgoraDaemonClient } from '@agora/daemon';
import { startLocalDaemon, stopLocalDaemon } from '../startup.js';
import { acquireLock } from './control.js';
import { baseline, publish, reviewPublication } from './publish.js';
import { deployment, preferences, targetKey, upgradeMode, type Deployment } from './targets.js';
import { stageRelay, switchRelay, verifyRelay, rollbackRelay, type RelayBundle } from './relay.js';
import { prepare, type Report, type UpgradeInput } from './prepare.js';
import { pruneVersions } from './prune.js';
import {
  activeRoot,
  atomicFile,
  currentLink,
  daemonOwner,
  flush,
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
/** Said once more with the outcome, whatever it is. */
const notes: string[] = [];
const report: Report = (phase, message, to) => {
  if (to) progress.to = to;
  const extra = phase === 'done' || phase === 'failed' ? notes.filter((note) => !message.includes(note)) : [];
  Object.assign(progress, { phase, message: extra.length ? message + '。' + extra.join('；') : message });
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
  /** SHA-256 of every file in the backup. */
  files?: Record<string, string>;
  /** Have their saved database back. */
  restored?: string[];
  /** Keep their present database, and why. */
  kept?: Record<string, string>;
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

/** The disk first. If that fails, or the power does, nothing may rest on a step that a restart would not find. */
function record(tx: Transaction, change: Partial<Transaction>) {
  atomicFile(journal, { ...tx, ...change });
  Object.assign(tx, change);
}

const versions = join(home, 'versions');
const backupOf = (tx: Transaction) => join(versions, '.backup-' + tx.id);
const everyWorkspace = (tx: Transaction) => [...tx.workspaces, ...tx.unavailable ?? []];
const databaseFiles = (workspace: string) => ['', '-wal', '-shm', '-journal'].map((suffix) => join('workspaces', workspace, 'state.sqlite' + suffix));

function digest(path: string) {
  const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(1 << 20), fd = openSync(path, 'r');
  try {
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)); ) hash.update(chunk.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** Copies one file next to its destination first, so that no moment exists in which only a part of it is there. */
function copyWhole(from: string, to: string) {
  const temp = to + '.copy';
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  rmSync(temp, { force: true });
  // On APFS a clone shares the blocks until either file changes: it takes no room and no time. cp asks for one, Node does not.
  if (process.platform === 'darwin') {
    const { status, stderr, error } = spawnSync('/bin/cp', ['-c', from, temp], { encoding: 'utf8' });
    if (error || status !== 0) throw new Error('无法备份 ' + from + '：' + (error?.message ?? stderr.trim()));
    // The clone also carries the flags, such as the lock that Finder sets. A locked copy could neither move nor go.
    spawnSync('/usr/bin/chflags', ['0', temp]);
  } else copyFileSync(from, temp, constants.COPYFILE_FICLONE);
  const sum = digest(temp);
  if (sum !== digest(from)) throw new Error('数据库副本与原文件不一致，请检查磁盘');
  flush(temp);
  renameSync(temp, to);
  flush(dirname(to));
  return sum;
}

// Copy closed SQLite files only. No turn can start between this snapshot and activation.
function saveDatabases(tx: Transaction) {
  if (daemonOwner()) throw new Error('数据库仍由后台进程占用');
  const files: Record<string, string> = {};
  for (const workspace of everyWorkspace(tx)) {
    const saved: Record<string, string> = {};
    try {
      for (const path of databaseFiles(workspace)) if (existsSync(join(home, path))) saved[path] = copyWhole(join(home, path), join(backupOf(tx), path));
      if (!saved[databaseFiles(workspace)[0]!]) throw new Error('工作区数据库备份不完整');
    } catch (error) {
      // A file that cannot be copied could not be changed either. It must not hold back the others.
      if (tx.workspaces.includes(workspace)) throw error;
      continue;
    }
    Object.assign(files, saved);
  }
  flush(versions);
  return files;
}

const replaced = '.replaced';
/**
 * Puts the saved databases back. Each present file moves aside and the saved one takes its name, so a restore needs no
 * room on the disk. Every step is on record, so that a run after an interruption knows where to go on.
 */
function restoreDatabases(tx: Transaction) {
  if (daemonOwner()) throw new Error('数据库仍由后台进程占用');
  // Written before 0.22.6, without checksums: the backup that is there counts as the one that was saved.
  if (!tx.files) record(tx, { files: Object.fromEntries(everyWorkspace(tx).flatMap(databaseFiles)
    .filter((path) => existsSync(join(backupOf(tx), path))).map((path) => [path, digest(join(backupOf(tx), path))])) });
  for (const workspace of everyWorkspace(tx)) {
    if (tx.restored?.includes(workspace) || tx.kept?.[workspace]) continue;
    if (!tx.files![databaseFiles(workspace)[0]!]) {
      // It did not open under the previous version and could not be copied either. There is nothing to put back.
      if (tx.workspaces.includes(workspace)) record(tx, { kept: { ...tx.kept, [workspace]: '没有备份' } });
      continue;
    }
    const why = restoreWorkspace(tx, workspace);
    record(tx, why ? { kept: { ...tx.kept, [workspace]: why } } : { restored: [...tx.restored ?? [], workspace] });
  }
}

/**
 * One workspace, whole or not at all. One whose backup is not what was saved, or whose files cannot be changed, keeps its
 * present database: what an interrupted run had already moved goes back first. Returns why it was kept.
 */
function restoreWorkspace(tx: Transaction, workspace: string): string | undefined {
  const files = tx.files!, paths = databaseFiles(workspace);
  const live = (path: string) => join(home, path), saved = (path: string) => join(backupOf(tx), path);
  const aside = (path: string) => live(path) + '.' + tx.id + replaced;
  const same = (file: string, sum: string) => existsSync(file) && digest(file) === sum;
  // In place: unchanged since the backup, moved there by an interrupted run, or not there then and not now.
  const done = paths.map((path) => files[path] ? same(live(path), files[path]) : !existsSync(live(path)));
  const putBack = () => {
    for (const path of paths) {
      if (!existsSync(aside(path))) continue;
      if (existsSync(live(path))) {
        // A saved file that an interrupted run had moved in returns to the backup. Anything else stays where it is.
        if (!files[path] || existsSync(saved(path)) || digest(live(path)) !== files[path]) continue;
        mkdirSync(dirname(saved(path)), { recursive: true, mode: 0o700 });
        renameSync(live(path), saved(path));
      }
      renameSync(aside(path), live(path));
    }
  };
  // On another volume the backup cannot simply take the name. It is copied then, and stays where it is.
  const moveIn = (from: string, to: string) => {
    try { renameSync(from, to); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      copyWhole(from, to);
    }
  };
  if (!paths.every((path, i) => done[i] || !files[path] || same(saved(path), files[path]))) {
    putBack();
    return '的备份已损坏或缺失';
  }
  try {
    paths.forEach((path, i) => {
      if (done[i]) return;
      if (existsSync(live(path))) {
        // The first one moved aside is the present database. Anything that appeared after it keeps a name of its own.
        let name = aside(path);
        for (let n = 2; existsSync(name); n++) name = live(path) + '.' + tx.id + '-' + n + replaced;
        renameSync(live(path), name);
      }
      if (files[path]) moveIn(saved(path), live(path));
    });
    flush(dirname(live(paths[0]!)));
  } catch (error) {
    // Where even this fails, the recovery stops with the record kept, and nothing opens a half-restored database.
    putBack();
    return '无法写入（' + ((error as NodeJS.ErrnoException).code ?? describe(error)) + '）';
  }
}

/** Databases that an earlier rollback moved aside. A successful upgrade lets them go, but never the only copy of a workspace. */
function forgetReplaced(tx: Transaction) {
  for (const workspace of everyWorkspace(tx)) {
    const dir = join(home, 'workspaces', workspace);
    if (!existsSync(join(dir, 'state.sqlite'))) continue;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { /* reported by the workspace itself */ }
    for (const name of names) {
      if (!name.endsWith(replaced) || name.includes(tx.id)) continue;
      try { rmSync(join(dir, name), { force: true }); }
      catch { notes.push('未能删除 ' + join(dir, name) + '，可以手动删除'); }
    }
  }
}

/**
 * Old versions take room that nothing needs: each is a whole install. The new one stays, the one before it as the way
 * back, and every one that a running program started from. A folder that cannot go is only mentioned.
 */
function dropOldVersions(tx: Transaction) {
  const { removed, failed } = pruneVersions(versions, [tx.to, tx.from]);
  if (removed.length) notes.push('已删除 ' + removed.length + ' 个不再使用的旧版本');
  for (const reason of failed) notes.push('未能删除旧版本 ' + reason + '，可以手动删除');
}

async function stopCandidate(tx: Transaction) {
  const pid = daemonOwner();
  if (!pid) return;
  await withClient(async (client) => {
    const ping = await client.request<Ping>('daemon.ping');
    if (ping.pid !== pid || ping.staged !== tx.id) throw new Error('当前后台并非待验证进程，已保留数据。请先运行 agora daemon stop，再运行 agora upgrade');
    await stopLocalDaemon(client, tx.id);
  });
}

/** A rollback does not wait for every workspace: one that does not open stays out, as at any start, and the others go on. */
async function check(root: string, tx: Transaction, rollback = false) {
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
  const lost = tx.workspaces.filter((w) => !ping.workspaces.includes(w));
  if (lost.length && !rollback) throw new Error(ping.unavailable?.[lost[0]!] ?? '工作区 ' + lost[0] + ' 未能打开');
  for (const workspace of lost) notes.push('工作区 ' + workspace + ' 回滚后未能打开（' + (ping.unavailable?.[workspace] ?? '原因不明') + '）');
  // One that did not open before may open again under this version.
  const known = [...tx.workspaces, ...tx.unavailable ?? []];
  if (ping.staged !== tx.id || ping.release !== versionOf(root) || ping.workspaces.some((w) => !known.includes(w)))
    throw new Error('后台版本或工作区清单不匹配');
}

async function activate(tx: Transaction, rollback: boolean) {
  // Known before any work is accepted. After that, a recovery must never put an old database over the new work.
  record(tx, { phase: rollback ? 'restored' : 'committed' });
  if (!rollback && existsSync(relayJournal)) unlinkSync(relayJournal);
  await finish(tx);
}

async function finish(tx: Transaction) {
  const restored = tx.phase === 'restored';
  const root = restored ? tx.from : tx.to;
  pointAt(root);
  await startLocalDaemon(socket, { id: tx.id, root });
  const count = await withClient(async (client) => {
    const ping = await client.request<Ping>('daemon.ping');
    if (ping.release !== versionOf(root)) throw new Error('后台版本已改变');
    if (!ping.staged) return 0;
    const result = await client.request<{ resumed: number }>('daemon.upgrade', { action: 'activate', id: tx.id });
    return result.resumed;
  });
  progress.reload = true;
  const kept = Object.entries(tx.kept ?? {}), reasons = new Map<string, string[]>();
  for (const [workspace, why] of kept) reasons.set(why, [...reasons.get(why) ?? [], workspace]);
  const detail = '，已恢复 ' + tx.workspaces.length + ' 个工作区，续跑 ' + count + ' 个目标' + (kept.length ? '。' +
    [...reasons].map(([why, names]) => '工作区 ' + names.join('、') + ' ' + why).join('；') + '，保留了现有数据库' +
    (existsSync(backupOf(tx)) ? '，备份留在 ' + backupOf(tx) : '') : '');
  // Before the record goes: a crash in between finds the record and comes back here. Tidying up must never keep the
  // record, though: the workspaces wait for it to go.
  try { if (!kept.length) rmSync(backupOf(tx), { recursive: true, force: true }); }
  catch { notes.push('未能删除备份 ' + backupOf(tx) + '，可以手动删除'); }
  if (!restored) {
    forgetReplaced(tx);
    try { dropOldVersions(tx); } catch (error) { notes.push('未能清理旧版本（' + describe(error) + '）'); }
  }
  report(
    restored ? 'failed' : 'done',
    (restored ? '升级失败，已回滚到 ' : '已升级到 ') + versionOf(root) + detail,
  );
  unlinkSync(journal);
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
  if (tx.phase === 'saved') restoreDatabases(tx);
  // A database that was kept may have been changed by the newer version already. If it does not open, the others still have to.
  const kept = Object.keys(tx.kept ?? {});
  if (kept.length) Object.assign(tx, { workspaces: tx.workspaces.filter((w) => !kept.includes(w)),
    unavailable: [...new Set([...tx.unavailable ?? [], ...kept])] });
  await check(tx.from, tx, true);
  await activate(tx, true);
}

type PendingRelay = { id: string; source: string; key: string; commit?: string };

let relayLost = false;
function undoRelay(committed?: string) {
  if (!existsSync(relayJournal)) return;
  let pending: PendingRelay;
  try {
    pending = JSON.parse(readFileSync(relayJournal, 'utf8'));
    if (typeof pending?.id !== 'string') throw new Error('incomplete');
  } catch {
    // Nothing tells which deployment was under way. The Remote stays as it is, until the next deployment replaces it.
    renameSync(relayJournal, relayJournal + '.damaged');
    notes.push('Remote 的部署记录已损坏，另存为 ' + relayJournal + '.damaged。Remote 未做改动，请核对它的版本');
    relayLost = true;
    return;
  }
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
  if (!tx) report('failed', (cause ? describe(cause) : '检测到中断的部署') + (relayLost ? '' : '，已恢复原 Remote'));
}

function interrupted(): Transaction | undefined {
  if (!existsSync(journal)) return;
  let tx: Transaction;
  try {
    tx = JSON.parse(readFileSync(journal, 'utf8'));
  } catch {
    // Nothing tells how far it came. The databases stay as they are, and so do their backups.
    renameSync(journal, journal + '.damaged');
    throw new Error('升级记录已损坏，另存为 ' + journal + '.damaged。数据库保持原样，备份在 ' + versions + ' 的 .backup- 目录。可以重新发起升级');
  }
  // Up to 0.22.5 the new version came into use before this record said so, and it may have accepted work since.
  if (tx.phase === 'saved' && existsSync(tx.to) && activeRoot() === realpathSync(tx.to) && tx.to !== tx.from) record(tx, { phase: 'committed' });
  return tx;
}

async function upgrade() {
  if (existsSync(journal) || existsSync(relayJournal)) {
    await restore(interrupted());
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
      record(tx, {});
      await stopLocalDaemon(client, id);
    } catch (error) {
      if (daemonOwner() === info.pid) {
        await client
          .request('daemon.upgrade', { id, action: 'abort' })
          .then(() => rmSync(journal, { force: true }))
          .catch(() => {
            // The failure above is what this upgrade reports. Should the abort not get through either, the record
            // stays, and the next start of the worker finds it and recovers from there.
          });
      }
      throw error;
    }
  }, 0);
  try {
    record(tx, { files: saveDatabases(tx), phase: 'saved' });
    report('check', '正在验证新版服务、数据库和终端界面');
    await check(target.root, tx);
    if (dest && target.bundle) {
      authorized();
      await deploy(dest, target.bundle);
    }
    await activate(tx, false);
  } catch (error) {
    try { appendFileSync(join(home, 'upgrade.log'), '\n' + describe(error) + '\n', { mode: 0o600 }); }
    catch { /* A full disk may be the very reason. It must not keep the old version from coming back. */ }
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
