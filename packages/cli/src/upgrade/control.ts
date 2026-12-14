import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  homePath,
  inProgress,
  liveUpgrade,
  lockPath,
  readProgress,
  releaseRoot,
  type UpgradeProgress,
} from './state.js';
import type { UpgradeInput } from './prepare.js';

export function acquireLock() {
  const path = lockPath();
  mkdirSync(homePath(), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    if (liveUpgrade()) throw new Error('已有升级在运行');
    unlinkSync(path);
  }
  writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
}

export async function launchUpgrade(input: UpgradeInput): Promise<string> {
  const id = randomUUID();
  const worker = fork(join(releaseRoot, 'dist/upgrade/worker.js'), [id, JSON.stringify(input)], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    detached: true,
    execArgv: [],
  });
  await new Promise<void>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('升级进程未启动')));
    worker.once('message', (result: { error?: string }) =>
      result.error ? reject(new Error(result.error)) : resolve(),
    );
  });
  // A detached child still owns a referenced IPC pipe until both event loops
  // process the disconnect. A synchronous build must not pin its caller.
  worker.channel?.unref();
  worker.unref();
  return id;
}

export async function followUpgrade(id: string, output: (text: string) => void) {
  let previous: UpgradeProgress | undefined;
  for (;;) {
    const state = readProgress();
    if (!state || state.id !== id) throw new Error('升级记录已变化，请检查 agora upgrade status');
    if (state.message !== previous?.message) output(state.message + '\n');
    if (!inProgress(state)) return state.phase === 'done' ? 0 : 1;
    if (!existsSync(lockPath())) throw new Error('升级进程中断');
    previous = state;
    await sleep(250);
  }
}
