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
const context = (role:AgentRole) => tool('agora_context','当前任务、成员、历史或频道。单传 evidenceRef 查已采纳的交付。',
  {view:choices('tasks','roster','history','channel'),scopeId:'string',limit:'integer',evidenceRef:'string',...(role==='chief'?{audit:'boolean'}:{})});
const library = tool('agora_library','搜已发布知识。project 查草稿，local 查本机资料。用结果的 path 和 ref 核对原文。',
  {action:choices('search','list','read'),query:'string',scope:choices('shared','project','local'),path:'string',ref:'string',projectId:'string'});
const check = (names:string[]) => tool('agora_check','在受控目录运行登记的检查，复用相同提交的结果。',
  {name:choices(...names),fresh:'boolean'},['name']);
const commit = tool('agora_commit','仅提交本任务指定文件，保留已有改动。',{files:strings,message:'string'},['files','message']);
const decision = tool('agora_handoff','只裁决本次指定版本。退回时在 note 写清原因。',
  {action:choices('review_artifact'),artifactId:'string',verdict:choices('accepted','rejected'),note:'string'},['action','artifactId','verdict']);

type Profile = 'normal' | 'idle' | 'review' | 'peer' | 'readonly' | 'formal' | 'task' | 'consult';
type Options = {library?:boolean; checks?:string[]; fixed?:boolean; configure?:boolean; frozen?:boolean; contracts?:boolean; commit?:boolean};

function board(role:AgentRole, frozen:boolean, contracts:boolean) {
  if (frozen) return tool('agora_board','查看看板。',{action:choices('read'),scopeId:'string',itemId:'string'});
  const publish = contracts && role==='pm';
  return tool('agora_board','默认读当前看板。write 指定 itemId 和 revision（新建为 0），选 text 改正文、patch 改字段或 content 整项替换。',
    {action:choices('read','write',...(publish?['list_contracts','publish_contract']:[])),itemId:'string',
      revision:'integer',text:'string',patch:'object',content:'object',scopeId:'string',
      ...(publish?{contractId:'string',schemaPayload:'string',changelog:'string'}:{})},['action']);
}

function collaboration(role:AgentRole, running:boolean, writable:boolean) {
  const actions = running ? ['ask','review','delegate','message','spawn','wait'] :
    role==='chief' ? ['ask','review','delegate','message'] : role==='pm' ? ['delegate','message'] : ['message'];
  return tool('agora_collaborate',
    (running ? '默认等结果自动继续。并行自办用 wait:false，之后 wait。' :
      role==='chief' ? 'ask 单次咨询，review 交回你汇总，delegate 派单。' : 'delegate 派单。') +
    'text 写要求，agent 指定成员，或 members 逐人指定型号与分工。message 可指定 scopeId 广播。',
    {action:choices(...actions),text:'string',agent:'string',scopeId:'string',
      members,required:'boolean',...(running||role==='chief'?{itemId:'string'}:{}),
      ...(running ? {revision:'integer',wait:'boolean',taskIds:strings} : role==='chief'?{projectId:'string',team:members,readOnly:'boolean'}:{readOnly:'boolean'}),
      ...(writable ? {scopeDir:'string',worktree:'boolean',reviewerWorkerId:'string',...(running?{fix:'boolean'}:{})} : {})},['action']);
}

function configure(role:AgentRole) {
  return role==='chief'
    ? tool('agora_configure','管理团队与模型。用 yaml 预览或应用整体设置，单项操作指定项目或成员。',
        {action:choices('list','preview','apply','create','update','remove','promote'),yaml:'string',projectId:'string',
          agent:'string',rootDir:'string',name:'string',adapter:choices('codex-app-server','agy-acp'),model:'string',
          effort:'string',active:'boolean',persistRuntimeModel:'boolean',pinRuntimeModel:'boolean'},['action'])
    : tool('agora_configure','管理本项目成员。临时增员优先用协作工具。',
        {action:choices('list','create','update','remove'),agent:'string',active:'boolean',
          adapter:choices('codex-app-server','agy-acp'),model:'string',effort:'string'},['action']);
}

// Formal contracts are confined to explicit fixed deliveries and the PM resolving one.
function delivery(formal:boolean,contracts:boolean) {
  if (contracts) return tool('agora_handoff','处理已登记的跨项目契约。普通问答直接用协作工具。',
    {action:choices('list','request_external','offer','adopt','reject_offer','resolve_internal'),
      internalRequestId:'string',externalRequestId:'string',requestId:'string',contractId:'string',toProjectId:'string',
      toPmId:'string',summary:'string',versionConstraint:'string',offeredRevision:'integer',offeredPayload:'string',
      adoptedRevision:'integer',boardItemId:'string',expectedBoardRevision:'integer',stage:'string',reason:'string'},['action']);
  const fields = {versionRef:'string',kind:'string',evidence:'string',checksPassed:'boolean'};
  return formal ? tool('agora_handoff','提交指定版本的独立审核报告。',
    {action:choices('submit_artifact'),...fields,verdict:choices('accepted','rejected')},['action','versionRef','verdict','evidence']) :
    tool('agora_handoff','提交固定版本。仅正式依赖用 request 登记 items。',
      {action:choices('submit_artifact','request'),...fields,items:{type:'array',items:{type:'object',
        properties:{handlerAgentId:{type:'string'},targetTaskId:{type:'string'},contractId:{type:'string'},
          summary:{type:'string'},versionConstraint:{type:'string'}}}},quorum:'object',deadlineMs:'integer',partialPolicy:'string'},['action']);
}

export function sessionCatalog(role:AgentRole, profile:Profile, opts:Options={}):McpToolDescriptor[] {
  if(profile==='peer') return [decision];
  if(profile==='review') return [tool('agora_context','查看本轮指定交付。',{evidenceRef:'string'},['evidenceRef']),decision];
  if(profile==='consult'||profile==='formal') return [tool('agora_context','查看指定任务。',{}),
    ...(profile==='formal'||opts.fixed?[delivery(profile==='formal',false)]:[])];
  const running=profile==='task'||profile==='readonly';
  if(profile==='idle') return [context(role)];
  const tools=[context(role),board(role,!!opts.frozen,!!opts.contracts)];
  if(role==='chief'||opts.library) tools.push(library);
  if(opts.frozen) return tools;
  tools.push(collaboration(role,running,profile!=='readonly'));
  if(opts.configure) tools.push(configure(role));
  if(opts.checks?.length) tools.push(check(opts.checks));
  if(opts.commit) tools.push(commit);
  if(opts.fixed||opts.contracts) tools.push(delivery(false,!!opts.contracts));
  return tools;
}
