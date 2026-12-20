import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { deny } from '../support.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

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

export function cleanScratch(store: WorkspaceStateStore, waveId: string) {
  for (const task of store.listTasks({waveId})) {
    if (task.repoWrite !== false || !['succeeded','cancelled','failed','timed_out'].includes(task.status)) continue;
    const {base,id} = location(store,task.taskId);
    try {
      if (existsSync(base) && lstatSync(base).isDirectory()) rmSync(join(base,id),{recursive:true,force:true});
    } catch {
      store.appendEvent('task.scratch_cleanup_failed',{taskId:task.taskId,waveId});
    }
  }
}
