import { Worker } from 'node:worker_threads';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import type { AgoraOrchestrator } from '@agora/core';
import { atomicFile, flush, liveUpgrade } from './upgrade/state.js';
import { change, paths, preview, readState, setting } from './workspace-files.js';
import type { Receipt } from './workspace-prepare.js';

type Journal={phase:'prepared'|'committed';receipt:Receipt;before:string};

// A single durable decision covers the database name and its new, unique config.
// Never discard a previous database until the new one has opened and the decision is durable.
export function recoverSwitch(home:string,id:string) {
  const p=paths(home,id);
  if(!existsSync(p.journal)) {
    if(existsSync(p.old)) throw new Error('缺少切换记录，请核对 previous.sqlite');
    return;
  }
  const j:Journal=JSON.parse(readFileSync(p.journal,'utf8'));
  if(j.receipt.workspace!==id || !['prepared','committed'].includes(j.phase)) throw new Error('工作区切换记录损坏');
  const committed=j.phase==='committed';
  const source=!committed && existsSync(p.old)?p.old:p.live;
  const generation=readState(source,id,db=>setting<string>(db,'reset.generation')??'initial');
  if(generation!==(committed?j.receipt.generation:j.before)) throw new Error('工作区代次不一致，请保留两份数据库');
  if(source===p.old){
    for(const ext of ['-wal','-shm','-journal']) rmSync(p.live+ext,{force:true});
    renameSync(p.old,p.live);
  } else if(committed) rmSync(p.old,{force:true});
  flush(p.dir);
  rmSync(p.journal);
  flush(p.dir);
}

function buildCopy(params:Record<string,unknown>):Promise<Receipt>{
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./workspace-prepare.js',import.meta.url),{workerData:params});
    let result:Receipt|undefined;
    worker.once('message',r=>{result=r;});
    worker.once('error',reject);
    worker.once('exit',code=>code===0 && result?resolve(result):reject(new Error('构建工作区副本失败')));
  });
}

export function workspaceSwitch(home:string,load:(id:string,root:string)=>AgoraOrchestrator,
  loaded:Map<string,AgoraOrchestrator>) {
  return async (ws:AgoraOrchestrator,input:Record<string,unknown>,detach:()=>void,attach:(ws:AgoraOrchestrator)=>void)=>{
    const id=ws.workspaceId,p=paths(home,id);
    const action=change(input);
    const last=ws.store.getSetting<Receipt>('reset.receipt');
    if(last && input.confirm===last.confirm && JSON.stringify(last.action)===JSON.stringify(action)) return last;
    if(liveUpgrade()) throw new Error('正在升级，请稍后重试');
    const {confirm,blockers,root,generation:before}=preview(home,id,action);
    if(blockers.length) throw new Error(blockers.join(' · '));
    if(confirm!==input.confirm) throw new Error('工作区已变化，请重新预览');
    if(ws.upgradeBusy || ws.team.setupOnly) throw new Error('工作区仍在执行，请先等待任务结束');
    detach();
    loaded.delete(id);
    let next:AgoraOrchestrator|undefined;
    try {
      await ws.shutdown();
      const receipt=await buildCopy({home,id,action,confirm});
      if(liveUpgrade() || preview(home,id,action).confirm!==confirm) throw new Error('工作区已变化或正在升级，请重新预览');
      if(existsSync(p.old) || existsSync(p.journal)) throw new Error('请先恢复未完成的切换');
      flush(p.next);
      atomicFile(p.journal,{phase:'prepared',receipt,before});
      renameSync(p.live,p.old);
      flush(p.dir);
      renameSync(p.next,p.live);
      flush(p.dir);
      next=load(id,root);
      if(next.store.getSetting('reset.generation')!==receipt.generation || next.store.getSetting('root')!==root ||
          !next.store.getPrincipal('chief')?.active) throw new Error('工作区自检失败');
      next.buildWorkspaceSnapshot('tui');
      atomicFile(p.journal,{phase:'committed',receipt,before});
      recoverSwitch(home,id);
      attach(next);
      return receipt;
    } catch(error) {
      if(next) {loaded.delete(id);await next.shutdown();}
      recoverSwitch(home,id);
      attach(load(id,root));
      throw error;
    }
  };
}
