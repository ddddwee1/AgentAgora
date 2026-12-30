import { AssessmentSchema, type Assessment } from '@agora/protocol';

export const completionLine = (id: string) => '[[agora:done:' + id + ']]';

// Earlier releases asked for lines of this kind after a report. Reports from then still hold some.
const retired = /^ {0,3}\[\[agora:lesson\]\][ \t]*\{/;

class Fences {
  private open?: string;
  get inside() { return !!this.open; }
  inCode(line: string) {
    const run = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!run) return this.inside;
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

// A sentence ending is also a boundary. Chinese prose often omits the space
// before the marker. Keep identifiers, inline code and ordinary brackets intact.
const boundary = /[\s。！？.!?]$/;
function finalToken(text: string) {
  const token = /\[{1,2}[^\s[]*$/.exec(text);
  if (token && (!token.index || boundary.test(text.slice(0,token.index)))) return token[0];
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
  const body: string[] = [];
  for (let [i, line] of lines.entries()) {
    const code = fences.inCode(line);
    if (!code && retired.test(line)) continue;
    if (!code && i === lines.length - 1) {
      const token = finalToken(line);
      // Indentation alone must not turn a code example into a confirmation.
      if (token && (token === line || line.slice(0, -token.length).trim())) {
        done = completion(token, completionLine(taskId), review);
        if (done) line = line.slice(0, -token.length);
      }
    }
    body.push(line);
  }
  const text = done || body.length < lines.length ? body.join('\n').trimEnd() : raw;
  return done && text ? { text, confirmed: true, ...done } : { text, confirmed: false };
}

// Older workspaces stored protocol lines in both events and delivery evidence.
// Project the same body on read without editing the original records.
export function visibleReport(text: string, taskId: unknown) {
  return typeof taskId === 'string' && text.includes('[[agora:') ? parseReport(text, taskId, true).text : text;
}

/** Hold only a possible final token. Further prose, even on a later line, makes it visible again. */
export class ReportDeltas {
  private readonly fences = new Fences();
  private readonly marker: string;
  private pending = '';
  private prefix: string | undefined = '';
  private position: 'start' | 'indent' | 'word' | 'gap' | 'code' = 'start';

  constructor(taskId: string, private readonly review = false) {
    this.marker = completionLine(taskId);
  }

  private advance(text: string) {
    if (!text) return;
    for (const part of text.split(/(?<=\n)/)) {
      if (this.prefix !== undefined) {
        const line = this.prefix + part;
        // A fence can span chunks. Forward its characters now but decide its effect only once.
        if (!part.endsWith('\n') && /^ {0,3}(?:`{1,2}|~{1,2}|(?:`{3,}|~{3,})[ \t]*\r?)?$/.test(line)) {
          this.prefix = line;
          this.position = line.trim() ? 'word' : 'indent';
          continue;
        }
        if (this.fences.inCode(line)) this.position = 'code';
        this.prefix = undefined;
      }
      if (part.endsWith('\n')) {
        this.prefix = '';
        this.position = this.fences.inside ? 'code' : 'start';
      } else if (this.position !== 'code') {
        if (part.trim()) this.position = 'word';
        if (boundary.test(part)) this.position = this.position === 'word' || this.position === 'gap' ? 'gap' : 'indent';
      }
    }
  }

  private possible(token: string) {
    if (this.marker.startsWith(token)) return true;
    const inside = this.marker.slice(0, -2) + '|';
    const prefix = token.startsWith(inside) ? inside : this.marker + '|';
    if (!token.startsWith(prefix)) return false;
    const flags = token.slice(prefix.length);
    if (flags.includes(']')) return prefix === inside &&
      !!completion(token.endsWith(']]') ? token : token + ']', this.marker, this.review);
    const words = flags.split(',');
    const last = words.pop()!;
    const options: string[] = this.review ? [...AssessmentSchema.options, 'local_passed'] : AssessmentSchema.options;
    return words.every(w => options.includes(w)) && options.some(w => w.startsWith(last));
  }

  push(delta: string) {
    const text = this.pending + delta;
    this.pending = '';
    const trimmed = text.trimEnd();
    const token = finalToken(trimmed);
    if (token && (text === trimmed ? this.possible(token) : completion(token, this.marker, this.review))) {
      const before = trimmed.slice(0, -token.length);
      this.advance(before);
      if (this.position === 'start' || this.position === 'gap') {
        this.pending = text.slice(before.length);
        return before;
      }
      this.advance(text.slice(before.length));
    } else this.advance(text);
    return text;
  }
}
