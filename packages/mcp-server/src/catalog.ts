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
const context = tool('agora_context','查任务、成员、历史或频道。results 查本任务已收意见，evidenceRef 查原文。',
  {view:choices('tasks','roster','history','channel','results'),scopeId:'string',limit:'integer',evidenceRef:'string'});
const library = tool('agora_library','搜已发布知识。project 查草稿，local 查本机资料。用结果的 path 和 ref 核对原文。',
  {action:choices('search','list','read'),query:'string',scope:choices('shared','project','local'),path:'string',ref:'string',projectId:'string'});
const check = (names:string[]) => tool('agora_check','在受控目录运行登记的检查，复用相同提交的结果。',
  {name:choices(...names),fresh:'boolean'},['name']);
const commit = tool('agora_commit','仅提交本任务指定文件，保留已有改动。',{files:strings,message:'string'},['files','message']);
const decision = tool('agora_handoff','只裁决本次指定版本。退回时在 note 写清原因。',
  {action:choices('review_artifact'),artifactId:'string',verdict:choices('accepted','rejected'),note:'string'},['action','artifactId','verdict']);

type Profile = 'normal' | 'idle' | 'review' | 'readonly' | 'task' | 'consult';
type Options = {library?:boolean; checks?:string[]; fixed?:boolean; configure?:boolean; frozen?:boolean; requests?:boolean; commit?:boolean};

function board(frozen:boolean) {
  if (frozen) return tool('agora_board','查看看板。',{action:choices('read'),scopeId:'string',itemId:'string'});
  return tool('agora_board','默认读当前看板。write 指定 itemId 和 revision（新建为 0），选 text 改正文、patch 改字段或 content 整项替换。',
    {action:choices('read','write'),itemId:'string',
      revision:'integer',text:'string',patch:'object',content:'object',scopeId:'string'},['action']);
}

function collaboration(role:AgentRole, running:boolean, writable:boolean) {
  const actions = running ? ['ask','review','delegate','message','spawn','wait'] :
    role==='chief' ? ['ask','review','delegate','message'] : role==='pm' ? ['delegate','message'] : ['message'];
  return tool('agora_collaborate',
    (running ? '默认等结果自动继续。并行自办用 wait:false，之后 wait。' :
      role==='chief' ? 'ask 单次咨询，review 汇总，delegate 派单或传 agent=chief 自己执行。' : 'delegate 派单。') +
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

function delivery(requests:boolean) {
  if(requests) return tool('agora_handoff','处理当前收到的请求。',{
    action:choices('list','resolve_internal'),requestId:'string',stage:choices('adopted','rejected','cancelled'),
  },['action']);
  const fields = {versionRef:'string',kind:'string',evidence:'string',checksPassed:'boolean'};
  return tool('agora_handoff','提交固定版本。request 可指定依赖。',
      {action:choices('submit_artifact','request'),...fields,items:{type:'array',items:{type:'object',
        properties:{handlerAgentId:{type:'string'},targetTaskId:{type:'string'},
          summary:{type:'string'},}}},quorum:'object',deadlineMs:'integer',partialPolicy:'string'},['action']);
}

export function sessionCatalog(role:AgentRole, profile:Profile, opts:Options={}):McpToolDescriptor[] {
  if(profile==='review') return [tool('agora_context','查看本轮指定交付。',{evidenceRef:'string'},['evidenceRef']),decision];
  if(profile==='consult') return [tool('agora_context','查看指定任务。',{}),
    ...(opts.fixed?[delivery(false)]:[])];
  const running=profile==='task'||profile==='readonly';
  if(profile==='idle') return [context];
  const tools=[context,board(!!opts.frozen)];
  if(role==='chief'||opts.library) tools.push(library);
  if(opts.frozen) return tools;
  tools.push(collaboration(role,running,profile!=='readonly'));
  if(opts.configure) tools.push(configure(role));
  if(opts.checks?.length) tools.push(check(opts.checks));
  if(opts.commit) tools.push(commit);
  if(opts.fixed||opts.requests) tools.push(delivery(!!opts.requests));
  return tools;
}
