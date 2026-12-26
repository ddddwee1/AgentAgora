import type { LibraryMount } from '@agora/protocol';
import { conflict, invalid, deny } from '../support.js';
import { localBytes, localRoot } from '../library-files.js';
import { localSnapshot } from './cache.js';
import { digest, isArticle, isText } from './snapshot.js';
import { findSecrets } from './secrets.js';

export type Change = {path:string; before:string|null; content:string|null};
export type Material = {
  sourceId:string; origin:string; base:string; ref:string; changes:Change[];
  proposal?: {id:string; fingerprint:string; author:string; title:string};
};
const extraUnsafe: readonly [string, RegExp][] = [
  ['本机临时路径', /\/private\/var\/[^\s]+/g],
  ['本机路径', /[a-z]:\\Users\\[^\s]+/gi],
  ['堆栈日志', /^Traceback \(most recent call last\)/gm],
  ['原始日志', /^(?:stdout|stderr|raw log):\s*$/gim],
];

export function knowledgeIssues(path:string, text:string): string[] {
  const found = new Map<number, string>();
  for (const item of findSecrets(path, text)) {
    const match = /^第 (\d+) 行（(.+)）$/.exec(item);
    if (match) found.set(Number(match[1]), match[2]!);
  }
  for (const [kind, pattern] of extraUnsafe) {
    for (const { index } of text.matchAll(pattern)) {
      const line = text.slice(0, index).split('\n').length;
      if (!found.has(line)) found.set(line, kind);
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([line, kind]) => `第 ${line} 行（${kind}）`);
}

export const unsafeKnowledge = (path:string, text:string) => knowledgeIssues(path,text).length > 0;

export function checkMaterial(material: Material, includeBefore = false) {
  for (const [index, change] of material.changes.entries()) {
    const issues = [
      ...knowledgeIssues(change.path, change.path).map(i => '路径 ' + i),
      ...(change.content !== null ? knowledgeIssues(change.path, change.content) : []),
      ...(includeBefore && change.before !== null ? knowledgeIssues(change.path, change.before).map(i => '原文 ' + i) : []),
    ];
    if (issues.length)
      deny('第 '+(index+1)+' 篇（'+change.path+'）含疑似凭据、本机路径或原始日志：'+issues.slice(0,3).join('、')+'，请先脱敏');
  }
  if (material.proposal) {
    const titleIssues = knowledgeIssues('proposal', material.proposal.title);
    if (titleIssues.length) deny('提案标题含疑似私密信息（'+titleIssues.slice(0,2).join('、')+'），请先脱敏');
  }
}

// The content key is stable across submission. A server fingerprint also
// includes the author, title and serialization order and cannot replace it.
export function material(source:LibraryMount, base:string, changes:Change[], proposal?:Material['proposal']): Material {
  if (!/^[a-f0-9]{64}$/.test(base) || !changes.length || changes.length>64 ||
      new Set(changes.map(c=>c.path)).size!==changes.length) invalid('INVALID_MATERIAL','请指定 1 到 64 篇不同的文档');
  changes.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const parts = changes.map(({path,content,before})=>{
    if (!isArticle(path) || [content,before].some(v=>v!==null && typeof v!=='string')) invalid('INVALID_MATERIAL','文档格式不正确');
    return [path,content===null?'delete':'set',content===null?null:digest(content)];
  });
  const ref = digest(JSON.stringify([source.origin,source.id,base,parts]));
  return {sourceId:source.id,origin:source.origin,base,changes,ref,proposal};
}

export function proposalMaterial(source:LibraryMount, item:Record<string,unknown>) {
  const {source:src,base,changes,id,fingerprint,author,title,description}=item;
  const payload = Array.isArray(changes) ? JSON.stringify(changes.map(({path,content})=>({path,content}))) : '';
  const desc = typeof description === 'string' && description ? description : undefined;
  const expected = digest(JSON.stringify(desc ? [src,author,base,title,payload,desc] : [src,author,base,title,payload]));
  if (src!==source.id || typeof base!=='string' || !Array.isArray(changes) || typeof id!=='string' ||
      typeof fingerprint!=='string' || typeof author!=='string' || typeof title!=='string' ||
      expected!==fingerprint)
    invalid('INVALID_MATERIAL','提案信息不完整');
  return material(source,base,changes,{id,fingerprint,author,title});
}

export function deleteMaterial(home:string, source:LibraryMount, paths:unknown) {
  if (!Array.isArray(paths) || !paths.length || paths.length>64 ||
      paths.some(p=>typeof p!=='string' || !isArticle(p))) invalid('INVALID_LIBRARY_PATH','请指定要删除的 knowledge/文档.md');
  const copy=localSnapshot(home,source);
  if (!copy) invalid('NO_SNAPSHOT','请先同步目标知识库');
  try {
    const edits:Change[]=paths.map(path=>{
      const old=copy.manifest.articles.find(a=>a.path===path);
      if (!old) invalid('INVALID_LIBRARY_PATH','当前本机快照中不存在 '+path);
      return {path,before:copy.read(old).toString(),content:null};
    });
    return material(source,copy.manifest.version,edits);
  } finally { copy.close(); }
}

export async function draftMaterial(home:string,source:LibraryMount,rootDir:string,paths:unknown,signal:AbortSignal) {
  if (!Array.isArray(paths) || !paths.length || paths.length>64 ||
      paths.some(p=>typeof p!=='string' || !isArticle(p))) invalid('INVALID_LIBRARY_PATH','请指定 .agora/ 下的 knowledge/文档.md');
  const root = await localRoot(rootDir);
  if (!root) invalid('NO_DRAFT','未找到项目草稿目录 .agora/');
  const edits:Change[]=[];
  let bytesRead=0;
  for(const path of paths) {
    const bytes=await localBytes(root,path,signal);
    if (!isText(bytes) || (bytesRead+=bytes.length)>1024*1024) invalid('INVALID_PROPOSAL','草稿总计应为 1 MiB 以内 UTF-8 文本');
    edits.push({path,content:bytes.toString(),before:null});
  }
  const copy=localSnapshot(home,source);
  if(!copy) invalid('NO_SNAPSHOT','请先同步目标知识库');
  try {
    for (const change of edits) {
      const old=copy.manifest.articles.find(a=>a.path===change.path);
      if (old) change.before=copy.read(old).toString();
    }
    return material(source,copy.manifest.version,edits);
  } finally {copy.close();}
}

export function assertRef(expected:unknown, actual:string) {
  if (expected!==undefined && actual!==expected) conflict('STALE_MATERIAL','材料或基版本已改变，请重新评审');
}
