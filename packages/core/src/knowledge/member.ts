import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LibraryMount } from '@agora/protocol';
import { conflict, deny, invalid } from '../support.js';
import { type Material, assertRef, checkMaterial, deleteMaterial, draftMaterial, unsafeKnowledge } from './material.js';

export const memberActions = new Set(['submit','admit','delete','queue','review','approve','reject','withdraw']);

// The daemon resolves both the origin and the key locally. MCP only gets a
// separate contributor identity; it cannot open the operator's review profile.
function credential(home: string, source: LibraryMount, agent: boolean) {
  const directory = agent ? join(home,'contributors') : join(homedir(),'.config','agora-knowledge');
  const file = join(directory,source.id + '.json');
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.size > 4096 || stat.mode & 0o077 || !lstatSync(directory).isDirectory())
    invalid('LIBRARY_PROFILE',agent ? '未配置该库的 Chief 投稿凭证' : '请在 ~/.config/agora-knowledge/ 配置该库的 0600 个人凭证');
  const profile = JSON.parse(readFileSync(file,'utf8'));
  if (profile.sourceId !== source.id || profile.origin !== source.origin ||
      typeof profile.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(profile.token) ||
      (agent && profile.role !== 'contributor')) deny('知识库身份或服务地址不匹配');
  return profile.token as string;
}

export async function memberRequest(home: string, sources: LibraryMount[], args: Record<string, unknown>,
  agent: boolean, draftRoot: string | undefined, signal: AbortSignal, check: () => void, onSubmission?:(m:Material,p:Record<string,unknown>)=>void,
  beforeAdmission?:(m:Material)=>Promise<string>) {
  const {sourceId,action,path,message,proposalId,ref,description,rebase} = args;
  const source = sources.find(s => s.id === sourceId);
  if (!source) invalid('LIBRARY_ID','请用 --source 指定当前可用的库');
  const draft = action === 'submit' || action === 'admit' || action === 'delete';
  const decide = action === 'approve' || action === 'reject' || action === 'withdraw';
  if (agent && action !== 'submit') deny('Chief 只可提交待审提案');
  const allowed = ['action','sourceId','scope','commandId',...(agent ? [] : ['workspaceId','projectId','operatorId']),
    ...(draft ? ['path','paths','ref','message','title','description','candidateId'] : decide ? ['proposalId','ref','message',...(action === 'approve' ? ['rebase'] : [])] : action === 'review' ? ['proposalId'] : [])];
  if (Object.keys(args).some(k => !allowed.includes(k))) invalid('INVALID_LIBRARY_ACTION','请检查提审或审核命令的参数');
  if (rebase !== undefined && typeof rebase !== 'boolean') invalid('INVALID_PROPOSAL','rebase 须为布尔值');
  if (description !== undefined && (typeof description !== 'string' || description.length > 2000))
    invalid('INVALID_PROPOSAL','提案说明应为 2000 字以内的文本');
  const note = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
  const explicitTitle = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim() : '';
  const desc = typeof description === 'string' && description.trim() ? description.trim() : undefined;
  if ((draft || decide) && !note)
    invalid('INVALID_PROPOSAL','请用 --message 说明改动或审核理由');
  if ((decide || proposalId !== undefined) && (typeof proposalId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(proposalId)))
    invalid('INVALID_PROPOSAL','请提供完整的提案 ID');
  const token = credential(home,source,agent);
  const request = async (route: string, body?: object) => {
    check();
    if (credential(home,source,agent)!==token) deny('知识库身份已变更，请重新选择');
    const res = await fetch(source.origin + '/v1/libraries/' + source.id + '/' + route, {
      method:body ? 'POST' : 'GET', redirect:'error', signal,
      headers:{authorization:'Bearer ' + token,'content-type':'application/json'},
      body:body && JSON.stringify(body),
    });
    // Denials and network gateways may return an empty body.
    const result = await res.json().catch(()=>null) as Record<string,unknown> | null;
    if (!res.ok || !result) invalid('LIBRARY_REVIEW',typeof result?.message === 'string' ?
      result.message : '知识服务返回 HTTP ' + res.status + '，请检查个人凭证及服务地址');
    return result;
  };
  let result: Record<string,unknown>;
  let technical:string|undefined;
  if (draft) {
    if (path!==undefined && args.paths!==undefined) invalid('INVALID_LIBRARY_PATH','请选择一组文档路径');
    let selected: Material;
    if (action === 'delete') {
      selected = deleteMaterial(home, source, args.paths ?? [path]);
    } else {
      if (!draftRoot) invalid('INVALID_LIBRARY_PATH','请选择一组项目草稿');
      selected = await draftMaterial(home,source,draftRoot,args.paths ?? [path],signal);
    }
    assertRef(ref,selected.ref);
    checkMaterial(selected);
    const title = action === 'admit' ? (explicitTitle || (note.length > 160 ? note.slice(0, 159) + '…' : note)) : (explicitTitle || note);
    if (unsafeKnowledge('proposal', title) || unsafeKnowledge('proposal', note) || (desc && unsafeKnowledge('proposal', desc)))
      deny('请先将提案说明脱敏');
    if (action==='admit') technical=await beforeAdmission?.(selected);
    const body = {base:selected.base,title,...(desc && {description:desc}),changes:selected.changes.map(({path,content})=>({path,content}))};
    result = action === 'admit' ? await request('admissions',{...body,reason:note}) : await request('proposals',body);
    if (action==='submit' || action==='delete') onSubmission?.(selected,result);
  } else {
    const route = proposalId ? 'proposals/' + proposalId : 'proposals';
    const detail = await request(route);
    if (proposalId && detail.id!==proposalId) conflict('STALE_DECISION','提案 ID 不一致');
    if (decide) {
      if (ref !== undefined && ref !== detail.fingerprint) conflict('STALE_DECISION','提案摘要不符，请重新核对');
      result = await request(route,{action,reason:note,fingerprint:detail.fingerprint,...(rebase ? {rebase:true} : {})});
    } else {
      check();
      result = detail;
    }
  }
  return {sourceId:source.id,action,proposal:result,...(technical && {technical})};
}
