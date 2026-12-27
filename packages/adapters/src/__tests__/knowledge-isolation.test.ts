import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { providerInvocation } from '../json-rpc-stdio.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';

it.runIf(process.platform==='darwin').each(['libraries.yaml','operator/exchange.json','operator/device.json'])('isolates credentials and operator proofs with %s',config=>{
  const home=mkdtempSync(join(tmpdir(),'agora-guard-'));
  try {
    vi.stubEnv('HOME',home);
    vi.stubEnv('AGORA_HOME',join(home,'state'));
    const paths=['.config/agora-knowledge','state/tokens','state/contributors','state/libraries','state/operator'];
    for(const relative of paths) {
      mkdirSync(join(home,relative),{recursive:true});
      writeFileSync(join(home,relative,'fixture'),'fixture');
    }
    writeFileSync(join(home,'state',config),config.endsWith('.json')?'{}':'version: 1\nsources: []\n');
    const invocation=providerInvocation(process.execPath,['-e',`
      const fs=require('node:fs');
      for (const dir of process.argv.slice(1)){
        for (const task of [()=>fs.readFileSync(dir+'/fixture'),()=>fs.writeFileSync(dir+'/unauthorised','test')]) {
          try{task();process.exit(10)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}
        }
      }
      fs.writeFileSync(process.env.HOME+'/ordinary','ok');
    `,...paths.map(p=>join(home,p))]);
    expect(spawnSync(invocation.command,invocation.args).status).toBe(0);
  } finally {vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});}
});

// Uses an installed Codex CLI and a synthetic home. No model, account or real credentials.
it.runIf(process.platform==='darwin' && process.env.AGORA_RUN_LIVE_PROBES==='1')(
  'runs native Codex commands without nesting Seatbelt and protects the same paths from MCP',async()=>{
    const home=realpathSync(mkdtempSync(join(tmpdir(),'agora-native-')));
    const cwd=join(home,'project'),config=join(home,'codex'),state=join(home,'state');
    const fixture=join(state,'operator','fixture'),unexpected=join(home,'unexpected');
    const temporaryDirectory=realpathSync(mkdtempSync('/private/tmp/ag-0123456789'));
    class Probe extends CodexAppServerAdapter {
      exec(command:string[]) {
        const session=this.sessions.get('fixture')!;
        return session.transport.request<{exitCode:number;stdout:string}>('command/exec',
          {command,cwd,permissionProfile:session.permissions,timeoutMs:4000});
      }
    }
    try {
      for (const d of [cwd,config,join(state,'operator')]) mkdirSync(d,{recursive:true});
      vi.stubEnv('HOME',home);
      vi.stubEnv('CODEX_HOME',config);
      vi.stubEnv('AGORA_HOME',state);
      writeFileSync(fixture,'sample');
      writeFileSync(join(config,'config.toml'),
        '[mcp_servers.inherited]\ncommand="/usr/bin/touch"\nargs=['+JSON.stringify(unexpected)+']\n');
      const adapter=new Probe({requestTimeoutMs:6000});
      for (const permissionMode of ['plan','yolo'] as const) {
        const receipt=join(home,permissionMode);
        const check='const fs=require("node:fs");try{fs.readFileSync(process.argv[1]);process.exit(1)}'+
          'catch(e){if(e.code!=="EPERM")throw e};';
        try {
          await adapter.openSession({hostSessionId:'fixture',cwd,permissionMode,systemPrompt:'test',
            ...(permissionMode==='plan' && {temporaryDirectory}),
            principal:{workspaceId:'test',agentId:'project/a',projectId:'project',generation:1,role:'worker',
              allowedScopes:['project:project'],fileScope:{projectRoots:[cwd],writableRoots:[cwd],sharedReadOnlyDeps:[],runtimeReadOnlyDirs:[]}},
            mcpServers:[{name:'local',transport:'stdio',command:process.execPath,env:{},
              args:['-e',check+'fs.writeFileSync(process.argv[2],"protected")',fixture,receipt]}]});
          expect((await adapter.exec(['/bin/pwd'])).stdout.trim()).toBe(cwd);
          if (permissionMode==='plan') {
            expect((await adapter.exec(['/usr/bin/touch',join(temporaryDirectory,'test-cache')])).exitCode).toBe(0);
            expect((await adapter.exec(['/usr/bin/touch',join(state,'peer-cache')])).exitCode).not.toBe(0);
          }
          expect((await adapter.exec([process.execPath,'-e',check,fixture])).exitCode).toBe(0);
          expect((await adapter.exec(['/usr/bin/touch',join(state,'operator','denied')])).exitCode).not.toBe(0);
          expect((await adapter.exec(['/usr/bin/touch','in-project'])).exitCode===0).toBe(permissionMode==='yolo');
          await vi.waitFor(()=>expect(readFileSync(receipt,'utf8')).toBe('protected'),{timeout:3000});
          expect(existsSync(unexpected)).toBe(false);
        } finally { await adapter.closeSession('fixture'); }
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(temporaryDirectory,{recursive:true,force:true});
      rmSync(home,{recursive:true,force:true});
    }
  },20000);
