import { assessmentView, deliveryLabel, taskLabel, type goalOverview } from './results.js';
import type { Task } from '@agora/protocol';
import { randomUUID } from 'node:crypto';

function displayRow(t:Task) {
  return t.deliveryState || t.status==='running' || (t.status === 'ready' && t.progress?.turns)
    ? {...t, statusLabel:taskLabel(t), deliveryLabel:deliveryLabel(t) || undefined,
      ...(t.deliveryState && {assessmentView:assessmentView(t)})} : t;
}
const finished = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const size = 200;
const chunk = 192 * 1024;

// Each payload and key is encoded with JSON.stringify. Shared fields can reuse
// the same encoding without sharing the viewer's cursor, agent or revision.
function frameFor(viewer: string, body: string) {
  return '{"type":"state","viewer":' + JSON.stringify(viewer) + ',"body":' + body + '}';
}

function *parts(viewer: string, body: string): Generator<string> {
  const bytes = Buffer.from(body);
  const id = randomUUID();
  const total = Math.ceil(bytes.length / chunk);
  for (let index = 0; index < total; index++) {
    const data = bytes.toString('base64', index * chunk, (index + 1) * chunk);
    yield JSON.stringify({ type: 'state', viewer, body: { part: { id, index, total, data } } });
  }
}

export function *stateFrames(viewer: string, body: object): Generator<string> {
  const encoded = JSON.stringify(body);
  const frame = frameFor(viewer, encoded);
  if (Buffer.byteLength(frame) <= 990000) yield frame;
  else yield* parts(viewer, encoded);
}

// One batch per publish. Nothing in this cache outlives the snapshot.
type Page = { json: string; rows: readonly Task[] };
export class RemoteBatch {
  private readonly json = new WeakMap<object, string>();
  private readonly pages = new WeakMap<readonly Task[], Map<number, Page>>();
  encode(value: unknown): string {
    if (typeof value !== 'object' || value === null) return JSON.stringify(value ?? null);
    const cached = this.json.get(value);
    if (cached !== undefined) return cached;
    const encoded = JSON.stringify(value);
    this.json.set(value, encoded);
    return encoded;
  }

  page(tasks: readonly Task[], visible: number, goal?: ReturnType<typeof goalOverview>): Page {
    let pages = this.pages.get(tasks);
    if (!pages) { pages = new Map(); this.pages.set(tasks, pages); }
    let result = pages.get(visible);
    if (!result) {
      const done: Task[] = [], active: Task[] = [], pinned: Task[] = [], urgent:Task[]=[];
      const keep=goal && tasks.length>size ? new Set([goal.rootId,...goal.highlights]) : undefined;
      for (const t of tasks) (keep?.has(t.taskId) ? pinned : t.attention ? urgent : finished.has(t.status) ? done : active).push(t);
      // Always send the rows that the overview opens, including a long-running owner.
      const rows = done.concat(active,urgent,pinned).slice(-visible).map(displayRow);
      result = { json: '[' + rows.map(row => this.encode(row)).join(',') + ']', rows };
      pages.set(visible, result);
    }
    return result;
  }
}

const empty: readonly Task[] = [];
export class RemoteView {
  private source?: readonly Task[];
  private page?: Page;
  // What the page holds of each task, for a page that takes single rows.
  private rowsSent = new Map<string, string>();
  private orderSent = '';
  private taskSeq = 0;
  private visible = size;
  private pin?:string;
  focusTask(taskId:string) {
    this.pin=taskId;
    this.page=undefined;
    this.needsSync=true;
  }
  private needsSync = true;
  get pending() { return this.needsSync || !!this.sending; }
  private previous = new Map<string, string>();
  private revision = 0;
  private sending?: Generator<string>;
  constructor(public agent: string, private readonly incremental: boolean, private readonly rows = false) {}

  expand(seq?: number, before?: number) {
    if (!this.incremental || seq !== this.taskSeq || before !== this.visible) return false;
    this.visible += size;
    this.page = undefined;
    this.needsSync = true;
    return true;
  }

  next(viewer: string, current: Record<string, unknown>, tasks: readonly Task[] = empty, seq: number, batch = new RemoteBatch()) {
    if (this.sending) {
      const piece = this.sending.next();
      if (!piece.done) return piece.value;
      this.sending = undefined;
    }
    this.needsSync = false;
    if (tasks !== this.source) {
      this.source = tasks;
      this.page = undefined;
      this.taskSeq = seq;
    }
    if (!this.page) {
      const goal=current.goal as ReturnType<typeof goalOverview>;
      if (this.pin && tasks.length>this.visible) {
        // A viewer can follow a dependency beyond the page without paging in every
        // task or moving the current goal on other browsers.
        const pinned=tasks.find(t=>t.taskId===this.pin);
        this.page=batch.page(tasks,this.visible,goal);
        if (pinned&&!this.page.rows.some(t=>t.taskId===this.pin)) {
          const rows=[...this.page.rows,displayRow(pinned)];
          this.page={rows,json:'['+rows.map(t=>batch.encode(t)).join(',')+']'};
        }
      } else this.page=batch.page(tasks,this.visible,goal);
    }
    const fields: string[] = [];
    let changed = false;
    const add = (key: string, json: string) => {
      if (this.previous.get(key) !== json) {
        this.previous.set(key, json);
        changed = true;
      } else if (this.incremental) return;
      fields.push(JSON.stringify(key) + ':' + json);
    };
    for (const [key, value] of Object.entries(current)) add(key, batch.encode(value));
    const ids = this.page.rows.map(row => row.taskId);
    if (this.rows && this.incremental && this.revision > 0) {
      // One task changes at a time. Resending all 200 rows each time outran a slow connection.
      const set: string[] = [], seen = new Set(ids);
      for (const row of this.page.rows) {
        const json = batch.encode(row);
        if (this.rowsSent.get(row.taskId) === json) continue;
        this.rowsSent.set(row.taskId, json);
        set.push(JSON.stringify(row.taskId) + ':' + json);
      }
      const removed = [...this.rowsSent.keys()].filter(id => !seen.has(id));
      for (const id of removed) this.rowsSent.delete(id);
      const order = JSON.stringify(ids);
      if (set.length || removed.length || order !== this.orderSent) {
        this.orderSent = order;
        changed = true;
        fields.push('"taskRows":{"set":{' + set.join(',') + '},"remove":' + JSON.stringify(removed) + ',"order":' + order + '}');
      }
    } else {
      add('tasks', this.page.json);
      if (this.rows) {
        this.rowsSent = new Map(this.page.rows.map(row => [row.taskId, batch.encode(row)]));
        this.orderSent = JSON.stringify(ids);
      }
    }
    add('taskPageSize',String(this.visible));
    add('taskCount', String(tasks.length));
    add('taskSnapshotSeq', String(this.taskSeq));
    if (!changed) return;
    const base = this.revision++;
    if (this.incremental && base === 0) fields.push('"revision":1');
    const data = '{' + fields.join(',') + '}';
    const body = !this.incremental || base === 0 ? data :
      '{"base":' + base + ',"revision":' + this.revision + ',"changes":' + data + '}';
    const frame = frameFor(viewer, body);
    if (Buffer.byteLength(frame) <= 990000) return frame;
    this.sending = parts(viewer, body);
    return this.sending.next().value;
  }
}
