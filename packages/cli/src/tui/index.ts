import React from 'react';
import { render, type Instance } from 'ink';
import { AgoraDaemonClient } from '@agora/daemon';
import { runCli } from '../commands.js';
import { RemoteSession } from './remote.js';
import { commandReceipt } from './results.js';
import { OrgTreeApp } from './OrgTreeApp.js';
import { TuiStreamStore, type TuiStreamStoreOptions, type TuiViewState } from './stream-store.js';

export * from './text-width.js';
export * from './stream-store.js';
export * from './OrgTreeApp.js';

export interface StartOrgTreeTuiOptions {
  readonly socketPath: string;
  readonly mouse?: boolean;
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

/**
 * Launches the Org-Tree Interactive Ink TUI connected over Daemon Unix Socket.
 * Uses bounded 2-lane backpressure (priority lane for approvals/keys/terminals + 30 fps coalesced transient deltas).
 */
export async function startOrgTreeTui(options: StartOrgTreeTuiOptions): Promise<RunningOrgTreeTui> {
  const client = new AgoraDaemonClient(options.socketPath);
  await client.connect();

  let store: TuiStreamStore | null = null;
  let initialSnapshotSeq = 0;
  const historyCursorByAgent = new Map<string, number>();
  let closed = false;
  let statusRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let snapshotRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleStatusRefresh = () => {
    if (closed || statusRefreshTimer) return;
    statusRefreshTimer = setTimeout(() => {
      statusRefreshTimer = null;
      if (closed) return;
      void client
        .getStatus(options.workspaceId)
        .then((res) => {
          if (!closed) store?.applySchedulerStatus(res.status);
        })
        .catch(() => {});
    }, 10);
    statusRefreshTimer.unref();
  };

  const scheduleSnapshotRefresh = () => {
    if (closed || snapshotRefreshTimer) return;
    snapshotRefreshTimer = setTimeout(() => {
      snapshotRefreshTimer = null;
      if (closed) return;
      void client
        .getSnapshot(options.workspaceId)
        .then((snap) => {
          if (!closed) store?.mergeAuthoritativeSnapshot(snap);
        })
        .catch(() => {});
    }, 10);
    snapshotRefreshTimer.unref();
  };

  const orderedStream = client.createOrderedEventStream({
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    pageSize: 8,
    onEvent: (ev) => {
      store?.ingestPersistentEvent(ev);
      if (ev.eventType.startsWith('org.') || ev.eventType.startsWith('model.') ||
        ev.eventType === 'task.created' || ev.eventType === 'task.updated' || ev.eventType === 'turn.terminal') {
        scheduleSnapshotRefresh();
      } else if (
        ev.eventType === 'reconciliation.required' ||
        ev.eventType === 'reconciliation.resolved'
      ) {
        scheduleStatusRefresh();
      }
    },
    onCatchupSettled: () => scheduleStatusRefresh(),
  });

  const attached = await client.attach(
    {
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.fromSeq !== undefined ? { fromSeq: options.fromSeq } : {}),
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
    remote.disable();
    foreground.abort();
    if (statusRefreshTimer) {
      clearTimeout(statusRefreshTimer);
      statusRefreshTimer = null;
    }
    if (snapshotRefreshTimer) {
      clearTimeout(snapshotRefreshTimer);
      snapshotRefreshTimer = null;
    }
    store?.stop();
    orderedStream.close();
    client.close();
  };

  const onLine = async (text: string, focused: string | null) => {
    if (!store || !text.trim()) return false;
    const command = text.trim();
    const target = focused ?? 'chief';
    const args = command.startsWith('/') ? command.slice(1).match(/"[^"]*"|'[^']*'|[^\s]+/g)
      ?.map(s => s.replace(/^(['"])(.*)\1$/, '$2')) ?? [] : ['auto', command];
    if (['tui', 'daemon', 'attach', 'init'].includes(args[0] ?? '') || !args.length) {
      store.note(target, '请输入 /help 查看工作区命令');
      return false;
    }
    return execute(args, target);
  };
  const execute = async (args: string[], target: string) => {
    if (!store || closed) return false;
    const output = (value: string) => { if (!closed) store?.note(target, value.trimEnd()); };
    const auto = args[0] === 'auto' || args[0] === 'chat';
    const code = await runCli([...args, ...(auto ? ['--json'] : []), '--socket', options.socketPath,
      '--workspace', store.getViewState().workspaceId], {
      signal: foreground.signal,
      stdout: value => {
        const receipt = commandReceipt(args, value);
        if (receipt) output(receipt);
      },
      stderr: output,
    });
    scheduleSnapshotRefresh();
    return code === 0;
  };

  const remote = new RemoteSession(store, client, execute);
  const terminal = !!(options.stdin ?? process.stdin).isTTY && !!(options.stdout ?? process.stdout).isTTY &&
    process.env.TERM !== 'dumb';
  const ink = render(
    React.createElement(OrgTreeApp, {
      store,
      remote,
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
