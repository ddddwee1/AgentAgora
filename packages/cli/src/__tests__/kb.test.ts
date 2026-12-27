import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgoraOrchestrator } from '@agora/core';
import { ExchangeStore, exchangeServer } from '@agora/core/knowledge';
import { AgoraDaemonClient, AgoraDaemonServer } from '@agora/daemon';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../commands.js';
import { parseFlags, parseLine, toArgv } from '../arguments.js';
import { kbRequest } from '../kb.js';
import { remoteArgs } from '../tui/remote.js';
import { commandReceipt } from '../tui/results.js';

const typed = (line:string,remote=false) => {
  const args=parseLine(line);
  const {positionals,flags}=parseFlags(toArgv(remote ? remoteArgs(args) : args,['--socket','mock','--workspace','demo']));
  return kbRequest(positionals,flags,remote);
};

describe('kb in the CLI and in the TUI',()=>{
  it('reads the selected file locally, only passing its text and metadata through workspace.library',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'agora-kb-cli-'));
    const file=join(dir,'article draft.md');
    writeFileSync(file,'## 结论\n\n    preserve indentation\n');
    const connect=vi.spyOn(AgoraDaemonClient.prototype,'connect').mockResolvedValue();
    const rpc=vi.spyOn(AgoraDaemonClient.prototype,'request').mockResolvedValue({id:'new',rev:1});
    onTestFinished(()=>{connect.mockRestore();rpc.mockRestore();rmSync(dir,{recursive:true,force:true});});
    const exec = async (line:string,operator?:string)=>{
      let out='',err='';
      const code=await runCli(toArgv(parseLine(line),['--socket','mock','--workspace','demo']),
        {operator,stdout:v=>out+=v,stderr:v=>err+=v});
      return {out,err,code};
    };
    const create='kb edit --file "'+file+'" --title "新 结论" --scope "v1 only" --tags tested,method --local-only';
    const saved=await exec(create);
    expect(saved.code).toBe(0);
    expect(JSON.parse(saved.out)).toEqual({id:'new',rev:1});
    expect(rpc).toHaveBeenCalledWith('workspace.library',expect.objectContaining({
      workspaceId:'demo',exchange:true,action:'write',title:'新 结论',expected:0,scope:'v1 only',tags:['tested','method'],
      content:'## 结论\n\n    preserve indentation\n',localOnly:true,
    }));
    expect(JSON.stringify(rpc.mock.calls)).not.toContain(file);
    expect(typed('kb edit new --file "'+file+'" --expected 1 --shareable')).toMatchObject({id:'new',expected:1,localOnly:false});
    expect(typed('kb edit old --file "'+file+'" --expected 0 --base 5')).toMatchObject({id:'old',base:5,expected:0});
    expect((await exec(create,'remote:viewer')).err).toMatch(/Remote/);
    expect((await exec(create+' --shareable')).code).toBe(1);
    symlinkSync(file,join(dir,'link'));
    expect((await exec('kb edit --title x --file "'+join(dir,'link')+'"')).code).toBe(1);
    writeFileSync(file,Buffer.alloc(131073));
    expect((await exec(create)).err).toMatch(/128 KiB/);
    writeFileSync(file,Buffer.from([0xff]));
    expect((await exec(create)).code).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('keeps versions, pending drafts, confirmations and administration distinct',()=>{
    expect(typed('kb push')).toMatchObject({action:'pending'});
    expect(typed('kb push a --expected 4 --merge b --merge-base 7 --op op1 --confirm abc')).toMatchObject({
      action:'push',id:'a',expected:4,merge:'b',mergeBase:7,op:'op1',confirm:'abc',
    });
    expect(typed('kb receipt op1')).toMatchObject({action:'receipt',op:'op1'});
    expect(typed('kb feedback a tested --hardware cpu')).toMatchObject({action:'feedback',id:'a',vote:'tested',hardware:'cpu'});
    expect(typed('kb report b sensitive')).toMatchObject({action:'report',reason:'sensitive'});
    expect(typed('kb withdraw a --base 8')).toMatchObject({action:'withdraw',id:'a',base:8});
    expect(typed('kb admin rollback a --version 2 --base 3')).toMatchObject({command:'rollback',id:'a',base:3,version:2});
    expect(typed('kb admin transfer a --to bob --base 4')).toMatchObject({command:'transfer',to:'bob',id:'a'});
    expect(typed('kb admin list')).toMatchObject({command:'list'});
    expect(typed('kb pull')).toMatchObject({action:'pull'});
  });

  it.each(['push a','push a --expected 1 --merge b','push --confirm abc','edit d --file file --expected 0',
    'admin purge a','admin transfer a --base 3','admin undo a --base 1 --to b','show a --limit -1','show a --scope private',
    'search x --file f','feedback x tested --hardware internalHost','report a "host x"','push a --expected 1 --confirm xyz',
    'push a --expected 1 --merge b --merge-base 2 --accept x','edit --file f --title t --kind correction'])('rejects incomplete or inconsistent %s',line=>{
    expect(()=>typed('kb '+line)).toThrow();
  });

  it('preserves the selected version across long pages and keeps explicit JSON lossless',()=>{
    const raw=JSON.stringify({id:'a',ref:'kb:aa',title:'标题',content:'段落',nextOffset:992,scope:'v1',rev:1});
    const cmd=parseLine('kb show agora://old/a#section --scope shared --project p');
    const formatted=commandReceipt(cmd,raw);
    expect(formatted).toContain('段落');
    const next=formatted.slice(formatted.indexOf('/kb ')+1);
    expect(typed(next)).toMatchObject({action:'read',id:'a',scope:'shared',projectId:'p',offset:992,ref:'kb:aa'});
    expect(commandReceipt([...cmd,'--json'],raw)).toBe(raw);
    const preview=commandReceipt(['kb','push'],JSON.stringify({preview:{op:'test',confirm:'hash',method:'POST',path:'/v1/entries',body:{content:'draft'}}}));
    expect(preview).toContain('尚未发送');
    expect(preview).toContain('draft');
    expect(preview).toContain('--op test --confirm hash');
    const pending=commandReceipt(['kb','pending'], JSON.stringify({requests:[
      {phase:'preview',action:'push',id:'item-a',path:'/v1/entries',op:'op1',expected:4,confirm:'hash',body:{content:'text'}},
      {phase:'sending',action:'push',id:'item-b',path:'/v1/entries',op:'op2'},
    ]}));
    expect(pending).toContain('本机修订 4');
    expect(pending).toContain('--op op1 --confirm hash');
    expect(pending).toContain('/kb receipt op2');
    expect(commandReceipt(['kb','search'],JSON.stringify({hits:[{id:'b',title:'题',version:1,ref:'kb:ab'}]}))).toContain('/kb show "b" --ref kb:ab');
  });

  it('restricts Remote to shared reads, even with reordered flags',()=>{
    expect(typed('kb search words here --limit 5 --tag foo',true)).toMatchObject({query:'words here',exchange:true,limit:5,tag:'foo',remoteRead:true});
    expect(typed('kb show x --ref kb:r --offset 10',true)).toMatchObject({id:'x',action:'read',offset:10,remoteRead:true});
    for(const line of ['--project p edit x','pull','admin list','history a','list','pending','receipt op','push','feedback a useful','report b spam',
      'withdraw x --base 1','show x --file private.md','show x --scope project','--project p push --expected 1']) {
      expect(()=>typed('kb '+line,true)).toThrow();
    }
  });
});

it('runs kb through the daemon, confirms only the chosen revision and reads shared pages offline',async()=>{
  const home=mkdtempSync(join(tmpdir(),'kb-'));
  const socketPath=join(home,'d.sock');
  vi.stubEnv('AGORA_HOME',home);
  const org=new AgoraOrchestrator({workspaceId:'demo',dbPath:join(home,'workspace.sqlite'),providers:{}});
  const daemon=new AgoraDaemonServer({socketPath});
  const store=new ExchangeStore(join(home,'exchange.sqlite'));
  const server=exchangeServer(store,home);
  onTestFinished(async()=>{
    await daemon.stop();
    await org.shutdown();
    if(server.listening) server.close();
    store.close();
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  });
  const token=randomBytes(32).toString('base64url');
  store.grant('member','member',token);
  store.grant('maintainer','admin',randomBytes(32).toString('base64url'));
  store.seed('maintainer',[{id:'joined',title:'Anchor',content:'Intro\n## Combined\nText',scope:'',kind:'article',tags:[],
    aliases:['agora://legacy/old','agora://legacy/old#before#combined']}]);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  if(!addr || typeof addr==='string') throw new Error('expected a local port');
  mkdirSync(join(home,'operator'),{mode:0o700});
  writeFileSync(join(home,'operator','exchange.json'),JSON.stringify({
    origin:'http://127.0.0.1:'+addr.port,account:'member',token,policy:'ask',
  }),{mode:0o600});
  org.boot();
  daemon.registerWorkspace(org);
  await daemon.start();
  const run=async(line:string,remote=false,fail=false)=>{
    let out='',err='';
    const args=parseLine(line.startsWith('library ') ? line : 'kb '+line);
    const code=await runCli(toArgv(args,['--workspace','demo','--socket',socketPath]),{
      stdout:v=>out+=v,stderr:v=>err+=v,operator:remote?'remote:test':undefined,
    });
    expect(code,err).toEqual(fail?1:0);
    expect(out).not.toContain(token);
    return fail?err:JSON.parse(out);
  };
  const file=join(home,'draft.md');
  writeFileSync(file,'record term and example');
  await run('pull');
  for (const command of ['library read','show']) {
    const section=await run(command+' agora://legacy/old#before');
    expect(section).toMatchObject({id:'joined',anchor:'combined',content:'## Combined\nText'});
  }
  const draft=await run('edit --file '+file+' --title Example');
  const push='push '+draft.id+' --expected '+draft.rev;
  const {preview}=await run(push);
  expect(preview.body.content).toBe('record term and example');
  expect((await run('pending')).requests[0].phase).toBe('preview');
  expect((await run('search example',true)).hits).toHaveLength(0);
  const edited=await run('edit '+draft.id+' --file '+file+' --expected 1 --title Updated');
  await run(push+' --op '+preview.op+' --confirm '+preview.confirm,false,true);
  const fresh='push '+draft.id+' --expected '+edited.rev;
  const {preview:next}=await run(fresh);
  const sent=await run(fresh+' --op '+next.op+' --confirm '+next.confirm);
  expect(sent).toMatchObject({version:1,op:next.op});
  expect((await run('push')).drafts).toHaveLength(0);
  expect((await run('receipt '+next.op)).id).toBe(sent.id);
  await run('edit '+sent.id+' --expected 0 --base 1 --file '+file+' --title mydraft --local-only');
  expect((await run('show '+sent.id)).title).toBe('mydraft');
  expect((await run('show '+sent.id,true)).title).toBe('Updated');
  expect((await run('show '+sent.id+' --scope shared')).title).toBe('Updated');
  await run('push '+sent.id+' --expected 1',false,true);
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const first=await run('show '+sent.id+' --limit 6 --scope shared');
  const second=await run('show '+sent.id+' --offset '+first.nextOffset+' --ref '+first.ref+' --scope shared');
  expect(first.content+second.content).toBe('record term and example');
});
