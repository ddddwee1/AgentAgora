import { preferenceSummary } from '@agora/protocol';
import { OperatorMenu,ExecutionPreview,timelineLines,detailLines,type Menu,alertFor,taskTree,useInspection,type ReadPanel } from './Execution.js';
import { goalOverview, captureLabel } from './results.js';
import { lowQuota, quotaRows } from '../quota.js';
import { ModelPicker, type PickerTarget, type CatalogReader } from './ModelPicker.js';
import React, { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import { inProgress, type Handoff } from '../upgrade/state.js';
import { pairComputer, type PairStep } from '../remote-pair.js';
import { remoteLabels, type RemoteSession } from './remote.js';
import { acceptanceDetails, assessmentView, deliveryLabel, presetLabel, taskLabel, goalTime } from './results.js';
import { chatProgress, type OrgTreeNode, type TuiStreamStore, type TuiViewState } from './stream-store.js';
import { displayWidth, truncateToDisplayWidth as fit, wrapRows } from './text-width.js';
import { draftLine, useComposer, type Intent } from './composer.js';
import { useMouse, type BindMouse } from './mouse.js';
import { Brand, Button, Hints, Segment, buttonsWidth, type ButtonProps } from './widgets.js';

export interface OrgTreeAppProps {
  readonly panelRequest?:ReadPanel;
  readonly store: TuiStreamStore;
  readonly mouse?: boolean;
  readonly remote?: RemoteSession;
  readonly ui?: Partial<Handoff>;
  readonly readCatalog?: CatalogReader;
  readonly refreshModels?: () => void;
  readonly refreshQuota?: () => void;
  readonly onLine?: (text: string, focused: string | null) => Promise<boolean | void>;
  readonly onLoadHistoryPage?: (agentId: string) => void;
  readonly onRenderCommit?: (state: TuiViewState) => void;
  readonly onExit?: () => void;
}

type Panel = 'chat' | 'tasks' | 'task' | 'model' | 'help' | 'members' | 'request' | 'remote' | 'profiles' | 'quota';
type HelpRow = { title?: string; key?: string; text: string };

const helpSections: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['浏览', [
    ['↑ ↓  k j', '切换成员；任务页中选择任务，Enter 查看'],
    ['1 2 3 4  Tab', '切换对话、任务、模型和账号额度，额度页按 r 刷新'],
    ['[ ]  0  !', '任务页按目标切换，0 全部任务，! 跳到待处理项'],
    ['z', '暂停并通知成员收尾，或恢复所选目标'],
    ['x', '本机核对：确认中断的执行已停止，重查成员读过的资料'],
    ['g', '任务页中打开执行人的对话；对话中打开它正在执行的任务'],
    ['PgUp PgDn', '滚动；End 回到最新，h 加载历史记录，o 展开或收起回执'],
    ['鼠标', '点击成员或任务，滚轮浏览。v 切换鼠标接管，关闭后可用终端原生方式复制'],
  ]],
  ['对话', [
    ['Enter  i', '发给选中成员，成员忙时补充本轮；@成员 可指定收件人'],
    ['/', '输入命令，/status 与终端里的 agora status 相同，/help 列出全部'],
    ['b  f', '答复成员的问题，f 查看问题全文'],
    ['编辑时', 'Enter 发送，Alt+Enter 换行，Ctrl+U 清空，Esc 取消'],
  ]],
  ['设置', [
    ['p', '引擎预设与工作偏好'],
    ['R', '远程分享与升级'],
  ]],
  ['退出', [['q', '退出界面并断开分享，后台任务继续运行']]],
];

/** The help text laid out for a width: keys in one column, what they do beside them. */
function helpRows(width: number): HelpRow[] {
  return helpSections.flatMap(([title, items], i) => {
    const keyWidth = Math.min(24, Math.max(...items.map(([key]) => displayWidth(key))) + 3);
    const narrow = width - keyWidth < 18;
    return [
    ...(i ? [{ text: '' }] : []),
    { title, text: title },
    ...items.flatMap(([key, text]) => {
      if (narrow) return [{ key, text: '' }, ...wrapRows(text, width - 2).map(line => ({ text: '  ' + line }))];
      return wrapRows(text, width - keyWidth).map((line, j) => ({ key: (j ? '' : key).padEnd(keyWidth - displayWidth(j ? '' : key) + (j ? 0 : key.length)), text: line }));
    }),
  ];
  });
}

function memberStatus(node: OrgTreeNode) {
  return !node.active ? '停用' : node.running ? '运行' : node.resident ? '空闲' : '休眠';
}

function Roster({ bind, state, width, height, select }: {
  bind: BindMouse; state: TuiViewState; width: number; height: number; select: (id: string) => void;
}) {
  const start = Math.max(0, Math.min(state.focusedIndex - Math.floor(height / 2), state.orgNodes.length - height));
  return <>
    {state.orgNodes.slice(start, start + height).map(node => {
      const selected = node.agentId === state.focusedAgentId;
      const status = memberStatus(node);
      const label = ' ' + who(node.agentId);
      const name = fit(label, width - displayWidth(status) - 2);
      const gap = ' '.repeat(Math.max(1, width - displayWidth(name) - displayWidth(status) - 1));
      return (
        <Box key={node.agentId} height={1} width={width} ref={bind({ click: () => select(node.agentId) })}>
          {selected
            ? <Text bold color="black" backgroundColor="cyan">{name + gap + status + ' '}</Text>
            : <Text dimColor={!node.active}>{name + gap}<Text color={node.running ? 'green' : undefined} dimColor={!node.running}>{status}</Text></Text>}
        </Box>
      );
    })}
    {!state.orgNodes.length && <Text dimColor> 暂无成员</Text>}
  </>;
}

function Transcript({rows,bind,store}: {rows:TuiViewState['focusedRows'];bind:BindMouse;store:TuiStreamStore}) {
  return <>{rows.map((row, index) => {
    const line=<Text key={index} wrap="truncate-end">
      {row.length ? row.map(({ text, ...style }, i) => <Text key={i} {...style}>{text}</Text>) : ' '}
    </Text>;
    return row.fold ? <Box key={index} height={1} ref={bind({click:()=>store.togglePlans(row.fold)})}>{line}</Box> : line;
  })}</>;
}

/** A detail line such as `执行人  w1`: the label dimmed. */
function Detail({ row, first, bold }: { row: string; first: boolean; bold?: boolean }) {
  const label = first ? /^(\S+?)(\s{2,})(\S.*)$/.exec(row) : null;
  if (bold) return <Text bold wrap="truncate-end">{row || ' '}</Text>;
  if (!label) return <Text wrap="truncate-end">{row || ' '}</Text>;
  const [, name = '', space = '', value = ''] = label;
  return <Text wrap="truncate-end"><Text dimColor>{name + space}</Text>{value}</Text>;
}

function usageRows(progress: NonNullable<TuiViewState['usage']>) {
  return Object.entries(progress.engines).flatMap(([engine,u])=>[
    [engine,u.elapsedMs!=null && Math.round(u.elapsedMs/1000)+' 秒',
      u.contextUsedTokens!=null && '上下文 '+u.contextUsedTokens+'/'+(u.contextWindowSize??'—')].filter(Boolean).join(' · '),
    '新增输入 '+(u.freshInputTokens??'—')+' · 缓存 '+(u.cachedInputTokens??'—'),
    '输出 '+(u.outputTokens??'—')+' · 推理 '+(u.reasoningOutputTokens??'—'),
  ].map(line => '  ' + line));
}

// Members carry the name of the directory before their own, as `main/w1`. A workspace has one directory, so it is left out.
const who = (id: string) => id === 'chief' ? 'Chief' : id.replace(/^[^/]+\//, '');
const engineName = (kind?: string) => kind === 'agy-acp' ? 'AGY' : kind === 'codex-app-server' ? 'Codex' : kind === 'claude-code' ? 'Claude' : kind;
const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ↵ ').replace(/\s+/g, ' ');

export const OrgTreeApp: React.FC<OrgTreeAppProps> = ({
  store, mouse = false, remote, ui, panelRequest, readCatalog, refreshModels, refreshQuota, onLine, onLoadHistoryPage, onRenderCommit, onExit,
}) => {
  const { exit } = useApp();
  const { columns: cols, rows } = useWindowSize();
  const state = useSyncExternalStore(cb => store.subscribe(cb), () => store.getViewState());
  const [now, setNow] = useState(Date.now);
  const running = !!state.goal?.open || Object.keys(state.activity ?? {}).length > 0;
  useEffect(() => {
    if (!running) return;
    const interval = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(interval);
  }, [running]);
  const [enabled, setEnabled] = useState(mouse && ui?.mouse !== false);
  const progress = useSyncExternalStore(remote?.subscribe ?? (() => () => {}), remote?.progressSnapshot ?? (() => undefined));
  const [dismissed, setDismissed] = useState('');
  useEffect(() => {
    if (!progress || inProgress(progress)) return;
    const timeout = setTimeout(() => setDismissed(progress.id), 15000);
    return () => clearTimeout(timeout);
  }, [progress]);
  const upgradeNotice = progress && progress.id !== dismissed ? progress : undefined;
  const remoteStatus = useSyncExternalStore(remote?.subscribe ?? (() => () => {}), remote?.snapshot ?? (() => 'off' as const));
  const deployment = useSyncExternalStore(remote?.subscribe ?? (() => () => {}), remote?.settingsSnapshot ?? (() => undefined));
  const login = useSyncExternalStore(remote?.subscribe ?? (() => () => {}), remote?.loginSnapshot ?? (() => undefined));
  const [pairStep, setPairStep] = useState<PairStep>();
  const [pairController, setPairController] = useState<AbortController>();
  useEffect(() => () => pairController?.abort(), [pairController]);
  const pair = () => {
    if (!remote || sharing) return;
    if (pairController) {
      if (pairStep?.confirm) pairStep.confirm(true);
      else pairController.abort();
      return;
    }
    const controller = new AbortController();
    setPairController(controller);
    setPairStep({ message: '正在申请配对码…' });
    void pairComputer(remote.url, controller.signal, setPairStep).then(
      message => setPairStep({ message }),
      error => setPairStep({ message: controller.signal.aborted ? '已取消配对' : error.message }),
    ).finally(() => setPairController(undefined));
  };
  const loginText = login && new Date(login.at).toLocaleString('zh-CN', { hour12: false }) + ' · ' + login.browser + ' · ' + login.address;
  const sharing = ['online', 'connecting', 'retrying'].includes(remoteStatus);
  const [picker, setPicker] = useState<PickerTarget>();
  const [panel, setPanel] = useState<Panel>('chat');
  const [taskId, setTaskId] = useState('');
  const [lessonIndex,setLessonIndex]=useState(0);
  const [cursor, setCursor] = useState(0);
  const [wave,setWave]=useState<string>();
  const [historyMode,setHistoryMode]=useState(false);
  const [linkedIndex,setLinkedIndex]=useState(0);
  const [picked,setPicked]=useState('');
  const [menu,setMenu]=useState<Menu>();
  const [inspectionTick,refreshInspection]=useState(0);
  const [page, setPage] = useState(0);
  const [notice, setNotice] = useState('');
  const focus = state.focusedAgentId ?? 'chief';
  const chief = state.orgNodes.find(n => n.role === 'chief')?.agentId ?? 'chief';
  const member = state.models?.find(m => m.agentId === focus);
  const hold = state.models?.find(m => m.hold)?.hold;
  const selected = state.orgNodes[state.focusedIndex];
  const tasks = state.tasks ?? [];
  const activeTask = tasks.find(t => t.assignee === focus && t.status === 'running');
  const task = panel === 'task' ? tasks.find(t => t.taskId === taskId) : undefined;
  const waves=[...new Set(tasks.map(t=>t.waveId))];
  const waveId=wave!==undefined && (!wave||waves.includes(wave))?wave:state.goal?.waveId;
  const scoped=historyMode?tasks.filter(t=>t.resolution?.total):waveId?tasks.filter(t=>t.waveId===waveId):tasks;
  const links=task?.resolution?[...task.resolution.links,...task.resolution.origins]:[];
  const linked=links[linkedIndex%links.length];
  const goal=panel==='tasks'?(!historyMode&&waveId?goalOverview(scoped):undefined):state.goal;
  const question = state.pendingUserInputs[0];
  const alert = question ? question.summary || '请答复问题' : hold?.message;
  // One line. Nothing may hide behind a line break or a row of spaces.
  const alertLine = alert ? oneLine(alert) : '';
  const small = cols < 62;
  const tooSmall = cols < 40 || rows < 13;
  const tall = rows >= 18;
  const bannerHeight = upgradeNotice || state.offline ? 1 : 0;
  // A rule under the header when the screen has rows to spare.
  const rule = rows >= 24;
  // A request gets a card of its own when there is room for one.
  const card = !!alert && rows >= 24;
  const dockHeight = alert ? (card ? 5 : tall ? 3 : 2) : 0;
  const panelHeight = Math.max(5, rows - 1 - (rule ? 1 : 0) - bannerHeight - dockHeight - 3 - (tall ? 1 : 0));
  const rosterWidth = small||panel==='tasks'||panel==='task' ? 0 : Math.max(22, Math.min(36, Math.floor(cols * 0.26)));
  const width = Math.max(10, cols - rosterWidth - 2);
  const live = panel==='chat' && !state.offline ? chatProgress(state,focus) : undefined;
  const height = panelHeight - 2 - (live ? 1 : 0);
  const {result:taskList,depth}=taskTree([...scoped].reverse());
  const visibleTasks=panel==='tasks'?taskList:[];
  const pos=picked?taskList.findIndex(t=>t.taskId===picked):-1;
  const chosen=pos>=0?pos:Math.min(cursor,Math.max(0,taskList.length-1));
  const current=task??visibleTasks[chosen];
  const split=width>=94&&height>=10;
  const inspect=useInspection(panelRequest,panel==='task'||(panel==='tasks'&&split)?current?.taskId:undefined,
    state.lastSeq+inspectionTick);
  const capture=inspect.data?.private.capture;
  const lessons=capture?.entries??[];
  const chosenLesson=lessons[lessonIndex%lessons.length];
  const showMenu=()=>{if (current) setMenu({taskId:current.taskId});};
  const goalVerb=goal?.paused?'恢复目标':'暂停目标';
  const controlGoal=()=>{if (goal?.open) begin('command',(goal.paused?'/resume ':'/pause ')+goal.waveId);};
  const cancelId=panel==='tasks' && goal?.open ? goal.waveId : undefined;
  const cancelGoal=()=>{if (cancelId) begin('command','/cancel '+cancelId);};
  const riskCount=scoped.filter(t=>t.attention || ['awaiting_human'].includes(t.status)).length;
  const overview=panel==='tasks' && historyMode?['历史收尾 · 待核对 '+scoped.filter(t=>t.resolution?.attention).length+
    ' · 已解决 '+scoped.filter(t=>t.resolution?.state==='resolved').length+' · 延期 '+scoped.reduce((n,t)=>n+(t.resolution?.deferred??0),0)]:panel==='tasks' && goal && height>=4 ? [
    [goal.label,riskCount?'待处理 '+riskCount+' 项 (!)':'',goal.title].filter(Boolean).join(' · '),
    (goal.paused&&goal.active?'仍在执行 '+goal.runningMembers.map(who).join('、')+' · ':'')+
    '已交付 '+goal.delivered+'/'+goal.total+' · 活跃 '+goal.active+'/'+goal.members+
      ' · 等待 '+goal.waiting+' · '+goalTime(goal,tasks,state.activity,now),
    ...(goal.open && goal.acceptanceLabel?[goal.acceptanceLabel]:[]),
    ...(goal.capture&&height>=7?[captureLabel(goal.capture)]:[]),
  ] : [];
  const historyRows=panel==='tasks'&&split&&panelRequest ? Math.min(6,Math.floor(height/3)) : 0;
  const listHeight=height-overview.length-historyRows;
  const idle=(item?:NonNullable<NonNullable<typeof current>['activity']>,at=now)=>
    now-(item?.at??at)>=(item?.quietAfterMs??(item?.tools?.count?900_000:120_000));
  const quiet=(t:typeof current)=>t?.status==='running' && idle(state.activity?.[t.assignee]??t.activity,t.updatedAt);
  const age = (at:number) => {
    const s=Math.max(0,Math.floor((now-at)/1000));
    return s<60 ? s+'s' : Math.floor(s/60)+'min';
  };
  const tools = live?.tools;
  const firstTool = tools?.running[0];
  const liveText = live && [live.agentId!==focus && live.agentId,
    idle(live)?'无新进展 · 上次 '+live.phase:live.phase,
    firstTool && firstTool.label+' '+age(firstTool.startedAt)+(tools!.count>1?' · 并行 '+tools!.count+' 项':''),
    firstTool?.outputAt!=null && '上次输出 '+age(firstTool.outputAt)+' 前',
    age(live.at)+' 前有活动',
    live.completedTools && (live.lastMessageAt!=null?'发言后':'本轮')+'已返回 '+live.completedTools+' 次工具调用',
    live.lastMessageAt!=null && '上次发言 '+age(live.lastMessageAt)+' 前', '用时 '+age(live.since),
    goal && goal.waveId===live.waveId && '已交付 '+goal.delivered+'/'+goal.total+'  执行中 '+goal.active+'  等待 '+goal.waiting,
  ].filter(Boolean).join(' · ');
  const editPreferences = () => {
    const p=state.preferences?.value, d=p?.delivery;
    begin('command',['/autonomy',p?.mode??'autonomous',d?.stopAfter??'verify',String(p?.maxRetries??2),d?.remote,d?.branch].filter(Boolean).join(' '));
  };
  const presets = panel === 'profiles' ? Object.entries(state.profiles ?? {}) : [];
  const pickPreset = ([id, preset]: typeof presets[number]) => setPicker({ id, profile: true, off: !preset,
    current: preset || state.profiles?.gemini || { adapter: 'agy-acp' } });
  const pickMember = () => {
    if (member && member.engineKind !== 'scripted-mock') setPicker({ id: focus, profile: false,
      current: { adapter: member.engineKind, model: member.model, effort: member.effort as PickerTarget['current']['effort'] } });
  };
  const requestTitle = question ? '待答复 · ' + question.inputId : '等待选择模型';
  const detail = panel === 'remote' && remote ? [
    'Remote · ' + remoteLabels[remoteStatus] + ' · ' + remote.endpoint,
    '分享范围  ' + state.workspaceId,
    ...(!sharing && pairStep ? [pairStep.message] : []),
    ...(!sharing && !pairStep ? ['首次使用按 P 配对这台电脑，配对后按 R 开启分享。'] : []),
    '网页登录者可操作任务、查看和下载工作区文件。中继可读取转发内容，仅向可信站点分享。',
    ...(remote.canUpgrade && deployment?.enabled ? ['完整升级  推送至 ' + deployment.destination] : []),
    ...(state.retired?.length ? ['已归档或暂停  ' + state.retired.length + ' · ' + state.retired.slice(-4).join('、')] : []),
    ...(loginText ? ['最近登录  ' + loginText, '网页可查看全部登录记录。看到不认识的登录，请关闭分享并更换密码。'] : []),
    '退出 TUI 即断开。按 R 确认，Esc 返回。',
  ] : task ? [
    task.title,
    ...(task.workPlan?['交付约定  '+task.workPlan]:[]),
    '状态  ' + taskLabel(task) + ' · ' + who(task.assignee),
    ...(linked?['L 切换关联 · J 打开 '+linked.taskId]:[]),...acceptanceDetails(task),
    ...(capture?[captureLabel(capture),...lessons.map((l,i)=>
      (l===chosenLesson?'› ':'  ')+(i+1)+'. '+(l.title??'原修订已变化')+' · '+l.taskId+' · '+(l.publication==='published'?'已分享':l.publication?'本机核对':'本机稿')),
      ...(chosenLesson?['K 切换条目 · E 查看依据'+(chosenLesson.title?' · V 查看正文':'')+(chosenLesson.canShare?' · S 分享':'')]:[])]:[]),
    ...(quiet(task)?['超过当前阶段的静默时限，尚未收到结束回执。']:[]),
    ...(task.steerPending?['插话送达待确认，避免重复发送。']:[]),
    ...(task.queueReason ? [task.queueReason] : []),
    ...(task.coordination ? [task.coordination.progress,task.coordination.pause,task.coordination.job,task.coordination.activity,
      task.coordination.recipient && '拟接手  '+task.coordination.recipient,task.coordination.wakeBy && '约定唤醒  '+task.coordination.wakeBy,
      task.coordination.decisionBy && '决定  '+task.coordination.decisionBy,
      task.coordination.notified && '异常回报  '+task.coordination.notified].filter((x):x is string=>!!x):[]),
    ...(task.resource ? ['资源  ' + (task.resource.names?.join('、')??task.resource.name) + ' · ' + (task.resource.access==='shared'?'共享':'独占') +
      (task.resource.held?' · 占用中':' · 未占用')] : []),
    ...(task.parentTaskId ? ['上级任务  '+task.parentTaskId] : []),
    ...(task.followUp ? ['上次交付  '+task.followUp] : []),
    ...(task.repoWrite === false ? ['不改本地仓库 · 独立临时目录'] : []),
    ...(task.status === 'running' && state.activity?.[task.assignee] ? [
      '进展  ' + state.activity[task.assignee]!.phase + ' · 上次进展 ' + Math.max(0, Math.floor((now - state.activity[task.assignee]!.at) / 1000)) + ' 秒前'] : []),
    ...(task.progress ? ['用量  ' + task.progress.turns + ' 轮 · 累计执行 ' + Math.round(task.progress.elapsedMs / 1000) + ' 秒',
      ...usageRows(task.progress)] : []),
    ...(task.requestedBy ? ['委派人  ' + task.requestedBy] : []),
    ...(deliveryLabel(task) ? ['交付  ' + deliveryLabel(task)] : []),
    ...(task.lastCommand ? [['上次命令  '+task.lastCommand.label,task.lastCommand.reason,
      '退出码 '+task.lastCommand.exitCode, task.lastCommand.durationMs!=null && Math.floor(task.lastCommand.durationMs/1000)+' 秒',
      task.lastCommand.gitTransfer && '有 Git 对象传输'].filter(Boolean).join(' · ')] : []),
    ...(task.fileCount !== undefined ? ['可识别变更文件  ' + task.fileCount] : []),
    ...(task.startupError ? [task.startupError] : []),
    ...(task.turnError ? [task.turnError] : []),
    ...(task.acceptanceCriteria !== task.title ? ['验收要求  ' + (task.acceptanceCriteria || '未指定')] : []),
    '任务  ' + task.taskId + ' · 目标 ' + task.waveId,
    ...(task.waitsFor?.length?['正在等待  '+task.waitsFor.join('、')]:[]),
    ...(task.attention?[alertFor(task)]:[]),
    ...(inspect.error?[inspect.error]:detailLines(inspect.data)),
  ] : panel === 'task' ? ['任务已移除'] : panel === 'request' ? [alert ?? '请求已处理'] : [];
  // Each wrapped row remembers whether it starts its line, so that only that row shows the label.
  const detailRows = detail.flatMap(line => wrapRows(line, width).map((row, i) => ({ row, first: i === 0 })));
  const help = panel === 'help' ? [...helpRows(width), { text: '' },
    { text: '事件序号 ' + state.lastSeq + ' · 丢弃的流式片段 ' + state.metrics.droppedTransientDeltas }] : [];
  const modelRows = panel === 'model' && member ? [
    ...(!small ? ['成员      ' + who(focus)] : []),
    ...(!small ? ['引擎      ' + member.engineKind] : []),
    '请求      ' + (member.requestedModel ?? '沿用配置'),
    '绑定      ' + (member.model ?? '未载入'),
    '引擎确认  ' + (member.confirmedModel ?? '暂无确认'),
    '推理      ' + (member.effort ?? '未载入') + (member.pending ? ' · 下轮生效' : ''),
    ...(state.usage ? ['', '工作区累计 · ' + state.usage.turns + ' 轮', ...usageRows(state.usage)] : []),
  ].flatMap(line => wrapRows(line, width)) : [];
  const quotaLines = panel === 'quota' ? quotaRows(state.quotas ?? [], state.quotaLoading)
    .flatMap(row => wrapRows(row.text, width).map(text => ({ ...row, text }))) : [];
  const hasActions = task || panel === 'remote';
  const totalRows = panel === 'quota' ? quotaLines.length : panel === 'profiles' ? presets.length+(state.preferences?3:0) : panel === 'tasks' ? visibleTasks.length + overview.length + historyRows : panel === 'model' && member
    ? modelRows.length + 1 : panel === 'help' ? help.length : detailRows.length + (hasActions ? 1 : 0);
  const maxPage = Math.max(0, totalRows - height);
  const offset = Math.min(maxPage, page);
  const open = (next: Panel) => {
    if (next === 'profiles' || (next === 'model' && panel !== 'model')) refreshModels?.();
    // The list opens where the chosen task can be seen.
    const row = chosen+(waveId?2:0)+(split&&panelRequest?Math.min(6,Math.floor(height/3)):0);
    setPanel(next); setPage(next === 'tasks' && row >= height ? row - Math.floor(height / 2) : 0); setNotice('');
  };
  const select = (id: string) => { store.selectAgent(id); open(panel === 'model' ? 'model' : 'chat'); };
  const move = (delta: number) => { store.moveFocus(delta); setPage(0); };
  const openTask = (id: string) => { setLinkedIndex(0);setLessonIndex(0); setTaskId(id); open('task'); };
  const openAlert = () => open('request');
  // The chosen task stays on screen as the choice moves.
  const choose = (delta: number) => {
    if (!visibleTasks.length) return;
    const next = Math.max(0, Math.min(visibleTasks.length - 1, chosen + delta));
    const row = next;
    setPicked(visibleTasks[next]!.taskId);
    setCursor(next);
    setPage(n => { const top = Math.min(n, maxPage); return row < top ? row : row >= top + listHeight ? row - listHeight + 1 : top; });
  };
  const scroll = (delta: number) => {
    if (panel === 'chat') store.scrollViewport(delta);
    else if (panel === 'members') move(-Math.sign(delta));
    else if (panel === 'tasks') {
      // Scrolling takes the choice along, so that Enter opens a task that can be seen.
      const top = Math.max(0, Math.min(maxPage, offset - delta));
      setPage(top);
      const next=Math.max(top,Math.min(chosen,top+listHeight-1));
      setPicked(visibleTasks[next]?.taskId??'');
      setCursor(next);
    }
    else setPage(n => Math.max(0, Math.min(maxPage, Math.min(n, maxPage) - delta)));
  };
  const latest = () => { open('chat'); store.scrollViewport(-Infinity); };
  const history = () => { open('chat'); onLoadHistoryPage?.(focus); };
  const quit = () => { onExit?.(); exit(); };
  const back = () => open(panel === 'task' ? 'tasks' : panel === 'profiles' ? 'model' : 'chat');
  const toggleRemote = () => {
    if (!remote) return;
    if (panel !== 'remote') { open('remote'); return; }
    if (pairController) return;
    setPairStep(undefined);
    if (sharing) remote.disable();
    else remote.enable();
  };
  const toggleHelp = () => open(panel === 'help' ? 'chat' : 'help');
  const toggleMouse = () => { if (mouse) setEnabled(m => !m); };

  const submit = (line: string, recipient: string, restore?: () => boolean) => {
    if (!onLine) return;
    select(recipient);
    latest();
    setNotice('正在处理…');
    void onLine(line, recipient).then(success => {
      setNotice(success === false ? '操作未完成，请查看输出' : '');
    }).catch(error => {
      // A failed local command can contain a file path, a draft title or a confirmation.
      const local = line.trimStart().startsWith('/');
      store.note(recipient, error instanceof Error ? error.message : String(error), false, local);
      setNotice('操作未执行，请查看输出');
      // The words go back to the editor. While it is in use they stay on the screen.
      if (restore && !restore()) store.note(recipient, '未发送的内容\n' + line, false, local);
    });
  };
  const editor = useComposer(submit, chief, focus, state.orgNodes, question?.inputId, ui?.draft);
  const { draft } = editor;
  useLayoutEffect(() => {
    if (ui) { ui.draft = draft ?? undefined; ui.mouse = enabled; }
  }, [ui, draft, enabled]);
  const begin = (intent: Intent, initial?: string) => {
    if (!onLine) return;
    setNotice('');
    editor.begin(intent, initial);
  };
  useEffect(() => { onRenderCommit?.(state); }, [state, onRenderCommit]);
  // A sign-in to Remote while this terminal shares: the owner sees it at once.
  useEffect(() => { if (login) setNotice((login.ok ? 'Remote 新登录 · ' : 'Remote 登录失败 · ') + loginText); }, [login]);
  useLayoutEffect(() => { store.setViewport(width, height); }, [store, width, height]);
  useInput((input, key) => {
    if (menu || picker || key.eventType === 'release') return;
    if (tooSmall) {
      if (input === 'q' || (key.ctrl && input === 'c')) quit();
      return;
    }
    if (key.pageUp || key.pageDown) { scroll((key.pageUp ? 1 : -1) * Math.max(1, height - 1)); return; }
    if (draft) { editor.keypress(input, key); return; }
    if (panel === 'quota') {
      if (input === 'r') { refreshQuota?.(); return; }
      if (key.upArrow || input === 'k') { scroll(1); return; }
      if (key.downArrow || input === 'j') { scroll(-1); return; }
    }
    if (panelRequest && input==='x' && current) {showMenu();return;}
    if(panel==='tasks' && input==='H'){setHistoryMode(on=>!on);setCursor(0);setPicked('');setPage(0);return;}
    if(linked && input==='L'){setLinkedIndex(i=>(i+1)%links.length);setPage(0);return;}
    if(linked && input==='J'){openTask(linked.taskId);return;}
    if (panel==='tasks' && (input==='['||input===']'||input==='0')) {
      setHistoryMode(false);
      const i=waves.indexOf(waveId??'');
      setWave(input==='0'?'':waves[(i+(input===']'?1:-1)+waves.length)%waves.length]);
      setCursor(0);setPicked('');setPage(0);return;
    }
    if (panel==='tasks' && input==='z' && goal?.open) {controlGoal();return;}
    if (input==='C' && !key.ctrl && cancelId) {cancelGoal();return;}
    if (panel==='tasks'&&input==='!') {
      const todo=tasks.filter(t=>t.attention||['awaiting_human'].includes(t.status));
      const next=todo[(todo.findIndex(t=>t.taskId===current?.taskId)+1)%todo.length];
      if (next) {setWave(next.waveId);setPicked(next.taskId);openTask(next.taskId);}
      return;
    }
    if (current&&input==='g') {select(current.assignee);return;}
    if (panel==='chat'&&input==='g'&&activeTask) {setWave(activeTask.waveId);setPicked(activeTask.taskId);openTask(activeTask.taskId);return;}
    if (task && chosenLesson) {
      if (input==='K') {setLessonIndex(i=>(i+1)%lessons.length);setPage(0);return;}
      if (input==='E') {submit('/status '+chosenLesson.taskId,focus);return;}
      if (input==='V' && chosenLesson.title) {submit('/kb show '+chosenLesson.id,focus);return;}
      if (input==='S' && chosenLesson.canShare) {begin('command','/kb push '+chosenLesson.id+' --expected '+chosenLesson.rev);return;}
    }
    if ((task?.deliveryState || task?.acceptance || task?.resolution) && key.return) { submit('/status ' + task.taskId, focus); return; }
    if (panel === 'model' && member && key.return) { pickMember(); return; }
    if (panel === 'tasks' && (key.upArrow || key.downArrow || input === 'k' || input === 'j')) {
      choose(key.upArrow || input === 'k' ? -1 : 1);
      return;
    }
    if (panel === 'tasks' && key.return && visibleTasks[chosen]) { openTask(visibleTasks[chosen]!.taskId); return; }
    if (panel==='profiles' && state.preferences && input==='a') { editPreferences();return; }
    // Every preset has its number.
    if (panel === 'profiles' && /^[1-9]$/.test(input)) {
      const preset = presets[Number(input) - 1];
      if (preset) pickPreset(preset);
      return;
    }
    if (panel === 'remote' && input === 'P' && key.eventType !== 'repeat') { pair(); return; }
    if (panel === 'remote' && key.escape && pairController) { pairController.abort(); return; }
    if (key.escape && panel !== 'chat') { back(); return; }
    if (input === 'q' || (key.ctrl && input === 'c')) { quit(); return; }
    if (key.upArrow || input === 'k') move(-1);
    else if (key.downArrow || input === 'j') move(1);
    else if (key.home) scroll(Infinity);
    else if (key.end) latest();
    else if (key.tab) open(panel === 'chat' ? 'tasks' : panel === 'tasks' ? 'model' : panel === 'model' ? 'quota' : 'chat');
    else if (input === '1') open('chat');
    else if (input === '2') open('tasks');
    else if (input === '3') open('model');
    else if (input === '4') open('quota');
    else if (input === '?') toggleHelp();
    else if (input === 'v') toggleMouse();
    else if (input === 'R' && key.eventType !== 'repeat') toggleRemote();
    else if (input === 'p') open('profiles');
    else if (input === 'h') history();
    else if (input === 'o' && panel === 'chat') store.togglePlans();
    else if (input === 'f' && alert) openAlert();
    else if (input === 'b' && question) begin('answer');
    else if (key.return || input === 'i') begin('auto');
    else if (input === '/') begin('command', '/');
  });
  usePaste(text => { if (!menu && !picker && onLine && !tooSmall) editor.paste(text); });
  const bind = useMouse(enabled);

  if (tooSmall) {
    return <Text>{fit('请放大终端至 40×13 以上 · q 退出', cols)}</Text>;
  }
  if (menu && panelRequest) return <OperatorMenu menu={menu}
    api={panelRequest} bind={bind} width={cols} height={rows} close={()=>{setMenu(undefined);refreshInspection(n=>n+1);}}/>;
  if (picker) return <ModelPicker target={picker} profiles={state.profiles} cols={cols} rows={rows}
    bind={bind} read={readCatalog ?? remote?.loadCatalog} close={() => setPicker(undefined)}
    apply={(line, edit) => {
      setPicker(undefined);
      if (edit) begin('command', line);
      else submit(line, picker.profile ? chief : picker.id);
    }} />;
  const button = (label: string, click: () => void, options: Partial<ButtonProps> = {}) =>
    <Button key={label} bind={bind} label={label} click={click} {...options} />;
  const tab = (name: Panel, label: string) =>
    <Segment key={name} bind={bind} label={label} click={() => open(name)} selected={panel === name} />;
  const wheel = (direction: number) => scroll(direction * 3);
  /** A row of a list that opens what it names. */
  const item = (key: string, click: () => void, body: React.ReactNode) =>
    <Box key={key} height={1} ref={bind({ click })}>{body}</Box>;
  const content = () => {
    if (panel === 'members') return <Roster {...{ bind, state, width, height, select }} />;
    if (panel === 'profiles') {
      if (!presets.length) return <Text>请重启旧的后台服务以载入预设。</Text>;
      const lines=presets.map((preset, i) => item(preset[0], () => pickPreset(preset),
        <Text wrap="truncate-end"><Text bold color="cyan">{String(i + 1)}</Text>
          {fit(' ' + presetLabel(preset[0]) + ' · ' + (preset[1] ? preset[1].model + ' · ' + preset[1].effort : '已关闭'), width - 2)}</Text>));
      const pref=state.preferences;
      if(pref) lines.push(item('autonomy',editPreferences,<Text color="cyan" wrap="truncate-end">{fit('a 工作偏好 · '+(pref.error??preferenceSummary(pref.value)),width)}</Text>),
        <Text key="source" dimColor wrap="truncate-end">{fit(pref.source+' · 仅影响新目标 · /autonomy off 关闭',width)}</Text>,
        <Text key="modes" dimColor wrap="truncate-end">autonomous 或 unattended · verify / commit / push / deploy · 重试次数 [远端 分支]</Text>);
      return lines.slice(offset,offset+height);
    }
    if (panel === 'quota') {
      return quotaLines.slice(offset, offset + height).map(({ text, tone }, i) =>
        <Text key={i} wrap="truncate-end" bold={tone === 'cyan'} color={tone}>{text}</Text>);
    }
    if (panel === 'help') {
      return help.slice(offset, offset + height).map((row, i) => row.title
        ? <Text key={i} bold color="cyan">{row.text}</Text>
        : <Text key={i} wrap="truncate-end" dimColor={!row.key && offset + i === help.length - 1}>
          {row.key !== undefined && <Text bold>{row.key}</Text>}{row.text || ' '}</Text>);
    }
    if (detailRows.length) {
      return <>
        {detailRows.slice(offset, offset + height - (hasActions ? 1 : 0)).map(({ row, first }, i) =>
          <Detail key={i} row={row} first={first} bold={offset + i === 0} />)}
        {panel === 'remote' && <Box height={1} columnGap={2}>
          {!sharing && button(pairController ? (pairStep?.confirm ? 'P 确认绑定' : 'P 取消配对') : 'P 配对', pair)}
          {!pairController && button(sharing ? 'R 关闭分享' : 'R 开启分享', toggleRemote, {
            confirmId: 'remote-' + sharing, tone: sharing ? 'red' : 'green',
          })}
          {remote?.canUpgrade && !inProgress(progress) && <>
            {button('本机', () => begin('command', '/upgrade local'))}
            {deployment?.enabled && <>
              {button('远端', () => begin('command', '/upgrade remote'))}
              {button('完整升级', () => begin('command', '/upgrade full'))}
            </>}
          </>}
        </Box>}
        {task && <Box height={1} columnGap={2}>
          {(task.deliveryState || task.acceptance) && button('Enter 查看交付', () => submit('/status ' + task.taskId, focus))}
          {chosenLesson && button('K 切换条目',()=>setLessonIndex(i=>(i+1)%lessons.length))}
          {chosenLesson?.title && button('V 查看正文',()=>submit('/kb show '+chosenLesson.id,focus))}
          {chosenLesson && button('E 依据',()=>submit('/status '+chosenLesson.taskId,focus))}
          {chosenLesson?.canShare && button('S 分享',()=>begin('command','/kb push '+chosenLesson.id+' --expected '+chosenLesson.rev))}
          {!chosenLesson && button('查看执行人', () => select(task.assignee))}
          {panelRequest&&button(task.status==='needs_reconciliation'?'x 确认已停止':'x 核对',showMenu,
            task.status==='needs_reconciliation'?{tone:'yellow'}:{})}
          {task.status === 'paused' && button('恢复任务', () => begin('command', '/resume ' + task.taskId))}
          {['pending', 'ready', 'running', 'waiting_dependency', 'awaiting_human'].includes(task.status) &&
            button('暂停任务', () => begin('command', '/pause ' + task.taskId), { tone: 'yellow' })}
        </Box>}
      </>;
    }
    if (panel === 'tasks') {
      if (!visibleTasks.length) return <Text dimColor>{historyMode?'暂无历史遗留项。按 H 返回。':'暂无任务。按 i 下达第一个目标。'}</Text>;
      return <>{overview.map((line,i)=><Box key={i} height={1}
        ref={bind({click:()=>{if (goal) openTask(goal.rootId);}})}>
        <Text bold={i===0} color={i===0?'cyan':undefined} dimColor={i>0} wrap="truncate-end">{fit(line,width)}</Text>
      </Box>)}
      <Box height={listHeight}>
        <Box width={split?Math.floor(width*0.49):width} flexDirection="column">
          {visibleTasks.slice(offset,offset+listHeight).map(t => {
            const tone=t.attention||quiet(t)?'yellow':t.status==='succeeded'?
              ({good:'green',warn:'yellow',danger:'red'}[assessmentView(t).tone]):t.status==='running'?'cyan':t.status==='failed'?'red':'yellow';
            const on=visibleTasks[chosen]===t;
            const indent=Math.min(6,depth.get(t.taskId)??0);
            return item(t.taskId,()=>{setPicked(t.taskId);openTask(t.taskId);},
              <Text wrap="truncate-end" bold={on}><Text color="cyan">{on?'› ':'  '}</Text>
                {'  '.repeat(indent)}{indent?'└ ':''}<Text color={tone}>{t.attention?'! ':''}{quiet(t)?'无新进展':taskLabel(t)}</Text>
                {'  '+who(t.assignee)+'  '+oneLine(t.title)}</Text>);
          })}
        </Box>
        {split&&current&&<ExecutionPreview task={current} stale={quiet(current)} data={inspect.data} rows={listHeight}
          width={width-Math.floor(width*0.49)}/>}
      </Box>
      {historyRows>0 && <Box flexDirection="column" height={historyRows}>
        {(inspect.data?timelineLines(inspect.data):[inspect.error||'正在读取执行记录…']).slice(0,historyRows)
          .map((line,i)=><Text key={i} color={i===0?'cyan':undefined} wrap="truncate-end">{fit(line,width)}</Text>)}
      </Box>}</>;
    }
    if (panel === 'model') {
      if (!member) return <Text dimColor>暂无模型信息</Text>;
      const end = offset + height - 1;
      return <>
        {modelRows.slice(offset, end).map((line, i) => /^\S+ · \d+ 轮$/.test(line)
          ? <Text key={i} bold>{line}</Text> : <Detail key={i} row={line} first />)}
        <Box height={1} columnGap={2}>
          {button('Enter 更换型号', pickMember)}
          {button('跟随预设', () => begin('command', '/model set ' + focus + ' preset'))}
          {width >= 44 && button('全部模型', () => submit('/model', focus))}
          {button('p 预设', () => open('profiles'))}
        </Box>
      </>;
    }
    if (state.focusedRows.length) return <Transcript rows={state.focusedRows.slice(-height)} bind={bind} store={store} />;
    if (selected?.running) return <Text color="cyan">● 正在处理，等待输出…</Text>;
    if (focus !== chief) return (
      <Box flexDirection="column" marginTop={height > 5 ? 1 : 0}>
        <Text bold>{fit(who(focus) + ' · ' + (selected ? memberStatus(selected) : '空闲'), width)}</Text>
        {height >= 3 && <Text dimColor>{fit('直接输入任务，执行中可补充要求。', width)}</Text>}
        {height >= 2 && <Box height={1} columnGap={3} marginTop={height > 5 ? 1 : 0}>
          {button('i 对话', () => begin('auto'))}{button('3 查看模型', () => open('model'))}
        </Box>}
      </Box>
    );
    return (
      <Box flexDirection="column" marginTop={height > 8 ? 1 : 0} paddingX={width > 44 ? 1 : 0}>
        <Text bold>{fit('今天想完成什么？', width - 2)}</Text>
        {height >= 5 && <Text dimColor>{fit('与 Chief 讨论方案，或直接下达任务。', width - 2)}</Text>}
        {height >= 2 && <Box height={1} marginTop={height > 6 ? 1 : 0}>{button('i 对话', () => begin('auto'))}
          <Text dimColor>{fit('   描述目标或提出问题', width - 10)}</Text>
        </Box>}
      </Box>
    );
  };

  const scheduler = state.scheduler;
  const pool = (key: 'interaction' | 'execution') => scheduler[key].active + '/' + scheduler[key].limit;
  const busy = scheduler.interaction.active + (scheduler.activeModels??scheduler.execution.active);
  const counters: Array<[string, number, string]> = [
    ['后台作业',scheduler.waitingJobs??0,'cyan'], ['等待协作', scheduler.waitingDependency, 'yellow'],
    ['核验停止中', scheduler.needsReconciliation, 'red'], ['配额', scheduler.quotaWaiting ?? 0, 'yellow'],
  ];
  // The composer shows what can be started from it, as far as the row allows.
  const starters: Array<[string, () => void, Partial<ButtonProps>]> = [
    ['i 对话', () => begin('auto'), {}], ['/ 命令', () => begin('command', '/'), {}],
  ];
  const inner = cols - 4;
  const shown = draft ? [] : starters.filter((_, i) =>
    buttonsWidth(starters.slice(0, i + 1).map(s => s[0]), 2, displayWidth) <= inner - 36);
  const controlsWidth = draft ? 11 : shown.length ? buttonsWidth(shown.map(s => s[0]), 2, displayWidth) + 2 : 0;
  const fieldWidth = inner - controlsWidth;
  const field = draft && draftLine(draft, fieldWidth, state.orgNodes);
  const breaks = draft?.text.split('\n').length ?? 1;
  const hints: Array<readonly [string, string]> = draft ? [['Enter', draft.text.startsWith('/cancel wave-') ? '确认取消目标' : '发送' + (breaks > 1 ? '（' + breaks + ' 行）' : '')],
    ['Alt+Enter', '换行'], ['Esc', '取消'], ['Ctrl+U', '清空']] :
    panel === 'tasks' ? [['↑↓','选择'],['Enter','详情'],['H',historyMode?'退出收尾':'历史收尾'],...(goal?.open?[['z',goalVerb] as const,['C','取消目标'] as const]:[]),['[ ]','目标'],['0','全部'],['!','待办'],['x','核对'],['g','对话'],['Esc','返回']] :
    panel === 'task' ? [['x','核对与来源'],['g','对话'],...(task?.deliveryState ? [['Enter', '查看交付'] as const] : []), ['PgUp/PgDn', '浏览'], ['Esc', '返回']] :
    panel === 'help' || panel === 'request' ? [['PgUp/PgDn', '浏览'], ['Esc', '返回']] :
    panel === 'profiles' ? [['1-' + Math.min(9, presets.length || 1), '选择预设'], ['Esc', '返回']] :
    panel === 'quota' ? [['r', '刷新额度'], ['↑↓', '浏览'], ['Esc', '返回']] :
    panel === 'remote' ? [['R', '切换分享状态'], ['Esc', '返回']] :
    panel === 'model' ? [['Enter', '更换型号'], ['p', '引擎预设'], ['Esc', '返回']] :
    panel === 'members' ? [['↑↓', '选择成员'], ['Esc', '返回']] :
    [['Enter', '输入'], ['↑↓', '切换成员'], ['Tab', '切换视图'], ...(enabled ? [['滚轮', '浏览'], ['v', '关闭鼠标以复制文字']] as const
      : [['PgUp/PgDn', '滚动']] as const), ['?', '帮助']];
  const subtitle = panel === 'tasks' ? '执行面板 · '+(historyMode?'历史收尾':goal?'目标 '+(waves.indexOf(goal.waveId)+1)+'/'+waves.length:'全部任务')+
    ' · '+scoped.length+' 项 · 待处理 '+riskCount :
    panel === 'members' ? '点击选择成员' : panel === 'request' ? requestTitle : panel === 'task' ? '任务详情' :
    panel === 'quota' ? '账号额度 · 本地时间 · 每 5 分钟刷新' :
    panel === 'remote' ? '远程分享' : panel === 'profiles' ? '引擎预设 · 工作偏好' :
    panel === 'help' ? 'AgentAgora · 使用帮助' : undefined;
  // The header keeps to one row. What does not fit gives way in turn: the pools, the mouse switch, the word Remote,
  // the words beside ? and q, then the counters from the least urgent. The name of the workspace shrinks first of all.
  const gap = small ? 1 : 2;
  const waiting = counters.filter(c => c[1]);
  const statusText = busy ? '● 运行中' : '○ 就绪';
  const poolText = '  交互 ' + pool('interaction') + ' · 执行 ' + pool('execution');
  let withPools = cols >= 110, withMouse = mouse && cols >= 96, longRemote = !small, shortKeys = false, shownCount = waiting.length;
  const headerLabels = () => [
    ...(remote ? [(longRemote ? 'R Remote ' : 'R ') + remoteLabels[remoteStatus]] : []),
    ...(withMouse ? [enabled ? 'v 鼠标开' : 'v 鼠标关'] : []),
    shortKeys ? '?' : '? 帮助', shortKeys ? 'q' : 'q 退出',
  ];
  // The name keeps eight columns, enough to tell one workspace from another.
  const headerWidth = () => 7 + 8 + 1 + gap * 4 + buttonsWidth(headerLabels(), gap, displayWidth) +
    displayWidth(statusText + (withPools ? poolText : '') + waiting.slice(0, shownCount).map(([label, count]) => '  ' + label + ' ' + count).join(''));
  for (const giveWay of [() => { withPools = false; }, () => { withMouse = false; }, () => { longRemote = false; }, () => { shortKeys = true; },
    ...waiting.map(() => () => { shownCount--; })]) {
    if (headerWidth() <= cols) break;
    giveWay();
  }
  const [remoteLabel, mouseLabel, helpLabel, quitLabel] = [remote ? headerLabels()[0] : undefined,
    withMouse ? headerLabels()[remote ? 1 : 0] : undefined, ...headerLabels().slice(-2)];
  const banner = upgradeNotice ? <Text bold color={upgradeNotice.phase === 'failed' ? 'yellow' : 'cyan'} wrap="truncate-end">{fit('升级 · ' + upgradeNotice.message, cols - 2)}</Text>
    : state.offline ? <Text bold color="red" wrap="truncate-end">{fit('● ' + state.offline, cols - 2)}</Text> : undefined;

  return (
    <Box flexDirection="column" width={cols} height={rows}>
      <Box height={1} columnGap={gap} paddingRight={1} overflow="hidden">
        <Brand />
        <Box flexShrink={1} minWidth={4}><Text bold wrap="truncate-end">{state.workspaceId}</Text></Box>
        <Box flexShrink={0}><Text>
          <Text color={busy ? 'green' : undefined} dimColor={!busy}>{statusText}</Text>
          {withPools && <Text dimColor>{poolText}</Text>}
          {waiting.slice(0, shownCount).map(([label, count, color]) => <Text key={label} color={color}>{'  ' + label + ' ' + count}</Text>)}
        </Text></Box>
        <Box flexGrow={1} />
        {remoteLabel && button(remoteLabel, () => open('remote'),
          { tone: remoteStatus === 'online' ? 'green' : remoteStatus === 'off' ? 'cyan' : 'yellow' })}
        {mouseLabel && button(mouseLabel, toggleMouse, { tone: enabled ? 'green' : 'gray' })}
        {button(helpLabel!, toggleHelp, { selected: panel === 'help' })}
        {button(quitLabel!, quit, { tone: 'gray', confirmId: 'quit' })}
      </Box>
      {rule && <Text dimColor>{'─'.repeat(cols)}</Text>}
      {banner && <Box height={1} paddingX={1}>{banner}</Box>}
      <Box height={panelHeight}>
        {rosterWidth>0 && (
          <Box flexDirection="column" width={rosterWidth} borderStyle="single" borderColor="gray"
            borderTop={false} borderBottom={false} borderLeft={false} paddingLeft={1} paddingRight={1} ref={bind({ wheel: d => move(-d) })}>
            <Box height={1} justifyContent="space-between">
              <Text bold> 团队成员</Text><Text dimColor>{state.orgNodes.length ? state.focusedIndex + 1 : 0}/{state.orgNodes.length}</Text>
            </Box>
            <Box height={1} />
            <Roster {...{ bind, state, select }} width={rosterWidth - 3} height={panelHeight - 2} />
          </Box>
        )}
        <Box flexDirection="column" width={cols - rosterWidth} paddingX={1} overflow="hidden" ref={bind({ wheel })}>
          <Box height={1} columnGap={1} overflow="hidden">
            {small && tab('members', '成员')}
            {tab('chat', width < 48 ? '对话' : '1 对话')}
            {tab('tasks', width < 48 ? '任务' : '2 任务')}
            {tab('model', width < 48 ? '模型' : '3 模型')}
            {tab('quota', (width < 48 ? '额度' : '4 额度') + (state.quotas?.some(lowQuota) ? ' !' : ''))}
            {panel === 'quota' && (state.quotaLoading ? <Text dimColor>刷新中</Text> :
              refreshQuota && button('r 刷新', () => refreshQuota()))}
            {panel==='tasks' && goal?.open && width>44 && button('z '+goalVerb,controlGoal)}
            {panel==='tasks' && cancelId && width>=60 && button('C 取消目标',cancelGoal,{tone:'red'})}
            <Box flexGrow={1} />
            <Box height={1} columnGap={2}>
              {panel === 'chat' && state.planView && button(state.planView === 'full' ? 'o 收起' : 'o 全文',
                () => store.togglePlans(), { tone: 'green' })}
              {panel === 'chat' && onLoadHistoryPage && button(width < 50 ? '历史' : 'h 历史', history)}
              {panel === 'chat' && state.scrollOffset > 0 && button('最新', latest, { tone: 'green' })}
              {offset > 0 && button('↑', () => scroll(Math.max(1, height - 1)))}
              {offset < maxPage && button('↓', () => scroll(-Math.max(1, height - 1)))}
              {(detailRows.length > 0 || panel === 'profiles' || panel === 'help') && button('返回', back)}
            </Box>
          </Box>
          <Box height={1}>
            {subtitle ? <Text dimColor wrap="truncate-end">{fit(subtitle, width)}</Text> : <Text wrap="truncate-end">
              <Text bold>{focus === chief ? 'Chief' : focus}</Text>
              <Text dimColor>{[engineName(member?.engineKind), member && (member.model ?? '未载入'), member?.effort, member?.pending && '下轮切换']
                .filter(Boolean).map(part => ' · ' + part).join('')}</Text>
              {activeTask && <Text dimColor>{'  ' + activeTask.title}</Text>}
            </Text>}
          </Box>
          <Box flexDirection="column" height={height} overflow="hidden">{content()}</Box>
          {liveText && <Text wrap="truncate-end" color={live && idle(live)?'yellow':'green'}>{'● '+oneLine(liveText)}</Text>}
        </Box>
      </Box>
      {alert && (
        <Box flexDirection="column" height={dockHeight} paddingX={1} borderStyle={card ? 'round' : undefined} borderColor="yellow">
          <Box height={1} columnGap={1} ref={bind({ click: openAlert })}>
            <Box flexGrow={1} flexShrink={1}><Text wrap="truncate-end">
              <Text bold color="yellow">{question ? '需要你的答复' : '等待选择模型'}</Text>
              {!tall && <Text>{'  ' + alertLine}</Text>}
            </Text></Box>
          </Box>
          {tall && <Box height={1} ref={bind({ click: openAlert })}>
            <Text wrap="truncate-end">{fit(alertLine, cols - (card ? 4 : 2))}</Text>
          </Box>}
          <Box height={1} columnGap={3} overflow="hidden">
            {question ? button('b 回答问题', () => begin('answer')) :
              hold && button('选择模型', () => { store.selectAgent(hold.agentId); open('model'); })}
            {!small && button('f 详情', openAlert, { tone: 'gray' })}
          </Box>
        </Box>
      )}
      <Box borderStyle="round" borderColor={draft ? 'green' : 'gray'} height={3} paddingX={1}>
        <Box width={fieldWidth} height={1} ref={bind({ click: x => field ? editor.move(field.cursorAt(x)) : begin('auto') })}>
          {field ? <Text wrap="truncate-end">
            <Text bold color="green">{field.prefix}</Text>{field.before}<Text color="green">▏</Text>
            <Text dimColor={!!field.hint}>{field.hint || field.after}</Text>
          </Text> : <Text dimColor>{fit('› 点击输入或按 Enter，' + (selected?.running ? '补充本轮 · ' : '发给 ') +
            (focus === chief ? 'Chief' : focus) + '，@成员 或 /命令…', fieldWidth)}</Text>}
        </Box>
        {draft ? <Box width={controlsWidth} height={1} justifyContent="flex-end" columnGap={1}>
          {button('取消', editor.cancel, { tone: 'gray' })}
          {button('发送', editor.send, {
            selected: true, tone: 'green', confirmId: 'send:' + draft.intent + ':' + draft.target + ':' + draft.text,
          })}
        </Box> : shown.length > 0 && <Box width={controlsWidth} height={1} justifyContent="flex-end" columnGap={2}>
          {shown.map(([label, click, options]) => button(label, click, options))}
        </Box>}
      </Box>
      {tall && <Box height={1} paddingX={1}>
        {notice ? <Text color="yellow" wrap="truncate-end">{fit(notice, cols - 2)}</Text> : <Hints items={hints} width={cols - 2} />}
      </Box>}
    </Box>
  );
};
