import type { Task } from '@agora/protocol';
import { randomUUID } from 'node:crypto';

const finished = new Set(['succeeded', 'failed', 'cancelled', 'superseded_by_quorum', 'timed_out', 'budget_exhausted']);
const size = 200;
const chunk = 192 * 1024;

export function *stateFrames(viewer: string, body: object): Generator<string> {
  const frame = JSON.stringify({ type: 'state', viewer, body });
  if (Buffer.byteLength(frame) <= 990000) {
    yield frame;
    return;
  }
  const bytes = Buffer.from(JSON.stringify(body));
  const id = randomUUID();
  const total = Math.ceil(bytes.length / chunk);
  for (let index = 0; index < total; index++) {
    const data = bytes.toString('base64', index * chunk, (index + 1) * chunk);
    yield JSON.stringify({ type: 'state', viewer, body: { part: { id, index, total, data } } });
  }
}

// The relay never holds the task history. Each viewer has a cursor over its
// last published task snapshot and at most one frame in flight.
export class RemoteView {
  private source?: readonly Task[];
  private tasks: readonly Task[] = [];
  private taskSeq = 0;
  private visible = size;
  private needsSync = true;
  get pending() { return this.needsSync || !!this.sending; }
  private previous = new Map<string, string>();
  private revision = 0;
  private sending?: Generator<string>;
  constructor(public agent: string, private readonly incremental: boolean) {}

  expand(seq?: number, before?: number) {
    if (!this.incremental || seq !== this.taskSeq || before !== this.visible) return false;
    this.visible += size;
    this.needsSync = true;
    return true;
  }

  next(viewer: string, current: Record<string, unknown>, tasks: readonly Task[] | undefined, seq: number) {
    if (this.sending) {
      const piece = this.sending.next();
      if (!piece.done) return piece.value;
      this.sending = undefined;
    }
    this.needsSync = false;
    if (tasks !== this.source) {
      const all = tasks ?? [];
      const done: Task[] = [], active: Task[] = [];
      for (const t of all) (finished.has(t.status) ? done : active).push(t);
      this.source = tasks;
      this.tasks = done.concat(active);
      this.taskSeq = seq;
    }
    const data = { ...current, tasks: this.tasks.slice(-this.visible),
      taskCount: this.tasks.length, taskSnapshotSeq: this.taskSeq };
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      const json = JSON.stringify(value ?? null);
      if (this.previous.get(key) === json) continue;
      this.previous.set(key, json);
      changes[key] = value ?? null;
    }
    if (!Object.keys(changes).length) return;
    const base = this.revision++;
    const body = !this.incremental ? data : base === 0 ? { ...data, revision: this.revision }
      : { base, revision: this.revision, changes };
    this.sending = stateFrames(viewer, body);
    return this.sending.next().value;
  }
}
