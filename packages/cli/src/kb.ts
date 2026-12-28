import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

export const kbHelp = `  kb                           Sources, cache, your drafts and the requests that wait
  kb search [<words>] [--tag name] [--limit n] [--scope shared|local]   Without words, everything
  kb show <id|agora://kb/id> [--ref ref --offset n --limit n] [--scope shared]
  kb edit [id] --file draft.md [--title text] [--tags a,b] [--scope text]
    [--kind note|correction --target id] [--expected revision] [--base version] [--local-only | --shareable]
    New drafts need a title. Updates need --expected. For the first edit of shared content use --expected 0 --base version.
  kb push <id> --expected revision | kb pull
  kb feedback <id> useful|unhelpful|wrong|tested [--hardware ascend910|ascend950|cpu|gpu]
  kb withdraw <id> --base version
  Append --op uuid --confirm digest to the original command after reviewing the local preview.
  History, merging, reports and moderation are on the web page of the knowledge service.
`;

const send = ['op', 'confirm'];
const actions: Record<string, string[]> = {
  '':[], search:['tag','limit','scope'], show:['ref','offset','limit','scope'], pull:[],
  edit:['file','title','tags','scope','kind','target','expected','base','local-only','shareable'],
  push:['expected',...send], feedback:['hardware',...send], withdraw:['base',...send],
};
const switches = ['local-only','shareable'];
const web = '请在知识服务的网页上操作';
export const kbOptions = {
  values: [...new Set(Object.values(actions).flat().filter(k => !switches.includes(k)))],
  switches,
  retired: { project: '一个工作区只对应一个目录', merge: web, 'merge-base': web, accept: web },
  retiredValues: ['project','merge','merge-base','accept'],
  moved: { status: '直接运行 agora kb', pending: '直接运行 agora kb', list: '用 agora kb search，不带关键词就列出全部',
    receipt: '重新执行原命令就会核对原请求', history: web, report: web, admin: web },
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
  if (kbReads.includes(command) && flags.scope && flags.scope !== 'shared' && (remote||flags.scope !== 'local'))
    throw new Error('请核对查询范围。Remote 只支持 --scope shared');
  for (const name of [...kbOptions.values, ...kbOptions.switches]) {
    if (flags[name] !== undefined && !actions[command]!.includes(name))
      throw new Error(['kb',command,'不支持 --'].filter(Boolean).join(' ') + name);
  }
  const op = flag('op'), confirm = flag('confirm');
  if (confirm && !op) usage();
  const expected = number('expected'), base = number('base',1), limit = number('limit',1);
  const request = (args: Record<string,unknown> = {}) => ({
    action:command, ...(remote && {remoteRead:true}), ...args,
  });
  switch (command) {
    case '': return request({action:'status'});
    case 'search': {
      const query = rest.join(' ').trim();
      return request({...(query ? {query} : {action:'list'}),tag:flag('tag'),limit,scope:flag('scope')});
    }
    case 'show':
      if (!id || rest.length !== 1) usage();
      return request({action:'read',id,ref:flag('ref'),offset:number('offset'),limit,scope:flag('scope')});
    case 'pull':
      if (rest.length) usage();
      return request();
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
    case 'push':
      if (rest.length !== 1 || !id || !expected) usage();
      return request({id,expected,op,confirm});
    case 'feedback': {
      const hardware = flag('hardware');
      if (rest.length !== 2 || !id || !['useful','unhelpful','wrong','tested'].includes(arg ?? '') ||
          hardware && (arg!=='tested' || !['ascend910','ascend950','cpu','gpu'].includes(hardware))) usage();
      return request({id,vote:arg,hardware,op,confirm});
    }
    case 'withdraw':
      if (rest.length !== 1 || !id || !base) usage();
      return request({id,base,op,confirm});
    default: return usage();
  }
}
