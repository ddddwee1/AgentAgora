import { expect, it, vi } from 'vitest';
import { AccountQuotaSchema } from '@agora/protocol';
import { QuotaMonitor, readQuota } from '../account-quota.js';
import { quotaSnapshot } from '../quota-windows.js';
import { createFakeSpawn } from './fake-stdio-process.js';
import type { JsonObject } from '../json-rpc-stdio.js';

const at = 1_800_000_000_000;
const time = new Date(at).toISOString();
const base = { limitId: 'codex', primary: { windowDurationMins: 300, usedPercent: 75, resetsAt: at / 1000 },
  secondary: { windowDurationMins: 10080, usedPercent: 100 }, credits: { balance: '2.5' } };
const sample = { rateLimits: base, accountId: 'secret-account', rateLimitsByLimitId: { codex: base,
  'codex-spark': { limitName: 'secret-title', primary: { usedPercent: 2, windowDurationMins: 60 } } } };
const agy = { status: 'SUCCESS', num_turns: 0, response: 'secret-account', command: { name: 'usage', data: {
  groups: [{ name: 'secret-name', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.95123, reset_time: time },
    { id: '3p-5h', window: '5h', remaining_fraction: 0 },
    { id: 'other', window: 'daily', remaining_count: 3 },
    { window: '5h', remaining_fraction: 92 },
  ] }],
} } };
const claude = { rate_limits_available: true, subscription_type: 'secret-plan', session: { cost: 1234 },
  rate_limits: { five_hour: { utilization: 10, utilization_precise: 10.3, resets_at: time },
    seven_day: { utilization: 100, utilization_precise: 99.8, resets_at: null },
    seven_day_opus: { utilization: 5 }, seven_day_sonnet: null,
    model_scoped: [{ display_name: 'Opus', utilization: 5 }, { display_name: 'Fable', utilization: 9 }],
    extra_usage: { used_credits: 1224 } } };

it('reads each Codex window once, keeps zero, normalizes dates and drops account and billing properties', () => {
  const result = quotaSnapshot('codex-app-server', sample, at);
  expect(result).toEqual({ adapter:'codex-app-server', status:'ready', checkedAt:at, credits:2.5,
    windows:[{label:'5 小时', remainingPercent:25, resetsAt:at}, {label:'7 天', remainingPercent:0},
      {label:'Spark · 1 小时', remainingPercent:98}] });
  expect(quotaSnapshot('codex-app-server', { rateLimits: { credits: { unlimited:true } }, ordinaryUsageAllowed:false }, at))
    .toMatchObject({ status:'ready', unlimitedCredits:true, blocked:true, windows:[] });
});

it('keeps AGY buckets separate, converts fractions exactly once and accepts count limits', () => {
  expect(quotaSnapshot('agy-acp', agy, at)).toEqual({adapter:'agy-acp', checkedAt:at, status:'ready', windows:[
    {label:'Gemini · 7 天',remainingPercent:95.1,resetsAt:at}, {label:'Claude / GPT · 5 小时',remainingPercent:0},
    {label:'组 1 · 1 天',remainingCount:3},
  ]});
  expect(quotaSnapshot('agy-acp', {...agy,num_turns:1}, at).windows).toEqual([]);
});

it('uses Claude plan percentages, preserving hard limits and omitting duplicate models and session costs', () => {
  expect(quotaSnapshot('claude-code', claude, at)).toEqual({adapter:'claude-code',checkedAt:at,status:'ready',windows:[
    {label:'5 小时',remainingPercent:89.7,resetsAt:at}, {label:'7 天',remainingPercent:0},
    {label:'Opus · 7 天',remainingPercent:95}, {label:'Fable · 7 天',remainingPercent:91},
  ]});
  expect(quotaSnapshot('claude-code',{rate_limits_available:false},at)).toMatchObject({status:'not_applicable',windows:[]});
});

it('does not manufacture remaining quota from broken, empty or out-of-range fields', () => {
  for (const value of [null, 'error', {rateLimits:{ primary:{usedPercent:null},secondary:{usedPercent:101},credits:{balance:''} }},
      {rate_limits:{five_hour:{utilization:-1},seven_day:{utilization:'0'}}}]) {
    for (const adapter of ['agy-acp','claude-code','codex-app-server'] as const)
      expect(AccountQuotaSchema.parse(quotaSnapshot(adapter,value,at))).toMatchObject({status:'unavailable',windows:[]});
  }
});

it('only runs AGY usage after both help checks and never tries a fallback prompt', async () => {
  const execute = vi.fn(async (args:string[]) => args.length===1 ? '  usage  Show limits' :
    args.includes('--help') ? '  --json   Json format' : JSON.stringify(agy));
  const monitor = new QuotaMonitor(() => true, (id,signal) => readQuota(id,signal,{runAgy:execute}));
  execute.mockResolvedValueOnce('Usage of agy:\nAvailable subcommands:\n  models  List models');
  await expect(monitor.get('agy-acp')).resolves.toMatchObject({status:'unsupported'});
  expect(execute).toHaveBeenCalledTimes(1);
  const raw = await readQuota('agy-acp',new AbortController().signal,{runAgy:execute});
  expect(raw).toEqual(agy);
  expect(execute.mock.calls.map(c=>c[0])).toEqual([['--help'],['--help'],['usage','--help'],['usage','--json']]);
});

it.each([false,true])('Claude asks for plan limits only when advertised and skips transcript scanning (%s)', async supported => {
  const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
    const req=msg.request as JsonObject;
    const response=req.subtype==='initialize'?{capabilities:supported?['get_usage_detached_v1']:[]}:claude;
    conn.send({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response}});
  });
  const monitor=new QuotaMonitor(()=>true,(id,signal)=>readQuota(id,signal,{spawnFn}));
  expect((await monitor.get('claude-code')).status).toBe(supported?'ready':'unsupported');
  const conn=connections[0]!;
  expect(conn.args).toContain('--no-session-persistence');
  expect(conn.received.map(m=>m.request)).toEqual([{subtype:'initialize'},
    ...(supported?[{subtype:'get_usage',skip_behaviors:true}]:[])]);
});

it.each([false,true])('Codex reads account limits without creating a thread or turn (%s)',async supported=>{
  const {spawnFn,connections}=createFakeSpawn((conn,msg)=>{
    if(msg.method==='initialize') conn.send({id:msg.id,result:{}});
    if(msg.method==='account/rateLimits/read') conn.send(supported?{id:msg.id,result:sample}:
      {id:msg.id,error:{code:-32601,message:'unknown: secret detail'}});
  });
  const monitor=new QuotaMonitor(()=>true,(id,signal)=>readQuota(id,signal,{spawnFn}));
  const snapshot=await monitor.get('codex-app-server');
  expect(snapshot.status).toBe(supported?'ready':'unsupported');
  expect(JSON.stringify(snapshot)).not.toContain('secret');
  expect(connections[0]!.received.map(m=>m.method)).toEqual(['initialize','initialized','account/rateLimits/read']);
});

it('coalesces lookups across workspaces, bounds manual refresh and drops previous account data on failure', async () => {
  const read = vi.fn(async () => sample);
  const clock=vi.spyOn(Date,'now').mockReturnValue(at);
  try {
    const monitor=new QuotaMonitor(()=>true,read);
    const id='codex-app-server';
    const first=monitor.get(id);
    expect(monitor.get(id,true)).toBe(first);
    expect((await first).credits).toBe(2.5);
    await monitor.get(id,true);
    await monitor.get(id,true);
    expect(read).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(at+20_000);
    await monitor.get(id);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockRejectedValueOnce(new Error('not logged in: secret email'));
    expect(await monitor.get(id,true)).toEqual({adapter:id,status:'signed_out',windows:[],checkedAt:at+20_000});
    clock.mockReturnValue(at+330_000);
    expect((await monitor.get(id)).status).toBe('ready');
    expect(read).toHaveBeenCalledTimes(4);
  } finally {clock.mockRestore();}
});

it('contains a hung process, missing binary and broken output independently without delaying healthy engines', async () => {
  let aborted=false;
  const read=vi.fn(async (id:string,signal:AbortSignal)=>{
    if (id==='claude-code') return new Promise<never>(()=>signal.addEventListener('abort',()=>{aborted=true;}));
    throw new Error('local output with private details');
  });
  const monitor=new QuotaMonitor(id=>id!=='agy-acp',read,40);
  const pending=monitor.get('claude-code');
  expect((await monitor.get('agy-acp')).status).toBe('missing');
  expect((await monitor.get('codex-app-server')).status).toBe('unavailable');
  expect(read).toHaveBeenCalledTimes(2);
  expect((await pending).status).toBe('timeout');
  expect(aborted).toBe(true);
  monitor.close();
});
