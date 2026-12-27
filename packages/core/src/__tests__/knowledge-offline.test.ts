import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '../workspace.js';
import { readLibrary } from '../library.js';
import { planConfig } from '../org/config-file.js';
import { projectDocument } from '../runtime/project-artifacts.js';

afterEach(()=>vi.unstubAllEnvs());
function workspace() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'offline-kb-')));
  const home=join(root,'home');
  vi.stubEnv('AGORA_HOME',home);
  vi.stubEnv('AGORA_COMMONS_DIR',join(home,'empty'));
  const org=openWorkspace({rootDir:root,workspaceId:'demo',dbPath:join(home,'workspaces/demo/state.sqlite'),
    providers:{'codex-app-server':new ScriptedMockAdapter({onTurn:async()=>{}})}});
  const chief=org.store.getPrincipal('chief')!;
  const call=(args:Record<string,unknown>)=>readLibrary(org,{exchange:true,...args},undefined,undefined,true);
  return {org,chief,call,root,home,close:async()=>{await org.shutdown();rmSync(root,{recursive:true,force:true});}};
}
it('lets a fresh Chief retrieve local knowledge without opening it to Remote or granting write permissions',async()=>{
  const {org,chief,call,close,home}=workspace();
  try {
    expect(await call({action:'search',query:'tiling'})).toMatchObject({hits:[]});
    expect(existsSync(join(home,'libraries'))).toBe(false);
    const note=await call({action:'write',title:'test',content:'tiling',expected:0}) as {id:string};
    expect(await readLibrary(org,{action:'read',id:note.id},chief)).toMatchObject({sourceId:'local',content:'tiling',localOnly:true});
    await expect(readLibrary(org,{action:'write',content:'late',expected:1,id:note.id},chief)).rejects.toMatchObject({statusCode:403});
    await expect(readLibrary(org,{action:'search',query:'tiling',exchange:true,remoteRead:true})).rejects.toMatchObject({statusCode:403});
    await expect(call({action:'push',expected:1,id:note.id})).rejects.toThrow(/配置/);
    expect(await call({action:'write',id:note.id,expected:1,content:'new'})).toMatchObject({rev:2});
    await expect(call({action:'write',id:note.id,expected:1,content:'stale'})).rejects.toMatchObject({statusCode:409});
  } finally {await close();}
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

it('keeps the stricter permission when restoring an older model configuration',()=>{
  expect(planConfig('runtime: { defaultPermissionMode: plan }')).toBeUndefined();
  expect(planConfig('version: 1\nruntime: {defaultPermissionMode: yolo}')).toContain('defaultPermissionMode: plan');
  expect(planConfig(undefined)).toContain('defaultPermissionMode: plan');
});
