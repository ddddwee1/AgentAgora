import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from './orchestrator.js';
import { deny, invalid, required } from './support.js';

const sections = ['knowledge','tools','skills'];
const maxBytes = 128 * 1024;
const allowed = (part: string) => !!part && !part.startsWith('.') && !/[\\/\0]/.test(part) && part !== 'node_modules';

// Only local environment configuration selects the shared directory. Repository YAML
// cannot redirect a daemon read. Editing and executing files use the agent's own tools.
export function readLibrary(org: AgoraOrchestrator, args: Record<string,unknown>, actor?: AgentPrincipal) {
  const {store} = org;
  const caller = actor && org.policyGate.assertPrincipalActive(actor);
  const shared = args.scope === 'shared';
  if (args.scope != null && !shared && args.scope !== 'project') invalid('INVALID_SCOPE','请选择 project 或 shared');
  const projectId = String(args.projectId ?? caller?.projectId ?? '');
  if (caller?.projectId && projectId !== caller.projectId) deny('请选择自己的项目');
  const base = projectId ? required(store.getProject(projectId),'Project',projectId).rootDir : store.getSetting<string>('root');
  if (!shared && !base) invalid('MISSING_ROOT','需要项目目录');
  const root = shared ? resolve(process.env.AGORA_COMMONS_DIR || join(process.env.AGORA_HOME || join(homedir(),'.agora'),'commons'))
    : join(base!,'.agora');
  const location = shared ? {scope:'shared', root} : {scope:'project', projectId:projectId || undefined, root};
  const directory = (dir:string) => lstatSync(dir,{throwIfNoEntry:false})?.isDirectory();
  if (args.path !== undefined) {
    const path = String(args.path);
    const parts = path.split('/');
    if (!sections.includes(parts[0]!) || parts.length < 2 || !parts.every(allowed))
      invalid('INVALID_LIBRARY_PATH','需要 knowledge、tools 或 skills 下的相对文件名');
    let dir = root;
    for (const part of parts) {
      if (!directory(dir)) deny('资料目录不存在或为符号链接');
      dir = join(dir,part);
    }
    if (!lstatSync(dir,{throwIfNoEntry:false})?.isFile()) deny('只允许读取普通文件');
    const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) deny('资料必须是 128 KiB 以内的文本文件');
      const content = readFileSync(fd,'utf8');
      if (content.includes('\0')) deny('请用原生工具查看二进制文件');
      return {...location,path,content};
    } finally { closeSync(fd); }
  }
  const query = String(args.query ?? '').toLowerCase();
  const files: string[] = [];
  function visit(path:string) {
    const dir = join(root,path);
    if (!directory(dir)) return;
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      if (!allowed(entry.name) || entry.isSymbolicLink()) continue;
      const child = path + '/' + entry.name;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile() && child.toLowerCase().includes(query)) files.push(child);
    }
  }
  if (directory(root)) sections.forEach(visit);
  return {...location, files:files.sort().slice(0,200), total:files.length};
}
