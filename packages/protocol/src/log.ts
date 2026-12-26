// Problems that do not stop the work at hand but must not go unseen either, such as a session that would not close.
// The Daemon writes them to daemon.log and `agora doctor` sums them up. Without a sink they go nowhere: tests, and
// commands whose output is the terminal, stay quiet.

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  readonly at: number;
  readonly level: LogLevel;
  readonly area: string;
  readonly message: string;
  /** How many more like it were left out before this one. */
  readonly repeated?: number;
}

export type LogSink = (line: string, entry: LogEntry) => void;

let sink: LogSink | undefined;
let clock = () => Date.now();
// The same problem can come many times a second, a broken session on each try. Each kind gets a few lines a minute.
const window = 60_000, burst = 5;
const seen = new Map<string, { since: number; count: number; left: number }>();

/** Where entries go from now on. None: nowhere. */
export function setLogSink(next: LogSink | undefined, now: () => number = Date.now): void {
  sink = next;
  clock = now;
  seen.clear();
}

/** What a failure says, on one line: its message and code, without the stack. */
export function describeError(error: unknown): string {
  try {
    if (!(error instanceof Error)) return String(error);
    const code = (error as { code?: unknown }).code;
    return error.message + (typeof code === 'string' && !error.message.includes(code) ? ' (' + code + ')' : '');
  } catch {
    return '无法描述的错误'; // A value without a text form, or one whose form throws: the log must not fail for it.
  }
}

const levels: Record<LogLevel, string> = { info: 'INFO', warn: 'WARN', error: 'ERROR' };

export function formatLog(entry: LogEntry): string {
  const text = (entry.message + (entry.repeated ? ' · 此前一分钟内另有 ' + entry.repeated + ' 次' : '')).replace(/\s*\n\s*/g, ' ⏎ ');
  return new Date(entry.at).toISOString() + ' ' + levels[entry.level] + ' [' + entry.area + '] ' + text;
}

const pattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (INFO|WARN|ERROR) \[([^\]]+)\] (.*)$/;

/** An entry written by formatLog. Other lines in the file, such as a crash, are not entries. */
export function parseLog(line: string): LogEntry | undefined {
  const match = pattern.exec(line);
  if (!match) return undefined;
  const level = (Object.keys(levels) as LogLevel[]).find((key) => levels[key] === match[2])!;
  return { at: Date.parse(match[1]!), level, area: match[3]!, message: match[4]! };
}

/**
 * Writes an entry. `kind`, when given, says which entries count as the same problem for the limit; by default that is
 * the area and the message.
 */
export function log(level: LogLevel, area: string, message: string, kind = message): void {
  if (!sink) return;
  const at = clock(), key = level + ' ' + area + ' ' + kind;
  let mark = seen.get(key);
  if (!mark || at - mark.since >= window) {
    const left = mark?.left ?? 0;
    mark = { since: at, count: 0, left: 0 };
    seen.set(key, mark);
    if (seen.size > 1000) for (const [name, other] of seen) if (at - other.since >= window) seen.delete(name);
    write({ at, level, area, message, ...(left ? { repeated: left } : {}) });
    mark.count++;
    return;
  }
  if (mark.count >= burst) { mark.left++; return; }
  mark.count++;
  write({ at, level, area, message });
}

function write(entry: LogEntry) {
  try {
    sink?.(formatLog(entry), entry);
  } catch {
    // Nowhere is left to report that the log itself failed. The work goes on.
  }
}

/**
 * For a promise whose failure leaves nothing to do here, but should be known: a session that would not close, a turn
 * that would not stop. `what` says what did not happen.
 */
export function logFailure(area: string, what: string, level: LogLevel = 'warn'): (error: unknown) => void {
  return (error) => log(level, area, what + ' · ' + describeError(error), what);
}
