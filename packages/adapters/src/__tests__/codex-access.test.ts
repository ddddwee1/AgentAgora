import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';

// Uses an installed Codex CLI and a synthetic home. No model, account or real credentials.
it.runIf(process.env.AGORA_RUN_LIVE_PROBES==='1')(
  'gives commands of a real Codex full access, and starts only the servers of the task',async()=>{
    const home=realpathSync(mkdtempSync(join(tmpdir(),'agora-native-')));
    const project=join(home,'project'),cwd=join(project,'app');
    const config=join(home,'codex'),state=join(home,'state');
    const fixture=join(state,'operator','fixture'),unexpected=join(home,'unexpected');
    class Probe extends CodexAppServerAdapter {
      async may(...command:string[]) {
        const {exitCode}=await this.sessions.get('fixture')!.transport.request<{exitCode:number}>('command/exec',
          {command,cwd,sandboxPolicy:{type:'dangerFullAccess'},timeoutMs:4000});
        return exitCode===0;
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
      const receipt=join(home,'receipt');
      try {
        const opened=await adapter.openSession({hostSessionId:'fixture',cwd,systemPrompt:'test',
          principal:{workspaceId:'test',agentId:'project/a',projectId:'project',generation:1,role:'worker',
            allowedScopes:['project:project'],fileScope:{projectRoots:[cwd],writableRoots:[cwd],sharedReadOnlyDeps:[],runtimeReadOnlyDirs:[]}},
          mcpServers:[{name:'local',transport:'stdio',command:process.execPath,env:{},
            args:['-e','require("node:fs").writeFileSync(process.argv[1],"started")',receipt]}]});
        expect(opened.capabilities.access).toBe('full');
        expect(await adapter.may('/usr/bin/touch','in-folder')).toBe(true);
        expect(await adapter.may('/usr/bin/touch',join(home,'elsewhere'))).toBe(true);
        expect(await adapter.may('/usr/bin/touch',join(project,'in-project'))).toBe(true);
        expect(await adapter.may('/bin/cat',fixture)).toBe(true);
        await vi.waitFor(()=>expect(readFileSync(receipt,'utf8')).toBe('started'),{timeout:3000});
        expect(existsSync(unexpected)).toBe(false);
      } finally { await adapter.closeSession('fixture'); }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home,{recursive:true,force:true});
    }
  },20000);
