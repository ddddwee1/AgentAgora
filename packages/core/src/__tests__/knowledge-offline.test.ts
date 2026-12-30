import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '../workspace.js';
import { readLibrary } from '../library.js';
import { projectDocument } from '../runtime/project-artifacts.js';

afterEach(()=>vi.unstubAllEnvs());
function workspace() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'offline-kb-')));
  const home=join(root,'home');
  vi.stubEnv('AGORA_HOME',home);
  const org=openWorkspace({rootDir:root,workspaceId:'demo',dbPath:join(home,'workspaces/demo/state.sqlite'),
    providers:{'codex-app-server':new ScriptedMockAdapter({onTurn:async()=>{}})}});
  const chief=org.store.getPrincipal('chief')!;
  const call=(args:Record<string,unknown>)=>readLibrary(org,{exchange:true,...args},undefined,undefined,true);
  return {org,chief,call,root,home,close:async()=>{await org.shutdown();rmSync(root,{recursive:true,force:true});}};
}
it('lets Chief read and write the notes of this machine without a service, and opens none of them to Remote',async()=>{
  const {org,chief,call,close,home}=workspace();
  try {
    expect(await call({action:'search',query:'tiling'})).toMatchObject({hits:[]});
    expect(existsSync(join(home,'libraries'))).toBe(false);
    const note=await call({action:'write',title:'test',content:'tiling',expected:0}) as {id:string};
    expect(await readLibrary(org,{action:'read',id:note.id},chief)).toMatchObject({sourceId:'local',content:'tiling',localOnly:true});
    await expect(readLibrary(org,{action:'search',query:'tiling',exchange:true,remoteRead:true})).rejects.toMatchObject({statusCode:403});
    await expect(call({action:'push',expected:1,id:note.id})).rejects.toThrow(/配置/);
    expect(await readLibrary(org,{action:'write',id:note.id,expected:1,content:'new'},chief)).toMatchObject({rev:2,localOnly:true});
    await expect(call({action:'write',id:note.id,expected:1,content:'stale'})).rejects.toMatchObject({statusCode:409});
  } finally {await close();}
});

it('reports personal counts only in Chief chat or a live Chief task, without creating a library',async()=>{
  const {org,chief,call,close,home}=workspace();
  const status=(args={})=>readLibrary(org,{action:'status',...args},chief);
  try {
    await expect(status()).rejects.toMatchObject({statusCode:403});
    const chat=vi.spyOn(org,'chatOf').mockReturnValue({goal:'',actor:'user:cli'});
    await expect(readLibrary(org,{action:'search',query:''},chief)).rejects.toThrow('action="status"');
    expect(await status()).toMatchObject({configured:false,policy:'off',personalCount:0,cache:{available:false},
      requestCount:0,drafts:[],requests:[]});
    expect(existsSync(join(home,'libraries'))).toBe(false);
    const note=await call({action:'write',title:'private title',expected:0,content:'private contents'}) as {id:string};
    const result=await status();
    expect(result).toMatchObject({personalCount:1,localOnlyCount:1,draftCount:0,drafts:[]});
    expect(JSON.stringify(result)).not.toMatch(/private title|private contents/);
    expect(JSON.stringify(result)).not.toContain(note.id);
    for (const args of [{limit:201},{offset:-1},{limit:0},{offset:0.5},{scope:'local'},{op:'x'},{confirm:'x'},{id:'x'}])
      await expect(status(args)).rejects.toThrow();
    await expect(readLibrary(org,{action:'status',operator:true,agent:true})).rejects.toMatchObject({statusCode:403});
    chat.mockReturnValue(undefined);
    vi.spyOn(org,'getActiveExecutionContextForAgent').mockReturnValue({taskId:'t',waveId:'w',turnId:'u',attemptId:'a'});
    expect(await status()).toMatchObject({personalCount:1});
  } finally {vi.restoreAllMocks();await close();}
});

it('isolates new documents from legacy files and prior runs, keeping receipt paths usable',async()=>{
  const {org,chief,close,root}=workspace();
  try {
    const dir=join(root,'.agora','artifacts');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'notes.md'),'legacy');
    org.store.setSetting('reset.documents',randomUUID());
    const read=(artifact:string)=>projectDocument(org.store,chief,null,{action:'read',artifact});
    expect(await read('*')).toEqual({files:[]});
    const receipt=await projectDocument(org.store,chief,null,{action:'write',artifact:'notes.md',text:'replacement'});
    if(!('path' in receipt)) throw Error('missing receipt');
    expect(existsSync(join(root,receipt.path))).toBe(true);
    expect(await read(receipt.path)).toMatchObject({text:'replacement'});
    org.store.setSetting('reset.documents',randomUUID());
    expect(await read('*')).toEqual({files:[]});
    await expect(read(receipt.path)).rejects.toThrow();
  } finally {await close();}
});
