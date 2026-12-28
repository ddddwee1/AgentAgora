import React, {useEffect, useRef, useState} from 'react';
import {Box,Text,useInput,usePaste} from 'ink';
import type {Task,PreferenceList,ReconcileAction} from '@agora/protocol';
import type {TaskInspection,Decision,Supplement} from '@agora/core';
import {useComposer,draftLine} from './composer.js';
import {truncateToDisplayWidth as fit,wrapRows} from './text-width.js';
import {taskLabel} from './results.js';
import type {BindMouse} from './mouse.js';

export type ReadPanel=<T>(method:string,params:Record<string,unknown>)=>Promise<T>;
export function alertFor(task:Task) {
  const r=task.attention;
  return r?[r.execution&&'旧执行待核对 ×'+r.execution,r.worktree&&'工作副本待核对 ×'+r.worktree,
    r.verify&&'合并待复验',r.inputs&&'用户补充待确认',r.other&&'待核对'].filter(Boolean).join(' · '):'';
}
export function taskTree(tasks:Task[]) {
  const children=new Map<string,Task[]>(),result:Task[]=[],depth=new Map<string,number>();
  for (const t of tasks) if (t.parentTaskId) {
    const list=children.get(t.parentTaskId)??[];
    list.push(t); children.set(t.parentTaskId,list);
  }
  function add(t:Task,n:number) {
    if (depth.has(t.taskId)) return;
    depth.set(t.taskId,n); result.push(t);
    for (const c of children.get(t.taskId)??[]) add(c,n+1);
  }
  for (const t of tasks) if (!t.parentTaskId) add(t,0);
  for (const t of tasks) add(t,0);
  return {result,depth};
}

export function useInspection(api:ReadPanel|undefined,taskId:string|undefined,seq:number) {
  const [data,setData]=useState<TaskInspection>();
  const [error,setError]=useState('');
  const refresh=useRef<()=>void>(()=>{});
  useEffect(()=>{
    setData(undefined);setError('');
    if (!api || !taskId) return;
    let valid=true, pending=false, dirty=false;
    let timer:ReturnType<typeof setTimeout>;
    // Coalesce a busy tool stream, but do not postpone the read until it goes idle.
    const schedule=()=>{
      if (pending) {dirty=true;return;}
      pending=true;
      timer=setTimeout(()=>void api<TaskInspection>('task.inspect',{taskId}).then(
        value=>{if(valid){setData(value);setError('');}},
        e=>{if(valid){setData(undefined);setError(e.message);}}
      ).finally(()=>{
        pending=false;
        if (valid&&dirty) {dirty=false;schedule();}
      }),100);
    };
    refresh.current=schedule;
    return ()=>{clearTimeout(timer);valid=false;refresh.current=()=>{};};
  },[api,taskId]);
  useEffect(()=>refresh.current(),[api,taskId,seq]);
  return {data:data?.taskId===taskId?data:undefined,error};
}

const evidence={running:'仍在运行',unknown:'未确认停止',stopped_partial:'部分执行',stopped_clean:'干净停止',stopped_complete:'执行完整'};
const verbs:Record<ReconcileAction,string>={'request-stop':'请求停止',observe:'探测停止状态',accept:'保留结果，等待补交付',
  abort:'中止，不回滚文件','retry-clean':'确认可安全重做并重排'};
export function timelineLines(data?:TaskInspection) {
  if (!data) return [];
  return ['执行时间线 · 最近记录',...data.timeline.map(e=>new Date(e.at).toLocaleTimeString('zh-CN')+
    '  '+e.label+'  '+(e.attemptId??''))];
}
export function detailLines(data?:TaskInspection,includeTimeline=true) {
  if (!data) return [];
  return [
    ...data.recovery.map(i=>i.intentId+' · '+evidence[i.stopEvidence]+(i.protected?' · 目录受保护':'')+(i.stopping?' · 正在停止':'')),
    ...data.private.locks.map(l=>'写锁 '+l.target+' · '+l.status),
    ...data.private.resources.map(r=>'占用资源 '+r),
    ...data.operations.map(o=>'工作副本 '+o.kind+' · '+o.id+' · 写代次 '+o.writeGeneration),
    ...(data.merge?['合并待验 '+data.merge]:[]),
    ...data.private.sources.map(s=>'查阅 '+s.source+' / '+s.id+' · '+s.offset+'–'+(s.offset+s.size)),
    ...(includeTimeline?timelineLines(data):[]),
  ];
}

export function ExecutionPreview({task,width,rows,data,stale}:{task:Task;width:number;rows:number;data?:TaskInspection;stale?:boolean}) {
  const lines=[task.title,'验收  '+task.acceptanceCriteria,alertFor(task),
    (stale?'无新进展，尚无结束回执':taskLabel(task))+' · '+task.assignee+' · '+(task.activity?.phase??task.queueReason??''),
    task.steerPending?'插话送达待确认，避免重复发送。':'', task.turnError??'',
    task.waitsFor?.length?'等待  '+task.waitsFor.join('、'):'',
    task.lastCheck?'检查  '+task.lastCheck.name+(task.lastCheck.ok?' 通过':' 未通过'):'',
    ...detailLines(data,false),task.summary??''].filter(Boolean);
  return <Box width={width} height={rows} flexDirection="column" paddingLeft={2}>
    {lines.slice(0,rows).map((s,i)=><Text key={i} color={i===0?'cyan':undefined} bold={i===0} wrap="truncate-end">{fit(s!,width-3)}</Text>)}
  </Box>;
}

type Entry={label:string;go?:()=>void};
export type Menu={kind:'prefs'|'review';project:string;taskId?:string};
export function OperatorMenu({menu,api,close,width,height,bind,projects}:{
  menu:Menu;api:ReadPanel;close:()=>void;width:number;height:number;bind:BindMouse;projects:string[];
}) {
  const [project,setProject]=useState(menu.project);
  const [list,setList]=useState<PreferenceList>();
  const [data,setData]=useState<TaskInspection>();
  const [notice,setNotice]=useState('读取中…');
  const [busy,setBusy]=useState(false);
  const [index,setIndex]=useState(0);
  const [confirm,setConfirm]=useState<Entry>();
  const [edit,setEdit]=useState<{label:string;save:(s:string)=>void}>();
  const [page,setPage]=useState<string[]>();
  const [refresh,setRefresh]=useState(0);
  const [decisions,setDecisions]=useState<Map<string,string|null>>(new Map());
  const prefs=menu.kind==='prefs';
  const scope=project?{projectId:project}:{global:true};
  const taskId=menu.taskId;
  const editor=useComposer(s=>{edit?.save(s);setEdit(undefined);},'chief','chief',[]);
  function write(label:string,save:(s:string)=>void,initial='') {
    setEdit({label,save});editor.begin('command',initial);
  }
  useEffect(()=>{
    let live=true;
    setData(undefined);setList(undefined);setConfirm(undefined);setNotice('读取中…');setIndex(0);setDecisions(new Map());
    const request=prefs?api<PreferenceList>('workspace.preferences',{request:{...scope,action:'list'}}):
      api<TaskInspection>('task.inspect',{taskId});
    void request.then(value=>{
      if (!live) return;
      if ('rows' in value) setList(value); else setData(value);
      setNotice('');
    },e=>{if(live)setNotice(e.message);});
    return ()=>{live=false;};
  },[project,taskId,refresh]);
  function run(action:()=>Promise<unknown>,done?: (value:unknown)=>void) {
    setBusy(true);
    void action().then(v=>{if(done) done(v);else setRefresh(n=>n+1);setNotice('已更新');},
      e=>setNotice(e.message)).finally(()=>setBusy(false));
  }
  const entries:Entry[]=[];
  const add=(label:string,go?:()=>void)=>entries.push({label,go});
  const ask=(label:string,go:()=>void)=>add(label,()=>setConfirm({label,go}));
  function change(action:string,item?:PreferenceList['rows'][number],text?:string) {
    run(()=>api('workspace.preferences',{request:{...scope,scope:list!.scope,action,text,id:item?.id,expected:item?.revision}}));
  }
  function choices(items:Supplement[]) {
    for (const i of items) {
      if (i.automatic) {add('自动重排 · '+i.text);continue;}
      const value=decisions.get(i.id);
      add((value===undefined?'待选择':value===null?'不再投递':'带入限制')+' · '+i.text,()=>{
        setPage(wrapRows(i.text,width-5));setIndex(0);
      });
      add('  编辑要带入的限制'+(value?' · '+value:''),()=>write('只输入约束，不重放操作',s=>setDecisions(m=>new Map(m).set(i.id,s)),value??''));
      add('  不再投递',()=>setDecisions(m=>new Map(m).set(i.id,null)));
    }
    return ()=>items.filter(i=>!i.automatic&&decisions.has(i.id)).map((i):Decision=>({id:i.id,limit:decisions.get(i.id)!}));
  }
  if (prefs) {
    const options=[...new Set([...projects,''])];
    add('范围  '+(project||'全局')+' · Enter 切换',()=>setProject(options[(options.indexOf(project)+1)%options.length]!));
    if (list) {
      add('＋ 添加偏好',()=>write('新增偏好',text=>change('add',undefined,text)));
      for (const item of list.rows) {
        const candidate=item.status==='candidate';
        add((candidate?'待确认':item.status==='active'?'已启用':'已禁用')+' · '+item.body,()=>{
          setPage(wrapRows(item.body,width-5));setIndex(0);
        });
        add('  修改 · r'+item.revision+' · '+item.source,()=>write('修改偏好',s=>change('edit',item,s),item.body));
        ask(candidate?'  确认启用':item.status==='active'?'  禁用':'  启用',
          ()=>change(candidate?'confirm':item.status==='active'?'disable':'enable',item));
        ask('  删除此条',()=>change('delete',item));
      }
    }
  } else if (data) {
    const {reviews,constraints,sources}=data.private;
    for (const r of reviews) {
      add(evidence[r.stopEvidence]+' · 证据 r'+r.evidenceRevision+' · '+r.intentId);
      if (r.targetDir) add('目录 '+r.targetDir+' · 写代次 '+r.writeGeneration);
      if (r.stopping) add('停止请求处理中，请稍后按 r 刷新');
      const selected=choices(r.items);
      const send=(action:ReconcileAction,confirmedStopEvidence?:string)=>run(()=>api('reconcile.execute',{
        intentId:r.intentId,seen:r.seen,expectedWriteGeneration:r.writeGeneration||undefined,action,confirmedStopEvidence,
        decisions:action==='retry-clean'?selected():undefined}));
      for (const a of r.actions) {
        if (a==='retry-clean' && r.items.some(i=>!i.automatic&&!decisions.has(i.id))) add('请先逐项处理用户补充，再重排');
        else ask(verbs[a],()=>send(a));
      }
      if (!r.stopping&&['running','unknown'].includes(r.stopEvidence)) for (const state of ['stopped_clean','stopped_partial','stopped_complete'] as const)
        ask('已在现场核实停止 · '+evidence[state],()=>send('observe',state));
    }
    if (!reviews.length&&constraints.items?.length) {
      add(constraints.needsReview?'待核对用户补充':'已带入的限制 · 可修改或撤销');
      const selected=choices(constraints.items);
      if (selected().length===constraints.items.length) ask('确认本次限制',()=>run(()=>api('task.constraints',{taskId,seen:constraints.seen,decisions:selected()})));
    }
    for (const s of sources) add('重查原文 · '+s.source+' / '+s.id+' · '+s.offset,
      ()=>run(()=>api('task.reference',{taskId,key:s.key}),v=>{
        const text=(v as {content:string}).content;
        setPage(text.split('\n').flatMap(l=>wrapRows(l,width-5)));setIndex(0);
      }));
    for (const o of data.operations) add('核查 Git 现场 · '+o.id,()=>run(()=>api('worktree.reconcile',{intentId:o.id,action:'observe'}),
      v=>{setPage(wrapRows(JSON.stringify(v),width-5));setIndex(0);}));
    if (!entries.length) add('暂无待核对操作或可重查的资料');
    if (data.before) add('更早的记录',()=>run(()=>api<TaskInspection>('task.inspect',{taskId,before:data.before}),v=>{
      const earlier=v as TaskInspection;
      setData({...data,before:earlier.before,timeline:[...data.timeline,...earlier.timeline]});
    }));
    for (const s of detailLines(data)) for(const part of wrapRows(s,width-5)) add(part);
  }
  const items=page?page.map((label):Entry=>({label})):entries;
  const last=Math.max(0,items.length-1), cursor=Math.min(index,last), rows=Math.max(1,height-5);
  const start=Math.max(0,Math.min(items.length-rows,cursor-Math.floor(rows/2)));
  useInput((input,k)=>{
    if (busy||k.eventType==='release') return;
    if (editor.draft) {editor.keypress(input,k);return;}
    if (confirm) {if (input==='y'&&k.eventType!=='repeat') confirm.go?.();setConfirm(undefined);return;}
    if (k.escape||input==='q') {
      if (page) {setPage(undefined);setIndex(0);} else close();
    } else if (k.upArrow||k.pageUp||input==='k') setIndex(Math.max(0,cursor-(k.pageUp?rows:1)));
    else if (k.downArrow||k.pageDown||input==='j') setIndex(Math.min(last,cursor+(k.pageDown?rows:1)));
    else if (k.return) items[cursor]?.go?.();
    else if (input==='r') setRefresh(n=>n+1);
  });
  usePaste(s=>{if(editor.draft)editor.paste(s);});
  const field=editor.draft&&draftLine(editor.draft,width-4,[]);
  return <Box flexDirection="column" height={height} paddingX={1}>
    <Text bold color="cyan">{prefs?'项目设置 · 我的开发偏好':'本机核对与证据 · '+taskId}</Text>
    <Text dimColor>↑↓ 选择 · Enter 打开 · r 刷新 · Esc 返回</Text>
    {items.slice(start,start+rows).map((e,i)=><Box key={i} height={1} ref={bind({click:()=>{
      if (!busy&&!field&&!confirm){setIndex(start+i);e.go?.();}
    }})}><Text color={i+start===cursor?'cyan':undefined} wrap="truncate-end">{i+start===cursor?'› ':'  '}{fit(e.label,width-5)}</Text></Box>)}
    <Text color="yellow" wrap="truncate-end">{busy?'处理中…':confirm?'按 y 确认 · '+confirm.label:field?edit?.label:notice}</Text>
    {field&&<Text wrap="truncate-end">{field.before}<Text inverse>{field.after[0]??' '}</Text>{field.after.slice(1)}</Text>}
  </Box>;
}
