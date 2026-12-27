import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, createWriteStream, linkSync, unlinkSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { deny } from '../support.js';
import { interruptedOwner } from '../waitgroup/waitgroup-engine.js';
import { writeRoot } from './write-scope.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

// Keep each task's temporary files across yields and daemon restarts. The path is
// derived locally, never supplied by a model or a command-line directory flag.
function location(store: WorkspaceStateStore, taskId: string) {
  const home = resolve(process.env.AGORA_HOME || join(homedir(), '.agora'));
  const id = createHash('sha256').update(JSON.stringify([store.dbPath,store.workspaceId,taskId])).digest('hex');
  return {base: join(home,'scratch'), id};
}

export function openScratch(store: WorkspaceStateStore, taskId: string, source: string) {
  const {base,id} = location(store,taskId);
  const root = realpathSync(source);
  if (base === root || base.startsWith(root + sep)) deny('临时目录必须位于项目之外');
  mkdirSync(base, {recursive:true,mode:0o700});
  const parent = realpathSync(base);
  if (lstatSync(base).isSymbolicLink() || parent === root || parent.startsWith(root + sep))
    deny('临时目录不得指向项目');
  const dir = join(parent,id);
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (!lstatSync(dir).isDirectory() || realpathSync(dir)!==dir) deny('临时目录已被替换');
  return dir;
}

// Claude falls back to a shared TMPDIR when the inherited path is long.
// Keep a short private directory across turns. Never remove a replacement.
type ReviewTemp = {name:string; dev:number; ino:number};
function reviewBase() {
  return process.platform==='darwin' ? '/private/tmp' : realpathSync(tmpdir());
}
function reviewPath(record:ReviewTemp) {
  if (!/^ag-[\w-]{16}$/.test(record.name)) deny('临时目录记录无效');
  const path=join(reviewBase(),record.name);
  const info=lstatSync(path,{throwIfNoEntry:false});
  if (!info) return;
  if (!info.isDirectory() || info.dev!==record.dev || info.ino!==record.ino ||
      info.uid!==process.getuid?.() || (info.mode & 0o077) || realpathSync(path)!==path)
    deny('临时目录已被替换');
  return path;
}
export function openReviewTemp(store:WorkspaceStateStore,taskId:string,source:string) {
  const base=reviewBase(), root=realpathSync(source);
  if (base===root || base.startsWith(root+sep)) deny('临时目录必须位于项目之外');
  const key='reviewTemp:'+taskId;
  const record=store.getSetting<ReviewTemp>(key);
  const prior=record && reviewPath(record);
  if (prior) return prior;
  const path=mkdtempSync(join(base,'ag-'+randomBytes(5).toString('hex')));
  const {dev,ino}=lstatSync(path);
  store.setSetting(key,{name:basename(path),dev,ino});
  return path;
}

// Files are opt-in, immutable snapshots, shared only for the life of this goal.
// A hash identifies bytes. The supplied source version is evidence, not approval.
const buildKey=(t:StoredTask)=>'builds:'+JSON.stringify([t.waveId,t.projectId,t.projectEpoch]);
type Build = {name:string; taskId:string; revision:number; versionRef:string; sha256:string; bytes:number; path:string};
export function buildDirectory(store:WorkspaceStateStore,t:StoredTask) {
  return openScratch(store,buildKey(t),store.getProject(t.projectId)!.rootDir);
}

export function sharedBuilds(store:WorkspaceStateStore,t:StoredTask) {
  return (store.getSetting<Build[]>(buildKey(t))??[]).filter(b=>{
    const source=store.getTask(b.taskId);
    return source?.revision===b.revision && ['running','succeeded','waiting_dependency','pending','ready'].includes(source.status) && existsSync(b.path);
  });
}

export function taskFile(store:WorkspaceStateStore,t:StoredTask,file:string) {
  if (!file || isAbsolute(file) || file.includes('\\') ||
      file.split(sep).some((p,i)=>!p||(p.startsWith('.') && !(i===0 && p==='.local')))) deny('请给出当前工作目录内的文件相对路径');
  const project=store.getProject(t.projectId)!;
  const base=t.repoWrite===false ? openScratch(store,t.taskId,project.rootDir) :
    writeRoot(store,store.getPrincipal(t.assignee)!,t);
  if (!base || t.status!=='running'||t.readOnly || project.status!=='active' || project.epoch!==t.projectEpoch)
    deny('仅执行中的可写任务能共享自己的构建文件');
  const input=join(realpathSync(base),file);
  const stat=lstatSync(input);
  if (!stat.isFile() || stat.nlink!==1 || realpathSync(input)!==input) deny('请提供普通文件，不支持链接');
  return {input,stat};
}

export async function shareBuild(store:WorkspaceStateStore,t:StoredTask,file:string,versionRef:string,signal?:AbortSignal) {
  if (!versionRef.trim() || versionRef.length>160) deny('请给出源码版本 versionRef');
  const {input,stat}=taskFile(store,t,file);
  const folder=buildDirectory(store,t);
  const tmp=join(folder,'.'+randomUUID());
  const sha=createHash('sha256');
  const fd=await open(input,constants.O_RDONLY|constants.O_NOFOLLOW);
  const opened=await fd.stat();
  if (stat.ino!==opened.ino || stat.dev!==opened.dev || stat.size!==opened.size) {
    await fd.close();
    deny('构建文件已变化');
  }
  const reader=fd.createReadStream();
  reader.on('data',data=>sha.update(data));
  try {
    await pipeline(reader,createWriteStream(tmp,{flags:'wx',mode:0o400}),{signal});
    const sha256=sha.digest('hex');
    const name=basename(input);
    const path=join(folder,sha256+'-'+name);
    const now=store.getTask(t.taskId);
    if (now?.status!=='running'||now.revision!==t.revision||now.assignee!==t.assignee ||
        store.getWave(t.waveId)?.cancelledByUser || stat.size!==lstatSync(tmp).size) deny('任务或文件已改变，请重新确认');
    try { linkSync(tmp,path); } catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
    const record={taskId:t.taskId,revision:t.revision,name,path,sha256,versionRef,bytes:stat.size};
    const entries=store.getSetting<Build[]>(buildKey(t))??[];
    if (!entries.some(b=>b.path===path && b.taskId===t.taskId && b.revision===t.revision && b.versionRef===versionRef))
      store.setSetting(buildKey(t),[...entries,record]);
    return record;
  } finally { await fd.close(); if (existsSync(tmp)) unlinkSync(tmp); }
}

export function cleanScratch(store: WorkspaceStateStore, waveId: string) {
  const done=['succeeded','partial_success','cancelled','failed'].includes(store.getWave(waveId)?.status??'') &&
    !interruptedOwner(store,waveId);
  const ids=new Set<string>();
  for (const t of store.listTasks({waveId})) {
    if (done) ids.add(buildKey(t));
    if (['succeeded','cancelled','failed','timed_out'].includes(t.status)) {
      if (t.repoWrite===false) ids.add(t.taskId);
      if (t.readOnly) {
        const key='reviewTemp:'+t.taskId;
        const record=store.getSetting<ReviewTemp>(key);
        if (record) try {
          const path=reviewPath(record);
          if (path) rmSync(path,{recursive:true,force:true});
          store.setSetting(key,undefined);
        } catch {
          store.appendEvent('task.scratch_cleanup_failed',{taskId:t.taskId,waveId});
        }
      }
    }
  }
  for (const taskId of ids) {
    if (taskId.startsWith('builds:')) store.setSetting(taskId,undefined);
    const {base,id} = location(store,taskId);
    try {
      if (existsSync(base) && lstatSync(base).isDirectory()) rmSync(join(base,id),{recursive:true,force:true});
    } catch {
      store.appendEvent('task.scratch_cleanup_failed',{taskId,waveId});
    }
  }
}
