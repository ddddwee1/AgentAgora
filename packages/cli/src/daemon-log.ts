import { closeSync, copyFileSync, existsSync, fstatSync, ftruncateSync, lstatSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { type LogEntry, type LogSink, parseLog } from '@agora/protocol';

/** daemon.log grows to this size, then moves to daemon.log.1. Two old files stay: at most three in all. */
export const LOG_LIMIT = 5 * 1024 * 1024;
export const LOG_OLD = 2;

function shift(path: string, old: number) {
  rmSync(path + '.' + old, { force: true });
  for (let n = old - 1; n >= 1; n--) if (existsSync(path + '.' + n)) renameSync(path + '.' + n, path + '.' + (n + 1));
}

/**
 * Before a Daemon opens the file: a full one moves aside. A link stays as the user made it: moved aside, it would leave a
 * new file in its place.
 */
export function rotateLog(path: string, limit = LOG_LIMIT, old = LOG_OLD): void {
  const seen = lstatSync(path, { throwIfNoEntry: false });
  if (!seen?.isFile() || seen.size < limit) return;
  shift(path, old);
  renameSync(path, path + '.1');
}

/**
 * The file that a running Daemon writes to as its error output. The descriptor stays on the file whatever its name, so
 * the file is copied aside and then emptied in place. Opened for appending, the descriptor goes on at its new end.
 */
export function rotateOpenLog(path: string, fd: number, limit = LOG_LIMIT, old = LOG_OLD): void {
  const out = fstatSync(fd);
  if (out.size < limit) return;
  // Only while the name still leads to this very file. Renamed meanwhile, the copy would take another file's content
  // and the emptying lose this one's; then the file grows on until the Daemon starts again.
  const named = lstatSync(path, { throwIfNoEntry: false });
  if (!named?.isFile() || named.ino !== out.ino || named.dev !== out.dev) return;
  shift(path, old);
  copyFileSync(path, path + '.1');
  ftruncateSync(fd, 0);
}

/** Where the Daemon's entries go: its error output, which startLocalDaemon points at daemon.log. */
export function daemonLogSink(path: string, fd = 2, limit = LOG_LIMIT): LogSink {
  // Only that very file is rotated. Started by hand, the output can be a terminal or a pipe.
  let rotating = false;
  try {
    const out = fstatSync(fd), file = statSync(path);
    rotating = out.isFile() && out.ino === file.ino && out.dev === file.dev;
  } catch { /* No log file: entries go to the output as they are. */ }
  return (line) => {
    writeSync(fd, line + '\n');
    if (rotating) rotateOpenLog(path, fd, limit);
  };
}

/** Reads at most the last `bytes` of a file, from the start of a line. */
function tail(path: string, bytes: number): string[] {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return []; } // Not there: nothing logged.
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    closeSync(fd);
  }
}

export interface LogSummary {
  readonly errors: number;
  readonly warnings: number;
  /** The latest entry of each kind, newest first. */
  readonly latest: readonly LogEntry[];
}

/** Warnings and errors since `since`, from daemon.log and the file before it. */
export function recentProblems(path: string, since: number, kinds = 5): LogSummary {
  const entries = [...tail(path + '.1', 2 * 1024 * 1024), ...tail(path, 2 * 1024 * 1024)]
    .map(parseLog).filter((entry): entry is LogEntry => !!entry && entry.at >= since && entry.level !== 'info');
  const latest = new Map<string, LogEntry>();
  for (const entry of entries.reverse()) {
    const key = entry.level + ' ' + entry.area + ' ' + entry.message.split(' · ')[0];
    if (!latest.has(key)) latest.set(key, entry);
  }
  return {
    errors: entries.filter((entry) => entry.level === 'error').length,
    warnings: entries.filter((entry) => entry.level === 'warn').length,
    latest: [...latest.values()].slice(0, kinds),
  };
}
