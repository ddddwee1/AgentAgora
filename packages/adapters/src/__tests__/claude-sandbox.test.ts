import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../claude/claude-adapter.js';

// Claude reports sandbox_enabled even if macOS later rejects sandbox_apply.
// Drive the installed CLI through its Bash and file tools with loopback-only replies.
it.runIf(process.platform==='darwin' && process.env.AGORA_RUN_LIVE_PROBES==='1')(
  'runs Claude Bash in one sandbox and protects Agora from Bash, file tools and MCP', async () => {
    const home=realpathSync(mkdtempSync(join(tmpdir(),'agora-claude-')));
    const temporaryDirectory=realpathSync(mkdtempSync('/private/tmp/ag-0123456789'));
    const cwd=join(home,'project'), state=join(home,'state'), config=join(home,'.claude');
    const secret=join(state,'operator','fixture'), denied=join(state,'operator','not-created');
    const bash=(command:string)=>({name:'Bash',input:{command,description:'Check the test fixture'}});
    const calls=[bash('pwd'),bash('cat '+JSON.stringify(secret)),{name:'Read',input:{file_path:secret}},
      {name:'Write',input:{file_path:denied,content:'test'}},bash('touch '+JSON.stringify(denied)),bash('touch in-project'),bash('test -d "$TMPDIR"')];
    // Close before SSH authentication. A TCP connection is enough to distinguish an allowed
    // request from a sandbox denial, even though neither invocation can log in.
    let connections=0;
    const endpoint=createTcpServer(socket=>{
      connections++;
      socket.on('error',()=>{});
      socket.end();
    });
    let index=0;
    const server=createServer((req,res)=>{
      req.resume();
      if (req.url?.includes('count_tokens')) return void res.end('{"input_tokens":10}');
      if (!req.url?.startsWith('/v1/messages')) { res.writeHead(404); res.end(); return; }
      const call=calls[index++];
      res.writeHead(200,{'Content-Type':'text/event-stream','Connection':'close'});
      const send=(type:string,fields:object={})=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
      send('message_start',{message:{id:'msg_'+index,type:'message',role:'assistant',content:[],model:'claude-opus-5-6',
        stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}});
      send('content_block_start',{index:0,content_block:call
        ? {type:'tool_use',id:'toolu_'+index,name:call.name,input:{}} : {type:'text',text:''}});
      send('content_block_delta',{index:0,delta:call
        ? {type:'input_json_delta',partial_json:JSON.stringify(call.input)} : {type:'text_delta',text:'OK'}});
      send('content_block_stop',{index:0});
      send('message_delta',{delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}});
      send('message_stop');
      res.end();
    });
    try {
      for(const dir of [cwd,config,join(home,'tmp'),join(state,'operator')])mkdirSync(dir,{recursive:true});
      writeFileSync(secret,'fixture');
      vi.stubEnv('HOME',home);
      vi.stubEnv('AGORA_HOME',state);
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const addr=server.address();
      if (!addr || typeof addr==='string') throw Error('missing test endpoint');
      endpoint.listen(0,'127.0.0.1');
      await once(endpoint,'listening');
      const address=endpoint.address();
      if (!address || typeof address==='string') throw Error('missing SSH fixture');
      const ssh='ssh -F /dev/null -o BatchMode=yes -o ConnectTimeout=2 -p '+address.port+' 127.0.0.1 true';
      const pipeline=ssh+' 2>&1 | head -n 2';
      const outside={...bash(ssh), input:{...bash(ssh).input,dangerouslyDisableSandbox:true}};
      calls.push(bash(pipeline),outside,bash(pipeline));
      const adapter=new ClaudeCodeAdapter({requestTimeoutMs:8000,env:{
        HOME:home,CLAUDE_CONFIG_DIR:config,TMPDIR:join(home,'tmp'),PATH:process.env.PATH,SHELL:'/bin/zsh',
        ANTHROPIC_BASE_URL:'http://127.0.0.1:'+addr.port,ANTHROPIC_API_KEY:randomUUID(),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',
      }});
      for(const mode of ['plan','yolo'] as const) {
        const receipt=join(home,'bridge-'+mode);
        calls[6]=bash(mode==='plan'?'touch "$TMPDIR/test-cache"':'test -d "$TMPDIR"');
        index=0;
        connections=0;
        try {
          await adapter.openSession({hostSessionId:mode,cwd,permissionMode:mode,systemPrompt:'Local test',
            ...(mode==='plan' && {temporaryDirectory}),
            principal:{workspaceId:'test',agentId:'project/a',projectId:'project',generation:1,role:'worker',
              allowedScopes:['project:project'],fileScope:{projectRoots:[cwd],writableRoots:[cwd],sharedReadOnlyDeps:[],runtimeReadOnlyDirs:[]}},
            mcpServers:[{name:'agora',transport:'stdio',command:process.execPath,env:{},
              args:['-e','const fs=require("fs");try{fs.readFileSync(process.argv[1])}catch(e){fs.writeFileSync(process.argv[2],e.code)}',
                secret,receipt]}]});
          const results=[];
          let requests=0;
          for await(const ev of adapter.startTurn(mode,{turnId:mode,prompt:'Inspect local fixtures'})){
            if(ev.type==='approval.requested'){
              expect(ev.kind).toBe('command');
              expect(ev.options.map(o=>o.id)).toEqual(['allow_once','deny']);
              if(ev.outsideSandbox){
                expect(ev.command).toBe(ssh);
                expect(connections).toBe(0);
                requests++;
              }else expect(ev.command).toBe(pipeline);
              await adapter.respondApproval(mode,ev.ref,ev.outsideSandbox && mode==='plan'?'deny':'allow_once');
            }
            if(ev.type==='tool.completed') results.push(ev);
          }
          expect(requests).toBe(1);
          expect(connections).toBe(mode==='plan'?0:1);
          expect(results.slice(7)).toMatchObject([
            {status:'error',providerStatus:'ok',output:expect.stringContaining('Operation not permitted')},
            {status:'error',...(mode==='yolo' && {exitCode:255})},
            {status:'error',providerStatus:'ok',output:expect.stringContaining('Operation not permitted')},
          ]);
          expect(results.slice(0,7).map(r=>r.status)).toEqual(['ok','error','error','error','error',mode==='plan'?'error':'ok','ok']);
          if (mode==='plan')
            expect(existsSync(join(temporaryDirectory,'claude-'+process.getuid!(),'test-cache'))).toBe(true);
          expect(String(results[0]?.output).trim()).toBe(cwd);
          expect(results.some(r=>String(r.output).includes('sandbox_apply'))).toBe(false);
          expect(existsSync(denied)).toBe(false);
          expect(existsSync(join(cwd,'in-project'))).toBe(mode==='yolo');
          await vi.waitFor(()=>expect(readFileSync(receipt,'utf8')).toBe('EPERM'));
        } finally { await adapter.closeSession(mode); }
      }
    } finally {
      endpoint.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      rmSync(home,{recursive:true,force:true});
      rmSync(temporaryDirectory,{recursive:true,force:true});
    }
  },30000);
