import { AssessmentSchema, type Assessment } from '@agora/protocol';

export const lessonMarker = '[[agora:lesson]]';
export const lessonLimit = 7;
export const completionLine = (id: string) => '[[agora:done:' + id + ']]';

// Only standalone metadata lines are reserved. A discussion or a fenced example
// of the protocol must remain visible and must never become a lesson.
function lessonLine(line: string) {
  const content = line.replace(/^ {1,3}/, '');
  if (content.startsWith(lessonMarker) && /^[ \t]*\{/.test(content.slice(lessonMarker.length))) return content;
}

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
  lessons: string[];
  confirmed: boolean;
  assessment?: Assessment[];
  localPassed?: boolean;
}

/** Split once before clipping, delivery or persistence. Only the actual last line
 * can confirm this task, and metadata alone is never a report. */
export function parseReport(raw: string, taskId: string, review = false): Report {
  const lessons: string[] = [];
  if (!raw.includes('[[agora:')) return {text: raw, lessons, confirmed: false};
  const lines = raw.trimEnd().split('\n');
  const body: string[] = [];
  const fences = new Fences();
  let done: ReturnType<typeof completion>;
  for (const [i, line] of lines.entries()) {
    if (!fences.inCode(line)) {
      const lesson = lessonLine(line);
      if (lesson) {
        if (lessons.length < lessonLimit) lessons.push(lesson.trimEnd());
        continue;
      }
      if (i === lines.length - 1) {
        done = completion(line, completionLine(taskId), review);
        if (done) continue;
      }
    }
    body.push(line);
  }
  const text = done || lessons.length ? body.join('\n').trimEnd() : raw;
  if (done && text) return { text, lessons, confirmed: true, ...done };
  return { text, lessons, confirmed: false };
}

// Older workspaces stored protocol lines in both events and delivery evidence.
// Project the same body on read without editing the original records.
export function visibleReport(text: string, taskId: unknown) {
  return typeof taskId === 'string' && text.includes('[[agora:') ? parseReport(text, taskId, true).text : text;
}

/** Forward ordinary text immediately. Hold a possible control prefix across
 * deltas, then drop the rest of that line without buffering the JSON. */
export class ReportDeltas {
  private readonly fences = new Fences();
  private readonly marker: string;
  private pending = '';
  private mode: 'start' | 'pass' | 'hide' = 'start';

  constructor(taskId: string) {
    this.marker = completionLine(taskId);
  }

  private incomplete(line: string) {
    if (/^ {0,3}(`+|~+)[ \t]*\r?$/.test(line)) return true;
    const content = line.replace(/^ {1,3}/, '');
    return lessonMarker.startsWith(content) ||
      (content.startsWith(lessonMarker) && !content.slice(lessonMarker.length).trim()) ||
      this.marker.startsWith(line);
  }

  push(delta: string) {
    let output = '';
    for (const part of delta.split(/(?<=\n)/)) {
      const line = this.pending + part;
      this.pending = '';
      const end = part.endsWith('\n');
      if (this.mode === 'start') {
        if (!end && this.incomplete(line)) {
          this.pending = line;
          continue;
        }
        const done = line.trimEnd() === this.marker || line.startsWith(this.marker + '|') ||
          line.startsWith(this.marker.slice(0,-2) + '|');
        this.mode = !this.fences.inCode(line) && (lessonLine(line) || done) ? 'hide' : 'pass';
      }
      if (this.mode === 'pass') output += line;
      if (end) this.mode = 'start';
    }
    return output;
  }
}
