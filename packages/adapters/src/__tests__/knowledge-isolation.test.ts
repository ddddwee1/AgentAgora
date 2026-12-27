import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { providerInvocation } from '../json-rpc-stdio.js';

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
