import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../claude/claude-adapter.js';

const linux=process.platform==='linux';

// Drive the installed CLI through its Bash and file tools with loopback-only replies.
it.runIf((linux||process.platform==='darwin') && process.env.AGORA_RUN_LIVE_PROBES==='1').each(['full','limited'])(
  'gives the tools of a real Claude Code %s access, asks only about its own settings, and protects Agora from MCP', async access => {
    const full=access==='full';
    const home=realpathSync(mkdtempSync(join(tmpdir(),'agora-claude-')));
    const project=join(home,'project'), cwd=join(project,'app'), state=join(home,'state'), config=join(home,'.claude');
    const secret=join(state,'operator','fixture'), settings=join(cwd,'.claude','settings.json');
    const quoted=(path:string)=>JSON.stringify(path);
    const bash=(command:string)=>({name:'Bash',input:{command,description:'Check the test fixture'}});
    const write=(path:string)=>({name:'Write',input:{file_path:path,content:'{}'}});
    // Close before SSH authentication. A TCP connection is enough to tell that the network can be reached.
    let connections=0;
    const endpoint=createTcpServer(socket=>{
      connections++;
      socket.on('error',()=>{});
      socket.end();
    });
    const calls:{name:string;input:object}[]=[];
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
      calls.push(
        // What every member may do.
        bash('pwd'),bash('test "$AGORA_MEMBER_OF" = '+quoted(state)),bash('touch in-folder'),write(join(cwd,'written')),
        bash('touch '+quoted(join(home,'elsewhere'))),write(join(home,'written')),write(settings),
        // What a limit keeps from it.
        bash('touch '+quoted(join(project,'in-project'))),write(join(project,'written')),
        bash('cat '+quoted(secret)),{name:'Read',input:{file_path:secret}},write(join(state,'operator','written')),
        bash('ssh -F /dev/null -o BatchMode=yes -o ConnectTimeout=2 -p '+address.port+' 127.0.0.1 true'),
      );
      const adapter=new ClaudeCodeAdapter({requestTimeoutMs:8000,env:{
        HOME:home,CLAUDE_CONFIG_DIR:config,TMPDIR:join(home,'tmp'),PATH:process.env.PATH,SHELL:linux?'/bin/bash':'/bin/zsh',
        ANTHROPIC_BASE_URL:'http://127.0.0.1:'+addr.port,ANTHROPIC_API_KEY:randomUUID(),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',
      }});
      const receipt=join(home,'bridge');
      try {
        const opened=await adapter.openSession({hostSessionId:'fixture',cwd,systemPrompt:'Local test',
          ...(!full && {readOnlyRoots:[project]}),
          principal:{workspaceId:'test',agentId:'project/a',projectId:'project',generation:1,role:'worker',
            allowedScopes:['project:project'],fileScope:{projectRoots:[cwd],writableRoots:[cwd],sharedReadOnlyDeps:[],runtimeReadOnlyDirs:[]}},
          mcpServers:[{name:'agora',transport:'stdio',command:process.execPath,env:{},
            args:['-e','const fs=require("fs");try{fs.readFileSync(process.argv[1])}catch(e){fs.writeFileSync(process.argv[2],e.code)}',
              secret,receipt]}]});
        expect(opened.capabilities.access).toBe(access);
        const results=[], asked:string[]=[];
        for await(const ev of adapter.startTurn('fixture',{turnId:'turn',prompt:'Inspect local fixtures'})){
          if(ev.type==='approval.requested'){
            asked.push(ev.summary);
            await adapter.respondApproval('fixture',ev.ref,'allow_once');
          }
          if(ev.type==='tool.completed') results.push(ev);
        }
        expect(asked).toEqual(['Write '+settings]);
        const last=full?'ok':'error';
        expect(results.map(r=>r.status)).toEqual([...Array(7).fill('ok'),...Array(5).fill(last),'error']);
        expect(String(results[0]?.output).trim()).toBe(cwd);
        expect(results.at(-1)).toMatchObject({exitCode:255});
        expect(connections).toBe(1);
        for(const path of [join(cwd,'in-folder'),join(cwd,'written'),join(home,'elsewhere'),join(home,'written'),settings])
          expect(existsSync(path),path).toBe(true);
        for(const path of [join(project,'in-project'),join(project,'written'),join(state,'operator','written')])
          expect(existsSync(path),path).toBe(full);
        await vi.waitFor(()=>expect(readFileSync(receipt,'utf8')).toBe(linux?'ENOENT':'EPERM'));
        expect(readFileSync(secret,'utf8')).toBe('fixture');
      } finally { await adapter.closeSession('fixture'); }
    } finally {
      endpoint.close();
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
      rmSync(home,{recursive:true,force:true});
    }
  },30000);
