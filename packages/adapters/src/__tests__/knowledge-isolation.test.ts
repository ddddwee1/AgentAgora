import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { providerInvocation, sandboxIssue } from '../process-guard.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';

const linux=process.platform==='linux';

it.runIf(linux||process.platform==='darwin').each(['libraries.yaml','operator/exchange.json','operator/device.json'])('isolates credentials and operator proofs with %s',config=>{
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
          try{task();process.exit(10)}catch(e){if(!['EPERM','EACCES','ENOENT','EROFS'].includes(e.code))throw e}
        }
      }
      fs.writeFileSync(process.env.HOME+'/ordinary','ok');
    `,...paths.map(p=>join(home,p))]);
    expect(spawnSync(invocation.command,invocation.args).status).toBe(0);
    expect(existsSync(join(home,'ordinary'))).toBe(true);
    for(const relative of paths) expect(readdirSync(join(home,relative)).filter(n=>!config.endsWith(n))).toEqual(['fixture']);
  } finally {vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});}
});

describe.runIf(linux)('the guard on Linux',()=>{
  function agora() {
    const home=realpathSync(mkdtempSync(join(tmpdir(),'agora-guard-'))), state=join(home,'state');
    onTestFinished(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
    vi.stubEnv('HOME',home);
    vi.stubEnv('AGORA_HOME',state);
    mkdirSync(join(state,'workspaces'),{recursive:true});
    return {home,state};
  }

  it('hides what is created or replaced while the process runs, and leaves nothing behind',async()=>{
    const {home,state}=agora();
    writeFileSync(join(state,'remote.key'),'old');
    // The secret itself lies elsewhere. Neither the link nor its target opens.
    mkdirSync(join(home,'elsewhere'));
    writeFileSync(join(home,'elsewhere','device.json'),'secret');
    symlinkSync(join(home,'elsewhere'),join(state,'operator'));
    const before=readdirSync(state).sort();
    const {command,args}=providerInvocation(process.execPath,['-e',`
      const fs=require('node:fs');
      const [state,home,outside]=process.argv.slice(1);
      process.stdout.write('ready');
      process.stdin.once('data',()=>{
        const paths=[state+'/remote.key',state+'/libraries.yaml',state+'/operator/device.json',home+'/elsewhere/device.json',
          '/proc/'+outside+'/root'+state+'/remote.key','/proc/'+outside+'/cwd'];
        const open=paths.filter(p=>{try{fs.statSync(p).isDirectory()?fs.readdirSync(p):fs.readFileSync(p);return true}catch{return false}});
        try{fs.writeFileSync(state+'/tokens','forged');open.push('write')}catch{}
        fs.writeFileSync(state+'/workspaces/ordinary','ok');
        process.stdout.write(JSON.stringify(open));
        process.exit(0);
      });
    `,state,home,String(process.pid)]);
    const child=spawn(command,args,{stdio:['pipe','pipe','inherit']});
    let out='';
    child.stdout.on('data',chunk=>{out+=chunk;});
    const ended=new Promise(resolve=>child.once('exit',resolve));
    await vi.waitFor(()=>expect(out).toBe('ready'),{timeout:5000});
    writeFileSync(join(state,'remote.key.tmp'),'new');
    renameSync(join(state,'remote.key.tmp'),join(state,'remote.key'));
    writeFileSync(join(state,'libraries.yaml'),'later');
    child.stdin.write('go');
    expect(await ended).toBe(0);
    expect(out).toBe('ready[]');
    expect(readFileSync(join(state,'workspaces','ordinary'),'utf8')).toBe('ok');
    expect(readdirSync(state).sort()).toEqual([...before,'libraries.yaml'].sort());
    expect(existsSync(join(home,'.config'))).toBe(false);
  });

  it('keeps the socket of the Daemon within reach and ends with its input',async()=>{
    const {state}=agora();
    const {command,args}=providerInvocation(process.execPath,['-e',`
      require('node:net').connect(process.argv[1]).on('data',d=>{process.stdout.write(d);process.stdin.resume().on('end',()=>process.exit(7))});
    `,join(state,'daemon.sock')]);
    // An engine may start the process a moment after it was told to, when the socket is there.
    const server=createServer(socket=>socket.end('hello')).listen(join(state,'daemon.sock'));
    onTestFinished(()=>{server.close();});
    await new Promise(resolve=>server.once('listening',resolve));
    const child=spawn(command,args,{stdio:['pipe','pipe','inherit']});
    const ended=new Promise(resolve=>child.once('exit',resolve));
    expect(String(await new Promise(resolve=>child.stdout.once('data',resolve)))).toBe('hello');
    child.stdin.end();
    expect(await ended).toBe(7);
  });

  it('ends a process of Agora with its guard',async()=>{
    const {home}=agora();
    const {command,args}=providerInvocation(process.execPath,['-e',
      'require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)',join(home,'pid')],true);
    const child=spawn(command,args,{stdio:'ignore'});
    const pid=await vi.waitFor(()=>{
      const value=Number(readFileSync(join(home,'pid'),'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    },{timeout:5000});
    child.kill('SIGTERM');
    await vi.waitFor(()=>expect(()=>process.kill(pid,0)).toThrow('ESRCH'),{timeout:5000});
  });

  it('says what is missing and how to add it',()=>{
    const {home}=agora();
    const bin=join(home,'bin');
    mkdirSync(bin);
    vi.stubEnv('PATH',bin);
    expect(sandboxIssue('codex-app-server')).toMatch(/^缺少 bubblewrap。.*sudo apt install bubblewrap/);
    const program=(name:string,script:string)=>writeFileSync(join(bin,name),'#!/bin/sh\n'+script+'\n',{mode:0o700});
    program('bwrap','echo "bwrap: setting up uid map: Permission denied" >&2; exit 1');
    expect(sandboxIssue('agy-acp')).toMatch(/^bubblewrap 无法启动（bwrap: setting up uid map: Permission denied）。./);
    program('bwrap','exit 0');
    expect(sandboxIssue('agy-acp')).toBeUndefined();
    expect(sandboxIssue('claude-code')).toMatch(/还需要 socat.*sudo apt install socat/);
    program('socat','exit 0');
    expect(sandboxIssue('claude-code')).toBeUndefined();
  });
});

// Uses an installed Codex CLI and a synthetic home. No model, account or real credentials.
it.runIf((linux||process.platform==='darwin') && process.env.AGORA_RUN_LIVE_PROBES==='1')(
  'runs native Codex commands in one sandbox and protects the same paths from MCP',async()=>{
    // On Linux Codex keeps a helper of its sandbox in its home, and refuses to do so below the temporary directory.
    const home=realpathSync(mkdtempSync(join(linux?'/var/tmp':tmpdir(),'agora-native-')));
    const cwd=join(home,'project'),config=join(home,'codex'),state=join(home,'state');
    const fixture=join(state,'operator','fixture'),unexpected=join(home,'unexpected');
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
      const receipt=join(home,'receipt');
      const check='const fs=require("node:fs");try{fs.readFileSync(process.argv[1]);process.exit(1)}'+
        'catch(e){if(!["EPERM","EACCES","ENOENT"].includes(e.code))throw e};';
      try {
        await adapter.openSession({hostSessionId:'fixture',cwd,systemPrompt:'test',
          principal:{workspaceId:'test',agentId:'project/a',projectId:'project',generation:1,role:'worker',
            allowedScopes:['project:project'],fileScope:{projectRoots:[cwd],writableRoots:[cwd],sharedReadOnlyDeps:[],runtimeReadOnlyDirs:[]}},
          mcpServers:[{name:'local',transport:'stdio',command:process.execPath,env:{},
            args:['-e',check+'fs.writeFileSync(process.argv[2],"protected")',fixture,receipt]}]});
        expect((await adapter.exec(['/bin/pwd'])).stdout.trim()).toBe(cwd);
        expect((await adapter.exec(['/usr/bin/touch',join(state,'peer-cache')])).exitCode).not.toBe(0);
        expect((await adapter.exec([process.execPath,'-e',check,fixture])).exitCode).toBe(0);
        expect((await adapter.exec(['/usr/bin/touch',join(state,'operator','denied')])).exitCode).not.toBe(0);
        expect((await adapter.exec(['/usr/bin/touch','in-project'])).exitCode).toBe(0);
        await vi.waitFor(()=>expect(readFileSync(receipt,'utf8')).toBe('protected'),{timeout:3000});
        expect(existsSync(unexpected)).toBe(false);
        expect(readFileSync(fixture,'utf8')).toBe('sample');
      } finally { await adapter.closeSession('fixture'); }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home,{recursive:true,force:true});
    }
  },20000);
