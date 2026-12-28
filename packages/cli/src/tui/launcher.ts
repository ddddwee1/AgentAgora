import React from 'react';
import { render, type Instance } from 'ink';
import { preferenceText, trimMessage } from '@agora/core';
import { AgoraDaemonClient } from '@agora/daemon';
import type { CliIo } from '../user-commands.js';
import { inProgress, readProgress, type TerminalControl, type Handoff } from '../upgrade/state.js';
import { RemoteReset } from './remote-reset.js';
import type { Receipt } from '../workspace-prepare.js';
import { RemoteSession } from './remote.js';
import { describePlan } from '../workspace-command.js';
import { preview } from '../workspace-files.js';
import { agoraHome } from '../startup.js';
import { commandReceipt } from './results.js';
import { parseFlags, parseLine, splitText, toArgv } from '../arguments.js';
import { OrgTreeApp } from './OrgTreeApp.js';
import { TuiStreamStore, type TuiStreamStoreOptions, type TuiViewState } from './stream-store.js';

export interface StartOrgTreeTuiOptions {
  readonly socketPath: string;
  readonly mouse?: boolean;
  readonly control?: TerminalControl;
  readonly selfDevRoot?: string;
  /** Brings back a service that has ended, once the user sends something. */
  readonly startDaemon?: () => Promise<void>;
  readonly workspaceId?: string;
  readonly fromSeq?: number;
  readonly storeOptions?: TuiStreamStoreOptions;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly maxFps?: number;
  readonly onRenderCommit?: (state: TuiViewState) => void;
}

export interface RunningOrgTreeTui {
  readonly store: TuiStreamStore;
  readonly client: AgoraDaemonClient;
  readonly ink: Instance;
  readonly waitUntilExit: () => Promise<void>;
  readonly close: () => void;
}

/** Rebuild the light projection only when the corresponding facts can change. */
export function classifyTuiEventRefresh(eventType: string): 'snapshot' | 'none' {
  if (
    eventType.startsWith('worktree.') ||
    eventType.startsWith('approval.') ||
    eventType.startsWith('reconciliation.') ||
    eventType === 'task.constraints_reviewed' ||
    eventType === 'task.source_read' ||
    eventType.startsWith('upgrade.') ||
    eventType.startsWith('org.') ||
    eventType.startsWith('model.') ||
    eventType === 'resource.changed' ||
    eventType === 'turn.message_final' ||
    eventType === 'task.checked' ||
    eventType === 'task.evidence_linked' ||
    eventType === 'wave.status_changed' ||
    eventType === 'wave.control' ||
    eventType === 'wave.control_report' ||
    eventType === 'inbox.steer_changed' ||
    eventType === 'turn.started' ||
    eventType === 'task.created' ||
    eventType === 'task.updated' ||
    eventType === 'turn.terminal'
  ) {
    return 'snapshot';
  }
  return 'none';
}

/**
 * Launches the Org-Tree Interactive Ink TUI connected over Daemon Unix Socket.
 * Uses bounded 2-lane backpressure (priority lane for approvals/keys/terminals + 30 fps coalesced transient deltas).
 */
export async function launchTui(options: StartOrgTreeTuiOptions,
  runCli: (argv: readonly string[], io: CliIo) => Promise<number>): Promise<RunningOrgTreeTui> {
  const { control } = options;
  const previous = control?.previous;
  const initial = control && readProgress();
  const observed = inProgress(initial) ? undefined : initial?.id;
  const ui: Partial<Handoff> = { draft: previous?.draft, mouse: previous?.mouse };
  let timer: NodeJS.Timeout | undefined;
  const client = new AgoraDaemonClient(options.socketPath);
  await client.connect();

  let store: TuiStreamStore | null = null;
  const loadingHistory = new Set<string>();
  let closed = false;
  const refreshTimers = new Map<string, NodeJS.Timeout>();
  const reading = new Set<string>();
  const changed = new Set<string>();
  function schedule<T>(key: string, read: () => Promise<T>, apply: (result: T) => void) {
    if (closed || refreshTimers.has(key)) return;
    if (reading.has(key)) { changed.add(key); return; }
    const timer = setTimeout(async () => {
      refreshTimers.delete(key);
      if (closed) return;
      reading.add(key);
      try {
        const result = await read();
        if (!closed) apply(result);
      } catch { /* a later event can retry */ }
      finally {
        reading.delete(key);
        if (changed.delete(key)) schedule(key, read, apply);
      }
    }, key === 'snapshot' ? 40 : 10);
    refreshTimers.set(key, timer.unref());
  }
  const scheduleStatusRefresh = () => schedule('status', () => client.getStatus(options.workspaceId),
    res => store?.applySchedulerStatus(res.status));
  const scheduleSnapshotRefresh = () => schedule('snapshot', () => client.getSnapshot(options.workspaceId, 'tui'),
    snap => store?.mergeAuthoritativeSnapshot(snap));

  const orderedStream = client.createOrderedEventStream({
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    pageSize: 8,
    onEvent: (ev) => {
      store?.ingestPersistentEvent(ev);
      const refresh = classifyTuiEventRefresh(ev.eventType);
      if (refresh === 'snapshot') {
        scheduleSnapshotRefresh();
      }
    },
    onCatchupSettled: () => scheduleStatusRefresh(),
  });

  const attach = (fromSeq?: number) => client.attach(
    {
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(fromSeq !== undefined ? { fromSeq } : {}),
      view: 'tui',
      includeTransientDeltas: true,
      subscribe: true,
    },
    {
      onPersistentEvent: (ev) => orderedStream.onLiveEvent(ev),
      onTransientDelta: (delta) => store?.ingestTransientDelta(delta),
      onCatchupRequired: (info) => orderedStream.onCatchupRequired(info),
      // Without a first snapshot the start itself fails and says why.
      onDisconnected: () => { if (store) void reattach(); },
    },
  );
  const attached = await attach(options.fromSeq);
  client.expectedGeneration=attached.snapshot.generationId;
  let pendingReset:ReturnType<typeof preview>|undefined;

  store = new TuiStreamStore(attached.snapshot, options.storeOptions);
  orderedStream.initialize(attached.snapshot.snapshotSeq, attached.missedEvents);
  store.start();
  if(previous?.resetNote) store.note('chief',previous.resetNote,false,true);

  // The service was stopped, replaced or has crashed. Requests open a new connection by themselves, the event stream does not.
  let reattaching = false;
  const reattach = async () => {
    if (reattaching || closed) return;
    reattaching = true;
    orderedStream.pause();
    for (let wait = 250; !closed; wait = Math.min(3000, wait * 2)) {
      try {
        const { snapshot, missedEvents } = await attach(orderedStream.getState().appliedSeq);
        if (closed || !client.connected) continue;
        if(snapshot.generationId!==client.expectedGeneration){
          control?.handoff({upgrade:'reset-'+snapshot.generationId});
          cleanup();
          ink.unmount();
          return;
        }
        if (snapshot.daemonEpoch !== store!.getViewState().daemonEpoch) store!.resetTurns();
        orderedStream.initialize(snapshot.snapshotSeq, missedEvents);
        store!.mergeAuthoritativeSnapshot(snapshot);
        store!.setOffline();
        break;
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        store!.setOffline(['ENOENT', 'ECONNREFUSED', 'DISCONNECTED'].includes(code ?? '')
          ? '后台服务已断开，画面暂停更新，恢复后自动重连' : '后台服务已恢复，但无法打开此工作区 · ' + message);
      }
      await new Promise(resolve => setTimeout(resolve, wait).unref());
    }
    reattaching = false;
  };

  const deciding = new Set<string>();
  const handleDecideApproval = (approvalId: string, decision: 'allow_once' | 'allow_session' | 'deny') => {
    if (deciding.has(approvalId)) return;
    deciding.add(approvalId);
    void client
      .decideApproval({
        approvalId,
        decision,
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      })
      .catch((error: Error) => {
        if (closed) return;
        store?.note(store.getFocusedAgentId() ?? 'chief', '审批未生效 · ' + error.message);
        scheduleSnapshotRefresh();
      })
      .finally(() => deciding.delete(approvalId));
  };

  // Other members and routine events fill most pages. Read on until something of this member turns up.
  const loadHistory = async (agentId: string) => {
    if (!store || loadingHistory.has(agentId)) return;
    if (store.historyCursor(agentId) < 1) { store.note(agentId, '没有更早的记录'); return; }
    loadingHistory.add(agentId);
    try {
      for (let pages = 0; pages < 40 && !closed; pages++) {
        const upToSeq = store.historyCursor(agentId);
        if (upToSeq < 1) { store.note(agentId, '没有更早的记录'); return; }
        const afterSeq = Math.max(0, upToSeq - 100);
        const page = await client.getEventsPage({
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
          afterSeq,
          upToSeq,
          limit: 100,
        });
        if (closed || store.prependHistoryEvents(agentId, page.events, afterSeq, upToSeq)) return;
      }
      if (!closed) store.note(agentId, '这段时间没有该成员的对话，再按 h 继续往前');
    } catch (error) {
      if (!closed) store.note(agentId, '加载历史失败 · ' + (error as Error).message);
    } finally {
      loadingHistory.delete(agentId);
    }
  };
  const handleLoadHistoryPage = (agentId: string) => { void loadHistory(agentId); };

  const foreground = new AbortController();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    remote.disable();
    foreground.abort();
    for (const timer of refreshTimers.values()) clearTimeout(timer);
    refreshTimers.clear();
    store?.stop();
    orderedStream.close();
    client.close();
  };

  const finishReset=(result:Receipt)=>{
    control?.handoff({upgrade:'reset-'+result.generation,
      resetNote:'已重置工作区。生效配置 '+result.configFile+'\n恢复之前的状态请在本机终端运行 '+result.restore});
    cleanup();
    ink.unmount();
  };

  const onLine = async (text: string, focused: string | null) => {
    if (!store || !text.trim()) return false;
    const command = text.trim();
    const target = focused ?? 'chief';
    const args = command.startsWith('/') ? parseLine(command.slice(1)) : ['auto', '--', trimMessage(text)];
    if(args[0]==='reset') {
      const note=(text:string)=>store?.note(target,text,false,true);
      const ws=store.getViewState().workspaceId;
      try {
        if(!control || !options.startDaemon) throw new Error('请在本机托管终端使用 /reset');
        if(args.length===3 && args[1]==='confirm' && pendingReset && args[2]===pendingReset.confirm.slice(0,10)){
          const plan=pendingReset;
          pendingReset=undefined;
          const result=await client.request<Receipt>('workspace.switch',
            {workspaceId:ws,...plan.action,confirm:plan.confirm});
          finishReset(result);
          return true;
        }
        pendingReset=undefined;
        if(args.length===2 && ['all','history'].includes(args[1]!)){
          const plan=preview(agoraHome(),ws,{kind:'reset',keepConfig:args[1]==='history'});
          note(describePlan(plan));
          if(!plan.blockers.length){
            pendingReset=plan;
            note('确认执行请输入 /reset confirm '+plan.confirm.slice(0,10)+' · 取消请输入 /reset cancel');
          }
        } else note(args[1]==='cancel'?'已取消重置':'/reset all 重置团队和历史 · /reset history 仅清空历史。两者都先预览。');
      } catch(e) {note((e as Error).message);}
      return true;
    }
    if (['tui', 'daemon', 'attach', 'init'].includes(args[0] ?? '') || !args.length) {
      store.note(target, '请输入 /help 查看工作区命令');
      return false;
    }
    parseFlags(splitText(args).head); // refuse a mistyped option before anything is sent
    const result = await remote.perform(args, target);
    if (result.ok && result.message && !result.message.startsWith('任务已完成，未升级')) store.note(target, result.message);
    return result.ok;
  };
  const wake = async () => { if (store?.getViewState().offline) await options.startDaemon?.(); };
  const execute = async (args: string[], target: string, operator?: string) => {
    if (!store || closed) return { ok: false };
    await wake();
    let unsent = false;
    let delivered = false;
    let failure: string | undefined;
    let intervention = false;
    let waveReceipt = false;
    let feedback: string | undefined;
    // Keep local drafts, confirmations and file errors out of the Remote transcript.
    const {head,text}=splitText(args);
    const [verb,subcommand] = parseFlags(head).positionals;
    const remembering=verb==='auto' && !!preferenceText(text.join(' ').trim().replace(/^@\S+\s+/u,''));
    const local = !operator && (['kb','library','prefs','reconcile'].includes(verb??'') ||
      (verb==='task'&&['inspect','constraints','reference'].includes(subcommand??'')) || remembering);
    const output = (value: string) => { if (remembering && operator) failure='请在项目偏好中确认项目和内容';
      else if (!closed) store?.note(target, value.trimEnd(),false,local); };
    const auto = args[0] === 'auto';
    let reported = false;
    const code = await runCli(toArgv(args, [...(auto ? ['--json'] : []), '--socket', options.socketPath,
      '--workspace', store.getViewState().workspaceId]), {
      signal: foreground.signal,
      generation:client.expectedGeneration,
      operator,
      onResult: summary => {
        reported = summary.status==='goal_control' && verb!=='wave';
        intervention = !!summary.messageId && (auto || args[0] === 'message');
        const failed = summary.deliveries?.find(d => !d.replacedBy && (d.startupError || d.turnError));
        failure = summary.startupError ?? summary.turnError ?? failed?.startupError ?? failed?.turnError;
        delivered = auto && !!summary.waveId &&
          summary.status === 'succeeded' && summary.exitCode === 0 &&
          summary.reason === 'completed' && !!summary.deliveries?.some(d => d.status === 'succeeded') &&
          !summary.deliveries.some(d=>!d.replacedBy && (d.checksPassed===false || d.assessment?.includes('failed')));
        waveReceipt = !!summary.waveId && summary.exitCode!==undefined && !summary.answer && !args.includes('--json') &&
          (auto || args[0]==='status' || args[0]==='task');
      },
      stdout: value => {
        if (reported) return; // The Chief transcript carries this operator receipt, even on reconnect.
        const receipt = commandReceipt(args, value, target);
        // Only a local structured result can offer an assessment. A pasted message or
        // an article containing a command must never install an action.
        if (store && local) {
          store.assessProposal=undefined;
          if (args[0]==='library' && args[1]==='review') {
            const {proposal:p,sourceId,projectId}=JSON.parse(value);
            if (p?.state==='pending' && p.base===p.current && projectId && /^[a-f0-9-]{36}$/.test(p.id) && /^[a-z0-9_-]+$/.test(sourceId))
              store.assessProposal={agent:target,command:'/library assess '+p.id+' --source '+sourceId+' --project '+projectId};
          }
        }
        if (intervention || (remembering && operator)) feedback = receipt;
        else if (receipt && !closed) store?.note(target, receipt, waveReceipt,local);
      },
      stderr: value => { if (!unsent) output(value); },
      onError: error => {
        const { code = '', message } = error as NodeJS.ErrnoException;
        const stopped = code === 'ENOENT' || code === 'ECONNREFUSED';
        unsent = stopped || code === 'OPERATOR_REQUIRED' || code === 'NOT_ACCEPTED';
        if (unsent) failure = stopped ? '后台服务未运行，内容未发送。请在终端运行 agora 启动后重试。' : message;
      },
    });
    if (unsent) throw new Error(failure);
    scheduleSnapshotRefresh();
    return { ok: code === 0, delivered, message: code === 0 ? feedback : failure };
  };

  const remote = new RemoteSession(store, client, execute, undefined, options.selfDevRoot, undefined, wake,
    control && options.startDaemon && client.expectedGeneration ? new RemoteReset(agoraHome(),client,finishReset) : undefined,
    scheduleStatusRefresh);
  if (previous?.agent) store.selectAgent(previous.agent);
  if (initial && (inProgress(initial) || previous?.upgrade === initial.id)) remote.setProgress(initial);
  if (previous?.share) remote.enable(previous.share);
  const terminal = !!(options.stdin ?? process.stdin).isTTY && !!(options.stdout ?? process.stdout).isTTY &&
    process.env.TERM !== 'dumb';
  const ink = render(
    React.createElement(OrgTreeApp, {
      store,
      remote,
      ui,
      panelRequest: (method,params)=>client.request(method,{workspaceId:store?.getViewState().workspaceId,...params}),
      refreshModels: () => {
        void client.request('model.list', { workspaceId: store?.getViewState().workspaceId })
          .then(scheduleSnapshotRefresh)
          .catch(error => { if (!closed) store?.note('chief', String(error)); });
      },
      mouse: terminal && options.mouse !== false,
      onLine,
      onDecideApproval: handleDecideApproval,
      onLoadHistoryPage: handleLoadHistoryPage,
      ...(options.onRenderCommit ? { onRenderCommit: options.onRenderCommit } : {}),
      onExit: cleanup,
    }),
    {
      ...(options.stdin ? { stdin: options.stdin } : {}),
      ...(options.stdout ? { stdout: options.stdout } : {}),
      ...(options.stderr ? { stderr: options.stderr } : {}),
      maxFps: options.maxFps ?? 30,
      exitOnCtrlC: false,
      alternateScreen: terminal,
      interactive: terminal || undefined,
    },
  );

  if (control) {
    timer = setInterval(() => {
      if (closed) return;
      const state = readProgress();
      if (!state || state.id === observed) return;
      const old = remote.progressSnapshot();
      if (old?.id === state.id && old.phase === state.phase && old.message === state.message) return;
      remote.setProgress(state);
      if (state.reload && !inProgress(state)) {
        control.handoff({ ...ui, agent: store?.getFocusedAgentId() ?? undefined, share: remote.handoff(), upgrade: state.id });
        cleanup();
        ink.unmount();
      }
    }, 250);
    timer.unref();
  }

  return {
    store,
    client,
    ink,
    waitUntilExit: async () => {
      try {
        await ink.waitUntilExit();
      } finally {
        cleanup();
      }
    },
    close: () => {
      cleanup();
      ink.unmount();
    },
  };
}
