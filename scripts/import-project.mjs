// Offline, repeatable project migration. The input repository is never modified.
// Every original Git path (including old mirrors and administrative files) is
// retained in the restricted archive, outside the HTTP article set.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { KnowledgeStore } from '../packages/core/dist/knowledge/store.js';
import { digest, isArticle } from '../packages/core/dist/knowledge/snapshot.js';
import { knowledgeIssues } from '../packages/core/dist/knowledge/material.js';

const [repo,out,source,prepared,...extra]=process.argv.slice(2);
if(!repo||!out||!source||extra.length) throw Error('node scripts/import-project.mjs <repository> <new-directory> <private-library> [reviewed-plan.json]');
process.umask(0o077);
const git=(...args)=>execFileSync('git',['--no-replace-objects','-C',resolve(repo),'-c','core.hooksPath=/dev/null',...args],
  {maxBuffer:32*1024*1024,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'}});
const paths=['knowledge','.agora/knowledge','docs/knowledge'];
const head=git('rev-parse','HEAD').toString().trim();
if(git('status','--porcelain','--',...paths).length || git('rev-parse','--is-shallow-repository').toString().trim()!=='false')
  throw Error('需要干净完整的项目知识历史');
const commits=git('rev-list','--reverse','--topo-order',head,'--',...paths).toString().trim().split('\n').filter(Boolean);
if(!commits.length||existsSync(out)) throw Error('需要原始知识记录和新的暂存目录');
mkdirSync(out,{mode:0o700});
const db=new KnowledgeStore(join(out,'knowledge.sqlite'));
const cached=new Map(), audit=[];
const id=db.identities.register(source,true);
let previous=null;
function publish(files,origin) {
  const m=db.publish(source,previous,[...files].map(([path,bytes])=>({path,bytes})),origin);
  const back=db.export(source,m.revision);
  if(back.length!==files.size||back.some(f=>!files.get(f.path)?.equals(f.bytes)))throw Error('导出不一致 '+origin);
  previous=m.version;
  return m;
}
try {
  for(const commit of commits){
    const files=new Map(), raw=[];
    const entries=git('ls-tree','-rz',commit,'--',...paths);
    if(!isUtf8(entries)) throw Error('需要 UTF-8 路径');
    for(const line of entries.toString().split('\0').filter(Boolean)) {
      const info=/^100(644|755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
      if(!info)throw Error('只迁移普通文件');
      const [,mode,oid,path]=info;
      if(!cached.has(oid)) {
        const bytes=git('cat-file','blob',oid);
        if(!isUtf8(bytes)||bytes.includes(0))throw Error('需要文本知识');
        const issues=knowledgeIssues(path,bytes.toString());
        if(issues.length)throw Error('需先核对私密内容 '+commit.slice(0,8)+' '+path+' '+issues.slice(0,3));
        cached.set(oid,bytes);
      }
      const bytes=cached.get(oid);
      const archived='knowledge/archive/'+Buffer.from(path).toString('base64url')+'.raw';
      files.set(archived,bytes);
      raw.push({path,mode,oid,archived,sha256:digest(bytes)});
      const card=path.replace(/^\.agora\//,'');
      if(commit===commits.at(-1) && isArticle(card) && !['knowledge/README.md','knowledge/index.md'].includes(card)){
        if(files.has(card) && !files.get(card).equals(bytes))throw Error('不同镜像需要人工核对 '+commit);
        files.set(card,bytes);
      }
    }
    const parents=git('show','-s','--format=%P',commit).toString().trim().split(' ').filter(Boolean);
    files.set('knowledge/archive/manifest.json',Buffer.from(JSON.stringify({commit,parents,raw})));
    const m=publish(files,'git/'+commit);
    audit.push({commit,revision:m.revision,version:m.version,articles:m.articles.length,files:raw.length});
  }
  if(prepared){
    const plan=JSON.parse(readFileSync(prepared,'utf8'));
    if(plan.head!==head||plan.sourceId!==source||!Array.isArray(plan.articles))throw Error('整理稿与迁移基线不匹配');
    const files=new Map();
    for(const item of plan.articles){
      if(!isArticle(item.path)||files.has(item.path)||digest(item.content)!==item.sha256||knowledgeIssues(item.path,item.content).length)
        throw Error('整理稿校验失败 '+item.path);
      files.set(item.path,Buffer.from(item.content));
    }
    const last=db.head(source);
    if(last.articles.some(a=>!files.has(a.path))) throw Error('项目卡缺失');
    const active=publish(files,'project/'+head);
    for(const a of last.articles)if(!active.articles.some(b=>b.id===a.id&&b.path===a.path))throw Error('稳定 ID 或路径发生变化');
  }
  const verified=db.verifyAll(source);
  const report={head,uid:id.uid,commits:commits.length,files:audit.reduce((n,m)=>n+m.files,0),objects:cached.size,verified};
  writeFileSync(join(out,'audit.json'),JSON.stringify({...report,audit},null,2)+'\n');
  console.log(JSON.stringify(report));
} finally {db.close();}
