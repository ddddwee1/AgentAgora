import { ModelPicker, type PickerTarget, type CatalogReader } from './ModelPicker.js';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import { inProgress, type Handoff } from '../upgrade/state.js';
import { remoteLabels, type RemoteSession } from './remote.js';
import { deliveryLabel, taskLabel, goalTime } from './results.js';
import type { OrgTreeNode, TuiStreamStore, TuiViewState } from './stream-store.js';
import { displayWidth, truncateToDisplayWidth as fit, wrapRows } from './text-width.js';
import { draftLine, useComposer, type Intent } from './composer.js';
import { useMouse, type BindMouse } from './mouse.js';

export interface OrgTreeAppProps {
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

const helpRows = [
  '快速键与鼠标操作',
  '点击左侧成员，滚轮切换成员。右侧滚轮浏览记录。',
  'Enter / i  发给选中成员，忙时补充本轮   m  仅留言',
  't  预览团队配置      /  命令          ?  切换帮助',
  '1  对话      2  任务      3  模型      Tab  切换视图',
  '↑ ↓ / k j  切换成员       PgUp / PgDn  滚动',
  'h  加载历史记录      End  回到最新      b  答复问题',
  'o  展开或收起执行回执、方案技术细节',
  'a  允许一次       s  本会话允许       d  拒绝',
  '编辑时可点击定位，用 ← →、Home、End 移动光标。',
  'Enter  发送       Ctrl+U  清空       Esc  取消编辑',
  'v  切换鼠标接管。关闭后可用终端原生方式复制。',
  'c  邀请只读审阅者 · 选择型号后输入审阅要求',
  '自开发模式  /upgrade local 本机 · remote 远端 · full 完整升级',
  '/upgrade auto on 或 off  交付成功后自动发布并升级',
  'R  打开远程分享面板      p  编辑引擎与角色预设',
  '/auto --read-only  只读分析，不创建工作副本',
  '/auto --no-repo-write  远端实验或临时构建，本地仓库只读',
  '/library search 关键词  查已发布知识，--scope project 查草稿',
  '/library list  查看知识、工具和技能文件',
  'q  退出界面并断开分享，后台任务继续运行。',
];

interface ButtonProps {
  bind: BindMouse;
  label: string;
  click: () => void;
  confirmId?: string;
  tone?: string;
  selected?: boolean;
}

function Button({ bind, label, click, confirmId, tone = 'cyan', selected = false }: ButtonProps) {
  return (
    <Box height={1} flexShrink={0} ref={bind({ click, confirmId })}>
      <Text bold={selected} color={selected ? 'black' : tone} backgroundColor={selected ? tone : undefined}>
        {selected ? ' ' + label + ' ' : '[' + label + ']'}
      </Text>
    </Box>
  );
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
      const lead = (selected ? '▶ ' : '  ') + (node.depth === 2 ? '  ' : '');
      const name = fit(lead + (node.temporary ? '临时 ' : (node.epoch ?? 1) > 1 ? '第' + node.epoch + '代 ' : '') + (node.role === 'chief' && node.agentId === 'chief' ? 'Chief' : node.agentId), width - 5);
      const gap = ' '.repeat(Math.max(1, width - displayWidth(name) - 4));
      return (
        <Box key={node.agentId} height={1} width={width} ref={bind({ click: () => select(node.agentId) })}>
          <Text bold={selected} color={selected ? 'black' : node.running ? 'green' : undefined}
            dimColor={!node.active && !selected} backgroundColor={selected ? 'cyan' : undefined}>
            {name + gap + memberStatus(node)}
          </Text>
        </Box>
      );
    })}
    {!state.orgNodes.length && <Text dimColor>暂无成员</Text>}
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

function usageRows(progress: NonNullable<TuiViewState['usage']>) {
  return Object.entries(progress.engines).flatMap(([engine,u])=>[
    [engine,u.elapsedMs!=null && Math.round(u.elapsedMs/1000)+' 秒',
      u.contextUsedTokens!=null && '上下文 '+u.contextUsedTokens+'/'+(u.contextWindowSize??'—')].filter(Boolean).join(' · '),
    '新增输入 '+(u.freshInputTokens??'—')+' · 缓存 '+(u.cachedInputTokens??'—'),
    '输出 '+(u.outputTokens??'—')+' · 推理 '+(u.reasoningOutputTokens??'—'),
  ]);
}

export const OrgTreeApp: React.FC<OrgTreeAppProps> = ({
  store, mouse = false, remote, ui, readCatalog, refreshModels, onLine, onDecideApproval, onLoadHistoryPage, onRenderCommit, onExit,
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
  const loginText = login && new Date(login.at).toLocaleString('zh-CN', { hour12: false }) + ' · ' + login.browser + ' · ' + login.address;
  const automatic = deployment?.automatic;
  const sharing = ['online', 'connecting', 'retrying'].includes(remoteStatus);
  const [picker, setPicker] = useState<PickerTarget>();
  const [panel, setPanel] = useState<Panel>('chat');
  const [taskId, setTaskId] = useState('');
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
  const alertLine = alert?.trim().replace(/\s*\n\s*/g, ' ↵ ').replace(/\s+/g, ' ') ?? '';
  const small = cols < 62;
  const tooSmall = cols < 40 || rows < 13;
  const compact = cols < 88;
  const tall = rows >= 18;
  const reorg = state.activeReorg;
  const headerHeight = (tall ? 2 : 1) + (reorg ? 1 : 0);
  const dockHeight = alert ? (tall ? 3 : 2) : 0;
  const panelHeight = Math.max(5, rows - headerHeight - dockHeight - (tall ? 5 : 4));
  const rosterWidth = small ? 0 : Math.max(21, Math.min(36, Math.floor(cols * 0.29)));
  const width = Math.max(10, cols - rosterWidth - 4);
  const height = panelHeight - 4;
  const goal=state.goal;
  const priority=new Map(goal?.highlights.map((id,i)=>[id,i]));
  const visibleTasks = panel === 'tasks' ? [...tasks].reverse().sort((a,b)=>
    (priority.get(a.taskId)??Infinity)-(priority.get(b.taskId)??Infinity)) : [];
  const overview=panel==='tasks' && goal && height>=4 ? [
    [goal.label,goal.history,goal.title].filter(Boolean).join(' · '),
    '已交付 '+goal.delivered+'/'+goal.total+' · 活跃 '+goal.active+'/'+goal.members+
      ' · 等待 '+goal.waiting+' · '+goalTime(goal,tasks,state.activity,now),
  ] : [];
  const live = state.activity?.[focus];
  const liveText = live && [live.phase, Math.max(0, Math.floor((now - live.since) / 1000)) + 's',
    Math.max(0, Math.floor((now - live.at) / 1000)) + 's 前有进展'].join(' · ');
  const info = [focus, liveText, member?.engineKind === 'agy-acp' ? 'AGY' : member?.engineKind === 'codex-app-server' ? 'Codex' : member?.engineKind,
    member && (member.model ?? '未载入'), member?.effort, member?.pending && '下轮切换', activeTask?.title].filter(Boolean).join(' · ');
  const presets = panel === 'profiles' ? Object.entries(state.profiles ?? {}) : [];
  const pickMember = () => {
    if (member && member.engineKind !== 'scripted-mock') setPicker({ id: focus, profile: false,
      current: { adapter: member.engineKind, model: member.model, effort: member.effort as PickerTarget['current']['effort'] } });
  };
  const detail = panel === 'remote' && remote ? [
    'Remote · ' + remoteLabels[remoteStatus] + ' · ' + remote.endpoint,
    '分享范围  ' + state.workspaceId,
    !sharing && (remoteStatus === 'unpaired' || remoteStatus === 'refused') ? '请检查本机 remote.key 配对文件和服务地址。' :
      '网页登录后可查看对话、操作任务、改模型并审批。仅向可信用户分享。',
    ...(remote.canUpgrade && deployment?.enabled ? [
      '完整升级将推送至 ' + deployment.destination,
      '交付后自动完整升级 · ' + (automatic ? '开' : '关') + '  /upgrade auto on|off',
    ] : []),
    ...(state.retired?.length ? ['已归档或暂停成员  ' + state.retired.length + ' · ' + state.retired.slice(-4).join('、')] : []),
    ...(loginText ? ['最近登录  ' + loginText, '网页可查看全部登录记录。看到不认识的登录，请关闭分享并更换密码。'] : []),
    '退出 TUI 即断开。按 R 确认，Esc 返回。',
  ] : task ? [
    '执行人  ' + task.assignee + ' · ' + taskLabel(task),
    ...(task.queueReason ? [task.queueReason] : []),
    ...(task.resource ? ['资源  ' + task.resource.name + ' · ' + (task.resource.access==='shared'?'共享':'独占') +
      (task.resource.held?' · 占用中':' · 未占用')] : []),
    ...(task.parentTaskId ? ['上级任务  '+task.parentTaskId] : []),
    ...(task.repoWrite === false && !task.readOnly ? ['本地仓库只读 · 独立临时目录'] : []),
    ...(task.status === 'running' && state.activity?.[task.assignee] ? [
      state.activity[task.assignee]!.phase + ' · 上次进展 ' + Math.max(0, Math.floor((now - state.activity[task.assignee]!.at) / 1000)) + ' 秒前'] : []),
    ...(task.progress ? [task.progress.turns + ' 轮 · 累计执行 ' + Math.round(task.progress.elapsedMs / 1000) + ' 秒',
      ...usageRows(task.progress)] : []),
    ...(task.requestedBy ? ['委派人  ' + task.requestedBy] : []),
    ...(deliveryLabel(task) ? [deliveryLabel(task)] : []),
    ...(task.lastCheck ? [task.lastCheck.name + (task.lastCheck.ok ? ' 通过' : ' 失败') + (task.lastCheck.reused ? ' · 复用' : '')] : []),
    ...(task.fileCount !== undefined ? ['可识别变更文件  ' + task.fileCount] : []),
    ...(task.startupError ? [task.startupError] : []),
    ...(task.turnError ? [task.turnError] : []),
    ...(task.replacedBy ? ['关联后续任务  '+task.replacedBy] : []),
    ...(task.coverageReason ? ['补交依据  '+task.coverageReason] : []),
    ...(task.resumeOwner ? ['接续时只唤醒负责人，保留已交付结果。'] : []),
    ...(task.readOnly ? ['只读任务'] : []),
    ...(task.worktree ? [task.worktree.id + ' · ' + {
      preparing: '准备依赖', writing: '独立副本', approved: '待合并', verifying: '验证合并版本',
    }[task.worktree.phase]] : []),
    ...(task.worktree?.issue ? [task.worktree.issue] : []),
    ...(task.acceptanceCriteria !== task.title ? ['验收要求  ' + (task.acceptanceCriteria || '未指定')] : []),
    '任务  ' + task.taskId, '目标  ' + task.waveId, task.title,
  ] : panel === 'task' ? ['任务已移除'] : panel === 'request' ? [alert ?? '请求已处理'] : panel === 'help' ? helpRows : [];
  const detailRows = detail.flatMap(line => wrapRows(line, width));
  const modelRows = panel === 'model' && member ? [
    ...(!small ? ['成员    ' + focus] : []),
    ...(!small ? ['引擎    ' + member.engineKind] : []),
    '请求    ' + (member.requestedModel ?? '沿用配置'),
    '绑定    ' + (member.model ?? '未载入'),
    '引擎确认  ' + (member.confirmedModel ?? '暂无确认'),
    '推理    ' + (member.effort ?? '未载入') + (member.pending ? ' · 下轮生效' : ''),
    ...(state.usage ? ['工作区累计 · ' + state.usage.turns + ' 轮', ...usageRows(state.usage)] : []),
  ].flatMap(line => wrapRows(line, width)) : [];
  const hasActions = task || panel === 'remote';
  const totalRows = panel === 'profiles' ? presets.length : panel === 'tasks' ? visibleTasks.length + overview.length : panel === 'model' && member
    ? modelRows.length + member.fallbacks.length + 1 : detailRows.length + (hasActions ? 1 : 0);
  const maxPage = Math.max(0, totalRows - height);
  const offset = Math.min(maxPage, page);
  const open = (next: Panel) => {
    if (next === 'profiles' || (next === 'model' && panel !== 'model')) refreshModels?.();
    setPanel(next); setPage(0); setNotice('');
  };
  const select = (id: string) => { store.selectAgent(id); open(panel === 'model' ? 'model' : 'chat'); };
  const move = (delta: number) => { store.moveFocus(delta); setPage(0); };
  const scroll = (delta: number) => {
    if (panel === 'chat') store.scrollViewport(delta);
    else if (panel === 'members') move(-Math.sign(delta));
    else setPage(n => Math.max(0, Math.min(maxPage, Math.min(n, maxPage) - delta)));
  };
  const latest = () => { open('chat'); store.scrollViewport(-Infinity); };
  const history = () => { open('chat'); onLoadHistoryPage?.(focus); };
  const quit = () => { onExit?.(); exit(); };
  const back = () => open(panel === 'task' ? 'tasks' : panel === 'profiles' ? 'model' : 'chat');
  const toggleRemote = () => {
    if (!remote) return;
    if (panel !== 'remote') { open('remote'); return; }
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
      store.note(recipient, error instanceof Error ? error.message : String(error));
      setNotice('操作未执行，请查看输出');
      // The words go back to the editor. While it is in use they stay on the screen.
      if (restore && !restore()) store.note(recipient, '未发送的内容\n' + line);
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
    if (picker || key.eventType === 'release') return;
    if (tooSmall) {
      if (input === 'q' || (key.ctrl && input === 'c')) quit();
      return;
    }
    if (key.pageUp || key.pageDown) { scroll((key.pageUp ? 1 : -1) * Math.max(1, height - 1)); return; }
    if (draft) { editor.keypress(input, key); return; }
    if (task?.deliveryState && key.return) { submit('/task report ' + task.taskId, focus); return; }
    if (panel === 'model' && member && key.return) { pickMember(); return; }
    if (panel === 'profiles' && /^[1-5]$/.test(input)) {
      const preset = presets[Number(input) - 1];
      if (preset) setPicker({ id: preset[0], profile: true, current: preset[1] });
      return;
    }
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
  usePaste(text => { if (!picker && onLine && !tooSmall) editor.paste(text); });
  const bind = useMouse(enabled);

  if (tooSmall) {
    return <Text>{fit('请放大终端至 40×13 以上 · q 退出', cols)}</Text>;
  }
  if (picker) return <ModelPicker target={picker} profiles={state.profiles} cols={cols} rows={rows}
    bind={bind} read={readCatalog ?? remote?.loadCatalog} close={() => setPicker(undefined)}
    apply={(line, edit) => {
      setPicker(undefined);
      if (edit) begin('command', line);
      else submit(line, picker.profile ? chief : picker.id);
    }} />;
  const button = (label: string, click: () => void, options: Partial<ButtonProps> = {}) =>
    <Button bind={bind} label={label} click={click} {...options} />;
  const tab = (name: Panel, label: string) => button(label, () => open(name), { selected: panel === name });
  const action = (name: Intent, label: string) => button(label, () => begin(name), { selected: draft?.intent === name });
  const wheel = (direction: number) => scroll(direction * 3);
  const content = () => {
    if (panel === 'members') return <Roster {...{ bind, state, width, height, select }} />;
    if (panel === 'profiles') {
      if (!presets.length) return <Text>请重启旧的后台服务以载入预设。</Text>;
      return presets.slice(offset, offset + height).map(([key, m], i) =>
        <Box key={key} height={1}>{button(fit((offset + i + 1) + ' ' + key + ' · ' + m.model + ' · ' + m.effort, width - 2),
          () => setPicker({ id: key, profile: true, current: m }))}</Box>);
    }
    if (detailRows.length) {
      return <>
        {detailRows.slice(offset, offset + height - (hasActions ? 1 : 0)).map((row, i) =>
          <Text key={i} wrap="truncate-end" bold={offset + i === 0}>{row || ' '}</Text>)}
        {panel === 'remote' && <Box height={1} columnGap={1}>
          {button(sharing ? 'R 关闭分享' : 'R 开启分享', toggleRemote, {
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
        {task && <Box height={1} columnGap={1}>
          {task.deliveryState && button('查看交付 ↵', () => submit('/task report ' + task.taskId, focus))}
          {button('查看执行人', () => select(task.assignee))}
          {task.resumeOwner && button('接续原目标', () => submit('/task resume ' + task.taskId+' --run',task.assignee), {confirmId:'recover-'+task.taskId})}
          {task.status === 'paused' && button('恢复任务', () => begin('command', '/task resume ' + task.taskId))}
          {['pending', 'ready', 'running', 'waiting_dependency', 'awaiting_human', 'awaiting_review'].includes(task.status) &&
            button('暂停任务', () => begin('command', '/task pause ' + task.taskId))}
        </Box>}
      </>;
    }
    if (panel === 'tasks') {
      if (!visibleTasks.length) return <Text dimColor>暂无任务。按 r 下达第一个目标。</Text>;
      return <>{overview.slice(offset).map((line,i)=><Box key={i} height={1}
        ref={bind({click:()=>{if (goal) {setTaskId(goal.rootId);open('task');}}})}>
        <Text bold={i===0} color={i===0?'cyan':'gray'} wrap="truncate-end">{fit(line,width)}</Text>
      </Box>)}
      {visibleTasks.slice(Math.max(0,offset-overview.length),offset+height-overview.length).map(t => {
        const tone = t.status === 'succeeded' ? t.assessment?.some(s=>s!=='passed')?'yellow':'green' : t.status === 'running' ? 'cyan' :
          t.status === 'failed' || t.status === 'needs_reconciliation' ? 'red' : 'yellow';
        return (
          <Box key={t.taskId} height={1} ref={bind({ click: () => { setTaskId(t.taskId); open('task'); } })}>
            <Text wrap="truncate-end"><Text color={tone}>{taskLabel(t)} </Text>
              {fit(t.assignee + '  ' + (t.status==='running' && state.activity?.[t.assignee] ? state.activity[t.assignee]!.phase+' · '+t.title : t.queueReason ?? t.title), width - 7)}</Text>
          </Box>
        );
      })}</>;
    }
    if (panel === 'model') {
      if (!member) return <Text dimColor>暂无模型信息</Text>;
      const end = offset + height - 1;
      const firstChoice = Math.max(0, offset - modelRows.length);
      const lastChoice = Math.max(0, end - modelRows.length);
      return <>
        {modelRows.slice(offset, end).map((line, i) => <Text key={i}>{line}</Text>)}
        {member.fallbacks.slice(firstChoice, lastChoice).map((m, i) => {
          const number = firstChoice + i + 1;
          const label = '备用 ' + number + ' · ' + m.adapter + '/' + (m.model ?? '未载入') + (m.effort ? ' · ' + m.effort : '');
          return <Box key={number} height={1}>{button(fit(label, width - 2),
            () => begin('command', '/model backup ' + focus + ' ' + number))}</Box>;
        })}
        <Box height={1} columnGap={1}>
          {button('更换型号', pickMember)}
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
        {height >= 2 && <Box height={1} columnGap={1} marginTop={height > 5 ? 1 : 0}>
          {action('auto', 'i 对话')}{button('查看模型', () => open('model'))}
        </Box>}
      </Box>
    );
    return (
      <Box flexDirection="column" marginTop={height > 8 ? 1 : 0} paddingX={width > 44 ? 1 : 0}>
        <Text bold>{fit('今天想完成什么？', width - 2)}</Text>
        {height >= 5 && <Text dimColor>{fit('与 Chief 讨论方案，或直接下达任务。', width - 2)}</Text>}
        {height >= 2 && <Box height={1} marginTop={height > 6 ? 1 : 0}>{action('auto', 'i 对话')}
          <Text>{fit('  描述目标或提出问题', width - 10)}</Text>
        </Box>}
        {height >= 3 && <Box height={1}>{action('setup', 't 配置')}
          <Text>{fit('  让 Chief 分析目录、建议分工', width - 10)}</Text>
        </Box>}
      </Box>
    );
  };

  const scheduler = state.scheduler;
  const pool = (key: 'interaction' | 'execution') => scheduler[key].active + '/' + scheduler[key].limit;
  const busy = scheduler.interaction.active + scheduler.execution.active;
  const workspace = fit(state.workspaceId, Math.max(5, cols - (small ? 32 : 56)));
  const controlsWidth = draft ? (small ? 14 : 18) : 0;
  const fieldWidth = cols - 4 - controlsWidth;
  const field = draft && draftLine(draft, fieldWidth, state.orgNodes);
  const requestTitle = approval ? '[APPROVAL ' + state.pendingApprovals.length + '] ' + approval.approvalId :
    question ? '待答复 · ' + question.inputId : '等待选择模型';
  const breaks = draft?.text.split('\n').length ?? 1;
  const status = notice || (draft ? 'Enter 发送' + (breaks > 1 ? '（' + breaks + ' 行）' : '') + ' · Alt+Enter 换行 · Esc 取消 · Ctrl+U 清空' :
    panel === 'tasks' ? '点击任务查看成员和验收要求' :
    panel === 'help' || panel === 'request' || panel === 'task' ? '滚轮浏览 · Esc 返回' :
    panel === 'profiles' ? '点击预设或按数字选择 · Esc 返回' :
    panel === 'remote' ? '按 R 切换分享状态，Esc 返回' :
    panel === 'model' ? 'Enter 选择型号 · p 引擎和角色预设' :
    enabled ? '点击成员切换 · 滚轮浏览 · v 关闭鼠标以复制文字' : '↑ ↓ 选择成员 · PgUp PgDn 滚动 · Enter 输入');

  return (
    <Box flexDirection="column" width={cols} height={rows}>
      <Box height={1} columnGap={1}>
        <Text backgroundColor="cyan" color="black" bold> AGORA </Text>
        <Box flexGrow={1}><Text bold wrap="truncate-end">{!tall && (upgradeNotice?.message ?? state.offline) || workspace}</Text></Box>
        {remote && button((small ? 'R ' : 'R Remote ') + remoteLabels[remoteStatus], () => open('remote'),
          { tone: remoteStatus === 'online' ? 'green' : remoteStatus === 'off' ? 'cyan' : 'yellow' })}
        {mouse && button(small ? 'v' : enabled ? 'v 鼠标开' : 'v 鼠标关', toggleMouse, { tone: enabled ? 'green' : 'gray' })}
        {button(small ? '?' : '? 帮助', toggleHelp, { selected: panel === 'help' })}
        {button(small ? 'q' : 'q 退出', quit, { tone: 'gray', confirmId: 'quit' })}
      </Box>
      {tall && upgradeNotice && <Box height={1} paddingX={1}>
        <Text bold color={upgradeNotice.phase === 'failed' ? 'yellow' : 'cyan'}>{fit(
          '升级 · ' + upgradeNotice.message, cols - 2)}</Text>
      </Box>}
      {tall && !upgradeNotice && state.offline && <Box height={1} paddingX={1}>
        <Text bold color="red" wrap="truncate-end">{fit('● ' + state.offline, cols - 2)}</Text>
      </Box>}
      {tall && !upgradeNotice && !state.offline && <Box height={1} paddingX={1}>
        <Text color={busy ? 'green' : 'gray'}>{busy ? '● 运行中' : '○ 就绪'}  </Text>
        <Text wrap="truncate-end">{fit('交互 ' + pool('interaction') + ' · 执行 ' + pool('execution') +
          '    等待协作 ' + scheduler.waitingDependency + ' · 待审批 ' + scheduler.pendingApprovals +
          ' · 待核对 ' + scheduler.needsReconciliation + (scheduler.quotaWaiting ? ' · 配额 ' + scheduler.quotaWaiting : ''), cols - 12)}</Text>
      </Box>}

      {reorg && <Box height={1} columnGap={1}>
        <Box flexGrow={1}><Text color="yellow" wrap="truncate-end">{'重组 ' + reorg.sources.join('、') + ' → ' +
          (reorg.targets.join('、') || '归档') + ' · ' + reorg.phase + ' · 阻塞 ' + reorg.blockers.length}</Text></Box>
        {button('详情', () => begin('command', '/reorg status ' + reorg.reorgId))}
        {reorg.phase === 'previewed' && !reorg.blockers.length && button('切换', () => { void onLine?.('/reorg commit ' + reorg.reorgId, chief); }, { confirmId: 'commit-' + reorg.reorgId })}
        {reorg.phase !== 'committing' && button('取消', () => { void onLine?.('/reorg cancel ' + reorg.reorgId, chief); })}
      </Box>}
      <Box height={panelHeight}>
        {!small && (
          <Box flexDirection="column" width={rosterWidth} borderStyle="round" borderColor="gray"
            paddingX={1} ref={bind({ wheel: d => move(-d) })}>
            <Box height={1} justifyContent="space-between">
              <Text bold>团队成员</Text><Text dimColor>{state.orgNodes.length ? state.focusedIndex + 1 : 0}/{state.orgNodes.length}</Text>
            </Box>
            <Roster {...{ bind, state, select }} width={rosterWidth - 4} height={panelHeight - 3} />
          </Box>
        )}
        <Box flexDirection="column" width={cols - rosterWidth} borderStyle="round" borderColor="cyan"
          paddingX={1} overflow="hidden" ref={bind({ wheel })}>
          <Box height={1} columnGap={width > 49 ? 1 : 0}>
            {small && tab('members', '成员')}
            {tab('chat', width < 48 ? '对话' : '1 对话')}
            {tab('tasks', width < 48 ? '任务' : '2 任务')}
            {tab('model', width < 48 ? '模型' : '3 模型')}
            <Box flexGrow={1} />
            {panel === 'chat' && state.planView && button(state.planView === 'full' ? 'o 收起' : 'o 全文',
              () => store.togglePlans(), { tone: 'green' })}
            {panel === 'chat' && onLoadHistoryPage && button(width < 50 ? '历史' : 'h 历史', history)}
            {panel === 'chat' && state.scrollOffset > 0 && button('最新', latest, { tone: 'green' })}
            {offset > 0 && button('↑', () => scroll(Math.max(1, height - 1)))}
            {offset < maxPage && button('↓', () => scroll(-Math.max(1, height - 1)))}
            {(detailRows.length > 0 || panel === 'profiles') && button('返回', back)}
          </Box>
          <Text dimColor wrap="truncate-end">{fit(panel === 'tasks' ? '目标概览 · 全部任务 ' + tasks.length + ' 项   点击查看' :
            panel === 'members' ? '点击选择成员' : panel === 'request' ? requestTitle : panel === 'task' ? '任务详情' :
            panel === 'remote' ? '远程分享' : panel === 'profiles' ? '型号与思考强度 · 点击编辑' :
            panel === 'help' ? 'AgentAgora · 使用帮助' : info, width)}</Text>
          <Box flexDirection="column" height={height} overflow="hidden">{content()}</Box>
        </Box>
      </Box>
      {alert && (
        <Box flexDirection="column" height={dockHeight} paddingX={1}>
          <Box height={1} ref={bind({ click: () => open('request') })}>
            <Text color="yellow" bold>{fit(requestTitle + (tall ? '  ·  点击查看详情' : ' ' + alertLine), cols - 2)}</Text>
          </Box>
          {tall && <Box height={1} ref={bind({ click: () => open('request') })}>
            <Text>{fit(alertLine, cols - 2)}</Text>
          </Box>}
          <Box height={1} columnGap={1}>
            {approval ? <>
              {(!approval.allowOptions || approval.allowOptions.includes('allow_once')) && button('a 允许一次', () => decide('allow_once'), { tone: 'green', confirmId: 'once:' + approval.approvalId })}
              {(!approval.allowOptions || approval.allowOptions.includes('allow_session')) && button(small ? 's 会话' : 's 本会话允许', () => decide('allow_session'), { tone: 'yellow', confirmId: 'session:' + approval.approvalId })}
              {button('d 拒绝', () => decide('deny'), { tone: 'red', confirmId: 'deny:' + approval.approvalId })}
            </> : question ? button('b 回答问题', () => begin('answer')) :
              hold && button('选择模型', () => { store.selectAgent(hold.agentId); open('model'); })}
            {!small && button('f 详情', () => open('request'))}
          </Box>
        </Box>
      )}
      <Box height={1} columnGap={small ? 0 : 1} paddingX={1}>
        {action('auto', small ? '对话' : 'i 对话')}
        {action('message', small ? '消息' : 'm 消息')}
        {action('setup', small ? '配置' : 't 配置')}
        {button(small ? '/' : '/ 命令', () => begin('command', '/'))}
        {preview && button('应用配置', () => begin('command', '/setup --apply'), { tone: 'yellow' })}
      </Box>
      <Box borderStyle="round" borderColor={draft ? 'green' : 'gray'} height={3} paddingX={1}>
        <Box width={fieldWidth} height={1} ref={bind({ click: x => field ? editor.move(field.cursorAt(x)) : begin('auto') })}>
          {field ? <Text wrap="truncate-end">
            <Text bold color="green">{field.prefix}</Text>{field.before}<Text color="green">▏</Text>
            <Text dimColor={!!field.hint}>{field.hint || field.after}</Text>
          </Text> : <Text dimColor>{fit('› 点击输入或按 Enter，' + (selected?.running ? '补充本轮 · ' : '发给 ') +
            (focus === chief ? 'Chief' : focus) + '，@成员 或 /命令…', fieldWidth)}</Text>}
        </Box>
        {draft && <Box width={controlsWidth} height={1} justifyContent="flex-end">
          {button('取消', editor.cancel, { tone: 'gray' })}
          {button(draft.intent === 'setup' ? '预览' : '发送', editor.send, {
            selected: true, tone: 'green', confirmId: 'send:' + draft.intent + ':' + draft.target + ':' + draft.text,
          })}
        </Box>}
      </Box>
      {tall && <Box height={1} paddingX={1} justifyContent="space-between">
        <Text dimColor>{fit(status, cols - (compact ? 3 : 21))}</Text>
        {!compact && <Text dimColor>序号 {state.lastSeq} · 丢帧 {state.metrics.droppedTransientDeltas}</Text>}
      </Box>}
    </Box>
  );
};
