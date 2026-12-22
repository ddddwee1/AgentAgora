import type { AgentRole } from '@agora/protocol';

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

type Property = string | Record<string, unknown>;
const choices = (...values: string[]) => ({type:'string',enum:values});
const strings = {type:'array',minItems:1,items:{type:'string'}};
function tool(name:string,description:string,fields:Record<string,Property>,required:string[]=[]):McpToolDescriptor {
  const properties = Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,typeof v==='string'?{type:v}:v]));
  return {name,description,inputSchema:{type:'object',properties,...(required.length ? {required} : {})}};
}

const member = {type:'object',additionalProperties:false,properties:{
  id:{type:'string'},text:{type:'string'},repoWrite:{type:'boolean'},adapter:choices('codex-app-server','agy-acp'),model:{type:'string'},effort:{type:'string'},
}};
const members = {type:'array',minItems:1,items:member};
const context = tool('agora_context','默认当前任务和近期引用。assignment 查本人完整任务，channel 查本频道，results 查交付和构建文件，evidenceRef 取正文，offset 和 limit 可分段。',
  {view:choices('assignment','tasks','roster','history','channel','results'),scopeId:'string',limit:'integer',offset:'integer',evidenceRef:'string'});
const library = (sync:boolean) => tool('agora_library',
  'shared 查本机发布快照，不自动更新。project 查草稿，local 查本机。用 path 和 ref 核对原文。' +
    (sync ? '获授权发布后用 sync 同步，再用 search 核验。' : ''),
  {action:choices('search','list','read',...(sync ? ['sync'] : [])),query:'string',
    scope:choices('shared','project','local'),path:'string',ref:'string',projectId:'string'});
const check = (names:string[]) => tool('agora_check','运行已登记的本机检查，干净版本可复用。长检查传 background:true，结束本轮后接续，或同名同步收取。offset=0 读本任务最近检查日志，不重跑。勿轮询。',
  {name:choices(...names),fresh:'boolean',background:'boolean',offset:'integer',limit:'integer'},['name']);
const commit = tool('agora_commit','仅提交本任务指定文件，保留已有改动。',{files:strings,message:'string'},['files','message']);
const proof = tool('agora_handoff','提交本次合并版本的检查结果和证据。',
  {action:choices('submit_artifact'),versionRef:'string',evidence:'string',checksPassed:'boolean'},
  ['action','versionRef','evidence','checksPassed']);

type Profile = 'normal' | 'idle' | 'readonly' | 'task' | 'consult';
type Options = {repoWrite?:boolean; library?:boolean; checks?:string[]; verify?:boolean; configure?:boolean; frozen?:boolean; commit?:boolean; saveDocument?:boolean};

function board(frozen:boolean, chief:boolean, saveDocument?:boolean, share=false) {
  if (frozen) return tool('agora_board','查看看板。',{action:choices('read'),scopeId:'string',itemId:'string'});
  return tool('agora_board','写看板传 itemId、revision（新建 0）和 text、patch 或 content。' +
    'artifact 填文件名.md，* 列目录。长文默认 6000 字，按 nextOffset 续读。' +
    (share?'write 传 file（相对路径，可在 .local/ 下）和 versionRef 共享到目标结束。':'') +
    (saveDocument ? 'write 加 text 或 itemId 和 revision 存文档。多仓传 projectId。' : ''),
    {action:choices('read','write'),...(share?{file:'string',versionRef:'string'}:{}),itemId:'string',artifact:'string',...(chief ? {projectId:'string'} : {}),
      offset:'integer',limit:'integer',revision:'integer',text:'string',patch:'object',content:'object',scopeId:'string'},['action']);
}

function collaboration(role:AgentRole, running:boolean, writable:boolean, repoWrite=true) {
  const actions = running ? ['ask','review','delegate','message','wait','continue','blocked','adjust'] :
    role==='chief' ? ['ask','review','delegate','message'] : ['delegate','message'];
  return tool('agora_collaborate',
    (running ? '必需委派和必需评审默认按次后台回报，同一 members 一起回报。wait:true 同步，wait 指定 taskIds 合并等待。followUp 填同伴上次任务编号，复审聚焦增量，续作可沿用上下文，fresh:true 新开。continue 续跑，blocked 向委派人求助，user:true 专问用户。adjust 传 taskIds 和 pause、scopeDir、repoWrite:false 或 agent 调整自己的任务。message 带 taskIds 直接回答求助。' :
      role==='chief' ? 'ask 直接返回各自答复，review 由你汇总，delegate 派单或传 agent=chief 自己执行。' : 'delegate 派单。') +
    '用 text 和 agent 或 members 派单。默认共享仓库。实验用 repoWrite:false 临时目录。仅 worktree:true 申请独立副本并授权本地提交。回执只表示已派单，启动查 context。message 实时送达运行中的同伴，空闲时留言。',
    {action:choices(...actions),text:'string',agent:'string',scopeId:'string',
      members,required:'boolean',...(running||role==='chief'?{itemId:'string'}:{}),
      ...(running ? {revision:'integer',wait:'boolean',followUp:'string',fresh:'boolean',taskIds:strings,pause:'boolean',user:'boolean'} : role==='chief'?{projectId:'string',team:members}:{}),
      ...(writable ? {readOnly:'boolean',...(repoWrite?{repoWrite:'boolean',scopeDir:'string',worktree:'boolean'}:{}),...(running?{fix:'boolean'}:{})} : {})},['action']);
}

function configure(role:AgentRole) {
  const chief = role === 'chief';
  return tool('agora_configure',chief ? '管理团队与模型。用 yaml 预览或应用整体设置。' : '管理本项目成员。',
    {action:choices('list','create','update','remove',...(chief ? ['preview','apply'] : [])),
      ...(chief ? {yaml:'string',projectId:'string',rootDir:'string',name:'string'} : {}),
      agent:'string',active:'boolean',adapter:choices('codex-app-server','agy-acp'),model:'string',effort:'string'},['action']);
}

export function sessionCatalog(role:AgentRole, profile:Profile, opts:Options={}):McpToolDescriptor[] {
  if(profile==='consult') return [tool('agora_context','查看指定任务。',{})];
  if(profile==='idle') return [context];
  const running=profile!=='normal';
  const tools=[context,board(!!opts.frozen,role==='chief',opts.saveDocument,profile==='task')];
  if(role==='chief'||opts.library) tools.push(library(
    role==='chief' && profile==='task' && !!opts.saveDocument && opts.repoWrite!==false && !opts.verify && !opts.frozen));
  if(opts.frozen) return tools;
  tools.push(collaboration(role,running,profile!=='readonly',opts.repoWrite));
  if(!running && opts.configure) tools.push(configure(role));
  if(opts.checks?.length) tools.push(check(opts.checks));
  if(opts.commit) tools.push(commit);
  if(opts.verify) tools.push(proof);
  return tools;
}
