import { join } from 'node:path';
import React from 'react';
import { renderToString } from 'ink';
import { AgoraDaemonClient } from '@agora/daemon';
import { WorkspaceSnapshotSchema } from '@agora/protocol';
import { TuiStreamStore, OrgTreeApp } from '../tui/index.js';
import { homePath, versionOf } from './state.js';

// Run inside the proposed release. Loading its client, validating the live
// databases and rendering the TUI must succeed before it can dispatch a turn.
const client = new AgoraDaemonClient(join(homePath(), 'daemon.sock'));
try {
  await client.connect();
  const ping = await client.request<{ staged?: string; release?: string; workspaces: string[] }>('daemon.ping');
  if (!ping.staged || ping.staged !== process.argv[2] || ping.release !== versionOf())
    throw new Error('Wrong daemon');
  for (const id of ping.workspaces) {
    const snapshot = WorkspaceSnapshotSchema.parse(await client.getSnapshot(id));
    if (snapshot.workspaceId !== id) throw new Error('Workspace identity mismatch');
    const store = new TuiStreamStore(snapshot);
    const output = renderToString(React.createElement(OrgTreeApp, { store }), { columns: 100 });
    if (!output.includes('AGORA')) throw new Error('No TUI frame');
    store.stop();
  }
} finally {
  client.close();
}
