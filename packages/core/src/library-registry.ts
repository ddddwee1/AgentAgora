import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { parseDocument, visit } from 'yaml';
import { LibraryRegistrySchema, type LibraryMount, type KnowledgePolicy } from '@agora/protocol';
import { conflict, invalid } from './support.js';

export const libraryHome = () => resolve(process.env.AGORA_HOME || join(homedir(), '.agora'));

// Presence selects the exchange even if the file is invalid. Never silently
// route a configured workspace back to a previous library on a config error.
export const exchangeEnabled = (home:string) =>
  !!lstatSync(join(home,'operator','exchange.json'),{throwIfNoEntry:false});

function badRegistry(): never {
  invalid('LIBRARY_CONFIG', '请检查本机 libraries.yaml 的版本、来源、可见范围及重复库名');
}

// A small operator-owned policy. Compare the bytes again just before returning
// data or updating a snapshot. No implicit directory discovery.
function policy(home: string) {
  let fd: number;
  try {
    fd = openSync(join(home, 'libraries.yaml'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    return badRegistry();
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) badRegistry();
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes) !== stat.size || !isUtf8(bytes)) badRegistry();
    return bytes.toString('utf8', 0, stat.size);
  } finally { closeSync(fd); }
}

export function libraryRegistry(home: string, workspace: string, project: string) {
  const raw = policy(home);
  const check = () => {
    if (policy(home) !== raw) conflict('LIBRARY_CHANGED', '共享库配置已改变，请重新搜索');
  };
  let sources: LibraryMount[] = [];
  let defaultCapture:boolean|undefined;
  let rules: KnowledgePolicy | undefined;
  if (raw !== undefined) {
    let doc: unknown;
    try {
      const document = parseDocument(raw, {uniqueKeys: true});
      if (document.errors.length || document.warnings.length) badRegistry();
      visit(document, { Node(_, node) {
        if (node.tag || ('anchor' in node && node.anchor)) badRegistry();
      }, Alias() { badRegistry(); } });
      doc = document.toJS({maxAliasCount: 0});
    }
    catch { return badRegistry(); }
    const parsed = LibraryRegistrySchema.safeParse(doc);
    if (!parsed.success) badRegistry();
    defaultCapture=parsed.data.defaults?.capture;
    rules = parsed.data.policies?.find(p=>p.workspace===workspace && p.project===project);
    sources = parsed.data.sources.filter(s => !s.access || s.access.some(grant =>
      grant.workspace === workspace && (!grant.projects || grant.projects.includes(project))));
  }
  sources=sources.filter(s=>!s.private || rules?.projectLibrary===s.id);
  return {sources, check, rules,capture:rules?.capture??defaultCapture??false,
    captureSource:rules?.capture!==undefined?'project':defaultCapture!==undefined?'defaults':'builtin'};
}
