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
  id:{type:'string'},text:{type:'string'},adapter:choices('codex-app-server','agy-acp'),model:{type:'string'},effort:{type:'string'},
}};
const members = {type:'array',minItems:1,items:member};
const context = tool('agora_context','history 查历史任务。Chief 查用户对话用 view=channel、scopeId=root。results 查本任务已收意见，evidenceRef 查原文。',
  {view:choices('tasks','roster','history','channel','results'),scopeId:'string',limit:'integer',evidenceRef:'string'});
const library = tool('agora_library','搜已发布知识。project 查草稿，local 查本机资料。用结果的 path 和 ref 核对原文。',
  {action:choices('search','list','read'),query:'string',scope:choices('shared','project','local'),path:'string',ref:'string',projectId:'string'});
const check = (names:string[]) => tool('agora_check','在受控目录运行登记的检查，复用相同提交的结果。',
  {name:choices(...names),fresh:'boolean'},['name']);
const commit = tool('agora_commit','仅提交本任务指定文件，保留已有改动。',{files:strings,message:'string'},['files','message']);
const proof = tool('agora_handoff','提交本次合并版本的检查结果和证据。',
  {action:choices('submit_artifact'),versionRef:'string',evidence:'string',checksPassed:'boolean'},
  ['action','versionRef','evidence','checksPassed']);

type Profile = 'normal' | 'idle' | 'readonly' | 'task' | 'consult';
type Options = {library?:boolean; checks?:string[]; verify?:boolean; configure?:boolean; frozen?:boolean; commit?:boolean; saveDocument?:boolean};

function board(frozen:boolean, chief:boolean, saveDocument?:boolean) {
  if (frozen) return tool('agora_board','查看看板。',{action:choices('read'),scopeId:'string',itemId:'string'});
  return tool('agora_board','看板 write 传 itemId 和 revision（新建为 0），text 改正文、patch 改字段或 content 替换。' +
    '内部交接文档单传 artifact（文件名.md，read 用 * 列目录）。' +
    (saveDocument ? 'write 加 text 新建文档，或加 itemId 和 revision 导出当前看板正文。多仓指定 projectId。' : ''),
    {action:choices('read','write'),itemId:'string',artifact:'string',...(chief ? {projectId:'string'} : {}),
      revision:'integer',text:'string',patch:'object',content:'object',scopeId:'string'},['action']);
}

function collaboration(role:AgentRole, running:boolean, writable:boolean) {
  const actions = running ? ['ask','review','delegate','message','spawn','wait'] :
    role==='chief' ? ['ask','review','delegate','message'] : role==='pm' ? ['delegate','message'] : ['message'];
  return tool('agora_collaborate',
    (running ? '默认等结果自动继续。并行自办用 wait:false，之后 wait。' :
      role==='chief' ? 'ask 直接返回各自答复，review 由你汇总，delegate 派单或传 agent=chief 自己执行。' : 'delegate 派单。') +
    'text 写要求，agent 指定成员，或 members 逐人指定型号与分工。message 可指定 scopeId 广播。',
    {action:choices(...actions),text:'string',agent:'string',scopeId:'string',
      members,required:'boolean',...(running||role==='chief'?{itemId:'string'}:{}),
      ...(running ? {revision:'integer',wait:'boolean',taskIds:strings} : role==='chief'?{projectId:'string',team:members,readOnly:'boolean'}:{readOnly:'boolean'}),
      ...(writable ? {scopeDir:'string',worktree:'boolean',...(running?{fix:'boolean'}:{})} : {})},['action']);
}

function configure(role:AgentRole) {
  return role==='chief'
    ? tool('agora_configure','管理团队与模型。用 yaml 预览或应用整体设置，单项操作指定项目或成员。',
        {action:choices('list','preview','apply','create','update' ,'remove'),yaml:'string',projectId:'string',
          agent:'string',rootDir:'string',name:'string',adapter:choices('codex-app-server','agy-acp'),model:'string',
          effort:'string',active:'boolean'},['action'])
    : tool('agora_configure','管理本项目成员。临时增员优先用协作工具。',
        {action:choices('list','create','update','remove'),agent:'string',active:'boolean',
          adapter:choices('codex-app-server','agy-acp'),model:'string',effort:'string'},['action']);
}

export function sessionCatalog(role:AgentRole, profile:Profile, opts:Options={}):McpToolDescriptor[] {
  if(profile==='consult') return [tool('agora_context','查看指定任务。',{})];
  const running=profile==='task'||profile==='readonly';
  if(profile==='idle') return [context];
  const tools=[context,board(!!opts.frozen,role==='chief',opts.saveDocument)];
  if(role==='chief'||opts.library) tools.push(library);
  if(opts.frozen) return tools;
  tools.push(collaboration(role,running,profile!=='readonly'));
  if(opts.configure) tools.push(configure(role));
  if(opts.checks?.length) tools.push(check(opts.checks));
  if(opts.commit) tools.push(commit);
  if(opts.verify) tools.push(proof);
  return tools;
}
