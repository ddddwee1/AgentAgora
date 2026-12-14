import { randomUUID } from 'node:crypto';
import { launchUpgrade } from '../upgrade/control.js';
import { inProgress, switching, versionOf, type UpgradeProgress } from '../upgrade/state.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgoraDaemonClient } from '@agora/daemon';
import { agoraHome } from '../startup.js';
import type { TuiStreamStore } from './stream-store.js';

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
  id?: string;
  agent?: string;
  args?: unknown;
  before?: number;
  approvalId?: string;
  decision?: string;
  upgradeAfter?: boolean;
};
type View = { agent: string; previous?: string };
type Execute = (args: string[], agent: string) => Promise<boolean>;
const verbs = new Set([
  'auto',
  'chat',
  'run',
  'message',
  'answer',
  'setup',
  'model',
  'task',
  'project',
  'worker',
  'changes',
  'status',
  'cancel',
  'approve',
  'deny',
  'commit',
  'worktree',
  'help',
  'reconcile',
  'preset',
  '/compare',
  '/review',
  '/plan-exec',
]);
const flags = new Set([
  '--dry-run',
  '--read-only',
  '--apply',
  '--project',
  '--wave',
  '--create-workers',
  '--effort',
  '--message',
  '--json',
  '--worker',
  '--task',
  '--branch',
  '--agent',
  '--base',
  '--action',
  '--intent',
  '--write-gen',
  '--confirmed-stop',
  '--goal',
  '--workers',
  '--worktrees',
  '--author',
  '--reviewer',
  '--planner',
  '--executor',
  '--approve-plan',
]);

// Arguments are never passed through a shell. A remote operator cannot choose another
// workspace, socket, local daemon, configuration path or arbitrary RPC method.
export function remoteArgs(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    input.length > 96 ||
    !verbs.has(input[0]) ||
    input.some(
      (a) =>
        typeof a !== 'string' || a.length > 26000 || a.includes('\0') || (a.startsWith('--') && !flags.has(a)),
    )
  )
    throw new Error('请使用当前工作区的交互命令');
  if (input[0] === 'project' && !['pause', 'resume', 'archive'].includes(input[1]))
    throw new Error('请在本机登记目录，或使用团队预览');
  return input;
}

/** Owned by exactly one foreground TUI. No credential read, networking or retry before enable(). */
export class RemoteSession {
  private status: RemoteStatus = 'off';
  private readonly version = versionOf();
  private share?: string;
  private progress?: UpgradeProgress;
  get canUpgrade() {
    return !!this.source;
  }
  progressSnapshot = () => this.progress;
  setProgress(progress: UpgradeProgress) {
    this.progress = progress;
    for (const listener of this.listeners) listener();
    this.publish();
  }
  async upgrade() {
    if (!this.source) throw new Error('请在本机用 agora --self-dev 开启源码升级');
    if (inProgress(this.progress)) throw new Error('已有升级在运行');
    await launchUpgrade({ source: this.source });
  }
  handoff() {
    if (!['online', 'retrying', 'connecting'].includes(this.status)) return;
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'restarting' }));
    return this.share;
  }
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private stream?: ReturnType<typeof setInterval>;
  private readonly viewers = new Map<string, View>();
  private readonly listeners = new Set<() => void>();
  private attempts = 0;
  private pending = 0;
  private readonly seen = new Set<string>();
  constructor(
    private readonly store: TuiStreamStore,
    private readonly client: AgoraDaemonClient,
    private readonly execute: Execute,
    private readonly url = process.env.AGORA_REMOTE_URL || 'wss://agora.ddwe.net/agent',
    private readonly source?: string,
  ) {}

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
    return () => {
      this.listeners.delete(listener);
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
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  }
  disable() {
    this.share = undefined;
    this.clear();
    this.attempts = 0;
    this.update('off');
  }
  enable(resume?: string) {
    if (this.socket) return;
    this.share ??= resume ?? randomUUID();
    clearTimeout(this.timer);
    let key: string;
    try {
      key = readFileSync(join(agoraHome(), 'remote.key'), 'utf8').trim();
      if (!/^[a-zA-Z0-9_-]{43}$/.test(key)) throw new Error();
    } catch {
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
    // Node may emit only an error when the TCP connection never reached OPEN.
    const disconnected = (code?: number) => {
      if (this.socket !== ws) return;
      this.clear();
      if (code === 4003) {
        this.update('refused');
        return;
      }
      this.update('retrying');
      this.timer = setTimeout(() => this.enable(), Math.min(30000, 1000 * 2 ** this.attempts++));
    };
    this.timer = setTimeout(disconnected, 12000);
    ws.onopen = () => {
      if (this.socket === ws)
        ws.send(
          JSON.stringify({
            type: 'pair',
            workspace: this.store.getViewState().workspaceId,
            share: this.share,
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
      if (msg?.type === 'ready' && this.status === 'connecting') {
        clearTimeout(this.timer);
        this.attempts = 0;
        this.update('online');
        this.stream = setInterval(() => this.publish(), 200);
      }
      if (this.status !== 'online' || typeof msg?.viewer !== 'string') return;
      const { viewer, type, body } = msg;
      if (type === 'leave') {
        this.viewers.delete(viewer);
        return;
      }
      if (type === 'watch' && this.viewers.size < 32) {
        const nodes = this.store.getViewState().orgNodes;
        const agent = nodes.find((n) => n.agentId === body?.agent)?.agentId ?? nodes[0]?.agentId ?? 'chief';
        this.viewers.set(viewer, { agent });
        this.publish();
      }
      if ((type === 'action' || type === 'history') && body && this.viewers.has(viewer)) {
        void this.handle(ws, viewer, type, body);
      }
    };
    ws.onerror = () => disconnected();
    ws.onclose = (event) => disconnected(event.code);
  }
  private publish() {
    const socket = this.socket;
    if (!this.viewers.size || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 512000) return;
    const { lastSeq, scheduler, models, profiles, orgNodes, tasks, pendingApprovals, pendingUserInputs } =
      this.store.getViewState();
    for (const [viewer, view] of this.viewers) {
      if (!orgNodes.some((n) => n.agentId === view.agent)) view.agent = orgNodes[0]?.agentId ?? 'chief';
      const body = {
        version: this.version,
        canUpgrade: this.canUpgrade,
        upgrade: this.progress,
        lastSeq,
        scheduler,
        models,
        profiles,
        orgNodes,
        tasks: tasks?.slice(-200),
        pendingApprovals,
        pendingUserInputs,
        agent: view.agent,
        lines: this.store.remoteLines(view.agent),
      };
      const frame = JSON.stringify({ type: 'state', viewer, body });
      if (frame === view.previous) continue;
      view.previous = frame;
      if (Buffer.byteLength(frame) > 990000) {
        this.reply(socket, viewer, 'result', { ok: false, message: '工作区超过同步上限，请在本机查看' });
      } else socket.send(frame);
    }
  }
  private reply(ws: WebSocket, viewer: string, type: string, body: unknown) {
    if (ws === this.socket && ws.readyState === WebSocket.OPEN && this.viewers.has(viewer)) {
      ws.send(JSON.stringify({ type, viewer, body }));
    }
  }
  private async handle(ws: WebSocket, viewer: string, type: string, body: Action) {
    const view = this.viewers.get(viewer)!;
    const state = this.store.getViewState();
    const workspaceId = state.workspaceId;
    const { id, approvalId, decision } = body;
    if (typeof id !== 'string' || id.length > 80 || this.seen.has(id)) return;
    if (this.seen.size >= 512) this.seen.delete(this.seen.values().next().value!);
    this.seen.add(id);
    this.pending++;
    try {
      if (switching(this.progress)) throw new Error('正在切换版本，请稍后重试');
      if (this.pending > 16) throw new Error('请等待其他操作完成');
      if (type === 'history') {
        const upToSeq = Math.max(0, Math.min(state.lastSeq, Number(body.before) || state.lastSeq));
        const afterSeq = Math.max(0, upToSeq - 100);
        const page = await this.client.getEventsPage({ workspaceId, upToSeq, afterSeq, limit: 100 });
        const entries: string[] = [];
        for (const e of page.events) {
          const p = e.payload;
          if (p.agentId !== view.agent && p.toActor !== 'agent:' + view.agent) continue;
          const line = p.finalText ?? p.text ?? p.body ?? p.summary;
          if (typeof line === 'string') entries.push('#' + e.workspaceSeq + '  ' + line.slice(0, 1800));
        }
        this.reply(ws, viewer, 'history', { id, agent: view.agent, before: afterSeq, entries });
        return;
      }
      let ok = true;
      let upgrading = false;
      if (approvalId) {
        if (
          !state.pendingApprovals.some((a) => a.approvalId === approvalId) ||
          (decision !== 'allow_once' && decision !== 'allow_session' && decision !== 'deny')
        ) {
          throw new Error('审批已失效，请刷新');
        }
        await this.client.decideApproval({ workspaceId, approvalId, decision });
      } else {
        const target = state.orgNodes.find((n) => n.agentId === body.agent)?.agentId ?? view.agent;
        if (Array.isArray(body.args) && body.args.length === 1 && body.args[0] === 'upgrade') {
          await this.upgrade();
          upgrading = true;
        } else {
          const args = remoteArgs(body.args);
          if (body.upgradeAfter && (!this.canUpgrade || args[0] !== 'run')) throw new Error('未开启交付后升级');
          const originalShare = this.share;
          ok = await this.execute(args, target);
          if (ok && body.upgradeAfter && originalShare && originalShare === this.share) {
            await this.upgrade();
            upgrading = true;
          }
        }
      }
      this.reply(ws, viewer, 'result', {
        id,
        ok,
        message: upgrading ? '已提交升级请求' : ok ? '已完成' : '请查看会话中的提示',
      });
    } catch (e) {
      this.reply(ws, viewer, 'result', { id, ok: false, message: e instanceof Error ? e.message : '操作失败' });
    } finally {
      this.pending--;
    }
  }
}
