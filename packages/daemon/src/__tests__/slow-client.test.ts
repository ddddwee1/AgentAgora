import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AgoraOrchestrator } from '@agora/core';
import { AgoraDaemonClient } from '../daemon-client.js';
import { AgoraDaemonServer } from '../daemon-server.js';

it('tells a client that reads too slowly to fetch what it missed, and loses, repeats or reorders nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agora-slow-'));
  const org = new AgoraOrchestrator({ workspaceId: 'slow', dbPath: join(dir, 'state.sqlite'), providers: {} });
  const daemon = new AgoraDaemonServer({ socketPath: join(dir, 'api.sock'),
    slowClientDeltaDropHighWaterBytes: 32 * 1024, slowClientPersistentCatchupHighWaterBytes: 64 * 1024 });
  daemon.registerWorkspace(org);
  await daemon.start();
  const client = new AgoraDaemonClient(join(dir, 'api.sock'));
  const seen: string[] = [];
  const stream = client.createOrderedEventStream({ workspaceId: 'slow',
    onEvent: (ev) => { if (ev.eventType === 'turn.terminal') seen.push(String(ev.payload.turnId)); } });
  onTestFinished(async () => {
    stream.close();
    client.close();
    await daemon.stop();
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const { snapshot, missedEvents } = await client.attach({ workspaceId: 'slow' },
    { onPersistentEvent: stream.onLiveEvent, onCatchupRequired: stream.onCatchupRequired });
  stream.initialize(snapshot.snapshotSeq, missedEvents);
  const end = (turnId: string, finalText = '') => org.store.appendEvent('turn.terminal', { turnId, agentId: 'w', terminalType: 'turn.completed', finalText });
  // Far more than the socket takes while the client cannot read.
  const burst = Array.from({ length: 96 }, (_, i) => 't' + i);
  for (const turnId of burst) end(turnId, 'x'.repeat(8192));
  await vi.waitFor(() => expect(seen).toEqual(burst), { timeout: 5000 });
  expect(daemon.getSlowClientTelemetry()).toMatchObject({ catchupNotificationsSent: 1 });
  // Afterwards events come as they happen again.
  end('next');
  await vi.waitFor(() => expect(seen).toEqual([...burst, 'next']));
});
