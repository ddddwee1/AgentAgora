import { remoteBinding } from '@agora/core';
import type { RemoteReset, ResetRequest } from './remote-reset.js';
import { changesText, deliveryLabel, goalOverview } from './results.js';
import { parseFlags, parseLine, splitText } from '../arguments.js';
import { kbReads } from '../kb.js';
import { lowQuota } from '../quota.js';
import { RemoteBatch, RemoteView } from './remote-state.js';
import type { ModelCatalog, ProductionEngineKind, Task } from '@agora/protocol';
import { frameText, remoteHistory } from './history.js';
import { externalRequest, type ExternalRequest } from './external.js';
import { FileSender } from './file-sender.js';
import { createHash, randomUUID } from 'node:crypto';
import { preferences, upgradeMode, type UpgradeMode } from '../upgrade/targets.js';
import { launchUpgrade } from '../upgrade/control.js';
import { inProgress, switching, versionOf, type UpgradeProgress } from '../upgrade/state.js';
import { legacyKey, readBinding, remoteOrigin, remoteUrl } from '../remote-pair.js';
import type { AgoraDaemonClient } from '@agora/daemon';
import { chatProgress, type TuiStreamStore } from './stream-store.js';

export type RemoteStatus = 'off' | 'connecting' | 'online' | 'retrying' | 'unpaired' | 'refused';
export const remoteLabels = {
  off: '关',
  connecting: '连接中',
  online: '在线',
  retrying: '重连中',
  unpaired: '未配对',
  refused: '配对失败',
};
type Action = {
  reset?: ResetRequest;
  id?: string;
  /** The browser keeps the request until it hears that this computer has it. */
  ack?: boolean;
  agent?: string;
  args?: unknown;
  /** A command as it was typed. Reading it here keeps one set of rules for terminal and browser. */
  line?: unknown;
  /** The last word of `args` is a message, whatever it looks like. */
  verbatim?: boolean;
  before?: number;
  taskPage?: boolean;
  focusTask?:string;
  panel?: {taskId:string;before?:number};
  confirmStopped?: {taskId:string;ticket:string};
  reportTaskId?: string;
  reportBefore?: number;
  resolutionBefore?: number;
  unresolved?:{cursor?:string;includeClosed?:boolean;waveId?:string;taskId?:string};
  /** Asks for the uncommitted changes in the directory. Older pages name the project. */
  changes?: boolean | string;
  library?: {id?: string; offset?: number; limit?: number; action?: string; scope?: string; tag?: string; query?: string; ref?: string};
  snapshotSeq?: number;
  quota?: boolean;
  catalog?: ProductionEngineKind;
  refresh?: boolean;
};
type Execute = (args: string[], agent: string, operator?: string) => Promise<{ ok: boolean; message?: string }>;
type StopReview = {taskId:string;revision:number;intentIds:string[];workspaceId:string;operatorId:string;ticket:string};
export type RemoteLogin = { at: number; ok: boolean; address: string; browser: string };
// Who acted from the web, as the workspace records it: `user:remote:Safari·iPhone`.
const operatorOf = (device?: string) => 'remote' + (device ? ':' + device.replace(/\s+/g, '-').replace(/[^\p{L}\p{N}·._-]/gu, '').slice(0, 40) : '');
const verbs = new Set(['auto', 'pause', 'resume', 'cancel', 'answer', 'model', 'autonomy', 'status', 'commit', 'kb', 'help']);
const flags = new Set([
  '--drain','--interrupt','--no-repo-write', '--effort', '--message', '--json', '--task', '--scope', '--tag', '--id', '--query', '--offset', '--limit', '--ref', '--seen',
]);

// Arguments are never passed through a shell. A remote operator cannot choose another
// workspace, socket, local daemon, configuration path or arbitrary RPC method.
// Message text is exempt, because the launcher only ever passes it on behind a `--`.
export function remoteArgs(input: unknown): string[] {
  const refused = '请使用当前工作区的交互命令';
  if (!Array.isArray(input) || input.length > 96 ||
      input.some((a) => typeof a !== 'string' || a.length > 26000 || a.includes('\0')))
    throw new Error(refused);
  const { head } = splitText(input);
  const {positionals} = parseFlags(head); // names a mistyped command or option
  if (positionals[0] === 'kb' && !kbReads.includes(positionals[1] ?? ''))
    throw new Error('Remote 只能搜索和阅读共享知识');
  if (!verbs.has(input[0]) || head.some((a) => a.startsWith('--') && !flags.has(a.split('=', 1)[0]!))) throw new Error(refused);
  return input;
}

function goalSummaries(tasks:readonly Task[]) {
  const groups=new Map<string,Task[]>();
  for (const t of tasks) {
    if (!t.waveId||!t.title) continue;
    if (!groups.has(t.waveId)) groups.set(t.waveId,[]);
    groups.get(t.waveId)!.push(t);
  }
  return [...groups.values()].map(group=>{
    const summary=goalOverview(group)!;
    return {...summary,attention:group.filter(t=>t.attention || ['awaiting_human'].includes(t.status)).map(t=>t.taskId),
      criteria:group.find(t=>t.taskId===summary.rootId)?.acceptanceCriteria?.slice(0,256)};
  }).sort((a,b)=>Number(b.open)-Number(a.open)||b.updated-a.updated);
}

/** Owned by exactly one foreground TUI. No credential read, networking or retry before enable(). */
export class RemoteSession {
  private status: RemoteStatus = 'off';
  private readonly summaries=new WeakMap<readonly Task[],ReturnType<typeof goalSummaries>>();
  private readonly version = versionOf();
  private share?: string;
  private principal?: string;
  private progress?: UpgradeProgress;
  get canUpgrade() {
    return !!this.source;
  }
  progressSnapshot = () => this.progress;
  setProgress(progress: UpgradeProgress) {
    this.progress = progress;
    this.lastPublished = undefined;
    for (const listener of this.listeners) listener();
    this.publish();
  }
  private get workspace() { return this.store.getViewState().workspaceId; }
  loadCatalog = async (adapter: ProductionEngineKind, refresh = false) => {
    const [catalog] = await this.client.request<ModelCatalog[]>('model.catalog', { workspaceId: this.workspace, adapter, refresh });
    if (!catalog || catalog.adapter !== adapter) throw new Error('模型目录不可用');
    return catalog;
  };
  settings() {
    const { enabled, destination, site, problem } = preferences(this.source, this.workspace);
    return { enabled, destination, site, problem };
  }
  private displaySettings: ReturnType<RemoteSession['settings']>;
  private settingsTimer?: ReturnType<typeof setInterval>;
  settingsSnapshot = () => this.displaySettings;
  private refreshSettings() {
    const next = this.settings();
    if (JSON.stringify(next) === JSON.stringify(this.displaySettings)) return;
    this.displaySettings = next;
    this.lastPublished = undefined;
    for (const fn of this.listeners) fn();
  }
  async upgrade(mode: UpgradeMode) {
    if (!this.source) throw new Error('请在本机用 agora --self-dev 开启源码升级');
    if (inProgress(this.progress)) throw new Error('已有升级在运行');
    const config = preferences(this.source, this.workspace);
    if (mode !== 'local' && !config.enabled) throw new Error(config.problem ?? '请先在本机配置部署目标');
    await launchUpgrade({ source: this.source, workspace: this.workspace, mode, targetKey: config.key });
  }

  async perform(args: string[], agent: string, operator?: string) {
    if (switching(this.progress)) throw new Error('正在切换版本，请稍后重试');
    if (args[0] !== 'upgrade') return this.execute(args, agent, operator);
    if (!this.source) throw new Error('请在本机用 agora --self-dev 开启源码升级');
    if (args[1] === 'status') return { ok: true, message: this.progress?.message ?? '暂无升级记录' };
    if (args.length > 2) throw new Error('/upgrade [full | remote | status]');
    await this.upgrade(upgradeMode(args[1] ?? 'local'));
    return { ok: true, message: '已提交升级请求' };
  }
  handoff() {
    if (!['online', 'retrying', 'connecting'].includes(this.status)) return;
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'restarting' }));
    return this.share;
  }
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private stream?: ReturnType<typeof setInterval>;
  private readonly viewers = new Map<string, RemoteView>();
  private readonly files = new FileSender();
  // Reconnecting or watching another share replaces the view and invalidates its review.
  private readonly stopReviews = new WeakMap<RemoteView, StopReview>();
  private readonly devices = new Map<string, string>();
  private lastLogin?: RemoteLogin;
  /** The latest sign-in to Remote that the relay reported while this terminal shared. */
  loginSnapshot = () => this.lastLogin;
  private readonly listeners = new Set<() => void>();
  private attempts = 0;
  private pending = 0;
  private working = 0;
  /** Actions that run now, with the browser that asked last. */
  private readonly active = new Map<string, { viewer: string; claimed: boolean }>();
  constructor(
    private readonly store: TuiStreamStore,
    private readonly client: AgoraDaemonClient,
    private readonly execute: Execute,
    readonly url = remoteUrl(),
    private readonly source?: string,
    private readonly silenceMs = 20000,
    private readonly wake: () => Promise<void> = async () => {},
    private readonly reset?: RemoteReset,
    private readonly refreshStatus?: () => void,
    private readonly refreshQuota?: () => void,
  ) { this.displaySettings = this.settings(); }

  get endpoint() {
    try {
      return new URL(this.url).host;
    } catch {
      return '无效地址';
    }
  }
  snapshot = () => this.status;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.source && !this.settingsTimer)
      this.settingsTimer = setInterval(() => this.refreshSettings(), 3000).unref();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearInterval(this.settingsTimer); this.settingsTimer = undefined; }
    };
  };
  private update(status: RemoteStatus) {
    this.status = status;
    for (const fn of this.listeners) fn();
  }
  private clear() {
    clearInterval(this.stream);
    clearTimeout(this.timer);
    this.viewers.clear();
    this.files.clear();
    this.devices.clear();
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  }
  disable() {
    this.share = undefined;
    this.principal = undefined;
    this.lastLogin = undefined;
    this.active.clear();
    this.clear();
    this.attempts = 0;
    this.update('off');
  }
  enable(resume?: string) {
    if (this.socket) return;
    this.share ??= resume ?? randomUUID();
    clearTimeout(this.timer);
    let key: string | undefined;
    let binding: ReturnType<typeof readBinding>;
    try {
      const origin = remoteOrigin(this.url);
      binding = readBinding(origin);
      key = binding?.key ?? legacyKey(origin);
      if (!key) throw Error();
      const principal = binding ? remoteBinding.principalOf(binding) : 'remote';
      if (this.principal && this.principal !== principal) return this.disable();
      this.principal = principal;
    } catch {
      this.disable();
      this.update('unpaired');
      return;
    }
    let ws: WebSocket;
    try {
      const u = new URL(this.url);
      if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(u.hostname)))
        throw new Error();
      ws = new WebSocket(u);
    } catch {
      this.update('refused');
      return;
    }
    this.socket = ws;
    this.update('connecting');
    let silence: ReturnType<typeof setTimeout> | undefined;
    // Node may emit only an error when the TCP connection never reached OPEN.
    const disconnected = (code?: number) => {
      clearTimeout(silence);
      if (this.socket !== ws) return;
      if (code === 4009) return this.disable(); // another terminal carries this session on
      this.clear();
      if (code === 4003) {
        this.disable();
        this.update('refused');
        return;
      }
      this.update('retrying');
      this.timer = setTimeout(() => this.enable(), Math.min(10000, 1000 * 2 ** this.attempts++));
    };
    this.timer = setTimeout(disconnected, 12000);
    ws.onopen = () => {
      if (this.socket === ws)
        ws.send(
          JSON.stringify({
            type: 'pair',
            workspace: this.store.getViewState().workspaceId,
            share: this.share,
            ...(binding && { external: true }),
            key,
          }),
        );
    };
    ws.onmessage = (event) => {
      if (ws !== this.socket || typeof event.data !== 'string' || event.data.length > 65536) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      // A changed network closes nothing. This relay is heard from every few seconds, so silence means that the path is gone.
      if (msg?.type === 'beat' || silence) {
        clearTimeout(silence);
        silence = setTimeout(disconnected, this.silenceMs).unref();
      }
      if (msg?.type === 'ready' && this.status === 'connecting') {
        if (binding && (msg.userId !== binding.userId || msg.deviceId !== binding.deviceId)) return disconnected(4003);
        clearTimeout(this.timer);
        this.attempts = 0;
        this.update('online');
        this.stream = setInterval(() => this.publish(), 200);
      }
      if (msg?.type === 'login' && this.status === 'online' && typeof msg.body?.at === 'number' && typeof msg.body.browser === 'string') {
        const { at, ok, address, browser } = msg.body;
        this.lastLogin = { at, ok: ok === true, address: String(address ?? '').slice(0, 64), browser: browser.slice(0, 40) };
        for (const fn of this.listeners) fn();
        return;
      }
      if (this.status !== 'online') return;
      if (binding && msg?.type === 'external') {
        void this.external(ws, msg);
        return;
      }
      if (typeof msg?.viewer !== 'string') return;
      const { viewer, type, body } = msg;
      if (type === 'leave') {
        this.files.clear(viewer);
        this.viewers.delete(viewer);
        this.devices.delete(viewer);
        return;
      }
      if (typeof msg.device === 'string' && msg.device) this.devices.set(viewer, msg.device.slice(0, 40));
      if (type === 'watch' && this.viewers.size < 32) {
        this.files.clear(viewer);
        const nodes = this.store.getViewState().orgNodes;
        const agent = nodes.find((n) => n.agentId === body?.agent)?.agentId ?? nodes[0]?.agentId ?? 'chief';
        this.viewers.set(viewer, new RemoteView(agent, body?.updates === true, body?.rows === true));
        this.publish();
      }
      if (type==='filePull'||type==='fileStop') {
        void this.files.pull(viewer,body?.key,type==='fileStop');
        return;
      }
      const view=this.viewers.get(viewer);
      if (type==='history' && body?.files && view) {
        const generation=this.client.expectedGeneration;
        const current=()=>this.socket===ws && ws.readyState===WebSocket.OPEN && this.viewers.get(viewer)===view &&
          this.client.connected && generation===this.client.expectedGeneration && !this.store.getViewState().offline &&
          !switching(this.progress) && (!binding || remoteBinding.matchesPairing(this.principal!,remoteOrigin(this.url)));
        void this.files.request(this.client,this.workspace,viewer,body.id,body.files,current,
          (type,body)=>this.reply(viewer,type,body),()=>ws.bufferedAmount);
        return;
      }
      if ((type === 'action' || type === 'history') && body && view) {
        void this.handle(viewer, type, body);
      }
    };
    ws.onerror = () => disconnected();
    ws.onclose = (event) => disconnected(event.code);
  }
  private async external(ws: WebSocket, request: ExternalRequest) {
    const { id, method } = request;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return;
    const principal = this.principal;
    const current = () => ws === this.socket && ws.readyState === WebSocket.OPEN && this.status === 'online' &&
      !this.store.getViewState().offline && this.client.connected && !switching(this.progress) &&
      !!principal && remoteBinding.matchesPairing(principal, remoteOrigin(this.url));
    let answered = false;
    const reply = (status: number, result?: object) => {
      if (answered || this.socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      answered = true;
      const frame = JSON.stringify({ type: 'externalResult', id, status, result });
      ws.send(Buffer.byteLength(frame) < 990000 ? frame : JSON.stringify({ type: 'externalResult', id, status: 503 }));
    };
    if (!principal || !current() || ws.bufferedAmount > 512000) return reply(503);
    if (this.pending >= 64 || (method === 'send' && this.working >= 16)) return reply(429);
    this.pending++;
    if (method === 'send') this.working++;
    try {
      await externalRequest(request, this.store.getViewState(), this.client, principal, current, reply, this.execute);
    } catch (error) {
      reply((error as NodeJS.ErrnoException).code === 'IDEMPOTENCY_CONFLICT' ? 409 : 503);
    } finally {
      this.pending--;
      if (method === 'send') this.working--;
    }
  }
  private lastPublished?: ReturnType<TuiStreamStore['getViewState']>;
  private nextStatusAt = 0;
  private publish() {
    const socket = this.socket;
    if (!this.viewers.size || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512000) return;
    const current = this.store.getViewState();
    // Other workspaces change the shared load without invalidating this workspace's cached view.
    const now = performance.now();
    if (!current.offline && this.client.connected && now >= this.nextStatusAt) {
      this.nextStatusAt = now + 800;
      this.refreshStatus?.();
    }
    if (current === this.lastPublished && ![...this.viewers.values()].some(view => view.pending)) return;
    this.lastPublished = current;
    const { lastSeq, scheduler, models, profiles, retired, orgNodes, tasks, pendingUserInputs } = current;
    const deployment = this.settingsSnapshot();
    const batch = new RemoteBatch();
    const goals=tasks?(this.summaries.get(tasks)??goalSummaries(tasks)):[];
    if (tasks) this.summaries.set(tasks,goals);
    const messages = new Map<string, ReturnType<TuiStreamStore['remoteTranscript']>>();
    for (const [viewer, view] of this.viewers) {
      if (!orgNodes.some((n) => n.agentId === view.agent)) view.agent = orgNodes[0]?.agentId ?? 'chief';
      let transcript = messages.get(view.agent);
      if (!transcript) { transcript = this.store.remoteTranscript(view.agent); messages.set(view.agent, transcript); }
      const body = {
        version: this.version,
        typed: true, // reads a typed command itself, see Action.line
        acks: true, // see Action.ack
        diffs: true, // see Action.changes. A field named `changes` would make this frame an update.
        files: true,
        resolutions:true,
        offline: current.offline,
        canUpgrade: this.canUpgrade,
        canReset: !!this.reset,
        deployment,
        upgrade: this.progress,
        lastSeq,
        goals,
        goal: current.goal ?? null, activity: current.activity, usage: current.usage,
        scheduler,
        quotas: current.quotas, quotaLoading: current.quotaLoading, quotaAlert: current.quotas?.some(lowQuota),
        models,
        profiles,
        preferences: current.preferences??null,
        orgNodes, retired,
        pendingUserInputs,
        agent: view.agent, chatProgress:chatProgress(current,view.agent) ?? null,
        ...transcript,
      };
      if (socket.bufferedAmount > 512000) { this.lastPublished = undefined; break; }
      const frame = view.next(viewer, body, tasks, lastSeq, batch);
      if (frame) socket.send(frame);
    }
  }
  /** Over the present connection. The relay keeps the name of a browser when this computer changes its network. */
  private reply(viewer: string, type: string, body: unknown) {
    if (this.socket?.readyState === WebSocket.OPEN && this.viewers.has(viewer)) this.socket.send(JSON.stringify({ type, viewer, body }));
  }
  private async handle(viewer: string, type: string, body: Action) {
    const view = this.viewers.get(viewer)!;
    const state = this.store.getViewState();
    const workspaceId = state.workspaceId;
    const { id } = body;
    if (typeof id !== 'string' || !id || id.length > 80) return;
    const repeated = type === 'action' && this.active.get(id);
    if (repeated) {
      // One of the connections was lost and the browser asks again. It still runs once, and the answer goes to the present one.
      repeated.viewer = viewer;
      if (repeated.claimed && body.ack === true) this.reply(viewer, 'result', { id, accepted: true });
      return;
    }
    const asker = { viewer, claimed: false };
    if (type === 'action') this.active.set(id, asker);
    const share = this.share;
    const principal = this.principal ?? 'remote';
    const operator = () => {
      const label=operatorOf(this.devices.get(asker.viewer));
      // A legacy browser name cannot be interpreted as an authenticated pairing ID.
      if (principal==='remote') return /^remote:[0-9a-f]{32}$/.test(label)?'remote':label;
      const origin=remoteOrigin(this.url);
      if (!remoteBinding.matchesPairing(principal,origin))
        throw new Error('配对已变更，请重新连接');
      return principal+label.slice('remote'.length);
    };
    // Stopping, answering and reading never wait behind running goals. Each goal started here holds a place.
    let words: unknown[] = [];
    try { words = typeof body.line === 'string' && body.line.length <= 26000 ? parseLine(body.line) : Array.isArray(body.args) ? body.args : []; } catch { /* runs as work */ }
    const control = type === 'history' || body.catalog !== undefined || body.confirmStopped !== undefined ||
      ['pause', 'cancel', 'answer', 'status', 'commit', 'help'].includes(String(words[0]));
    this.pending++;
    if (!control) this.working++;
    // Until something runs, the browser may put the text back for another try.
    let refused = true;
    try {
      if (switching(this.progress)) throw new Error('正在切换版本，请稍后重试');
      if (this.working > 16 || this.pending > 64) throw new Error('请等待其他操作完成');
      if (body.confirmStopped !== undefined) {
        const request = body.confirmStopped;
        const review = this.stopReviews.get(view);
        if (type !== 'action' || !share || state.offline || !this.client.connected || inProgress(this.progress) ||
            !request || Object.keys(body).length !== 2 || Object.keys(request).length !== 2 ||
            !review || review.ticket !== request.ticket || review.taskId !== request.taskId ||
            review.workspaceId !== workspaceId || review.operatorId !== operator())
          throw new Error('确认已失效，请重新打开任务核对');
        this.stopReviews.delete(view);
        const {ticket, ...seen} = review;
        // Never queue this operation in the ordinary outbox, re-open a daemon
        // or forward a provider error (which can contain local details).
        const reply = (ok:boolean, message:string) => {
          if (share === this.share && this.viewers.get(viewer) === view)
            this.reply(viewer, 'result', {id,ok,message});
        };
        try {
          const result = await this.client.request<{status:string}>('task.web_confirm_stopped',
            {...seen,commandId:'cmd-'+ticket});
          reply(true, result.status === 'paused' ? '已确认停止，任务保持暂停' : '已确认停止，未启动新执行');
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          reply(false, code === 'STILL_RUNNING' ? '旧执行仍在运行，系统会自动复查' :
            code === 'STALE_CONFIRMATION' || code === 'NOTHING_TO_CONFIRM' ? '待确认的执行已变化，请重新核对' :
              '未能确认停止，请刷新任务核对状态');
        }
        return;
      }
      if (type === 'history' && body.quota === true) {
        if (share && !state.offline && this.viewers.get(viewer) === view) this.refreshQuota?.();
        return;
      }
      if (type==='history' && body.unresolved) {
        if(!share || state.offline || this.viewers.get(viewer)!==view)throw Error('请重新连接本机');
        const {cursor,includeClosed,waveId,taskId}=body.unresolved;
        const page=await this.client.request('workspace.unresolved',{workspaceId,cursor,includeClosed,waveId,taskId,limit:24});
        if(this.share===share && this.viewers.get(viewer)===view)this.reply(viewer,'result',{id,ok:true,unresolved:page});
        return;
      }
      if (type==='history'&&body.focusTask) {
        if (!state.tasks?.some(t=>t.taskId===body.focusTask)) throw new Error('任务已变化，请刷新');
        view.focusTask(body.focusTask);
        this.publish();
        return;
      }
      if (body.panel && type==='history') {
        if (!share || state.offline || this.viewers.get(viewer)!==view) throw new Error('请重新连接本机');
        const {taskId,before}=body.panel;
        if (!state.tasks?.some(t=>t.taskId===taskId)) throw new Error('任务已变化，请刷新');
        const operatorId = operator();
        const panel=await this.client.request<{taskId:string;revision:number;interrupted:{intentId:string}[];canConfirmStopped?:boolean}>(
          'task.panel',{workspaceId,operatorId,taskId,before});
        if (this.share!==share || this.viewers.get(viewer)!==view) return;
        const previous = this.stopReviews.get(view);
        this.stopReviews.delete(view);
        if (panel.canConfirmStopped && panel.taskId===taskId && panel.interrupted.length && this.client.expectedGeneration) {
          const intentIds = panel.interrupted.map(r=>r.intentId).sort();
          // Background updates to other tasks should not invalidate an open dialog.
          const same = previous && previous.workspaceId===workspaceId && previous.operatorId===operatorId &&
            previous.taskId===taskId && previous.revision===panel.revision && previous.intentIds.length===intentIds.length &&
            previous.intentIds.every((value,index)=>value===intentIds[index]);
          const ticket = same ? previous.ticket : randomUUID();
          this.stopReviews.set(view, {workspaceId,operatorId,taskId,revision:panel.revision,intentIds,ticket});
          this.reply(viewer,'result',{id,ok:true,panel:{...panel,stopTicket:ticket}});
        } else this.reply(viewer,'result',{id,ok:true,panel});
        return;
      }
      if(body.reset!==undefined) {
        if(!this.reset || !share || state.offline || inProgress(this.progress) ||
           Object.keys(body).some(k=>k!=='reset' && k!=='id'))
          throw new Error('请连接到可用的本机工作区后再试');
        if(type==='history') {
          let plan;
          try {plan=this.reset.inspect(view,workspaceId,operator(),body.reset);}
          catch {throw new Error('无法预览，请在本机检查工作区状态');}
          this.reply(viewer,'result',{id,ok:true,reset:plan});
          return;
        }
        // Do not persist a destructive action in the ordinary message outbox or replay it on reconnect.
        let receipt;
        try {receipt=await this.reset.apply(view,workspaceId,operator(),body.reset);}
        catch {throw new Error('重置未确认。请检查工作区状态并重新预览，或在本机查看备份');}
        try {
          if(share===this.share && this.viewers.get(viewer)===view)
            this.reply(viewer,'result',{id,ok:true,reset:{workspace:workspaceId,backup:receipt.backup}});
        } finally {this.reset.complete(receipt);}
        return;
      }
      // Reading something is no reason to start a service that was stopped.
      if (type === 'action' && body.catalog === undefined) await this.wake();
      if (type === 'history' && body.library) {
        const {action, scope, id: entry, offset, limit, ref, tag, query} = body.library;
        if (action !== 'search' && !(action === 'read' && typeof ref === 'string' && ref))
          throw new Error('请先搜索，再从结果打开原文');
        if (scope !== 'shared') throw new Error('Remote 只能搜索和阅读共享知识');
        const library = await this.client.request('workspace.library',
          {workspaceId, action, scope, id: entry, offset, limit, ref, tag, query, remoteRead:true});
        if (this.viewers.get(viewer) === view) this.reply(viewer, 'result', {id, ok: true, library});
        return;
      }
      if (type === 'history' && typeof body.reportTaskId === 'string') {
        const taskId = body.reportTaskId;
        if (!state.tasks?.some(t => t.taskId === taskId)) throw new Error('任务不存在，请刷新');
        const {report} = await this.client.request<{report: Parameters<typeof deliveryLabel>[0]}>('task.report',
          {workspaceId, taskId, ...(Number.isSafeInteger(body.reportBefore) && {before:body.reportBefore}),
            ...(Number.isSafeInteger(body.resolutionBefore)&&{resolutionBefore:body.resolutionBefore})});
        if (this.viewers.get(viewer) === view) this.reply(viewer, 'result', {id, ok: true, report: {...report, deliveryLabel:deliveryLabel(report)}});
        return;
      }
      if (type === 'history' && body.changes !== undefined) {
        // Not by way of the conversation, which sends the page only the end of a long text, and that with every update.
        const result = await this.client.request<Parameters<typeof changesText>[0]>('delivery.changes', { workspaceId });
        if (this.viewers.get(viewer) === view) this.reply(viewer, 'result', { id, ok: true,
          changes: frameText(changesText(result), '…（改动较多，网页只显示前面的部分。完整内容请在工作区目录运行 git diff HEAD）') });
        return;
      }
      if (type === 'history' && body.taskPage === true) {
        if (!view.expand(body.snapshotSeq, body.before)) throw new Error('任务已更新，请重新加载');
        this.publish();
        return;
      }
      if (type === 'history') {
        const upToSeq = Math.max(0, Math.min(state.lastSeq, Number(body.before) || state.lastSeq));
        const afterSeq = Math.max(0, upToSeq - 100);
        const page = await this.client.getEventsPage({ workspaceId, upToSeq, afterSeq, limit: 100 });
        this.reply(viewer, 'history', { id, agent: view.agent, ...remoteHistory(view.agent, page.events, afterSeq) });
        return;
      }
      if (body.catalog !== undefined) {
        if (body.catalog !== 'agy-acp' && body.catalog !== 'codex-app-server' && body.catalog !== 'claude-code') throw new Error('未知引擎');
        const catalog = await this.loadCatalog(body.catalog, body.refresh === true);
        this.reply(viewer, 'result', { id, ok: true, catalog });
        return;
      }
      const target = body.agent ?? view.agent;
      const typed = typeof body.line === 'string' && body.line.length <= 26000 ? parseLine(body.line)
        : body.verbatim === true && Array.isArray(body.args) ? [...body.args.slice(0, -1), '--', body.args.at(-1)] : body.args;
      const digest = createHash('sha256').update(JSON.stringify([target, typed])).digest('hex');
      const claim = { workspaceId, operatorId: principal, requestId: id, owner: randomUUID(), digest };
      type Result = { ok: boolean; message: string; refused?: boolean };
      const receipt = await this.client.request<{ claimed: boolean; outcome?: Result }>('remote.receipt', claim);
      if (!receipt.claimed) {
        this.reply(asker.viewer, 'result', { id, ...(receipt.outcome ??
          { ok: false, message: '操作已受理，结果尚未确认。请查看任务状态，不会自动重发。' }) });
        return;
      }
      asker.claimed = true;
      if (body.ack === true) this.reply(asker.viewer, 'result', { id, accepted: true });
      let outcome: Result;
      try {
        // A browser that lost its connection has still sent this. Only a session that was closed here no longer accepts it.
        if (share !== this.share || switching(this.progress)) throw new Error('会话已切换，操作未发送');
        if (!state.orgNodes.some(n => n.agentId === target)) throw new Error('目标成员不可用，请刷新');
        const args = Array.isArray(typed) && typed[0] === 'upgrade' ? typed : remoteArgs(typed);
        refused = false;
        const {ok, message} = await this.perform(args, target, operator());
        outcome = { ok, message: message ?? (ok ? '已完成' : '请查看会话中的提示') };
      } catch (error) {
        outcome = { ok: false, message: error instanceof Error ? error.message : '操作失败' };
      }
      outcome = { ...outcome, message: outcome.message.slice(0, 2000), ...(refused && { refused }) };
      await this.client.request('remote.receipt', { ...claim, outcome });
      this.reply(asker.viewer, 'result', { id, ...outcome });
    } catch (e) {
      const {code,message:reason}=e as NodeJS.ErrnoException;
      const message=body.panel?'无法读取任务摘要，请刷新':reason??'操作失败';
      this.reply(asker.viewer, 'result', { id, ok: false, ...(refused && { refused }),
        message: code === 'ENOENT' || code === 'ECONNREFUSED' ? '后台服务未运行。在本机终端发送消息或运行 agora 可重新启动。' : message });
    } finally {
      this.pending--;
      if (!control) this.working--;
      if (this.active.get(id) === asker) this.active.delete(id);
    }
  }
}
