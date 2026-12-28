import { OperatorMenu,ExecutionPreview,timelineLines,detailLines,type Menu,alertFor,taskTree,useInspection,type ReadPanel } from './Execution.js';
import { goalOverview } from './results.js';
import { ModelPicker, type PickerTarget, type CatalogReader } from './ModelPicker.js';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import { inProgress, type Handoff } from '../upgrade/state.js';
import { pairComputer, type PairStep } from '../remote-pair.js';
import { remoteLabels, type RemoteSession } from './remote.js';
import { approvalParts, deliveryLabel, engineSwitchLabel, presetLabel, taskLabel, goalTime } from './results.js';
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
  readonly onLine?: (text: string, focused: string | null) => Promise<boolean | void>;
  readonly onDecideApproval?: (approvalId: string, decision: 'allow_once' | 'allow_session' | 'deny') => void;
  readonly onLoadHistoryPage?: (agentId: string) => void;
  readonly onRenderCommit?: (state: TuiViewState) => void;
  readonly onExit?: () => void;
}

type Panel = 'chat' | 'tasks' | 'task' | 'model' | 'help' | 'members' | 'request' | 'remote' | 'profiles';
type HelpRow = { title?: string; key?: string; text: string };

const helpSections: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['浏览', [
    ['↑ ↓  k j', '切换成员；任务页中选择任务，Enter 查看'],
    ['[ ]  0  !', '任务页按目标切换，0 全部任务，! 跳到待核对项'],
    ['z', '暂停或恢复所选目标，确认后发送。当前轮次会继续至结束'],
    ['P  x', '项目设置与开发偏好，x 查看本机证据与恢复操作'],
    ['1 2 3  Tab', '对话、任务、模型三个视图'],
    ['PgUp PgDn', '滚动；End 回到最新，h 加载历史记录'],
    ['o', '展开或收起执行回执、方案技术细节'],
    ['鼠标', '点击成员或任务，滚轮浏览。v 切换鼠标接管，关闭后可用终端原生方式复制'],
  ]],
  ['对话', [
    ['Enter  i', '发给选中成员，成员忙时补充本轮'],
    ['m', '仅留言，下一轮送达'],
    ['t', '预览团队配置'],
    ['/', '输入命令'],
    ['b', '答复问题'],
    ['c', '邀请只读审阅者，选择型号后输入审阅要求'],
    ['编辑时', 'Enter 发送，Alt+Enter 换行，Ctrl+U 清空，Esc 取消。可点击定位，用 ← →、Home、End 移动光标'],
  ]],
  ['审批', [
    ['a', '允许一次'],
    ['s', '本会话允许'],
    ['d', '拒绝'],
    ['f', '查看请求详情'],
  ]],
  ['远程与升级', [
    ['R', '打开远程分享面板'],
    ['p', '编辑引擎与角色预设'],
    ['/upgrade', 'local 本机 · remote 远端 · full 完整升级（自开发模式）'],
    ['/upgrade auto', 'on 或 off：交付成功后自动发布并升级'],
  ]],
  ['常用命令', [
    ['/wave', 'status 查看目标与在途成员，pause 或 resume 加目标编号'],
    ['/reset', 'all 重置团队与历史 · history 仅清空历史（本机先预览）'],
    ['/auto --read-only', '只读分析，不创建工作副本'],
    ['/auto --no-repo-write', '远端实验或临时构建，本地仓库只读'],
  ]],
  ['知识交换', [
    ['/kb status', '当前知识来源、采集策略和缓存状态'],
    ['/kb search', '关键词 [--tag 标签]，优先读取本机缓存'],
    ['/kb show', '编号或旧链接 [--offset 位置 --ref 引用]'],
    ['/kb edit', '[编号] --file 文稿 --title 标题，修改时带 --expected 本机修订，首次修改共享知识带 --base 版本'],
    ['/kb push', '[编号 --expected 修订]，无编号时列出待推送内容'],
    ['/kb pull', '同步共享条目与移除记录'],
    ['/kb feedback', '编号 useful | unhelpful | wrong | tested'],
    ['/kb report', '编号 sensitive | incorrect | spam | unsafe'],
    ['/kb history', '编号，查看有权限读取的版本'],
    ['/kb admin list', '管理员查看待处置的条目。完整命令见 /kb help'],
    ['/library list', '--scope project，查看本机项目候选'],
  ]],
  ['旧库命令（未切换的工作区）', [
    ['/library review', '[提案ID] --source 库名，查看提案或原文'],
    ['/library save', '知识路径 --file 稿件 --expected 修订号 [--ref 写入引用]，仅保存本地 SQL 稿'],
    ['/library read', '--id 文档ID --view effective | raw | draft | diff'],
    ['/library assess', '提案ID或草稿路径 --source 库名 [--double] [--case 用例] [--fresh]，发起技术评审'],
    ['/library submit', 'knowledge/文档.md --source 库名 --message 说明'],
    ['/library approve', '提案ID --source 库名 --message 理由'],
    ['/library admit', '管理员直接准入，用法同 submit'],
    ['/library sources', '查看本机可用的共享库和版本'],
    ['/library search', '--source 选库，--scope project 查看项目及引入的知识'],
    ['/library list', '查看知识、工具和技能文件'],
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
      const label = ' ' + (node.depth === 2 ? '  ' : '') + (node.temporary ? '临时 ' : (node.epoch ?? 1) > 1 ? '第' + node.epoch + '代 ' : '') +
        (node.role === 'chief' && node.agentId === 'chief' ? 'Chief' : node.agentId);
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

const engineName = (kind?: string) => kind === 'agy-acp' ? 'AGY' : kind === 'codex-app-server' ? 'Codex' : kind === 'claude-code' ? 'Claude' : kind;
const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ↵ ').replace(/\s+/g, ' ');

export const OrgTreeApp: React.FC<OrgTreeAppProps> = ({
  store, mouse = false, remote, ui, panelRequest, readCatalog, refreshModels, onLine, onDecideApproval, onLoadHistoryPage, onRenderCommit, onExit,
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
  const automatic = deployment?.automatic;
  const sharing = ['online', 'connecting', 'retrying'].includes(remoteStatus);
  const [picker, setPicker] = useState<PickerTarget>();
  const [panel, setPanel] = useState<Panel>('chat');
  const [taskId, setTaskId] = useState('');
  const [cursor, setCursor] = useState(0);
  const [wave,setWave]=useState<string>();
  const [picked,setPicked]=useState('');
  const [menu,setMenu]=useState<Menu>();
  const [inspectionTick,refreshInspection]=useState(0);
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState(false);
  const [notice, setNotice] = useState('');
  const focus = state.focusedAgentId ?? 'chief';
  const chief = state.orgNodes.find(n => n.role === 'chief')?.agentId ?? 'chief';
  const member = state.models?.find(m => m.agentId === focus);
  const hold = state.models?.find(m => m.hold)?.hold;
  const selected = state.orgNodes[state.focusedIndex];
  const tasks = state.tasks ?? [];
  const activeTask = tasks.find(t => t.assignee === focus && t.status === 'running');
  const task = panel === 'task' ? tasks.find(t => t.taskId === taskId) : undefined;
  const approval = state.pendingApprovals[0];
  const question = state.pendingUserInputs[0];
  const alert = approval ? approval.summary || '请确认操作' : question ? question.summary || '请答复问题' : hold?.message;
  // One line. Nothing may hide behind a line break or a row of spaces.
  const alertLine = alert ? oneLine(alert) : '';
  const parts = approval ? approvalParts(approval.summary || '请确认操作', state.orgNodes.map(n => n.agentId)) : undefined;
  const small = cols < 62;
  const tooSmall = cols < 40 || rows < 13;
  const tall = rows >= 18;
  const reorg = state.activeReorg;
  const bannerHeight = (upgradeNotice || state.offline ? 1 : 0) + (reorg ? 1 : 0);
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
  const waves=[...new Set(tasks.map(t=>t.waveId))];
  const waveId=wave!==undefined && (!wave||waves.includes(wave))?wave:state.goal?.waveId;
  const scoped=waveId?tasks.filter(t=>t.waveId===waveId):tasks;
  const goal=panel==='tasks'?(waveId?goalOverview(scoped):undefined):state.goal;
  const {result:taskList,depth}=taskTree([...scoped].reverse());
  const visibleTasks=panel==='tasks'?taskList:[];
  const pos=picked?taskList.findIndex(t=>t.taskId===picked):-1;
  const chosen=pos>=0?pos:Math.min(cursor,Math.max(0,taskList.length-1));
  const current=task??visibleTasks[chosen];
  const split=width>=94&&height>=10;
  const inspect=useInspection(panelRequest,panel==='task'||(panel==='tasks'&&split)?current?.taskId:undefined,
    state.lastSeq+inspectionTick);
  const projects=[...new Set([...(state.projectIds??[]),...state.orgNodes.flatMap(n=>n.projectId&&n.active?[n.projectId]:[]),...tasks.map(t=>t.projectId)])];
  const showMenu=(kind:Menu['kind'])=>setMenu({kind,taskId:current?.taskId,
    project:current?.projectId??selected?.projectId??projects[0]??''});
  const goalVerb=goal?.paused?'恢复目标':'暂停目标';
  const controlGoal=()=>{if (goal?.open) begin('command','/wave '+(goal.paused?'resume ':'pause ')+goal.waveId+' --seen '+goal.controlRevision);};
  const riskCount=scoped.filter(t=>t.attention || ['awaiting_human','awaiting_review'].includes(t.status)).length;
  const overview=panel==='tasks' && goal && height>=4 ? [
    [goal.label,riskCount?'待处理 '+riskCount+' 项 (!)':'',goal.history,goal.title,goal.exceptions?'验收例外 '+goal.exceptions:''].filter(Boolean).join(' · '),
    (goal.paused&&goal.active?'仍在执行 '+goal.runningMembers.join('、')+' · ':'')+
    '已交付 '+goal.delivered+'/'+goal.total+' · 活跃 '+goal.active+'/'+goal.members+
      ' · 等待 '+goal.waiting+' · '+goalTime(goal,tasks,state.activity,now),
  ] : [];
  const historyRows=panel==='tasks'&&split&&panelRequest ? Math.min(6,Math.floor(height/3)) : 0;
  const listHeight=height-overview.length-historyRows;
  const quiet=(t:typeof current)=>t?.status==='running' && now-(state.activity?.[t.assignee]?.at??t.activity?.at??t.updatedAt)>=120_000;
  const age = (at:number) => {
    const s=Math.max(0,Math.floor((now-at)/1000));
    return s<60 ? s+'s' : Math.floor(s/60)+'min';
  };
  const tools = live && !('waiting' in live) ? live.tools : undefined;
  const firstTool = tools?.running[0];
  const liveText = live && [live.agentId!==focus && live.agentId,
    !live.waiting && now-live.at>=120_000?'无新进展 · 上次 '+live.phase:live.phase,
    firstTool && firstTool.label+' '+age(firstTool.startedAt)+(tools!.count>1?' · 并行 '+tools!.count+' 项':''),
    firstTool?.outputAt!=null && '上次输出 '+age(firstTool.outputAt)+' 前',
    !('waiting' in live) && age(live.at)+' 前有活动',
    live.completedTools && (live.lastMessageAt!=null?'发言后':'本轮')+'已返回 '+live.completedTools+' 次工具调用',
    live.lastMessageAt!=null && '上次发言 '+age(live.lastMessageAt)+' 前', '用时 '+age(live.since),
    goal && goal.waveId===live.waveId && '已交付 '+goal.delivered+'/'+goal.total+'  执行中 '+goal.active+'  等待 '+goal.waiting,
  ].filter(Boolean).join(' · ');
  const presets = panel === 'profiles' ? Object.entries(state.profiles ?? {}) : [];
  const pickPreset = ([id, preset]: typeof presets[number]) => setPicker({ id, profile: true, off: !preset,
    current: preset || state.profiles?.gemini || { adapter: 'agy-acp' } });
  const pickMember = () => {
    if (member && member.engineKind !== 'scripted-mock') setPicker({ id: focus, profile: false,
      current: { adapter: member.engineKind, model: member.model, effort: member.effort as PickerTarget['current']['effort'] } });
  };
  const requestTitle = approval ? '等待审批 · ' + state.pendingApprovals.length + ' 项 · ' + approval.approvalId :
    question ? '待答复 · ' + question.inputId : '等待选择模型';
  const detail = panel === 'remote' && remote ? [
    'Remote · ' + remoteLabels[remoteStatus] + ' · ' + remote.endpoint,
    '分享范围  ' + state.workspaceId,
    ...(!sharing && pairStep ? [pairStep.message] : []),
    ...(!sharing && !pairStep ? ['首次使用按 P 配对这台电脑，配对后按 R 开启分享。'] : []),
    '网页可查看对话、操作任务并审批。中继可读取转发内容，仅向可信站点分享。',
    ...(remote.canUpgrade && deployment?.enabled ? [
      '完整升级  推送至 ' + deployment.destination,
      '自动升级  交付后自动完整升级 · ' + (automatic ? '开' : '关') + ' · /upgrade auto on|off',
    ] : []),
    ...(state.retired?.length ? ['已归档或暂停  ' + state.retired.length + ' · ' + state.retired.slice(-4).join('、')] : []),
    ...(loginText ? ['最近登录  ' + loginText, '网页可查看全部登录记录。看到不认识的登录，请关闭分享并更换密码。'] : []),
    '退出 TUI 即断开。按 R 确认，Esc 返回。',
  ] : task ? [
    task.title,
    '状态  ' + taskLabel(task) + ' · ' + task.assignee,
    ...(quiet(task)?['已超过 2 分钟无新进展，尚未收到结束回执。']:[]),
    ...(task.steerPending?['插话送达待确认，避免重复发送。']:[]),
    ...(task.queueReason ? [task.queueReason] : []),
    ...(task.resource ? ['资源  ' + task.resource.name + ' · ' + (task.resource.access==='shared'?'共享':'独占') +
      (task.resource.held?' · 占用中':' · 未占用')] : []),
    ...(task.parentTaskId ? ['上级任务  '+task.parentTaskId] : []),
    ...(task.repoWrite === false && !task.readOnly ? ['本地仓库只读 · 独立临时目录'] : []),
    ...(task.status === 'running' && state.activity?.[task.assignee] ? [
      '进展  ' + state.activity[task.assignee]!.phase + ' · 上次进展 ' + Math.max(0, Math.floor((now - state.activity[task.assignee]!.at) / 1000)) + ' 秒前'] : []),
    ...(task.progress ? ['用量  ' + task.progress.turns + ' 轮 · 累计执行 ' + Math.round(task.progress.elapsedMs / 1000) + ' 秒',
      ...usageRows(task.progress)] : []),
    ...(task.requestedBy ? ['委派人  ' + task.requestedBy] : []),
    ...(deliveryLabel(task) ? ['交付  ' + deliveryLabel(task)] : []),
    ...(task.engineSwitch ? ['换引擎  ' + engineSwitchLabel(task.engineSwitch)] : []),
    ...(task.lastCommand ? [['上次命令  '+task.lastCommand.label,task.lastCommand.reason,
      '退出码 '+task.lastCommand.exitCode, task.lastCommand.durationMs!=null && Math.floor(task.lastCommand.durationMs/1000)+' 秒',
      task.lastCommand.gitTransfer && '有 Git 对象传输'].filter(Boolean).join(' · ')] : []),
    ...(task.lastCheck ? ['检查  ' + task.lastCheck.name + (task.lastCheck.ok ? ' 通过' : ' 失败') + (task.lastCheck.reused ? ' · 复用' : '')] : []),
    ...(task.fileCount !== undefined ? ['可识别变更文件  ' + task.fileCount] : []),
    ...(task.startupError ? [task.startupError] : []),
    ...(task.turnError ? [task.turnError] : []),
    ...(task.replacedBy ? ['关联后续任务  '+task.replacedBy] : []),
    ...(task.coverageReason ? [(task.interrupted?'补交依据  ':'复审依据  ')+task.coverageReason] : []),
    ...(task.resumeOwner ? ['接续时只唤醒负责人，保留已交付结果。'] : []),
    ...(task.readOnly ? ['只读任务'] : []),
    ...(task.worktree ? ['工作副本  ' + task.worktree.id + ' · ' + {
      preparing: '准备依赖', writing: '独立副本', approved: '待合并', verifying: '验证合并版本',
    }[task.worktree.phase]] : []),
    ...(task.worktree?.issue ? [task.worktree.issue] : []),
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
    ...(!small ? ['成员      ' + focus] : []),
    ...(!small ? ['引擎      ' + member.engineKind] : []),
    '请求      ' + (member.requestedModel ?? '沿用配置'),
    '绑定      ' + (member.model ?? '未载入'),
    ...(member.standInFor ? ['暂代      ' + member.standInFor + ' · 目标结束后恢复'] : []),
    '引擎确认  ' + (member.confirmedModel ?? '暂无确认'),
    '推理      ' + (member.effort ?? '未载入') + (member.pending ? ' · 下轮生效' : ''),
    ...(state.usage ? ['', '工作区累计 · ' + state.usage.turns + ' 轮', ...usageRows(state.usage)] : []),
  ].flatMap(line => wrapRows(line, width)) : [];
  const hasActions = task || panel === 'remote';
  const totalRows = panel === 'profiles' ? presets.length : panel === 'tasks' ? visibleTasks.length + overview.length + historyRows : panel === 'model' && member
    ? modelRows.length + member.fallbacks.length + 1 : panel === 'help' ? help.length : detailRows.length + (hasActions ? 1 : 0);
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
  const openTask = (id: string) => { setTaskId(id); open('task'); };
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
      if (success !== false && line.startsWith('/setup')) setPreview(line.includes('--dry-run'));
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
  const decide = (choice: 'allow_once' | 'allow_session' | 'deny') => {
    if (choice !== 'deny' && approval?.allowOptions && !approval.allowOptions.includes(choice)) return;
    if (approval && store.getViewState().pendingApprovals[0]?.approvalId === approval.approvalId) {
      onDecideApproval?.(approval.approvalId, choice);
    }
  };
  // A held key repeats, and the next request takes the place of the last. The first repeat may come only after
  // a second or two, so after a decision by key every approval key is ignored until none has come for 2.5 seconds.
  // A key decides only on a request that has been on screen for half a second.
  const quietUntil = useRef(0);
  const shownAt = useRef(0);
  useEffect(() => { shownAt.current = performance.now(); }, [approval?.approvalId]);
  const decideByKey = (choice: 'allow_once' | 'allow_session' | 'deny', repeat: boolean) => {
    if (!approval) return;
    const now = performance.now();
    if (repeat || now < quietUntil.current) {
      quietUntil.current = Math.max(quietUntil.current, now + 2500);
      return setNotice('刚处理过一项审批，松开按键稍等再按');
    }
    if (now - shownAt.current < 500) {
      quietUntil.current = now + 400;
      return setNotice('新的审批请求，请看清后再按键');
    }
    quietUntil.current = now + 2500;
    decide(choice);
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
    if (panelRequest && panel!=='remote' && input==='P') {showMenu('prefs');return;}
    if (panelRequest && input==='x' && current) {showMenu('review');return;}
    if (panel==='tasks' && (input==='['||input===']'||input==='0')) {
      const i=waves.indexOf(waveId??'');
      setWave(input==='0'?'':waves[(i+(input===']'?1:-1)+waves.length)%waves.length]);
      setCursor(0);setPicked('');setPage(0);return;
    }
    if (panel==='tasks' && input==='z' && goal?.open) {controlGoal();return;}
    if (panel==='tasks'&&input==='!') {
      const todo=tasks.filter(t=>t.attention||['awaiting_human','awaiting_review'].includes(t.status));
      const next=todo[(todo.findIndex(t=>t.taskId===current?.taskId)+1)%todo.length];
      if (next) {setWave(next.waveId);setPicked(next.taskId);openTask(next.taskId);}
      return;
    }
    if (current&&input==='g') {select(current.assignee);return;}
    if (panel==='chat'&&input==='g'&&activeTask) {setWave(activeTask.waveId);setPicked(activeTask.taskId);openTask(activeTask.taskId);return;}
    if (task?.deliveryState && key.return) { submit('/task report ' + task.taskId, focus); return; }
    if (panel === 'model' && member && key.return) { pickMember(); return; }
    if (panel === 'tasks' && (key.upArrow || key.downArrow || input === 'k' || input === 'j')) {
      choose(key.upArrow || input === 'k' ? -1 : 1);
      return;
    }
    if (panel === 'tasks' && key.return && visibleTasks[chosen]) { openTask(visibleTasks[chosen]!.taskId); return; }
    // Every preset has its number: the engines, then the roles.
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
    else if (key.tab) open(panel === 'chat' ? 'tasks' : panel === 'tasks' ? 'model' : 'chat');
    else if (input === '1') open('chat');
    else if (input === '2') open('tasks');
    else if (input === '3') open('model');
    else if (input === '?') toggleHelp();
    else if (input === 'v') toggleMouse();
    else if (input === 'R' && key.eventType !== 'repeat') toggleRemote();
    else if (input === 'p') open('profiles');
    else if (input === 'c' && state.profiles?.worker) {
      const id = selected?.projectId ?? state.orgNodes.find(n => n.projectId && n.active)?.projectId;
      if (id) setPicker({ id, profile: false, consult: true, current: state.profiles.worker });
      else setNotice('请先配置活跃的项目');
    }
    else if (input === 'h') history();
    else if (input === 'o' && panel === 'chat') store.togglePlans();
    else if (input === 'f' && alert) open('request');
    else if (input === 'a') decideByKey('allow_once', key.eventType === 'repeat');
    else if (input === 's') decideByKey('allow_session', key.eventType === 'repeat');
    else if (input === 'd') decideByKey('deny', key.eventType === 'repeat');
    else if (input === 'b' && question) begin('answer');
    else if (key.return || input === 'i') begin('auto');
    else if (input === '/') begin('command', '/');
    else if (input === 'm') begin('message');
    else if (input === 't') begin('setup');
  });
  usePaste(text => { if (!menu && !picker && onLine && !tooSmall) editor.paste(text); });
  const bind = useMouse(enabled);

  if (tooSmall) {
    return <Text>{fit('请放大终端至 40×13 以上 · q 退出', cols)}</Text>;
  }
  if (menu && panelRequest) return <OperatorMenu menu={menu}
    api={panelRequest} bind={bind} projects={projects} width={cols} height={rows} close={()=>{setMenu(undefined);refreshInspection(n=>n+1);}}/>;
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
      return presets.slice(offset, offset + height).map((preset, i) => item(preset[0], () => pickPreset(preset),
        <Text wrap="truncate-end"><Text bold color="cyan">{String(offset + i + 1)}</Text>
          {fit(' ' + presetLabel(preset[0]) + ' · ' + (preset[1] ? preset[1].model + ' · ' + preset[1].effort : '已关闭'), width - 2)}</Text>));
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
              {button(automatic ? '关闭自动' : '开启自动', () => begin('command', '/upgrade auto ' + (automatic ? 'off' : 'on')))}
            </>}
          </>}
        </Box>}
        {task && <Box height={1} columnGap={2}>
          {task.deliveryState && button('Enter 查看交付', () => submit('/task report ' + task.taskId, focus))}
          {button('查看执行人', () => select(task.assignee))}
          {panelRequest&&button('x 核对',()=>showMenu('review'))}
          {task.resumeOwner && button('接续原目标', () => submit('/task resume ' + task.taskId+' --run',task.assignee), {confirmId:'recover-'+task.taskId})}
          {(task.status === 'paused'||inspect.data?.recovery.some(i=>i.paused)) && button('恢复任务', () => begin('command', '/task resume ' + task.taskId))}
          {['pending', 'ready', 'running', 'waiting_dependency', 'awaiting_human', 'awaiting_review'].includes(task.status) &&
            button('暂停任务', () => begin('command', '/task pause ' + task.taskId), { tone: 'yellow' })}
        </Box>}
      </>;
    }
    if (panel === 'tasks') {
      if (!visibleTasks.length) return <Text dimColor>暂无任务。按 i 下达第一个目标。</Text>;
      return <>{overview.map((line,i)=><Box key={i} height={1}
        ref={bind({click:()=>{if (goal) openTask(goal.rootId);}})}>
        <Text bold={i===0} color={i===0?'cyan':undefined} dimColor={i>0} wrap="truncate-end">{fit(line,width)}</Text>
      </Box>)}
      <Box height={listHeight}>
        <Box width={split?Math.floor(width*0.49):width} flexDirection="column">
          {visibleTasks.slice(offset,offset+listHeight).map(t => {
            const tone=t.attention||quiet(t)?'yellow':t.status==='succeeded'?'green':t.status==='running'?'cyan':t.status==='failed'?'red':'yellow';
            const on=visibleTasks[chosen]===t;
            const indent=Math.min(6,depth.get(t.taskId)??0);
            return item(t.taskId,()=>{setPicked(t.taskId);openTask(t.taskId);},
              <Text wrap="truncate-end" bold={on}><Text color="cyan">{on?'› ':'  '}</Text>
                {'  '.repeat(indent)}{indent?'└ ':''}<Text color={tone}>{t.attention?'! ':''}{quiet(t)?'无新进展':taskLabel(t)}</Text>
                {'  '+t.assignee+'  '+oneLine(t.title)}</Text>);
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
      const firstChoice = Math.max(0, offset - modelRows.length);
      const lastChoice = Math.max(0, end - modelRows.length);
      return <>
        {modelRows.slice(offset, end).map((line, i) => /^\S+ · \d+ 轮$/.test(line)
          ? <Text key={i} bold>{line}</Text> : <Detail key={i} row={line} first />)}
        {member.fallbacks.slice(firstChoice, lastChoice).map((m, i) => {
          const number = firstChoice + i + 1;
          return item(String(number), () => begin('command', '/model backup ' + focus + ' ' + number),
            <Text wrap="truncate-end"><Text dimColor>{'备用 ' + number + '  '}</Text>
              {fit(m.adapter + '/' + (m.model ?? '未载入') + (m.effort ? ' · ' + m.effort : ''), width - 8)}</Text>);
        })}
        <Box height={1} columnGap={2}>
          {button('Enter 更换型号', pickMember)}
          {button('跟随预设', () => begin('command', '/model inherit ' + focus))}
          {width >= 44 && button('全部模型', () => submit('/model list', focus))}
          {button('p 预设', () => open('profiles'))}
        </Box>
      </>;
    }
    if (state.focusedRows.length) return <Transcript rows={state.focusedRows.slice(-height)} bind={bind} store={store} />;
    if (selected?.running) return <Text color="cyan">● 正在处理，等待输出…</Text>;
    if (focus !== chief) return (
      <Box flexDirection="column" marginTop={height > 5 ? 1 : 0}>
        <Text bold>{fit(focus + ' · ' + (selected ? memberStatus(selected) : '空闲'), width)}</Text>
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
        {height >= 3 && <Box height={1}>{button('t 配置', () => begin('setup'))}
          <Text dimColor>{fit('   让 Chief 分析目录、建议分工', width - 10)}</Text>
        </Box>}
      </Box>
    );
  };

  const scheduler = state.scheduler;
  const pool = (key: 'interaction' | 'execution') => scheduler[key].active + '/' + scheduler[key].limit;
  const busy = scheduler.interaction.active + scheduler.execution.active;
  const counters: Array<[string, number, string]> = [
    ['待审批', scheduler.pendingApprovals, 'yellow'], ['等待协作', scheduler.waitingDependency, 'yellow'],
    ['待核对', scheduler.needsReconciliation, 'red'], ['配额', scheduler.quotaWaiting ?? 0, 'yellow'],
  ];
  // The composer shows what can be started from it, as far as the row allows.
  const assess=store.assessProposal?.agent===focus && panel==='chat' ? store.assessProposal.command : undefined;
  const starters: Array<[string, () => void, Partial<ButtonProps>]> = [
    ...(assess ? [['发起技术评审', () => submit(assess,focus), { tone:'cyan' }] as [string, () => void, Partial<ButtonProps>]] : []),
    ...(preview ? [['应用配置', () => begin('command', '/setup --apply'), { tone: 'yellow' }] as [string, () => void, Partial<ButtonProps>]] : []),
    ['i 对话', () => begin('auto'), {}], ['m 消息', () => begin('message'), {}], ['t 配置', () => begin('setup'), {}],
    ['/ 命令', () => begin('command', '/'), {}],
  ];
  const inner = cols - 4;
  // Applying a previewed team has no key of its own: its button stays at any width.
  const kept = starters.slice(0,Number(!!preview)+Number(!!assess && !small));
  const optional = starters.slice(kept.length);
  const shown = draft ? [] : [...kept, ...optional.filter((_, i) =>
    buttonsWidth([...kept, ...optional.slice(0, i + 1)].map(s => s[0]), 2, displayWidth) <= inner - 36)];
  const controlsWidth = draft ? 11 : shown.length ? buttonsWidth(shown.map(s => s[0]), 2, displayWidth) + 2 : 0;
  const fieldWidth = inner - controlsWidth;
  const field = draft && draftLine(draft, fieldWidth, state.orgNodes);
  const breaks = draft?.text.split('\n').length ?? 1;
  const hints: Array<readonly [string, string]> = draft ? [['Enter', '发送' + (breaks > 1 ? '（' + breaks + ' 行）' : '')],
    ['Alt+Enter', '换行'], ['Esc', '取消'], ['Ctrl+U', '清空']] :
    panel === 'tasks' ? [['↑↓','选择'],['Enter','详情'],...(goal?.open?[['z',goalVerb] as const]:[]),['[ ]','目标'],['0','全部'],['!','待办'],['P','偏好'],['x','核对'],['g','对话'],['Esc','返回']] :
    panel === 'task' ? [['x','核对与来源'],['g','对话'],...(task?.deliveryState ? [['Enter', '查看交付'] as const] : []), ['PgUp/PgDn', '浏览'], ['Esc', '返回']] :
    panel === 'help' || panel === 'request' ? [['PgUp/PgDn', '浏览'], ['Esc', '返回']] :
    panel === 'profiles' ? [['1-' + Math.min(9, presets.length || 1), '选择预设'], ['Esc', '返回']] :
    panel === 'remote' ? [['R', '切换分享状态'], ['Esc', '返回']] :
    panel === 'model' ? [['Enter', '更换型号'], ['p', '引擎和角色预设'], ['Esc', '返回']] :
    panel === 'members' ? [['↑↓', '选择成员'], ['Esc', '返回']] :
    [['Enter', '输入'], ['↑↓', '切换成员'], ['Tab', '切换视图'], ...(enabled ? [['滚轮', '浏览'], ['v', '关闭鼠标以复制文字']] as const
      : [['PgUp/PgDn', '滚动']] as const), ['?', '帮助']];
  const subtitle = panel === 'tasks' ? '执行面板 · '+(goal?'目标 '+(waves.indexOf(goal.waveId)+1)+'/'+waves.length:'全部任务')+
    ' · '+scoped.length+' 项 · 待核对 '+scoped.filter(t=>t.attention).length :
    panel === 'members' ? '点击选择成员' : panel === 'request' ? requestTitle : panel === 'task' ? '任务详情' :
    panel === 'remote' ? '远程分享' : panel === 'profiles' ? '型号与思考强度 · 点击编辑' :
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
      {reorg && <Box height={1} columnGap={2} paddingX={1}>
        <Box flexGrow={1}><Text color="yellow" wrap="truncate-end">{'重组 ' + reorg.sources.join('、') + ' → ' +
          (reorg.targets.join('、') || '归档') + ' · ' + reorg.phase + ' · 阻塞 ' + reorg.blockers.length}</Text></Box>
        {button('详情', () => begin('command', '/reorg status ' + reorg.reorgId))}
        {reorg.phase === 'previewed' && !reorg.blockers.length && button('切换', () => { void onLine?.('/reorg commit ' + reorg.reorgId, chief); }, { confirmId: 'commit-' + reorg.reorgId })}
        {reorg.phase !== 'committing' && button('取消', () => { void onLine?.('/reorg cancel ' + reorg.reorgId, chief); })}
      </Box>}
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
            {panel==='tasks' && goal?.open && width>44 && button('z '+goalVerb,controlGoal)}
            {panelRequest && width>65 && panel==='tasks' && button('P 项目偏好',()=>showMenu('prefs'))}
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
          {liveText && <Text wrap="truncate-end" color={live && now-live.at>=120000?'yellow':'green'}>{'● '+oneLine(liveText)}</Text>}
        </Box>
      </Box>
      {alert && (
        <Box flexDirection="column" height={dockHeight} paddingX={1} borderStyle={card ? 'round' : undefined} borderColor="yellow">
          <Box height={1} columnGap={1} ref={bind({ click: () => open('request') })}>
            <Box flexGrow={1} flexShrink={1}><Text wrap="truncate-end">
              <Text bold color="yellow">{approval ? '等待审批' : question ? '需要你的答复' : '等待选择模型'}</Text>
              {parts?.member && <Text bold>{' · ' + parts.member}</Text>}
              {parts?.outside && <Text color="yellow">{tall ? ' · 只读会话申请在沙箱外执行' : ' · 沙箱外'}</Text>}
              {!tall && <Text>{'  ' + (parts ? oneLine(parts.text) : alertLine)}</Text>}
            </Text></Box>
            {state.pendingApprovals.length > 1 && <Text dimColor>{'另有 ' + (state.pendingApprovals.length - 1) + ' 项'}</Text>}
          </Box>
          {tall && <Box height={1} ref={bind({ click: () => open('request') })}>
            <Text bold={!!parts} wrap="truncate-end">{fit(parts ? '$ ' + oneLine(parts.text) : alertLine, cols - (card ? 4 : 2))}</Text>
          </Box>}
          <Box height={1} columnGap={3} overflow="hidden">
            {approval ? <>
              {(!approval.allowOptions || approval.allowOptions.includes('allow_once')) && button('a 允许一次', () => decide('allow_once'), { tone: 'green', confirmId: 'once:' + approval.approvalId })}
              {(!approval.allowOptions || approval.allowOptions.includes('allow_session')) && button('s 本会话允许', () => decide('allow_session'), { tone: 'yellow', confirmId: 'session:' + approval.approvalId })}
              {button('d 拒绝', () => decide('deny'), { tone: 'red', confirmId: 'deny:' + approval.approvalId })}
            </> : question ? button('b 回答问题', () => begin('answer')) :
              hold && button('选择模型', () => { store.selectAgent(hold.agentId); open('model'); })}
            {!small && button('f 详情', () => open('request'), { tone: 'gray' })}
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
          {button(draft.intent === 'setup' ? '预览' : '发送', editor.send, {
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
