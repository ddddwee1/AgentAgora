import { readdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { ResourceSchema, type Resource } from '@agora/protocol';
import { invalid } from '../support.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

// The default namespace is this Daemon's host. A remote device uses host:npu-card-2.
const devicePattern=/^(?:([\w.-]+):)?(npu|gpu)(?:-card-|:|-)(\d+)$/i;
export function canonicalResource(name:string) {
  const value=name.trim().normalize('NFC');
  const m=devicePattern.exec(value);
  if (!m) return value;
  const host=m[1]?.toLowerCase();
  const prefix=host && !['localhost','local',hostname().toLowerCase()].includes(host)?host+':':'';
  return prefix+m[2]!.toLowerCase()+'-card-'+Number(m[3]);
}

export function requestedResource(args:Record<string,unknown>):Resource|undefined {
  const {resource,resources,resourceType,count,access}=args;
  if ([resource,resources,resourceType,count,access].every(v=>v===undefined) &&
      !['claim','release'].includes(String(args.action))) return;
  const bad=():never=>invalid('INVALID_RESOURCE','请指定 resource、resources 列表或 resourceType(npu/gpu) 和 count。只可用于 delegate、continue、claim 或 release');
  if (!['delegate','continue','claim','release'].includes(String(args.action)) ||
      [resource,resources,resourceType].filter(v=>v!==undefined).length!==1 ||
      (access!==undefined && access!=='exclusive' && access!=='shared')) return bad();
  const mode=access==='shared'?'shared':'exclusive';
  if (resourceType!==undefined) {
    if ((resourceType!=='npu' && resourceType!=='gpu') || typeof count!=='number' ||
        !Number.isSafeInteger(count) || count<1 || count>256) return bad();
    return {name:resourceType+'-pool-'+count,resourceType,count,access:mode};
  }
  const list=resources===undefined?[resource]:resources;
  if (count!==undefined || !Array.isArray(list) || !list.length || list.length>256) return bad();
  const names=list.map(value=>{
    const parsed=ResourceSchema.shape.name.safeParse(value);
    if (!parsed.success) return bad();
    const name=canonicalResource(parsed.data);
    if (!ResourceSchema.shape.name.safeParse(name).success) return bad();
    return name;
  });
  if (new Set(names).size!==names.length) return bad();
  return {name:names[0]!,access:mode,...(names.length>1?{names:names as [string,...string[]]}:{})};
}

// Explicit environment lists are physical ids in runtime order, including a
// deployment's allow-list. No devices are invented on machines without a driver.
export function devicePool(type:'npu'|'gpu') {
  const configured=process.env['AGORA_'+type.toUpperCase()+'_DEVICES'];
  const visible=process.env[type==='npu'?'ASCEND_RT_VISIBLE_DEVICES':'CUDA_VISIBLE_DEVICES'];
  const ids=(raw:string)=>/^[0-9]+(\s*,\s*[0-9]+)*$/.test(raw.trim())
    ? [...new Set(raw.split(',').map(Number))].filter(Number.isSafeInteger):[];
  let physical:number[];
  if (configured!==undefined) physical=ids(configured);
  else {
    const pattern=type==='npu'?/^davinci(\d+)$/:/^nvidia(\d+)$/;
    physical=readdirSync('/dev').flatMap(f=>pattern.test(f)?[Number(f.match(pattern)![1])]:[]).sort((a,b)=>a-b);
  }
  const runtime=visible!==undefined?ids(visible):undefined;
  return physical.filter(i=>!runtime || runtime.includes(i)).map(i=>({
    name:type+'-card-'+i,physical:i,visible:runtime?runtime.indexOf(i):i,
  }));
}

export type Blocker={owner:string;uncertain:boolean;unavailable?:boolean};
export function allocation(store:WorkspaceStateStore,request:Resource,taskId:string):
  {value:Resource;busy?:undefined}|{value?:undefined;busy:Blocker} {
  const occupied=new Map<string,Blocker>();
  for (const peer of store.resourcePeers?.() ?? [store]) {
    for (const h of peer.heldResources()) {
      if (peer===store && h.taskId===taskId || h.access==='shared' && request.access==='shared') continue;
      occupied.set(canonicalResource(h.name),{owner:peer===store?h.assignee:'其他工作区',uncertain:h.uncertain});
    }
  }
  let names=(request.names??[request.name]).map(canonicalResource);
  if (request.resourceType && request.count) {
    const pool=devicePool(request.resourceType);
    const free=pool.filter(d=>!occupied.has(d.name));
    if (free.length<request.count) {
      if (pool.length<request.count) return {busy:{owner:'设备池仅有 '+pool.length+' 张',uncertain:false,unavailable:true}};
      const holders=pool.map(d=>occupied.get(d.name)).filter((h):h is Blocker=>!!h);
      return {busy:holders.find(h=>!h.uncertain)??holders[0]!};
    }
    names=free.slice(0,request.count).map(d=>d.name);
  }
  const devices:NonNullable<Resource['devices']>=[];
  for (const name of names) {
    const busy=occupied.get(name);
    if (busy) return {busy};
    const local=/^(npu|gpu)-card-(\d+)$/.exec(name);
    if (local) {
      const physical=Number(local[2]);
      const type=local[1] as 'gpu'|'npu';
      const visible=devicePool(type).find(d=>d.physical===physical)?.visible??null;
      if (visible===null && (process.env['AGORA_'+type.toUpperCase()+'_DEVICES']!==undefined ||
          process.env[type==='npu'?'ASCEND_RT_VISIBLE_DEVICES':'CUDA_VISIBLE_DEVICES']!==undefined))
        return {busy:{owner:name+' 不在可用设备列表',uncertain:false,unavailable:true}};
      devices.push({physical,visible});
    }
  }
  return {value:{...request,name:names[0]!,...(request.resourceType || names.length>1?{names:names as [string,...string[]]}:{}),
    ...(devices.length?{devices}:{})}};
}

export function requirement(store:WorkspaceStateStore,id:string) {
  return store.getSetting<Resource>('resource:'+id) ?? store.getSetting<Resource>('reportResource:'+id);
}
