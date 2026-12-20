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
const context = tool('agora_context','history 查任务，channel 加 scopeId 查消息（Chief 用 root）。results 查同项目同目标的交付和自己的历史交付，单传 evidenceRef 取全文。若截断，加 offset 和 limit 分段取。',
  {view:choices('tasks','roster','history','channel','results'),scopeId:'string',limit:'integer',offset:'integer',evidenceRef:'string'});
const library = tool('agora_library','搜已发布知识。project 查草稿，local 查本机资料。用结果的 path 和 ref 核对原文。',
  {action:choices('search','list','read'),query:'string',scope:choices('shared','project','local'),path:'string',ref:'string',projectId:'string'});
const check = (names:string[]) => tool('agora_check','在受控目录运行登记的检查，复用相同提交的结果。',
  {name:choices(...names),fresh:'boolean'},['name']);
const commit = tool('agora_commit','仅提交本任务指定文件，保留已有改动。',{files:strings,message:'string'},['files','message']);
const proof = tool('agora_handoff','提交本次合并版本的检查结果和证据。',
  {action:choices('submit_artifact'),versionRef:'string',evidence:'string',checksPassed:'boolean'},
  ['action','versionRef','evidence','checksPassed']);

type Profile = 'normal' | 'idle' | 'readonly' | 'task' | 'consult';
type Options = {repoWrite?:boolean; library?:boolean; checks?:string[]; verify?:boolean; configure?:boolean; frozen?:boolean; commit?:boolean; saveDocument?:boolean};

function board(frozen:boolean, chief:boolean, saveDocument?:boolean) {
  if (frozen) return tool('agora_board','查看看板。',{action:choices('read'),scopeId:'string',itemId:'string'});
  return tool('agora_board','写看板传 itemId、revision（新建 0）和 text、patch 或 content。' +
    'artifact 填文件名.md，* 列目录。' +
    (saveDocument ? 'write 加 text 或 itemId 和 revision 存文档。多仓传 projectId。' : ''),
    {action:choices('read','write'),itemId:'string',artifact:'string',...(chief ? {projectId:'string'} : {}),
      revision:'integer',text:'string',patch:'object',content:'object',scopeId:'string'},['action']);
}

function collaboration(role:AgentRole, running:boolean, writable:boolean, repoWrite=true) {
  const actions = running ? ['ask','review','delegate','message','wait','continue','blocked'] :
    role==='chief' ? ['ask','review','delegate','message'] : ['delegate','message'];
  return tool('agora_collaborate',
    (running ? '默认等待。wait:false 后台执行，必要结果自动接续，wait 可提前取回。中途结束本轮用 continue 加 text 说明下一步，受阻用 blocked 加 text 提问，先由委派人答复。' :
      role==='chief' ? 'ask 直接返回各自答复，review 由你汇总，delegate 派单或传 agent=chief 自己执行。' : 'delegate 派单。') +
    '临时构建、远端实验等不改本地仓库的委派传 repoWrite:false（可按成员指定）。用 text 和 agent 或 members 分工。派单自动建临时成员并返回 taskIds，未获 ID 不算派单。message 只留言。',
    {action:choices(...actions),text:'string',agent:'string',scopeId:'string',
      members,required:'boolean',...(running||role==='chief'?{itemId:'string'}:{}),
      ...(running ? {revision:'integer',wait:'boolean',taskIds:strings} : role==='chief'?{projectId:'string',team:members}:{}),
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
  const tools=[context,board(!!opts.frozen,role==='chief',opts.saveDocument)];
  if(role==='chief'||opts.library) tools.push(library);
  if(opts.frozen) return tools;
  tools.push(collaboration(role,running,profile!=='readonly',opts.repoWrite));
  if(!running && opts.configure) tools.push(configure(role));
  if(opts.checks?.length) tools.push(check(opts.checks));
  if(opts.commit) tools.push(commit);
  if(opts.verify) tools.push(proof);
  return tools;
}
