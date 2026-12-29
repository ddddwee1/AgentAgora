import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import React from 'react';
import { render } from 'ink';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgoraOrchestrator } from '@agora/core';
import { OrgTreeApp, TuiStreamStore, displayWidth } from '../tui/index.js';
import { chatProgress } from '../tui/stream-store.js';
import { mouseDecoder } from '../tui/mouse.js';
import { planPreview, transcriptRows } from '../tui/markdown.js';
import { frameText, remoteHistory } from '../tui/history.js';
import { commandReceipt } from '../tui/results.js';

const mouse = (x: number, y: number, button = 0, up = false) =>
  '\x1b[<' + button + ';' + x + ';' + y + (up ? 'm' : 'M');

async function terminal(enabled = true, readCatalog?: import('../tui/ModelPicker.js').CatalogReader, panelRequest?: import('../tui/Execution.js').ReadPanel) {
  const org = new AgoraOrchestrator({ workspaceId: 'demo', dbPath: ':memory:', providers: {} });
  const binding = { engineKind: 'scripted-mock', model: 'demo-model' } as const;
  for (const id of ['chief', 'main/lead', 'main/tester', 'main/writer']) {
    org.registerAgent({
      agentId: id, role: id === 'chief' ? 'chief' : 'worker',
      workspaceId: 'demo', projectId: id === 'chief' ? null : id.split('/')[0]!, generation: 1,
      allowedScopes: ['council'], fileScope: { projectRoots: [process.cwd()], writableRoots: [], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] },
    }, binding);
  }
  const snapshot = org.buildWorkspaceSnapshot();
  const store = new TuiStreamStore(snapshot);
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough;
  Object.assign(stdout, { columns: 80, rows: 24, isTTY: true });
  let raw = '';
  stdout.on('data', chunk => { raw += chunk; });
  const frame = () => {
    const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
    return clean.slice(clean.lastIndexOf(' AGORA ')).split('\n');
  };
  /**
   * Until the frame shows everything that happened so far. Input is read on the next ticks, React renders on an
   * immediate and Ink writes its frame on a timer: on a busy machine a fixed wait may end before any of them.
   */
  const settle = async () => {
    for (let i = 0; i < 2; i++) await app.waitUntilRenderFlush();
    await new Promise((resolve) => setImmediate(resolve));
  };
  /** Where a label is on the screen; `within` names its row when the label appears on more than one. */
  function at(label: string, within?: string) {
    const rows = frame();
    const row = rows.findIndex(line => line.includes(label) && (!within || line.includes(within)));
    if (row < 0) throw new Error('Missing ' + label + '\n' + rows.join('\n'));
    return { x: displayWidth(rows[row]!.split(label)[0]!) + 1, y: row + 1 };
  }
  const type = async (input: string) => {
    stdin.write(input);
    await delay(32);
    await settle();
  };
  const click = async (label: string, within?: string) => {
    const { x, y } = await vi.waitFor(() => at(label, within), { timeout: 5000, interval: 10 });
    await type(mouse(x, y) + mouse(x, y, 0, true));
  };
  let seq = 0;
  const event = async (eventType: string, payload: Record<string, unknown>) => {
    store.ingestPersistentEvent({ workspaceSeq: ++seq, eventType, payload, daemonEpoch: 1, workspaceId: 'demo', createdAt: Date.now() });
    await delay(32);
    await settle();
  };
  const send = vi.fn(async (_line: string, _agent: string | null) => true);
  const history = vi.fn();
  const refreshQuota = vi.fn();
  const app = render(React.createElement(OrgTreeApp, { store, refreshQuota, readCatalog, panelRequest, mouse: enabled, onLine: send, onLoadHistoryPage: history }), {
    stdin, stdout, stderr: stdout, exitOnCtrlC: false, alternateScreen: true, interactive: true, patchConsole: false, maxFps: 60,
  });
  onTestFinished(async () => {
    app.unmount();
    await app.waitUntilExit();
    await org.shutdown();
  });
  await delay(50);
  await settle();
  return { store, snapshot, refreshQuota, get raw() { return raw; }, stdin, stdout, app, click, at, frame, type, event, send, history, settle };
}

describe('terminal pointer and keyboard', () => {
  it('renders unavailable local links as plain labels and keeps web links usable', () => {
    const parts = transcriptRows('[FINAL] [计划](file:///tmp/plan.md) [资料](https://example.org)', 80).flat();
    expect(parts.find(p=>p.text==='计划')).toEqual({text:'计划'});
    expect(parts.some(p=>p.text.includes('file://'))).toBe(false);
    expect(parts.find(p=>p.text==='资料')?.underline).toBe(true);
  });

  it('handles fragmented and batched reports and ignores motion, modified buttons and pasted clicks', () => {
    const events: unknown[] = [];
    const observe = mouseDecoder(e => events.push(e));
    const packet = mouse(65, 9);
    observe(packet.slice(0, 5));
    observe(packet.slice(5) + mouse(65, 9, 0, true) + mouse(20, 7, 64));
    observe(mouse(2, 3, 32) + mouse(4, 5, 2) + mouse(3, 4, 4) + mouse(0, 5));
    observe('\x1b[20');
    observe('0~' + packet + '\x1b[201~' + mouse(9, 1, 65));
    expect(events).toEqual([
      { x: 64, y: 8, kind: 'down' }, { x: 64, y: 8, kind: 'up' },
      { x: 19, y: 6, kind: 'scrollUp' }, { x: 8, y: 0, kind: 'scrollDown' },
    ]);
  });

  it('renders Markdown in Ink and sends the original logical messages to Remote', async () => {
    const t = await terminal();
    const body = '## 计划\n\n- **第一步**\n- 第二步';
    await t.event('channel.message', { fromActor: 'user:local', toActor: 'agent:chief', body });
    const source = '## 回复\n\n~~~text\n› literal\n[FINAL] marker\n~~~\n\n**完成**';
    await t.event('turn.message_final', { agentId: 'chief', turnId: 'demo', text: source });
    const screen = t.frame().join('\n');
    expect(screen).toContain('▌ 计划');
    expect(screen).toContain('• 第一步');
    expect(screen).toContain('▌ 回复');
    expect(screen).toContain('│ › literal');
    expect(screen).toContain('│ [FINAL] marker');
    expect(screen).not.toContain('**完成**');
    expect(t.store.remoteTranscript('chief').lines).toEqual(['› ' + body, '[FINAL] ' + source]);
  });

  it('renders the original local time once per message across snapshots, drafts, duplicate words and history', async () => {
    const t = await terminal();
    const at = new Date(2022, 3, 8, 9, 5, 3).getTime();
    const entry = {agentId:'chief', turnId:'older', workspaceSeq:3, text:'相同正文', createdAt:at};
    const store = new TuiStreamStore({...t.snapshot, recentTurnOutputs:[entry]});
    store.setViewport(56, 20);
    const base = {workspaceId:'demo', daemonEpoch:1};
    const user = {...base, workspaceSeq:2, eventType:'channel.message', createdAt:at-1000,
      payload:{fromActor:'user:cli', toActor:'agent:chief', body:'问题'}};
    const final = {...base, workspaceSeq:4, eventType:'turn.message_final', createdAt:at+5000,
      payload:{agentId:'chief',turnId:'later',text:'相同正文'}};
    store.prependHistoryEvents('chief',[user]);
    store.scrollViewport(-Infinity);
    for (const [i,delta] of ['第一段\n','第二段','。'].entries()) {
      store.ingestTransientDelta({...base,turnId:'later',hostSessionId:'demo:chief',
        deltaType:'message.delta',delta,timestamp:at+1000*(i+1)});
      store.flushTransientDeltas();
      expect(store.remoteTranscript('chief').timestamps).toEqual([at,at+1000]);
    }
    expect(store.getViewState().focusedLines.join('\n').match(/09:05:04/g)).toHaveLength(1);
    store.ingestPersistentEvent(final);
    const screen = store.getViewState().focusedLines.join('\n');
    expect(screen).toContain('问题  2022-04-08 09:05:02');
    expect(screen).toContain('相同正文  2022-04-08 09:05:03');
    expect(screen).toContain('相同正文  2022-04-08 09:05:08');
    expect(screen).not.toContain('09:05:04');
    expect(store.remoteTranscript('chief').lines).toEqual(['[FINAL older] 相同正文','[FINAL] 相同正文']);
    expect(store.remoteTranscript('chief').timestamps).toEqual([at,at+5000]);
    expect(remoteHistory('chief',[user,final],0).timestamps).toEqual([at-1000,at+5000]);
    expect(store.getViewState().focusedRows.at(-1)?.at(-1)?.dimColor).toBe(true);
  });

  it('reassembles split fences, tracks rendered rows through scroll and reflows on resize', async () => {
    const t = await terminal();
    const store = new TuiStreamStore(t.snapshot, { maxCharsPerLine: 18 });
    const push = (delta: string) => {
      store.ingestTransientDelta({
        daemonEpoch: 1, workspaceId: 'demo', hostSessionId: 'demo:chief', turnId: 'turn',
        deltaType: 'message.delta', delta, timestamp: Date.now(),
      });
      store.flushTransientDeltas();
    };
    store.setViewport(20, 3);
    const prefix = '## 标题\n\n~~~ts\n  **literal** very long line with no Markdown breaks';
    push(prefix.slice(0, 9));
    push(prefix.slice(9));
    expect(store.remoteTranscript('chief').lines).toEqual([prefix]);
    expect(store.getViewState().focusedLines.join('')).toContain('│   **literal**');
    push('\n~~~\n\n**final**');
    store.scrollViewport(2);
    const before = store.getViewState().focusedLines.slice(-3);
    push('!');
    expect(store.getViewState().focusedLines.slice(-3)).toEqual(before);
    push('\nmore');
    expect(store.getViewState().focusedLines.slice(-3)).toEqual(before);
    store.setViewport(12, 5);
    store.scrollViewport(-Infinity);
    expect(store.getViewState().focusedLines.every(line => displayWidth(line) <= 12)).toBe(true);
    expect(store.getViewState().focusedLines.slice(-3)).toEqual(['final!', 'more', expect.stringMatching(/^\d\d:\d\d:\d\d$/)]);
    store.prependHistoryEvents('chief', [{
      workspaceSeq: 1, eventType: 'turn.message_final', workspaceId: 'demo', daemonEpoch: 1,
      createdAt: 1, payload: { agentId: 'chief', text: '## 记录' },
    }]);
    expect(store.getViewState().focusedLines).toContain('▌ 记录');
    expect(store.remoteTranscript('chief').lines).toHaveLength(1);
  });

  it('opens the quota tab by mouse and keeps the display separate from model usage',async()=>{
    const t=await terminal();
    t.store.applyQuota(false,{adapter:'codex-app-server',status:'ready',checkedAt:Date.now(),credits:8.5,
      windows:[{label:'7 天',remainingPercent:0,resetsAt:Date.now()+60000}]});
    t.store.applyQuota(false,{adapter:'agy-acp',status:'missing',checkedAt:Date.now(),windows:[]});
    t.store.applyQuota(false,{adapter:'claude-code',status:'timeout',checkedAt:Date.now(),windows:[]});
    t.store.mergeAuthoritativeSnapshot(t.snapshot);
    await t.click('4 额度');
    const text=t.frame().join('\n');
    for(const label of ['账号额度','7 天','剩余 0%','重置','已用尽','剩余点数 8.5','未安装','查询超时']) expect(text).toContain(label);
    await t.click('r 刷新');
    expect(t.refreshQuota).toHaveBeenCalledOnce();
    expect(t.send).not.toHaveBeenCalled();
    await t.click('1 对话');
    expect(t.frame().join('')).not.toContain('剩余点数');
  });

  it('uses actual layout positions, scrolls each pane independently and recalculates after resize', async () => {
    const t = await terminal();
    expect(t.raw).toContain('\x1b[?1006h');
    await t.click('lead');
    expect(t.store.getFocusedAgentId()).toBe('main/lead');
    await t.type(mouse(5, 6, 65));
    expect(t.store.getFocusedAgentId()).toBe('main/tester');
    t.store.note('main/tester', Array.from({ length: 50 }, (_, i) => '内容 ' + i).join('\n'));
    await t.type(mouse(45, 8, 64));
    expect(t.store.getViewState().scrollOffset).toBe(3);
    expect(t.store.getFocusedAgentId()).toBe('main/tester');
    await t.click('最新');
    expect(t.store.getViewState().scrollOffset).toBe(0);
    await t.click('历史');
    expect(t.history).toHaveBeenCalledWith('main/tester');
    await t.click('3 模型');
    expect(t.frame().join('')).toContain('更换型号');
    t.stdout.columns = 49;
    t.stdout.rows = 15;
    t.stdout.emit('resize');
    await delay(70);
    await t.settle();
    await t.click('成员');
    await t.click('writer');
    expect(t.store.getFocusedAgentId()).toBe('main/writer');
    await t.click('? 帮助');
    expect(t.frame().join('')).toContain('使用帮助');
    await t.click('返回');
    await t.click('q 退出');
    await t.app.waitUntilExit();
    expect(t.raw).toContain('\x1b[?1000l\x1b[?1006l');
    expect(t.raw).toContain('\x1b[?1049l');
  });

  it('edits at wide character boundaries and keeps the recipient pinned while browsing', async () => {
    const t = await terminal();
    await t.click('lead');
    await t.click('i 对话');
    await t.type('先测试');
    await t.click('测试');
    await t.type('做');
    await t.click('writer');
    await t.click('发送');
    expect(t.send).toHaveBeenCalledWith('@main/lead 先做测试', 'main/lead');
    await t.click('点击输入');
    await t.type('内容');
    await t.type('\x1b[D');
    await t.type('字');
    await t.type('\r');
    expect(t.send).toHaveBeenLastCalledWith('@main/lead 内字容', 'main/lead');
    // Nothing offers a team setup any more.
    expect(t.frame().join('\n')).not.toContain('t 配置');
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it('shows the live recipient, keeps drafts pinned and distinguishes delivery from completion', async () => {
    const t=await terminal();
    await t.event('turn.started',{agentId:'chief',turnId:'one'});
    await t.type('i');
    expect(t.frame().join('')).toContain('补充 · Chief');
    await t.type('继续');
    await t.click('lead');
    await t.type('\r');
    expect(t.send).toHaveBeenLastCalledWith('继续','chief');
    await t.click('lead');
    await t.type('i');
    await t.type('@chief 复核');
    expect(t.frame().join('')).toContain('补充 · Chief');
    await t.type('\r');
    expect(t.send).toHaveBeenLastCalledWith('@chief 复核','chief');
    for (const [status, expected] of [['accepted','已送达'],['next_turn','下一轮'],['unknown','待核对']] as const)
      expect(commandReceipt(['auto'],JSON.stringify({status,agentId:'chief',messageId:'m1'}))).toContain(expected);
  });

  it('shows no approval card and answers a question from the dock', async () => {
    const t = await terminal();
    // Requests of the engines are answered as they come. A stray one from an older daemon changes nothing.
    await t.event('approval.requested', { approvalId: 'first', summary: '核对操作' });
    expect(t.frame().join('\n')).not.toContain('允许一次');
    await t.event('user_input.requested', { inputId: 'input-1', taskId: 'task', isBlocking: true, summary: '答复' });
    await t.click('回答问题');
    await t.type('选一');
    await t.click('发送');
    expect(t.send).toHaveBeenCalledWith('/answer input-1 选一', 'chief');
  });

  it('shows capture counts and lets the operator inspect a selected source or prepare a revision-bound share',async()=>{
    const capture={state:'saved' as const,created:1,updated:0,notes:0,corrections:0,duplicates:2,insufficient:1,
      sources:['t1'],published:0,pending:0};
    const request=vi.fn(async()=>({taskId:'t1',private:{sources:[],locks:[],resources:[],inputs:[],
      capture:{...capture,entries:[{taskId:'t1',id:'draft-sample',title:'样例计时',rev:3,canShare:true}]}},
      interrupted:[],timeline:[]}));
    const t=await terminal(true,undefined,request as import('../tui/Execution.js').ReadPanel);
    t.stdout.columns=142;
    t.stdout.emit('resize');
    t.store.mergeAuthoritativeSnapshot({...t.snapshot,tasks:[
      {taskId:'t1',waveId:'w',projectId:'main',workspaceId:'demo',title:'试验结论',required:true,assignee:'chief',
       status:'succeeded',acceptanceCriteria:'报告',revision:1,createdAt:10,updatedAt:20,capture}]});
    await t.type('2');
    await vi.waitFor(()=>expect(t.frame().join('')).toContain('知识沉淀 · 已完成 · 新增 1 · 重复 2'));
    await t.type('\r');
    await vi.waitFor(()=>expect(t.frame().join('')).toContain('样例计时'));
    await t.type('S');
    expect(t.frame().join('')).toContain('/kb push draft-sample --expected 3');
    expect(t.send).not.toHaveBeenCalled();
    await t.type('\x1b');
    await t.type('V');
    expect(t.send.mock.calls[0]?.[0]).toBe('/kb show draft-sample');
  });

  it('uses keyboard goal selection, wide timeline and task-specific recovery',async()=>{
    const request=vi.fn(async (_method:string,params:Record<string,unknown>)=>
      ({taskId:params.taskId,private:{sources:[],locks:[],resources:[],inputs:[]},interrupted:[],timeline:[{label:'已确认停止',at:1}]}));
    const t=await terminal(true,undefined,request as import('../tui/Execution.js').ReadPanel);
    t.stdout.columns=130;
    t.stdout.emit('resize');
    t.store.mergeAuthoritativeSnapshot({...t.snapshot,tasks:['升级接口','交付文档'].map((title,i)=>({
      taskId:'t'+i,waveId:'w'+i,projectId:'main',workspaceId:'demo',title,required:true,assignee:'main/tester',
      status:i?'succeeded':'running',acceptanceCriteria:'用例通过',revision:1,createdAt:i,updatedAt:i+1,
      ...(i?{attention:{execution:1,other:false}}:{}),
    }))});
    await t.type('2');
    await vi.waitFor(()=>expect(t.frame().join('')).toContain('已确认停止'));
    expect(t.frame().join('')).toContain('升级接口');
    await t.type(']');
    await vi.waitFor(()=>expect(t.frame().join('')).toContain('执行中断，待确认停止 ×1'));
    await t.type('x');
    expect(request).toHaveBeenLastCalledWith('task.inspect',{taskId:'t1'});
    await t.type('\x1b');
    // The preferences menu is gone with the preferences.
    await t.type('P');
    expect(request).toHaveBeenCalledTimes(request.mock.calls.length);
    expect(request.mock.calls.every(([method])=>method==='task.inspect')).toBe(true);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.store.getViewState().focusedLines).toHaveLength(0);
  });

  it('offers only the confirmation that an interrupted execution stopped, and then resumes the task',async()=>{
    const request=vi.fn(async (method:string,params:Record<string,unknown>)=>method==='task.inspect'
      ? {taskId:params.taskId,interrupted:[{attemptId:'attempt-1',stopEvidence:'unknown'}],
        private:{sources:[],locks:[{target:'/repo',status:'held'}],resources:[],inputs:[]},timeline:[]}
      : {taskId:params.taskId,status:'ready'});
    const t=await terminal(false,undefined,request as import('../tui/Execution.js').ReadPanel);
    t.store.mergeAuthoritativeSnapshot({...t.snapshot,tasks:[{
      taskId:'task-1',waveId:'wave-1',projectId:'main',workspaceId:'demo',title:'升级接口',required:true,assignee:'main/tester',
      status:'needs_reconciliation' as const,acceptanceCriteria:'用例通过',revision:1,createdAt:1,updatedAt:1,
      attention:{execution:1,other:false},
    }]});
    await t.type('2');
    await vi.waitFor(()=>expect(t.frame().join('')).toContain('! 待确认停止  tester  升级接口'));
    await t.type('x');
    await vi.waitFor(()=>expect(t.frame().join('\n')).toContain('确认旧执行已停止，继续任务'));
    expect(t.frame().join('\n')).toContain('本机核对与证据 · task-1');
    // Nothing else to decide: no retry, abandon, merge, approval or preference.
    for (const gone of ['重排','放弃','核查 Git','偏好','限制','允许'])
      expect(t.frame().join('\n')).not.toContain(gone);
    // Choosing it asks first; any key but y keeps the task as it is.
    for (let i=0;i<2;i++) await t.type('j');
    await t.type('\r');
    expect(t.frame().join('\n')).toContain('按 y 确认 · 确认旧执行已停止，继续任务');
    await t.type('n');
    expect(request.mock.calls.map(([method])=>method)).not.toContain('task.unpause');
    await t.type('\r');
    await t.type('y');
    await vi.waitFor(()=>expect(request).toHaveBeenCalledWith('task.unpause',{taskId:'task-1',commandId:expect.stringMatching(/^cmd-/)}));
    expect(request.mock.calls.filter(([method])=>method!=='task.inspect').map(([method])=>method)).toEqual(['task.unpause']);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('binds goal controls to the selected goal and waits for confirmation',async()=>{
    const t=await terminal();
    const goal=(paused:boolean,revision:number)=>({...t.snapshot,tasks:[{
      taskId:'t1',waveId:'wave-abcd',projectId:'main',workspaceId:'demo',title:'检查',required:true,
      assignee:'main/tester',status:'running' as const,acceptanceCriteria:'用例通过',revision:1,createdAt:1,updatedAt:1,
      goalControl:{paused,revision,running:['main/tester']},activity:{phase:'正在回复',since:1,at:1},steerPending:true,
    }]});
    t.store.mergeAuthoritativeSnapshot(goal(false,0));
    await t.type('2');
    expect(t.frame().join('')).toContain('无新进展');
    await t.type('z');
    expect(t.send).not.toHaveBeenCalled();
    await t.click('发送');
    expect(t.send).toHaveBeenCalledWith('/pause wave-abcd','chief');
    t.store.mergeAuthoritativeSnapshot(goal(true,1));
    await t.type('2');
    expect(t.frame().join('')).toContain('暂停中');
    expect(t.frame().join('')).toContain('仍在执行 tester');
    await t.click('z 恢复目标');
    await t.click('发送');
    expect(t.send).toHaveBeenLastCalledWith('/resume wave-abcd','chief');
  });

  it('opens the missing delivery from the dock and confirms retry and cancellation against different IDs',async()=>{
    const t=await terminal();
    const waveId='wave-01234567-89ab-cdef-0123-456789abcdef';
    const parent={waveId,taskId:'task-parent',projectId:'main',workspaceId:'demo',title:'汇总',required:true,
      assignee:'main/lead',status:'waiting_dependency' as const,acceptanceCriteria:'完成',revision:1,createdAt:1,updatedAt:1};
    const child={...parent,taskId:'task-12345678',parentTaskId:parent.taskId,title:'复核',assignee:'main/tester',status:'awaiting_review' as const};
    t.store.mergeAuthoritativeSnapshot({...t.snapshot,tasks:[parent,child]});
    await vi.waitFor(()=>expect(t.frame().join('\n')).toContain('/resume '+child.taskId+' · /cancel '+waveId));
    expect(t.frame().join('')).toContain('未收到有效的交付确认');
    await t.type('f');
    expect(t.frame().join('')).toContain('待补交付 · tester');
    await t.click('r 重试补交');
    expect(t.send).not.toHaveBeenCalled();
    await t.type('\r');
    expect(t.send).toHaveBeenCalledWith('/resume '+child.taskId,'chief');
    await t.click('f 查看任务');
    await t.type('C');
    expect(t.frame().join('')).toContain('确认取消目标');
    await t.type('\x1b');
    await t.type('\x1b');
    expect(t.frame().join('')).toContain('待处理 1');
    await t.click('C 取消目标');
    expect(t.send).toHaveBeenCalledTimes(1);
    await t.click('发送');
    expect(t.send).toHaveBeenLastCalledWith('/cancel '+waveId,'chief');
    t.store.mergeAuthoritativeSnapshot({...t.snapshot,tasks:[parent,child].map(task=>({...task,status:'cancelled'}))});
    await t.type('2');
    expect(t.frame().join('')).not.toMatch(/重试补交|取消目标|待补交付/);
  });

  it('opens task details without adding chat noise and requires confirmation to pause', async () => {
    const t = await terminal();
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, tasks: [{
      taskId: 'task-1', waveId: 'w1', projectId: 'main', workspaceId: 'demo', title: '添加单测', required: true,
      assignee: 'main/tester', status: 'running', acceptanceCriteria: '用例通过',
      revision: 1, createdAt: 1, updatedAt: 1,
    }] });
    await t.click('2 任务');
    await t.click('添加单测');
    expect(t.frame().join('')).toContain('用例通过');
    await t.click('查看执行人');
    expect(t.store.getFocusedAgentId()).toBe('main/tester');
    expect(t.store.getViewState().focusedLines).toHaveLength(0);
    await t.click('2 任务');
    await t.click('添加单测');
    await t.click('暂停任务');
    expect(t.send).not.toHaveBeenCalled();
    await t.click('发送');
    expect(t.send).toHaveBeenCalledWith('/pause task-1', 'main/tester');
  });

  it('disables mouse reporting, does not interpret paste as commands, and preserves navigation', async () => {
    const t = await terminal();
    await t.type('v');
    expect(t.raw).toContain('\x1b[?1000l');
    await t.click('writer');
    expect(t.store.getFocusedAgentId()).toBe('chief');
    await t.type('j');
    expect(t.store.getFocusedAgentId()).toBe('main/lead');
    await t.type('v');
    await t.type('\x1b[200~' + mouse(10, 9) + 'q\r\nhello\x1b[201~');
    expect(t.store.getFocusedAgentId()).toBe('main/lead');
    expect(t.send).not.toHaveBeenCalled();
    await t.click('取消');
    await t.click('writer');
    expect(t.store.getFocusedAgentId()).toBe('main/writer');
  });

  it('supports a completely keyboard-only session', async () => {
    const t = await terminal(false);
    expect(t.raw).not.toContain('\x1b[?1000h');
    await t.type('j');
    // The m and t modes are gone: a message to a member goes through the one input.
    await t.type('m');
    await t.type('t');
    expect(t.frame().join('\n')).not.toContain('配置 ›');
    await t.type('i');
    await t.type('hi');
    await t.type('\r');
    expect(t.send).toHaveBeenCalledWith('@main/lead hi', 'main/lead');
  });
});

it('separates adjacent model outputs once, including drafts, final replies and history', async () => {
  const t = await terminal();
  const { store } = t;
  const turn = { agentId: 'chief', turnId: 'first' };
  const texts = ['进度一\n\n**正文**', '进度二', '最终答复'];
  const events = texts.map((text, i) => ({
    workspaceSeq: i + 1, daemonEpoch: 1, workspaceId: 'demo', createdAt: 1,
    eventType: 'turn.message_final', payload: { ...turn, text },
  }));
  const separators = (s: TuiStreamStore) => s.getViewState().focusedLines.filter(line => /^┄+$/.test(line));
  await t.event('turn.started', turn);
  await t.event('turn.message_final', events[0]!.payload);
  for (const delta of ['进度', '二']) {
    store.ingestTransientDelta({ daemonEpoch: 1, workspaceId: 'demo', hostSessionId: 'demo:chief',
      turnId: turn.turnId, deltaType: 'message.delta', delta, timestamp: 1 });
    store.flushTransientDeltas();
    expect(separators(store)).toHaveLength(1);
    expect(store.remoteTranscript('chief').dividers).toEqual([2]);
  }
  await t.event('turn.message_final', events[1]!.payload);
  await t.event('turn.message_final', events[2]!.payload);
  await t.event('turn.terminal', { ...turn, terminalType: 'turn.completed', finalText: texts[2], mirrorsMessage: true });
  expect(t.frame().filter(line => line.includes('┄'))).toHaveLength(2);
  expect(store.remoteTranscript('chief').dividers).toEqual([2, 3]);
  expect(store.remoteTranscript('chief').lines.slice(1, -1)).toEqual(texts.map(text => '[FINAL] ' + text));
  const history = new TuiStreamStore(t.snapshot);
  history.setViewport(10, 20);
  history.prependHistoryEvents('chief', events);
  expect(separators(history)).toEqual(['┄'.repeat(10), '┄'.repeat(10)]);
  expect(remoteHistory('chief', events, 0).dividers).toEqual([1, 2]);
});

it('updates one live caption, resets the counter at a message and follows waiting parents',async()=>{
  const t=await terminal();
  const agentId='chief',turnId='progress';
  await t.event('turn.started',{agentId,turnId});
  await t.event('turn.message_final',{agentId,turnId,text:'waiting for build'});
  for(let i=0;i<3;i++) await t.event('turn.tool_completed',{agentId,turnId,phase:'运行测试 · 已返回'});
  const live=chatProgress(t.store.getViewState(),agentId)!;
  expect(live.completedTools).toBe(3);
  expect(t.frame().join('')).toContain('已返回 3 次');
  expect(t.store.remoteTranscript(agentId).lines.join('')).not.toContain('运行测试');
  const task={workspaceId:'demo',waveId:'w',projectId:'main',title:'job',required:true,revision:1,
    acceptanceCriteria:'work',createdAt:0,updatedAt:1};
  const tasks=[
    {...task,taskId:'p',assignee:agentId,status:'waiting_dependency' as const},
    {...task,taskId:'s',parentTaskId:'p',assignee:'worker',status:'running' as const},
    {...task,taskId:'other',assignee:'peer',status:'running' as const},
  ];
  expect(chatProgress({tasks,activity:{worker:live,peer:{...live,at:live.at+50}}},agentId))
    .toMatchObject({agentId:'worker',completedTools:3});
  await t.event('turn.message_final',{agentId,turnId,text:'done'});
  expect(chatProgress(t.store.getViewState(),agentId)?.completedTools).toBe(0);
  await t.event('turn.terminal',{agentId,turnId,finalText:'done',terminalType:'turn.completed'});
  expect(chatProgress(t.store.getViewState(),agentId)).toBeUndefined();
});

it('keeps only real messages through interleaved tools, corrected streams, terminals and overlapping history', async () => {
  const t = await terminal();
  const { store } = t;
  const base = { daemonEpoch: 1, workspaceId: 'demo', hostSessionId: 'demo:chief', turnId: 'first', timestamp: 1 };
  await t.event('turn.started', { agentId: 'chief', turnId: 'first' });
  store.ingestTransientDelta({ ...base, deltaType: 'message.delta', delta: 'draft',
    phase: '正在回复 · 远端运行测试中', timestamp: Date.now() });
  for (let i = 0; i < 500; i++) {
    store.ingestTransientDelta({ ...base, deltaType: 'tool.progress', delta: 'noisy', toolCallId: String(i) });
    store.ingestTransientDelta({ ...base, deltaType: 'thinking.delta', delta: 'private' });
  }
  store.flushTransientDeltas();
  expect(store.getViewState().activity?.chief?.phase).toBe('正在回复 · 远端运行测试中');
  expect(store.remoteTranscript('chief').lines.slice(-1)).toEqual(['draft']);
  await t.event('turn.message_final', { agentId: 'chief', turnId: 'first', text: 'progress' });
  store.ingestTransientDelta({ ...base, deltaType: 'message.delta', delta: 'the answer' });
  store.note('chief', 'notice');
  await t.event('turn.message_final', { agentId: 'chief', turnId: 'first', text: 'the answer' });
  await t.event('turn.terminal', { agentId: 'chief', turnId: 'first', finalText: 'the answer', terminalType: 'turn.completed' });
  store.ingestTransientDelta({ ...base, deltaType: 'message.delta', delta: 'late' });
  store.flushTransientDeltas();
  expect(store.remoteTranscript('chief').lines.slice(1)).toEqual([
    '[FINAL] progress', '[NOTE] notice', '[FINAL] the answer', '── turn.completed ──',
  ]);
  await t.event('turn.started', { agentId: 'chief', turnId: 'other' });
  store.ingestTransientDelta({ ...base, turnId: 'other', deltaType: 'message.delta', delta: 'second draft' });
  await t.event('turn.terminal', { agentId: 'chief', turnId: 'other', finalText: 'the answer', terminalType: 'turn.completed' });
  expect(store.remoteTranscript('chief').lines.filter(l => l.includes('the answer'))).toHaveLength(2);
  expect(store.remoteTranscript('chief').dividers).toEqual([]);
  expect(store.getViewState().focusedLines.join('')).not.toMatch(/draft|private|noisy|late/);
});

describe('interactive model selection', () => {
  const read: import('../tui/ModelPicker.js').CatalogReader = async adapter => ({
    adapter, status: 'ready', models: adapter === 'codex-app-server' ? [
      { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['high','xhigh','ultra'] },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['high','max'] },
    ] : [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high','xhigh'],
      variants: { high: 'gemini-4-neon-high', xhigh: 'gemini-4-neon-xhigh' } }],
  });
  it('searches and saves an exact member choice with a mouse, without submitting a draft', async () => {
    const t = await terminal(true, read);
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, models: [
      { agentId: 'chief', engineKind: 'codex-app-server', model: 'gpt-6.2-sol', effort: 'max', pending: false },
    ] });
    await t.type('3');
    await t.click('更换型号');
    await t.type('astra');
    await t.click('xhigh', '强度');
    expect(t.frame().join('\n')).toContain('选定 · gpt-6.3-astra · xhigh');
    expect(t.send).not.toHaveBeenCalled();
    await t.click('保存设置');
    expect(t.send).toHaveBeenCalledWith('/model set chief codex-app-server gpt-6.3-astra --effort xhigh', 'chief');
    await t.type('3');
    await t.click('更换型号');
    await t.click('跟随预设');
    expect(t.send).toHaveBeenLastCalledWith('/model set chief preset', 'chief');
  });
  it('selects an engine preset by keyboard, maps its native variant, and cancels without changing it', async () => {
    const t = await terminal(false, read);
    await t.type('p');
    await t.type('2');
    await t.type('neon');
    await t.type('\x1b[D');
    await t.type('\r');
    expect(t.send).toHaveBeenCalledWith('/model set gemini gemini-4-neon-high --effort high', 'chief');
    await t.type('p');
    await t.type('1');
    await t.type('astra');
    await t.type('\x1b');
    await delay(100);
    await t.settle();
    expect(t.send).toHaveBeenCalledTimes(1);
    // Three engines and the engine after a refusal: the last has a number too.
    await t.type('p');
    expect(t.frame().join('\n')).toContain('4 cyber_policy 备用');
    expect(t.frame().join('\n')).not.toContain('worker');
    await t.type('4');
    expect(t.frame().join('\n')).toContain('编辑预设 · cyber_policy 备用');
  });
  it('sets the engine that takes over after a refusal, turns it off and on again', async () => {
    const t = await terminal(true, read);
    await t.type('p');
    expect(t.frame().join('\n')).toContain('4 cyber_policy 备用 · gemini-4-neon-xhigh · xhigh');
    await t.type('4');
    expect(t.frame().join('\n')).toContain('编辑预设 · cyber_policy 备用');
    await t.click('不换引擎');
    expect(t.send).toHaveBeenLastCalledWith('/model set cyberPolicy off', 'chief');
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, profiles: { ...t.snapshot.profiles, cyberPolicy: false } });
    await t.type('p');
    expect(t.frame().join('\n')).toContain('4 cyber_policy 备用 · 已关闭');
    await t.type('4');
    expect(t.frame().join('\n')).toContain('当前 · 已关闭');
    expect(t.frame().join('\n')).not.toContain('不换引擎');
    await t.click('保存设置');
    expect(t.send).toHaveBeenLastCalledWith('/model set cyberPolicy agy-acp gemini-4-neon-xhigh --effort xhigh', 'chief');
  });
  it('names the engine that a member and a task ended up with', async () => {
    const t = await terminal();
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, models: [{ agentId: 'chief', engineKind: 'agy-acp', model: 'gemini-4-neon-xhigh', effort: 'xhigh',
      standInFor: 'codex-app-server/gpt-6.2-sol', pending: false }], tasks: [{ taskId: 't1', waveId: 'w', workspaceId: 'demo', projectId: 'main',
      title: 'check the kernel', assignee: 'chief', required: true, acceptanceCriteria: 'ok', status: 'succeeded', revision: 1, createdAt: 1, updatedAt: 1,
      engineSwitch: { from: 'codex-app-server/gpt-6.2-sol', to: 'agy-acp/gemini-4-neon-xhigh' } }] });
    await t.type('3');
    expect(t.frame().join('\n')).toContain('暂代      codex-app-server/gpt-6.2-sol · 目标结束后恢复');
    await t.type('2');
    await t.type('\r');
    expect(t.frame().join('\n')).toContain('换引擎  codex-app-server/gpt-6.2-sol → agy-acp/gemini-4-neon-xhigh');
  });
});

it('keeps the user decision visible and opens the original report by mouse or key', async () => {
  const t = await terminal();
  const source = '建议只查已发布内容。\n\n## 需要你决定\n\n是否共享草稿？\n\n## 技术细节\n\n核对提交和内容。';
  await t.event('turn.message_final', {agentId:'chief',turnId:'plan',text:source});
  expect(t.frame().join('\n')).toContain('是否共享草稿');
  expect(t.frame().join('\n')).not.toContain('核对提交');
  await t.click('o 全文');
  expect(t.frame().join('\n')).toContain('核对提交');
  await t.type('o');
  expect(t.frame().join('\n')).not.toContain('核对提交');
  expect(t.store.remoteTranscript('chief').lines).toEqual(['[FINAL] ' + source]);
  expect(t.send).not.toHaveBeenCalled();
});

it('folds each wave receipt without folding other notices or losing long bodies in the web feed', async () => {
  const t=await terminal();
  const text='失败 · 2 项中止待补交 · wave-example\n首份报告\n'+'内容\n'.repeat(240)+'最后一份报告';
  t.store.note('chief','普通错误提示');
  t.store.note('chief',text,true);
  await delay(100);
  await t.settle();
  expect(t.frame().join('')).toContain('普通错误提示');
  expect(t.frame().join('')).toContain('失败 · 2 项中止待补交');
  expect(t.frame().join('')).not.toContain('首份报告');
  await t.click('o 全文');
  expect(t.frame().join('')).toContain('首份报告');
  await t.type('o');
  expect(t.frame().join('')).not.toContain('首份报告');
  expect(t.store.remoteTranscript('chief').lines).toEqual(['[NOTE] 普通错误提示','[DONE] '+text]);
  t.store.note('chief','已交付 · wave-another\n另一份报告',true);
  t.store.togglePlans();
  expect(t.store.getViewState().focusedLines.join('')).toContain('另一份报告');
  expect(t.store.getViewState().focusedLines.join('')).not.toContain('首份报告');
  await delay(60);
  await t.settle();
  await t.click('2 项中止待补交');
  expect(t.frame().join('')).toContain('首份报告');
  expect(t.frame().join('')).not.toContain('另一份报告');
  expect(planPreview('[NOTE] 失败 · wave-123\n历史回执')).toContain('执行详情');
  expect(planPreview('[NOTE] 失败 · 网络连接已断开')).toBeUndefined();
  expect(t.send).not.toHaveBeenCalled();
});

it('extracts an explicit late decision from a long reply without changing history', async () => {
  const t = await terminal();
  const content='背景'.repeat(900)+'\n\n### 二、仍需你拍板的取舍\n\n选择发布版。\n\n### 三、测试\n\n补充材料';
  const event={workspaceSeq: 7,daemonEpoch:1,workspaceId:'demo',eventType:'turn.message_final',
    payload:{agentId:'chief',turnId:'long',text:content},createdAt:100};
  t.store.prependHistoryEvents('chief',[event]);
  expect(t.store.getViewState().focusedLines.join('')).toContain('选择发布版');
  expect(t.store.getViewState().focusedLines.join('')).not.toContain('补充材料');
  t.store.togglePlans();
  t.store.scrollViewport(-Infinity);
  expect(t.store.getViewState().focusedLines.join('')).toContain('补充材料');
  expect(remoteHistory('chief',[event],0).entries).toEqual(['#7  '+content]);
  const big = {...event,workspaceSeq:8,createdAt:99,payload:{...event.payload,turnId:'other',text:'很'.repeat(300000)}};
  const page=remoteHistory('chief',[big,{...event,workspaceSeq:9}],0);
  expect(page.before).toBe(8);
  expect(page.entries).toEqual(['#9  '+content]);
  expect(page.timestamps).toEqual([100]);
  expect(planPreview('[FINAL] ~~~md\n## 技术细节\n~~~')).toBeUndefined();
  expect(planPreview('› '+content)).toBeUndefined();
  expect(planPreview('[FINAL] 建议先试用。\n\n## 需要你决定\n\n重要风险。'+'说明'.repeat(900))).toBeUndefined();
  expect(planPreview('[FINAL] '+content.replace('仍需你拍板','无需你拍板'))).toBeUndefined();
  expect(planPreview('[FINAL] 摘要\n\n## 技术细节\n\n证据\n\n## 风险\n\n要点')).toBeUndefined();
});

it('cuts what one frame cannot hold at the end of a line, and says so', () => {
  const note = '…（后面省略）', size = (text: string) => Buffer.byteLength(JSON.stringify(text));
  expect(frameText('a\nb', note)).toBe('a\nb');
  const line = '+一行 "改动"\n', cut = frameText(line.repeat(60_000), note);
  expect(size(cut)).toBeGreaterThan(850_000);
  expect(size(cut)).toBeLessThan(901_000);
  expect(cut.endsWith('\n' + line + note)).toBe(true);
  // The start costs less than the rest, and one endless line has no better place to be cut.
  for (const start of ['', 'x'.repeat(500_000)]) {
    const endless = frameText(start + '很'.repeat(400_000), note);
    expect(size(endless)).toBeGreaterThan(850_000);
    expect(size(endless)).toBeLessThan(901_000);
    expect(endless.endsWith('很\n' + note)).toBe(true);
  }
});

describe('the redesigned screen', () => {
  it('chooses and opens a task with the keyboard alone', async () => {
    const t = await terminal(false);
    const task = (taskId: string, title: string, acceptanceCriteria: string) => ({
      taskId, waveId: 'w1', projectId: 'main', workspaceId: 'demo', title, required: true, assignee: 'main/tester',
      status: 'ready' as const, acceptanceCriteria, revision: 1, createdAt: 1, updatedAt: 1,
    });
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, tasks: [task('t1', '先写接口', '接口可用'), task('t2', '再写测试', '测试通过')] });
    await t.type('2');
    const rows = () => t.frame().filter(line => line.includes('已派单'));
    const titles = rows().map(line => line.includes('先写接口') ? '先写接口' : '再写测试');
    expect(titles).toHaveLength(2);
    // The first task in the list is chosen, and the arrow keys move the choice, not the member.
    expect(rows()[0]).toContain('› ');
    await t.type('j');
    expect(rows()[1]).toContain('› ' + '已派单');
    expect(rows()[0]).not.toContain('› ');
    expect(t.store.getFocusedAgentId()).toBe('chief');
    await t.type('\r');
    expect(t.frame().join('\n')).toContain('验收要求  ' + (titles[1] === '先写接口' ? '接口可用' : '测试通过'));
    expect(t.send).not.toHaveBeenCalled();
    await t.type('\x1b');
    await delay(60);
    await t.settle();
    expect(rows()[1]).toContain('› ');
  });

  it('sets each exchange apart, keeping a turn and its first reply together', async () => {
    const t = await terminal();
    await t.event('channel.message', { fromActor: 'user:local', toActor: 'agent:chief', body: '第一个问题' });
    await t.event('turn.started', { agentId: 'chief', turnId: 'one' });
    await t.event('turn.message_final', { agentId: 'chief', turnId: 'one', text: '第一个回答' });
    await t.event('turn.terminal', { agentId: 'chief', turnId: 'one', finalText: '第一个回答', terminalType: 'turn.completed', mirrorsMessage: true });
    await t.event('channel.message', { fromActor: 'user:local', toActor: 'agent:chief', body: '第二个问题' });
    const lines = t.store.getViewState().focusedLines.map(line => line.trim());
    expect(lines).toEqual([
      expect.stringMatching(/^› 第一个问题  \d\d:\d\d:\d\d$/), '● 开始处理',
      expect.stringMatching(/^第一个回答  \d\d:\d\d:\d\d$/), '✓ 本轮结束', '',
      expect.stringMatching(/^› 第二个问题  \d\d:\d\d:\d\d$/),
    ]);
  });

  it('keeps the header in one row and what waits for the user in sight', async () => {
    const t = await terminal();
    await t.event('user_input.requested', { inputId: 'wait', taskId: 'task', isBlocking: true, summary: '要先跑 npm test 吗？' });
    const scheduler = t.store.getViewState().scheduler;
    for (const columns of [80, 62, 46, 40]) {
      t.stdout.columns = columns;
      t.stdout.emit('resize');
      t.store.applySchedulerStatus({ ...scheduler, waitingDependency: 3, needsReconciliation: 1, quotaWaiting: 1 });
      await delay(60);
      await t.settle();
      const rows = t.frame();
      // Every row fits: a row wider than the terminal would wrap and push the whole screen down.
      expect(rows.every(row => displayWidth(row) <= columns), rows.join('\n')).toBe(true);
      if (columns >= 62) expect(rows[0]).toContain('等待协作 3');
      expect(rows[0]).toMatch(/q( 退出)?$/);
    }
    expect(t.frame().join('\n')).toContain('要先跑 npm test 吗');
  });

  it('opens the list where the chosen task is, and takes the choice along when the list scrolls', async () => {
    const t = await terminal(false);
    t.store.mergeAuthoritativeSnapshot({ ...t.snapshot, tasks: Array.from({ length: 30 }, (_, i) => ({
      taskId: 't' + i, waveId: 'w' + i, projectId: 'main', workspaceId: 'demo', title: '任务标题 ' + i, required: true,
      assignee: 'main/tester', status: 'ready' as const, acceptanceCriteria: '验收 ' + i, revision: 1, createdAt: 1, updatedAt: 1,
    })) });
    const chosen = () => t.frame().find(line => line.includes('› ') && line.includes('任务标题'));
    await t.type('2');
    for (let i = 0; i < 25; i++) await t.type('j');
    const title = chosen()!.match(/任务标题 \d+/)![0];
    await t.type('\r');
    expect(t.frame().join('\n')).toContain('验收 ' + title.split(' ')[1]);
    await t.type('\x1b');
    await delay(60);
    await t.settle();
    // Back in the list, the chosen task is on screen.
    expect(chosen()).toContain(title);
    // Paging up takes the choice along: Enter opens a task that can be seen.
    await t.type('\x1b[5~');
    await t.type('\x1b[5~');
    const seen = chosen();
    expect(seen).toBeDefined();
    await t.type('\r');
    expect(t.frame().join('\n')).toContain('验收 ' + seen!.match(/任务标题 (\d+)/)![1]);
    // Paging down leaves the choice above the screen unless it comes along.
    await t.type('\x1b');
    await delay(60);
    await t.settle();
    await t.type('\x1b[6~');
    await t.type('\x1b[6~');
    expect(chosen()).toBeDefined();
  });
});
