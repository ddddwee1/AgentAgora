import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

export const kbHelp = `  kb status [--project id]     Show knowledge sources, cache and capture policy
  kb search <words> [--tag name] [--limit n] [--scope shared|local] | kb list [--scope local] | kb pull
  kb show <id|agora://kb/id> [--ref ref --offset n --limit n] [--scope shared] | kb history <id>
  kb edit [id] --file draft.md [--title text] [--tags a,b] [--scope text] [--project id]
    [--kind note|correction --target id] [--expected revision] [--base version] [--local-only | --shareable]
    New drafts need a title. Updates need --expected. For the first edit of shared content use --expected 0 --base version.
  kb push [id --expected revision [--merge id --merge-base version | --accept note-id]]
  kb pending | kb receipt <op>         Without an id, push lists drafts and pending operations.
  kb feedback <id> useful|unhelpful|wrong|tested [--hardware ascend910|ascend950|cpu|gpu]
  kb report <id> sensitive|incorrect|spam|unsafe | kb withdraw <id> --base version
  kb admin list | kb admin hide|restore|purge|undo <id> --base version
  kb admin transfer <id> --base version --to name | kb admin rollback <id> --base version --version n
  Append --op uuid --confirm digest to the original command after reviewing the local preview.
`;

const send = ['op', 'confirm'];
const edit = ['file','title','tags','scope','kind','target','expected','base','local-only','shareable'];
const actions: Record<string, string[]> = {
  status:[], search:['tag','limit','scope'], show:['ref','offset','limit','scope'], list:['scope'], pull:[], history:[], edit,
  pending:[], receipt:[], push:['expected','merge','merge-base','accept',...send],
  feedback:['hardware',...send], report:send, withdraw:['base',...send],
  admin:['base','to','version',...send],
};
export const kbOptions = {
  values: ['project', ...new Set(Object.values(actions).flat().filter(k => k !== 'local-only' && k !== 'shareable'))],
  switches: ['local-only','shareable'],
};
export const kbReads = ['search','show'];

// Only the local operator opens a file. Neither the path nor a shell command crosses the RPC boundary.
function readDraft(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 128 * 1024) throw new Error('正文须为不超过 128 KiB 的普通 UTF-8 文件');
    return new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(fd));
  } finally { closeSync(fd); }
}

export function kbRequest(positionals:string[], flags:Record<string,string|boolean>, remote:boolean) {
  const [,command = '', ...rest] = positionals;
  const [id, arg] = rest;
  const flag = (name:string) => typeof flags[name] === 'string' ? flags[name] : undefined;
  const usage = (): never => { throw new Error('请核对 kb 参数。输入 agora kb --help 查看用法'); };
  const number = (name:string, min=0) => {
    const raw = flag(name);
    if (raw === undefined) return;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw)<min) usage();
    return Number(raw);
  };
  if (remote && !kbReads.includes(command)) throw new Error('Remote 只能搜索和阅读共享知识');
  if (!Object.hasOwn(actions,command)) usage();
  if ((kbReads.includes(command)||command==='list') && flags.scope && flags.scope !== 'shared' && (remote||flags.scope !== 'local'))
    throw new Error('请核对查询范围。Remote 只支持 --scope shared');
  for (const name of [...kbOptions.values, ...kbOptions.switches]) {
    if (name !== 'project' && flags[name] !== undefined && !actions[command]!.includes(name))
      throw new Error('kb ' + command + ' 不支持 --' + name);
  }
  const op = flag('op'), confirm = flag('confirm');
  if (confirm && !op) usage();
  const expected = number('expected'), base = number('base',1), limit = number('limit',1);
  const request = (args: Record<string,unknown> = {}) => ({
    exchange:true, projectId:flag('project'), action:command, ...(remote && {remoteRead:true}), ...args,
  });
  switch (command) {
    case 'search': {
      const query = rest.join(' ').trim();
      if (!query) usage();
      return request({query,tag:flag('tag'),limit,scope:flag('scope')});
    }
    case 'show':
      if (!id || rest.length !== 1) usage();
      return request({action:'read',id,ref:flag('ref'),offset:number('offset'),limit,scope:flag('scope')});
    case 'list':
      if(rest.length) usage();
      return request({scope:flag('scope')});
    case 'status': case 'pending': case 'pull':
      if (rest.length) usage();
      return request();
    case 'history': case 'receipt':
      if (!id || rest.length !== 1) usage();
      return request(command === 'history' ? {id} : {op:id});
    case 'edit': {
      const file = flag('file'), title = flag('title'), kind = flag('kind'), target = flag('target');
      if (!file || rest.length > 1 || (rest.length && !id) ||
          (id ? expected === undefined || expected === 0 && !base : !title?.trim() || expected || base || flags.shareable) ||
          (flags['local-only'] && flags.shareable) ||
          (kind && !['note','correction','article'].includes(kind)) ||
          !!target !== (kind === 'note' || kind === 'correction')) return usage();
      const tags = flag('tags')?.split(',').map(t=>t.trim());
      if (tags?.some(t=>!t)) usage();
      return request({action:'write',id,title,content:readDraft(file),tags,scope:flag('scope'),kind,target,
        expected:expected ?? 0,base,localOnly:flags['local-only'] ? true : flags.shareable ? false : undefined});
    }
    case 'push': {
      const merge = flag('merge'), mergeBase = number('merge-base',1), accept = flag('accept');
      if (!rest.length && expected === undefined && !merge && !mergeBase && !accept && !op && !confirm)
        return request({action:'pending'});
      if (rest.length !== 1 || !id || !expected || !!merge !== !!mergeBase || (merge && accept)) usage();
      return request({id,expected,merge,mergeBase,accept,op,confirm});
    }
    case 'feedback': {
      const hardware = flag('hardware');
      if (rest.length !== 2 || !id || !['useful','unhelpful','wrong','tested'].includes(arg ?? '') ||
          hardware && (arg!=='tested' || !['ascend910','ascend950','cpu','gpu'].includes(hardware))) usage();
      return request({id,vote:arg,hardware,op,confirm});
    }
    case 'report':
      if (rest.length !== 2 || !id || !['sensitive','incorrect','spam','unsafe'].includes(arg ?? '')) usage();
      return request({id,reason:arg,op,confirm});
    case 'withdraw':
      if (rest.length !== 1 || !id || !base) usage();
      return request({id,base,op,confirm});
    case 'admin': {
      const to = flag('to'), version = number('version',1);
      if (id === 'list' && rest.length === 1 && !to && !version && !base && !op && !confirm)
        return request({command:id});
      if (!['hide','restore','purge','undo','transfer','rollback'].includes(id ?? '') ||
          rest.length !== 2 || !arg || !base || !!to !== (id === 'transfer') || !!version !== (id === 'rollback')) usage();
      return request({command:id,id:arg,base,to,version,op,confirm});
    }
    default: return usage();
  }
}
