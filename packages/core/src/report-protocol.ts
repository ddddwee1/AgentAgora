import { AssessmentSchema, type Assessment } from '@agora/protocol';

export const completionLine = (id: string) => '[[agora:done:' + id + ']]';

// Earlier releases asked for lines of this kind after a report. Reports from then still hold some.
const retired = /^ {0,3}\[\[agora:lesson\]\][ \t]*\{/;

class Fences {
  private open?: string;
  inCode(line: string) {
    const run = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!run) return !!this.open;
    if (!this.open) this.open = run;
    else if (run.startsWith(this.open) && line.trim() === run) this.open = undefined;
    return true;
  }
}

function completion(line: string, marker: string, review: boolean) {
  if (line === marker) return {};
  const prefix = marker.slice(0,-2) + '|';
  // Some engines append the assessment to the entire marker instead of inserting it before ]].
  const flags = line.startsWith(prefix) && line.endsWith(']]') ? line.slice(prefix.length,-2)
    : line.startsWith(marker + '|') ? line.slice(marker.length + 1) : undefined;
  if (!flags) return;
  const tokens = flags.split(',');
  const local = review && tokens.includes('local_passed');
  const parsed = AssessmentSchema.array().nonempty().safeParse(
    local ? tokens.map(t => t === 'local_passed' ? 'unverified' : t) : tokens);
  if (parsed.success) return { assessment: [...new Set(parsed.data)], localPassed: local && !tokens.includes('passed') };
}

interface Report {
  text: string;
  confirmed: boolean;
  assessment?: Assessment[];
  localPassed?: boolean;
}

/** Split once before clipping, delivery or persistence. Only the actual last line can confirm this task, and metadata alone
 * is never a report. A discussion or a fenced example of the protocol stays visible. */
export function parseReport(raw: string, taskId: string, review = false): Report {
  if (!raw.includes('[[agora:')) return { text: raw, confirmed: false };
  const lines = raw.trimEnd().split('\n');
  const fences = new Fences();
  let done: ReturnType<typeof completion>;
  const body = lines.filter((line, i) => {
    if (fences.inCode(line)) return true;
    if (retired.test(line)) return false;
    if (i === lines.length - 1) done = completion(line, completionLine(taskId), review);
    return !done;
  });
  const text = body.length < lines.length ? body.join('\n').trimEnd() : raw;
  return done && text ? { text, confirmed: true, ...done } : { text, confirmed: false };
}

// Older workspaces stored protocol lines in both events and delivery evidence.
// Project the same body on read without editing the original records.
export function visibleReport(text: string, taskId: unknown) {
  return typeof taskId === 'string' && text.includes('[[agora:') ? parseReport(text, taskId, true).text : text;
}

/** Forwards ordinary text at once. What may be the start of the completion line is held until it can be told apart. */
export class ReportDeltas {
  private readonly fences = new Fences();
  private readonly marker: string;
  private pending = '';
  private mode: 'start' | 'pass' | 'hide' = 'start';

  constructor(taskId: string) {
    this.marker = completionLine(taskId);
  }

  push(delta: string) {
    let output = '';
    for (const part of delta.split(/(?<=\n)/)) {
      const line = this.pending + part;
      this.pending = '';
      const end = part.endsWith('\n');
      if (this.mode === 'start') {
        if (!end && (/^ {0,3}(`+|~+)[ \t]*\r?$/.test(line) || this.marker.startsWith(line))) {
          this.pending = line;
          continue;
        }
        const done = line.trimEnd() === this.marker || line.startsWith(this.marker + '|') ||
          line.startsWith(this.marker.slice(0,-2) + '|');
        this.mode = !this.fences.inCode(line) && done ? 'hide' : 'pass';
      }
      if (this.mode === 'pass') output += line;
      if (end) this.mode = 'start';
    }
    return output;
  }
}
