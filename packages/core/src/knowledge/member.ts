import { randomUUID } from 'node:crypto';
import { keyOf } from './edits.js';
import { uuid, header, parentOf } from './identity.js';
import type { Context } from './working.js';
import { domainOf, sqlMaterial, parentState } from './working.js';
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
  beforeAdmission?:(m:Material)=>Promise<string>,sql?:Context) {
  const {sourceId,action,path,message,proposalId,ref,description,rebase} = args;
  const source = sources.find(s => s.id === sourceId);
  if (!source) invalid('LIBRARY_ID','请用 --source 指定当前可用的库');
  const draft = action === 'submit' || action === 'admit' || action === 'delete';
  const decide = action === 'approve' || action === 'reject' || action === 'withdraw';
  if (agent) deny('提案发送与决定仅限本机操作人');
  const allowed = [...(sql?['operation','confirm']:[]),'action','sourceId','scope','commandId',...(agent ? [] : ['workspaceId','projectId','operatorId']),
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
  const domain=sql && domainOf(sql,source);
  const op=args.operation??randomUUID();
  if(typeof op!=='string'||!uuid.test(op))invalid('INVALID_OPERATION','操作 ID 格式错误');
  let preview:Record<string,unknown>|undefined;
  let selectedBinding:string|undefined;
  const request = async (route: string, body?: object) => {
    check();
    if (credential(home,source,agent)!==token) deny('知识库身份已变更，请重新选择');
    if(sql && domain && body) {
      const payload=JSON.stringify({action,route,body,selectedBinding,actor:keyOf(token)});
      const confirm=keyOf(domain,op,payload);
      if(args.confirm===undefined){
        preview={operation:op,confirm,route,action,body};
        return {};
      }
      if(args.confirm!==confirm)conflict('STALE_CONFIRMATION','内容、身份或操作已变化，请重新预览');
      sql.store.knowledge.freeze(domain,op,payload);
    }
    const res = await fetch(source.origin + '/v1/libraries/' + source.id + '/' + route, {
      method:body ? 'POST' : 'GET', redirect:'error', signal,
      headers:{authorization:'Bearer ' + token,'content-type':'application/json',...(body && sql && {'idempotency-key':op})},
      body:body && JSON.stringify(body),
    });
    // Denials and network gateways may return an empty body.
    const result = await res.json().catch(()=>null) as Record<string,unknown> | null;
    if (!res.ok || !result) invalid('LIBRARY_REVIEW',typeof result?.message === 'string' ?
      result.message : '知识服务返回 HTTP ' + res.status + '，请检查个人凭证及服务地址');
    if(sql && domain && (body || route.startsWith('receipts/')))sql.store.knowledge.acknowledge(domain,op,result);
    return result;
  };
  if(sql && domain && action==='review' && args.operation!==undefined) {
    const existing=sql.store.knowledge.operation(domain,op);
    if(!existing || JSON.parse(existing.request).actor!==keyOf(token))invalid('UNKNOWN_REQUEST','该身份无此本机请求');
    const proposal=await request('receipts/'+op);
    return {action,sourceId:source.id,operation:op,proposal};
  }
  let result: Record<string,unknown>;
  let technical:string|undefined;
  if (draft) {
    if (path!==undefined && args.paths!==undefined) invalid('INVALID_LIBRARY_PATH','请选择一组文档路径');
    let selected: Material;
    if(sql) {
      const frozen=sqlMaterial(sql,source,args.paths??[path]);
      selected=frozen.selected;
      selectedBinding=frozen.binding;
      if(action==='delete' && selected.changes.some(c=>c.content!==null))invalid('INVALID_DELETE','请先保存删除意图');
      if(action==='admit' && selected.changes.some(c=>c.content===null))deny('删除请走提案审核');
    } else if (action === 'delete') {
      selected = deleteMaterial(home, source, args.paths ?? [path]);
    } else {
      if (!draftRoot) invalid('INVALID_LIBRARY_PATH','请选择一组项目草稿');
      selected = await draftMaterial(home,source,draftRoot,args.paths ?? [path],signal);
    }
    assertRef(ref,selected.ref);
    checkMaterial(selected);
    for(const change of selected.changes)if(change.content!==null) {
      const fields=header(change.content);
      parentOf(fields,!!source.private);
      if(!source.private && (fields.scope==='project'||fields.localEvidence||fields.evidenceRef))
        deny('项目资料不能直接提交到共享库');
    }
    const title = action === 'admit' ? (explicitTitle || (note.length > 160 ? note.slice(0, 159) + '…' : note)) : (explicitTitle || note);
    if (unsafeKnowledge('proposal', title) || unsafeKnowledge('proposal', note) || (desc && unsafeKnowledge('proposal', desc)))
      deny('请先将提案说明脱敏');
    if (action==='admit') technical=await beforeAdmission?.(selected);
    const body = {base:selected.base,title,...(desc && {description:desc}),changes:selected.changes.map(({path,content})=>({path,content}))};
    result = action === 'admit' ? await request('admissions',{...body,reason:note}) : await request('proposals',body);
    if (!preview && (action==='submit' || action==='delete')) onSubmission?.(selected,result);
  } else {
    const route = proposalId ? 'proposals/' + proposalId : 'proposals';
    const detail = await request(route);
    if (proposalId && detail.id!==proposalId) conflict('STALE_DECISION','提案 ID 不一致');
    if (decide) {
      if (ref !== undefined && ref !== detail.fingerprint) conflict('STALE_DECISION','提案摘要不符，请重新核对');
      if(sql && action==='approve'){
        selectedBinding=keyOf(detail.current,detail.fingerprint,detail.id);
        for(const change of detail.changes as {content:string|null}[]) {
          const state=change.content && parentState(sql,header(change.content),source);
          if(state && state!=='matched')conflict('STALE_PARENT','父项需复核 · '+state);
        }
      }
      result = await request(route,{action,reason:note,fingerprint:detail.fingerprint,...(rebase ? {rebase:true} : {})});
    } else {
      check();
      result = detail;
    }
  }
  return {sourceId:source.id,action,proposal:result,...(preview && {preview}),...(sql && (draft||decide) && {operation:op}),...(technical && {technical})};
}
