import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * The command line of a process, or undefined when the system does not tell. Linux tells it in /proc, also where `ps` is
 * not installed. One that has ended and only waits for its parent has an empty one there.
 */
export function commandLine(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8').replaceAll('\0', ' '); } catch { return undefined; }
  }
  const { status, stdout } = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  return status === 0 && stdout.trim() ? stdout : undefined;
}

/** The command lines of everything that runs. Undefined when the processes could not be listed. */
export function commandLines(): string[] | undefined {
  if (process.platform === 'linux') {
    try { return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map((pid) => commandLine(Number(pid)) ?? ''); }
    catch { return undefined; }
  }
  const { status, stdout, error } = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 << 20 });
  return error || status !== 0 ? undefined : stdout.split('\n');
}
