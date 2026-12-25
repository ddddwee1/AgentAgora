import React from 'react';
import { render, type Instance } from 'ink';
import { AgoraDaemonClient } from '@agora/daemon';
import type { CliIo } from '../user-commands.js';
import { inProgress, readProgress, type TerminalControl, type Handoff } from '../upgrade/state.js';
import { RemoteSession } from './remote.js';
import { commandReceipt } from './results.js';
import { parseFlags, parseLine, splitText, toArgv } from '../arguments.js';
import { OrgTreeApp } from './OrgTreeApp.js';
import { TuiStreamStore, type TuiStreamStoreOptions, type TuiViewState } from './stream-store.js';

export interface StartOrgTreeTuiOptions {
  readonly socketPath: string;
  readonly mouse?: boolean;
  readonly control?: TerminalControl;
  readonly selfDevRoot?: string;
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

/** Classifies whether a persistent event requires a full snapshot refresh, a scheduler status refresh, or neither. */
export function classifyTuiEventRefresh(eventType: string): 'snapshot' | 'status' | 'none' {
  if (
    eventType.startsWith('worktree.') ||
    eventType.startsWith('upgrade.') ||
    eventType.startsWith('org.') ||
    eventType.startsWith('model.') ||
    eventType === 'resource.changed' ||
    eventType === 'turn.message_final' ||
    eventType === 'task.checked' ||
    eventType === 'task.evidence_linked' ||
    eventType === 'wave.status_changed' ||
    eventType === 'turn.started' ||
    eventType === 'task.created' ||
    eventType === 'task.updated' ||
    eventType === 'turn.terminal'
  ) {
    return 'snapshot';
  }
  if (
    eventType === 'reconciliation.required' ||
    eventType === 'reconciliation.completed' ||
    eventType === 'reconciliation.evidence_updated'
  ) {
    return 'status';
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
  let initialSnapshotSeq = 0;
  const historyCursorByAgent = new Map<string, number>();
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
      } else if (refresh === 'status') {
        scheduleStatusRefresh();
      }
    },
    onCatchupSettled: () => scheduleStatusRefresh(),
  });

  const attached = await client.attach(
    {
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.fromSeq !== undefined ? { fromSeq: options.fromSeq } : {}),
      view: 'tui',
      includeTransientDeltas: true,
      subscribe: true,
    },
    {
      onPersistentEvent: (ev) => orderedStream.onLiveEvent(ev),
      onTransientDelta: (delta) => store?.ingestTransientDelta(delta),
      onCatchupRequired: (info) => orderedStream.onCatchupRequired(info),
    },
  );

  store = new TuiStreamStore(attached.snapshot, options.storeOptions);
  initialSnapshotSeq = attached.snapshot.snapshotSeq;
  orderedStream.initialize(attached.snapshot.snapshotSeq, attached.missedEvents);
  store.start();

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

  const handleLoadHistoryPage = (agentId: string) => {
    const currentCursor = historyCursorByAgent.get(agentId) ?? initialSnapshotSeq;
    if (currentCursor <= 1) { store?.note(agentId, '没有更早的记录'); return; }
    const upToSeq = currentCursor;
    const afterSeq = Math.max(0, upToSeq - 100);
    historyCursorByAgent.set(agentId, afterSeq);
    void client
      .getEventsPage({
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
        afterSeq,
        upToSeq,
        limit: 100,
      })
      .then((page) => {
        store?.prependHistoryEvents(agentId, page.events);
      })
      .catch((error: Error) => {
        historyCursorByAgent.set(agentId, currentCursor);
        if (!closed) store?.note(agentId, '加载历史失败 · ' + error.message);
      });
  };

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

  const onLine = async (text: string, focused: string | null) => {
    if (!store || !text.trim()) return false;
    const command = text.trim();
    const target = focused ?? 'chief';
    const args = command.startsWith('/') ? parseLine(command.slice(1)) : ['auto', '--', command];
    if (['tui', 'daemon', 'attach', 'init'].includes(args[0] ?? '') || !args.length) {
      store.note(target, '请输入 /help 查看工作区命令');
      return false;
    }
    parseFlags(splitText(args).head); // refuse a mistyped option before anything is sent
    const result = await remote.perform(args, target);
    if (result.ok && result.message && !result.message.startsWith('任务已完成，未升级')) store.note(target, result.message);
    return result.ok;
  };
  const execute = async (args: string[], target: string) => {
    if (!store || closed) return { ok: false };
    let delivered = false;
    let failure: string | undefined;
    let intervention = false;
    let waveReceipt = false;
    let feedback: string | undefined;
    const output = (value: string) => { if (!closed) store?.note(target, value.trimEnd()); };
    const auto = args[0] === 'auto';
    const code = await runCli(toArgv(args, [...(auto ? ['--json'] : []), '--socket', options.socketPath,
      '--workspace', store.getViewState().workspaceId]), {
      signal: foreground.signal,
      onResult: summary => {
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
        const receipt = commandReceipt(args, value, target);
        if (intervention) feedback = receipt;
        else if (receipt && !closed) store?.note(target, receipt, waveReceipt);
      },
      stderr: output,
    });
    scheduleSnapshotRefresh();
    return { ok: code === 0, delivered, message: code === 0 ? feedback : failure };
  };

  const remote = new RemoteSession(store, client, execute, undefined, options.selfDevRoot);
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
