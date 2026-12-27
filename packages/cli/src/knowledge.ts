#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { exchangeAdmin, exchangeHelp } from './exchange.js';
import { ExchangeStore, exchangeServer, KnowledgeStore, knowledgeServer } from '@agora/core/knowledge';
import { LibraryIdSchema, LibraryRegistrySchema } from '@agora/protocol';

// Membership and archive export require filesystem administration on the host.
// A member file is scoped to an origin and a library. Never print its token.
const help = [
  exchangeHelp,
  'agora-knowledge libraries <state>',
  'agora-knowledge verify <state> [library]',
  'agora-knowledge init <state> <library> [private]',
  'agora-knowledge history|token|members <state> <library>',
  'agora-knowledge export <state> <library> <revision> <new-directory>',
  'agora-knowledge export-project <state> <library> <archived-revision> <new-directory>',
  'agora-knowledge grant <state> <library> <member> contributor|reviewer|admin <origin> <new-key-file>',
  'agora-knowledge role <state> <library> <member> contributor|reviewer|admin',
  'agora-knowledge revoke <state> <library> <member>',
  'agora-knowledge serve <state> [port]',
  'agora-knowledge submit|admit <key-file> <proposal.json>',
  'agora-knowledge queue <key-file> [page]',
  'agora-knowledge show <key-file> <proposal-id>',
  'agora-knowledge approve|reject|withdraw <key-file> <proposal-id> <fingerprint> <reason>',
].join('\n');
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function checkOrigin(id: string, origin: string) {
  if (!LibraryRegistrySchema.safeParse({version:1,sources:[{id,origin}]}).success)
    throw new Error('知识库 ID 或服务地址无效');
}

async function memberCommand([action,file,id,hash,reason,...extra]: string[]) {
  if (!file || extra.length) throw new Error(help);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4096 || stat.mode & 0o077) throw new Error('个人凭证应为 0600 普通文件');
  const credential = JSON.parse(readFileSync(file,'utf8'));
  checkOrigin(credential.sourceId,credential.origin);
  const {origin,sourceId,token} = credential;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('个人凭证格式错误');
  let suffix = '', body: string | undefined;
  if (action === 'queue') {
    if (hash || (id && !/^\d{1,6}$/.test(id))) throw new Error(help);
    if (id) suffix = '?page=' + id;
  } else if (action === 'submit' || action === 'admit') {
    if (!id || hash || lstatSync(id).size > 1100*1024) throw new Error(help);
    body = readFileSync(id,'utf8');
  } else {
    if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new Error(help);
    suffix = '/' + id;
    if (action !== 'show') {
      if (!hash || !reason) throw new Error(help);
      body = JSON.stringify({action,fingerprint:hash,reason});
    } else if (hash) throw new Error(help);
  }
  const res = await fetch(origin + '/v1/libraries/' + sourceId + (action === 'admit' ? '/admissions' : '/proposals' + suffix),{
    method:body === undefined?'GET':'POST', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{authorization:'Bearer ' + token,'content-type':'application/json'}, body,
  });
  if (!res.ok) {
    // A proxy or a denied request may only have an HTTP status.
    const error = await res.json().catch(()=>null) as {message?:string}|null;
    throw new Error(error?.message || '知识服务返回 HTTP ' + res.status);
  }
  print(await res.json());
}

function admin([action, directory, id, arg, target, origin, keyFile, ...extra]: string[]) {
  if (!action || action === '--help' || action === 'help') return console.log(help);
  if (!directory || extra.length || (action !== 'grant' && origin)) throw new Error(help);
  const home = resolve(directory);
  const path = join(home, 'knowledge.sqlite');
  if (action === 'serve') {
    const port = Number(id ?? 8789);
    if (arg || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(help);
    const exchange = join(home,'exchange.sqlite');
    const active = existsSync(exchange);
    if (active && !lstatSync(exchange+'.purges').isFile()) throw new Error('缺少清除清单');
    if (!lstatSync(active ? exchange : path).isFile()) throw new Error('请先初始化知识库');
    const store = active ? new ExchangeStore(exchange) : new KnowledgeStore(path);
    if (store instanceof KnowledgeStore) void store.reviews;
    const container = process.env.AGORA_KNOWLEDGE_CONTAINER === '1';
    const ui = container ? '/srv/public' : join(dirname(realpathSync(process.argv[1]!)), '..', 'knowledge-ui');
    const server = store instanceof ExchangeStore ? exchangeServer(store,home,ui) : knowledgeServer(store, home, ui);
    server.on('close', () => store.close());
    const host = container ? '0.0.0.0' : '127.0.0.1';
    server.listen(port, host, () => console.log('Listening on ' + host + ':' + port));
    const stop = () => server.close();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }
  if (existsSync(join(home,'exchange.sqlite')) && !['libraries','verify','history','members','export','export-project'].includes(action))
    throw new Error('已切换到条目服务，原库只读');
  if (action === 'libraries' && !id) {
    if (!lstatSync(path).isFile()) throw new Error('知识库不存在');
    const store = new KnowledgeStore(path, true);
    try { return print(store.libraries()); } finally { store.close(); }
  }
  if (action === 'verify' && !arg) {
    if (id && !LibraryIdSchema.safeParse(id).success) throw new Error(help);
    if (!lstatSync(path).isFile()) throw new Error('知识库不存在');
    const store = new KnowledgeStore(path, true);
    try { return print(store.verifyAll(id)); } finally { store.close(); }
  }
  if (!id || !LibraryIdSchema.safeParse(id).success) throw new Error(help);
  if (action === 'token' && !arg) {
    const tokens = join(home, 'tokens');
    mkdirSync(tokens, {recursive: true, mode: 0o700});
    writeFileSync(join(tokens, id), randomBytes(32).toString('base64url') + '\n', {flag: 'wx', mode: 0o600});
    console.log('已写入 tokens/' + id);
    return;
  }
  if (!['init','history','export','export-project','grant','role','revoke','members'].includes(action)) throw new Error(help);
  if (action === 'init') mkdirSync(home, {recursive:true, mode:0o700});
  else if (!lstatSync(path).isFile()) throw new Error('知识库不存在');
  const store = new KnowledgeStore(path, action === 'history' || action === 'export' || action==='export-project');
  try {
    if (action === 'init' && (!arg || arg==='private')) return print(store.initialize(id,arg==='private'));
    if (action === 'history' && !arg) return print(store.history(id));
    if (action === 'members' && !arg) return print(store.reviews.members(id));
    if (action === 'revoke' && arg && !target) {
      store.reviews.revoke(id,arg);
      return print({sourceId:id,revoked:arg});
    }
    if (!arg || !target) throw new Error(help);
    if (action === 'role') {
      store.reviews.setRole(id,arg,target);
      return print({sourceId:id,member:arg,role:target});
    }
    if (action === 'grant' && origin && keyFile) {
      checkOrigin(id,origin);
      const token = store.reviews.grant(id,arg,target);
      try {
        writeFileSync(keyFile, JSON.stringify({sourceId:id,member:arg,role:target,origin,token}) + '\n',
          {flag:'wx',mode:0o600});
      } catch (error) { store.reviews.revoke(id,arg); throw error; }
      return print({sourceId:id,member:arg,role:target});
    }
    if (action==='export-project') {
      const raw=new Map(store.export(id,Number(arg)).map(f=>[f.path,f.bytes]));
      const data=raw.get('knowledge/archive/manifest.json');
      if(!data)throw new Error('该修订没有项目原件');
      const archive=JSON.parse(data.toString());
      mkdirSync(target,{mode:0o700});
      for(const {path,archived,sha256,mode} of archive.raw) {
        if(typeof path!=='string'|| !/^(?:\.agora\/knowledge|docs\/knowledge|knowledge)\//.test(path)||
          path.split('/').some(part=>!part||['.','..','.git'].includes(part)||part.includes('\\')))throw new Error('归档路径无效');
        const bytes=raw.get(archived);
        if(!bytes||createHash('sha256').update(bytes).digest('hex')!==sha256)throw new Error('原件摘要不一致');
        const dest=join(target,path);
        mkdirSync(dirname(dest),{recursive:true,mode:0o700});
        writeFileSync(dest,bytes,{flag:'wx',mode:mode==='755'?0o700:0o600});
      }
      return print({sourceId:id,commit:archive.commit,files:archive.raw.length});
    }
    if (action === 'export') {
      const files = store.export(id, Number(arg));
      mkdirSync(target, {mode: 0o700});
      for (const file of files) {
        const dest = resolve(target, file.path);
        if (!dest.startsWith(resolve(target) + '/')) throw new Error('导出路径错误');
        mkdirSync(dirname(dest), {recursive: true, mode: 0o700});
        writeFileSync(dest, file.bytes, {flag: 'wx', mode: 0o600});
      }
      return print({sourceId:id,files:files.length});
    }
    throw new Error(help);
  } finally { store.close(); }
}

process.umask(0o077);
const args = process.argv.slice(2);
async function main() {
  if (args[0] === 'exchange') return print(await exchangeAdmin(args.slice(1)));
  if (['queue','show','submit','admit','approve','reject','withdraw'].includes(args[0]!)) return memberCommand(args);
  admin(args);
}
main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
