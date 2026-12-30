import React, {useEffect, useRef, useState} from 'react';
import {randomUUID} from 'node:crypto';
import {Box,Text,useInput} from 'ink';
import type {Task} from '@agora/protocol';
import type {TaskInspection} from '@agora/core';
import {truncateToDisplayWidth as fit,wrapRows} from './text-width.js';
import {taskLabel} from './results.js';
import type {BindMouse} from './mouse.js';

export type ReadPanel=<T>(method:string,params:Record<string,unknown>)=>Promise<T>;
export function alertFor(task:Task) {
  const r=task.attention;
  return r?[r.execution&&'执行中断，待确认停止 ×'+r.execution,r.other&&'待确认停止'].filter(Boolean).join(' · '):'';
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

export function useInspection(api:ReadPanel|undefined,taskId:string|undefined,seq:number):{data?:TaskInspection;error:string} {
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

export function timelineLines(data?:TaskInspection) {
  if (!data) return [];
  return ['执行时间线 · 最近记录',...data.timeline.map(e=>new Date(e.at).toLocaleTimeString('zh-CN')+
    '  '+e.label+'  '+(e.attemptId??''))];
}
export function detailLines(data?:TaskInspection,includeTimeline=true) {
  if (!data) return [];
  return [
    ...(data.private.checkpoint?['进度记录 '+data.private.checkpoint.text,
      ...(data.private.checkpoint.decision?['协调决定 '+data.private.checkpoint.decision]:[])]:[]),
    ...(data.private.job?['作业 '+(data.private.job.external??data.private.job.id),
      ...(data.private.job.log?['日志 '+data.private.job.log]:[])]:[]),
    ...data.interrupted.map(i=>'执行中断，结果未知 · '+i.attemptId+' · 写锁保留到确认停止'),
    ...data.private.locks.map(l=>'写锁 '+l.target+' · '+l.status),
    ...data.private.resources.map(r=>'占用资源 '+r),
    ...data.private.sources.map(s=>'查阅 '+s.source+' / '+s.id+' · '+s.offset+'–'+(s.offset+s.size)),
    ...(includeTimeline?timelineLines(data):[]),
  ];
}

export function ExecutionPreview({task,width,rows,data,stale}:{task:Task;width:number;rows:number;data?:TaskInspection;stale?:boolean}) {
  const lines=[task.title,'验收  '+task.acceptanceCriteria,alertFor(task),
    (stale?'无新进展，尚无结束回执':taskLabel(task))+' · '+task.assignee+' · '+(task.activity?.phase??task.queueReason??''),
    task.steerPending?'插话送达待确认，避免重复发送。':'', task.turnError??'',
    task.waitsFor?.length?'等待  '+task.waitsFor.join('、'):'',
    ...detailLines(data,false),task.summary??''].filter(Boolean);
  return <Box width={width} height={rows} flexDirection="column" paddingLeft={2}>
    {lines.slice(0,rows).map((s,i)=><Text key={i} color={i===0?'cyan':undefined} bold={i===0} wrap="truncate-end">{fit(s!,width-3)}</Text>)}
  </Box>;
}

type Entry={label:string;go?:()=>void};
export type Menu={taskId:string};
/** What only the person at this machine can settle: that an interrupted turn has stopped. And the pages a member read. */
export function OperatorMenu({menu,api,close,width,height,bind}:{
  menu:Menu;api:ReadPanel;close:()=>void;width:number;height:number;bind:BindMouse;
}) {
  const [data,setData]=useState<TaskInspection>();
  const [notice,setNotice]=useState('读取中…');
  const [busy,setBusy]=useState(false);
  const [index,setIndex]=useState(0);
  const [confirm,setConfirm]=useState<Entry>();
  const [page,setPage]=useState<string[]>();
  const [refresh,setRefresh]=useState(0);
  const {taskId}=menu;
  useEffect(()=>{
    let live=true;
    setData(undefined);setConfirm(undefined);setNotice('读取中…');setIndex(0);
    void api<TaskInspection>('task.inspect',{taskId}).then(value=>{
      if (!live) return;
      setData(value);
      setNotice('');
    },e=>{if(live)setNotice(e.message);});
    return ()=>{live=false;};
  },[taskId,refresh]);
  function run(action:()=>Promise<unknown>,done?: (value:unknown)=>void) {
    setBusy(true);
    void action().then(v=>{if(done) done(v);else setRefresh(n=>n+1);setNotice('已更新');},
      e=>setNotice(e.message)).finally(()=>setBusy(false));
  }
  const entries:Entry[]=[];
  const add=(label:string,go?:()=>void)=>entries.push({label,go});
  const ask=(label:string,go:()=>void)=>add(label,()=>setConfirm({label,go}));
  if (data) {
    if (data.interrupted.length) {
      add('上一轮中途断开，结果未知。旧执行停止前，它的目录写锁一直保留。');
      add('先核对文件、Git 和外部操作的实际状态。确认后任务继续，新一轮会先核对现场，不重做已完成的部分。');
      ask('确认旧执行已停止，继续任务',()=>run(()=>api('task.unpause',{taskId,commandId:'cmd-'+randomUUID()})));
    }
    for (const s of data.private.sources) add('重查原文 · '+s.source+' / '+s.id+' · '+s.offset,
      ()=>run(()=>api('task.reference',{taskId,key:s.key}),v=>{
        const text=(v as {content:string}).content;
        setPage(text.split('\n').flatMap(l=>wrapRows(l,width-5)));setIndex(0);
      }));
    if (!entries.length) add('暂无待确认的执行或可重查的资料');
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
    if (confirm) {if (input==='y'&&k.eventType!=='repeat') confirm.go?.();setConfirm(undefined);return;}
    if (k.escape||input==='q') {
      if (page) {setPage(undefined);setIndex(0);} else close();
    } else if (k.upArrow||k.pageUp||input==='k') setIndex(Math.max(0,cursor-(k.pageUp?rows:1)));
    else if (k.downArrow||k.pageDown||input==='j') setIndex(Math.min(last,cursor+(k.pageDown?rows:1)));
    else if (k.return) items[cursor]?.go?.();
    else if (input==='r') setRefresh(n=>n+1);
  });
  return <Box flexDirection="column" height={height} paddingX={1}>
    <Text bold color="cyan">{'本机核对与证据 · '+taskId}</Text>
    <Text dimColor>↑↓ 选择 · Enter 打开 · r 刷新 · Esc 返回</Text>
    {items.slice(start,start+rows).map((e,i)=><Box key={i} height={1} ref={bind({click:()=>{
      if (!busy&&!confirm){setIndex(start+i);e.go?.();}
    }})}><Text color={i+start===cursor?'cyan':undefined} wrap="truncate-end">{i+start===cursor?'› ':'  '}{fit(e.label,width-5)}</Text></Box>)}
    <Text color="yellow" wrap="truncate-end">{busy?'处理中…':confirm?'按 y 确认 · '+confirm.label:notice}</Text>
  </Box>;
}
