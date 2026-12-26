import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export interface ProcessEntry {
  readonly pid: number;
  readonly parent: number;
  readonly started: string;
}

async function processes(): Promise<ProcessEntry[]> {
  const { stdout } = await promisify(execFile)('ps', ['-axo', 'pid=,ppid=,lstart='], {
    env: { ...process.env, LC_ALL: 'C' }, timeout: 3000, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), started: match[3]! }] : [];
  });
}

/** Everything running below a process. Null when the processes could not be listed. */
export async function descendants(pid: number): Promise<ProcessEntry[] | null> {
  // Without a list nothing below the process is known. The caller hears that, and decides.
  const all = await processes().catch(() => null);
  if (!all) return null;
  const found: ProcessEntry[] = [];
  const parents = new Set([pid]);
  for (let size = 0; size !== parents.size;) {
    size = parents.size;
    for (const entry of all) {
      if (parents.has(entry.parent) && !parents.has(entry.pid)) {
        parents.add(entry.pid);
        found.push(entry);
      }
    }
  }
  return found;
}

/**
 * End what survived its parent. The start time keeps a reused PID safe.
 * SIGTERM comes first, because Git removes its index.lock only then. False when something may still be running.
 */
export async function killSurvivors(entries: readonly ProcessEntry[]): Promise<boolean> {
  let left = entries;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!left.length) return true;
    // Without a list nothing can be stopped for sure. The caller hears that, and decides.
    const all = await processes().catch(() => null);
    if (!all) return false;
    const started = new Map(all.map((entry) => [entry.pid, entry.started]));
    left = left.filter((entry) => started.get(entry.pid) === entry.started);
    for (const { pid } of left) send(pid, signal);
    for (let wait = 0; wait < 1000 && left.some(({ pid }) => send(pid, 0)); wait += 25) await delay(25);
    left = left.filter(({ pid }) => send(pid, 0));
  }
  return !left.length;
}

function send(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    // Another user's process, for example one started with sudo, is still there.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
