import { randomBytes } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { ExchangeStore, exchangeContext, importPrivate, validId, type Seed } from '@agora/core/knowledge';

export const exchangeHelp = [
  'agora-knowledge exchange init|status|restore <state>',
  'agora-knowledge exchange backup <state> <new-dir>',
  'agora-knowledge exchange user add <state> <name> member|admin <origin> <new-key-file>',
  'agora-knowledge exchange user list <state>',
  'agora-knowledge exchange user revoke|quarantine <state> <name>',
  'agora-knowledge exchange seed <state> <owner> <shared.json>',
  'agora-knowledge exchange private <workspace> <project> <private.json>',
].join('\n');

function fromFile(file: string): Seed[] {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('请检查导入文件');
  const rows = JSON.parse(readFileSync(file,'utf8'));
  if (!Array.isArray(rows)) throw new Error('需要条目数组');
  return rows;
}

function importLocal(workspace: string, project: string, file: string) {
  if (!validId(workspace) || !validId(project)) throw new Error('需要工作区与项目标识');
  const home = resolve(process.env.AGORA_HOME || join(homedir(),'.agora'));
  const db = new DatabaseSync(join(home,'workspaces',workspace,'state.sqlite'), {readOnly:true});
  try {
    const row = db.prepare("SELECT epoch FROM projects WHERE workspace_id=? AND project_id=? AND status='active'").get(workspace,project);
    if (!row) throw new Error('没有该工作区的活动项目');
    const ctx = exchangeContext({home,workspace,project,projectEpoch:Number(row.epoch),operator:true,
      agent:false,guard:()=>{},signal:AbortSignal.timeout(30000)});
    return importPrivate(ctx,fromFile(file));
  } finally { db.close(); }
}

async function saveBackup(home: string, target: string) {
  mkdirSync(target, {mode:0o700});
  // Copy the independent purge ledger last. A restore must still use its newest live copy.
  for (const name of ['exchange.sqlite','exchange.sqlite.purges']) {
    const db = new DatabaseSync(join(home,name),{readOnly:true});
    const path = join(target,name);
    try { await backup(db,path); } finally { db.close(); }
    const verified = new DatabaseSync(path,{readOnly:true});
    try {
      if (verified.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
        throw new Error('备份完整性检查失败');
    } finally { verified.close(); }
  }
  return {backup:target,verified:true};
}

export async function exchangeAdmin(args: string[]) {
  const user = args[0] === 'user';
  const [action,directory,name,role,origin,file,...extra] = user ? args.slice(1) : args;
  if (!directory || !action || extra.length || (user ? !['list','add','revoke','quarantine'].includes(action) :
      !['private','init','status','backup','seed','restore'].includes(action))) throw new Error(exchangeHelp);
  if (action === 'private' && name && role && !origin) return importLocal(directory,name,role);
  const state = resolve(directory);
  const path = join(state,'exchange.sqlite');
  if (action === 'init' && !name) {
    mkdirSync(state,{recursive:true,mode:0o700});
    if (existsSync(path)) throw new Error('知识服务已初始化');
  } else if (!existsSync(path) || !lstatSync(path).isFile() || !lstatSync(path+'.purges').isFile()) {
    throw new Error('需要已初始化的数据库及独立清除清单');
  }
  if (action === 'backup' && name && !role) return saveBackup(state,name);
  const store = new ExchangeStore(path);
  try {
    if ((action === 'init' || action === 'status') && !name) return store.stats();
    if (action === 'list' && !name) return store.members();
    if (action === 'restore' && !name) {
      store.restore();
      return store.stats();
    }
    if (action === 'quarantine' && name && !role) return store.quarantine(name);
    if (action === 'revoke' && name && !role) {
      store.revoke(name);
      return {revoked:name};
    }
    if (action === 'add' && name && (role === 'member'||role === 'admin') && origin && file) {
      if (!/^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1)(:\d+)?$/.test(origin) || new URL(origin).origin !== origin)
        throw new Error('请指定知识服务的 HTTPS 来源');
      const token = randomBytes(32).toString('base64url');
      writeFileSync(file,JSON.stringify({origin,account:name,policy:'allow',token})+'\n',{flag:'wx',mode:0o600});
      try { store.grant(name,role,token); }
      catch (err) { unlinkSync(file); throw err; }
      return {account:name,role};
    }
    if (action === 'seed' && name && role && !origin) return store.seed(name,fromFile(role));
    throw new Error(exchangeHelp);
  } finally { store.close(); }
}
