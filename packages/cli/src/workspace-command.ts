import { createInterface } from 'node:readline/promises';
import type { AgoraDaemonClient } from '@agora/daemon';
import { agoraHome, startLocalDaemon } from './startup.js';
import { backups, change, preview } from './workspace-files.js';
import type { Receipt } from './workspace-prepare.js';
import type { CliIo } from './user-commands.js';

export function describePlan(info:ReturnType<typeof preview>) {
  const {workspace,root,action,configFile,stats,after,bindings,estimatedBytes,blockers}=info;
  return [
    (action.backup?'恢复 '+action.backup:action.keepConfig?'仅清空历史':'重置团队和历史')+' · '+workspace,
    '目录 '+root,'配置 '+configFile+' → '+after.config,
    '成员 '+stats.members+' → '+after.members+' · 项目 '+after.projects.join('、'),
    '归档 '+stats.sessions+' 个会话检查点、'+stats.turns+' 轮、'+stats.waves+' 个目标、'+stats.tasks+' 个任务、'+stats.messages+' 条消息',
    '项目文档 '+stats.documents+' 份 · 预计备份 '+(estimatedBytes/1048576).toFixed(2)+' MiB',
    '知识绑定 '+bindings.map(b=>b.project+(b.retained?' 保留':' 停用')).join('、')+
      ' · 候选 '+stats.candidates+' · 证据关联 '+stats.evidence,
    '保留本机知识、采集策略、代码和 Git 改动。关闭本工作区的远程分享。',
    ...blockers.map(reason=>'暂不可执行 · '+reason)
  ].join('\n');
}

export async function workspaceCommand(client:AgoraDaemonClient,socket:string,id:string,words:string[],
  flags:Record<string,string|boolean>,io:CliIo) {
  const [,kind,backup]=words,home=agoraHome();
  const json=(data:unknown)=>io.stdout(JSON.stringify(data,null,2)+'\n');
  if (io.operator && io.operator!=='cli' || flags.socket || flags.config || flags['self-dev'] ||
      flags['command-id'] || flags['dry-run'] && flags.confirm) throw new Error('请用本机命令，预览和确认分开执行');
  if(kind==='backups' && words.length===2 && !flags['keep-config'] && !flags.confirm && !flags['dry-run']) {
    json(backups(home,id));
    return 0;
  }
  if(words.length!==(kind==='restore'?3:2)) throw new Error('请核对工作区命令及备份编号');
  const action=change({kind,backup,keepConfig:flags['keep-config']});
  let confirm=flags.confirm;
  if(!confirm){
    const info=preview(home,id,action);
    if(flags.json) json(info);
    else io.stdout(describePlan(info)+'\n');
    if(flags['dry-run']) return 0;
    if(info.blockers.length) throw new Error('请先处理以上阻塞项');
    if(!process.stdin.isTTY || !process.stdout.isTTY || flags.json)
      throw new Error('操作未执行。请用 --dry-run --json 预览，核对后传 --confirm <confirm 字段>');
    const rl=createInterface({input:process.stdin,output:process.stdout});
    try {
      const answer=await rl.question('输入完整工作区 ID 继续，直接回车取消 > ');
      if(answer!==id) {io.stdout('已取消，工作区未改变。\n');return 0;}
      confirm=info.confirm;
    } finally {rl.close();}
  }
  if(typeof confirm!=='string'||!/^[0-9a-f]{64}$/.test(confirm)) throw new Error('请重新预览并核对确认摘要');
  await startLocalDaemon(socket);
  await client.connect();
  const result=await client.request<Receipt>('workspace.switch',{workspaceId:id,...action,confirm});
  if(flags.json) json(result);
  else io.stdout('已完成 · '+result.workspace+'\n生效配置 '+result.configFile+
    '\n恢复本次操作前的状态请使用 '+result.restore+'\n');
  return 0;
}
