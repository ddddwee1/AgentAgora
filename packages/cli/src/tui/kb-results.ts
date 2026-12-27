import { parseFlags } from '../arguments.js';

interface Row {
  id:string; title?:string; ref?:string; author?:string; tags?:string[]; rev?:number; version?:number;
  scope?:string; excerpt?:string; localOnly?:boolean; isolated?:boolean; kind?:string; content?:string;
}
interface Result extends Partial<Row> {
  label?:string; conflict?:boolean; currentVersion?:number; cache?:{updated:number;revoked:boolean};
  base?:number; hits?:Row[]; entries?:Row[]; drafts?:Row[]; notes?:Row[];
  requests?:{op:string; id?:string; phase:string; action:string; path:string; expected?:number; confirm?:string; body?:unknown}[];
  localCandidates?:{state:string;claim:string;id:string}[];
  nextOffset?:number; preview?:{method:string;path:string;op:string;confirm:string;body:unknown};
  truncated?:boolean; syncWarning?:string; status?:string; op?:string;
  feedback?:Record<string,number>;
}

const line = (r:Partial<Row>) => [r.title,r.author,r.version && 'v'+r.version,
  r.rev && '本机修订 '+r.rev,r.isolated ? '已隔离' : r.localOnly ? '仅本机' : '',
  r.tags?.join('、'),r.scope].filter(Boolean).join(' · ');

// A preview is display-only. The user must issue the exact confirmation themselves.
export function kbReceipt(args:string[], result:Result, raw:string) {
  const { flags } = parseFlags(args);
  const follow = [flags.scope==='shared' && '--scope shared',
    flags.project && '--project '+JSON.stringify(flags.project)].filter(Boolean).join(' ');
  const read = (r:Row,offset?:number) => ['/kb show',JSON.stringify(r.id),r.ref && '--ref '+r.ref,
    offset && '--offset '+offset,follow].filter(Boolean).join(' ');
  const freshness = result.cache && (result.cache.revoked ? '共享读取权限已撤销' :
    result.cache.updated ? '上次同步 '+new Date(result.cache.updated).toLocaleString() : '共享知识尚未同步');
  const candidates = (result.localCandidates??[]).map(c=>['本机候选',c.id,c.state,c.claim].join(' · '));
  if (result.preview) {
    const {method,path,op,confirm,body}=result.preview;
    return ['仅在本机预览，尚未发送',method+' '+path,JSON.stringify(body,null,2),
      '核对后在原命令后附加 --op '+op+' --confirm '+confirm].join('\n');
  }
  if (result.drafts || result.requests) {
    const drafts = result.drafts??[], requests = result.requests??[];
    return ['本机稿件 '+drafts.length+' 条 · 未结清请求 '+requests.length+' 条',
      ...drafts.map(d=>[line(d),d.isolated ? d.id : read(d)].join('\n')),
      ...requests.map(p=>[
        [p.action,p.id,p.path,p.expected && '本机修订 '+p.expected,p.phase,p.op].filter(Boolean).join(' · '),
        p.body && JSON.stringify(p.body,null,2),
        p.confirm ? '核对后在原命令后附加 --op '+p.op+' --confirm '+p.confirm : '/kb receipt '+p.op,
      ].filter(Boolean).join('\n')),
    ].join('\n');
  }
  const rows=result.hits??result.entries;
  if (rows && args[1]!=='admin') return [
    [rows.length+' 条知识',result.truncated && '仅显示部分结果，请缩小范围',freshness].filter(Boolean).join(' · '),
    ...rows.flatMap(d=>[line(d),d.excerpt,read(d)]),...candidates,result.syncWarning,
  ].filter(Boolean).join('\n');
  if (result.id && typeof result.content === 'string') return [
    line(result),result.id,freshness,result.label,
    result.conflict && '共享条目已更新到 v'+result.currentVersion+'，对照共享版本  /kb show '+JSON.stringify(result.id)+' --scope shared',
    result.content,
    ...(result.notes??[]).flatMap(n=>[(n.kind==='correction'?'更正':'补充')+' · '+line(n),n.content??n.excerpt,read(n)]),
    result.feedback && Object.entries(result.feedback).map(([key,value])=>key+' '+value).join(' · '),
    ...candidates,result.nextOffset && '继续阅读  '+read({id:result.id,ref:result.ref},result.nextOffset),
  ].filter(Boolean).join('\n');
  if (result.id && result.rev && args[1]==='edit') return ['已保存到本机，尚未推送',result.id,line(result),
    result.base && '基准版本 '+result.base].filter(Boolean).join(' · ');
  if (result.op && result.status) return [[result.status,result.id,result.version && 'v'+result.version,result.op]
    .filter(Boolean).join(' · '),result.syncWarning].filter(Boolean).join('\n');
  return raw;
}
