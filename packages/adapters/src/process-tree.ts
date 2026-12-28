import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export interface ProcessEntry {
  readonly pid: number;
  readonly parent: number;
  readonly started: string;
}

async function processes(): Promise<ProcessEntry[]> {
  if (process.platform === 'linux') return linuxProcesses();
  const { stdout } = await promisify(execFile)('ps', ['-axo', 'pid=,ppid=,lstart='], {
    env: { ...process.env, LC_ALL: 'C' }, timeout: 3000, maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), started: match[3]! }] : [];
  });
}

/**
 * From the kernel itself. `ps` works out a start time from the clock, and that moves when the clock is set, as after a
 * suspended WSL. It would then take a process for another one with the same number. The ticks since the start never change.
 */
async function linuxProcesses(): Promise<ProcessEntry[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const entries = await Promise.all(pids.map(async (pid) => {
    // A process that has ended since has no file any more.
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
    // The second field is the name of the program, in parentheses, and may hold spaces and parentheses itself.
    const [state, parent, ...rest] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // One that has ended and only waits for its parent to notice runs nothing.
    return !stat || state === 'Z' || state === 'X' ? [] : [{ pid: Number(pid), parent: Number(parent), started: rest[17]! }];
  }));
  return entries.flat();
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

/** Those that still run. Null when the processes could not be listed. The start time keeps a reused PID safe. */
async function running(entries: readonly ProcessEntry[]): Promise<ProcessEntry[] | null> {
  if (!entries.length) return [];
  const all = await processes().catch(() => null);
  const started = all && new Map(all.map((entry) => [entry.pid, entry.started]));
  return started && entries.filter((entry) => started.get(entry.pid) === entry.started);
}

/**
 * End what survived its parent.
 * SIGTERM comes first, because Git removes its index.lock only then. False when something may still be running.
 */
export async function killSurvivors(entries: readonly ProcessEntry[]): Promise<boolean> {
  let left = await running(entries);
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    // Without a list nothing can be stopped for sure. The caller hears that, and decides.
    if (!left?.length) break;
    for (const { pid } of left) send(pid, signal);
    for (let wait = 0; wait < 1000 && left.some(({ pid }) => send(pid, 0)); wait += 25) await delay(25);
    left = await running(left.filter(({ pid }) => send(pid, 0)));
  }
  return left?.length === 0;
}

function send(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    // Another user's process, for example one started with sudo, is still there.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
