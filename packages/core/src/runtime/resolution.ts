import { createHash } from 'node:crypto';
import {
  LegacyPartsSchema,
  ResolutionDecisionSchema,
  type Acceptance,
  type AcceptanceItem,
  type ActorKey,
  type LegacyPart,
  type Resolution,
  type ResolutionLink,
  type ResolutionState,
  type ResolutionDecision,
} from '@agora/protocol';
import { deny, invalid } from '../support.js';
import type { WorkspaceStateStore as Store, StoredTask } from '../store/state-store.js';
import type { DeliveryFacts } from '../store/delivery.js';

type State = ResolutionState;
type Target = Pick<ResolutionLink, 'taskId' | 'waveId' | 'revision' | 'checkId' | 'ref'>;
type Change = {
  kind: 'claim' | 'settle' | 'associate' | 'split' | 'reopen' | 'dismiss' | 'defer' | 'revoke' | 'ask' | 'decline' | 'release';
  reason: string;
  actor: string;
  target?: Target;
  parts?: LegacyPart[];
  owner?: string;
  due?: string;
  inputId?: string;
};
type Event = Change & { slot: string; seq: number; at: number };
type Origin = {
  kind: 'finding' | 'check' | 'legacy' | 'part' | 'missing' | 'execution';
  title: string;
  method?: string;
  environment?: string;
  independent: boolean;
  required: boolean;
  checkId?: string;
  findingId?: string;
  quote?: string;
  owner: string;
  due?: string;
  build?: string;
};
type Source = Origin & {
  sourceRef: string;
  taskId: string;
  waveId: string;
  revision: number;
  ref?: string;
  seq: number;
  state: State;
  links: ResolutionLink[];
  events: Event[];
  readable: boolean;
};
const labels: Record<State, string> = {
  pending: '待核对',
  active: '跟进中',
  retest: '待复验',
  partial: '部分解决',
  resolved: '已由后续任务解决',
  deferred: '已延期',
  dismissed: '用户决定不再跟进',
  reopened: '重新打开',
  decision: '等待用户决定',
  unavailable: '资料不足',
  overdue: '延期已到期',
};
const ended = (s: string) => ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(s);
const closed = (s: State) => s === 'resolved' || s === 'dismissed';
function fail(message: string): never {
  return invalid('INVALID_RESOLUTION', message);
}
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 32);
const slot = (t: Target) => 'link:' + JSON.stringify([t.taskId, t.revision, t.checkId]);
const identity = (t: StoredTask): Target => ({ taskId: t.taskId, waveId: t.waveId, revision: t.revision });
function deadline(due?: string) {
  if (!due || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(due)) return;
  const at = Date.parse(due);
  if (Number.isFinite(at)) return at;
}
const blank = (): Resolution => ({
  state: 'pending',
  label: labels.pending,
  total: 0,
  remaining: 0,
  resolved: 0,
  open: 0,
  dismissed: 0,
  deferred: 0,
  updatedAt: 0,
  links: [],
  origins: [],
  attention: false,
});
const append = <T>(m: Map<string, T[]>, key: string, value: T) => {
  const list = m.get(key) ?? [];
  list.push(value);
  m.set(key, list);
};
const byRole = (s: Store, id: string) => s.getPrincipal(id)?.role === 'chief' && s.getPrincipal(id)?.active;

function* obligations(t: StoredTask, f: DeliveryFacts): Generator<Origin> {
  const a = f.acceptance;
  if (!ended(t.status)) return;
  if (t.status !== 'succeeded') {
    yield { kind: 'execution', title: t.title, owner: t.assignee, required: t.required, independent: true };
    return;
  }
  if (a?.final) {
    for (const i of a.items) {
      // A failed attempt to close an existing source stays on that source.
      if (i.sourceRefs?.length || i.state === 'passed') continue;
      const base = {
        title: i.title,
        method: i.method,
        environment: i.environment,
        owner: i.decision?.owner ?? i.owner,
        due: i.decision?.due,
        required: i.required,
        checkId: i.id,
        build: i.candidate?.build,
      };
      const open = i.findings.filter(x => x.state !== 'resolved');
      if (open.length) {
        for (const x of open)
          yield {
            ...base,
            kind: 'finding',
            title: i.title + ' · ' + x.actual,
            findingId: x.id,
            owner: x.owner,
            independent: true,
          };
      } else yield { ...base, kind: 'check', independent: i.independent || i.state === 'failed' };
    }
    for (const id of a.missing)
      if (id !== t.taskId || !a.items.some(i => i.sourceRefs?.length))
        yield { kind: 'missing', checkId: id, title: '待落实交付 ' + id, owner: t.assignee, required: true, independent: true };
    return;
  }
  if (f.checkReceipt || (f.assessment?.length && f.assessment.every(x => x === 'passed') && !f.implicit)) return;
  yield { kind: 'legacy', title: t.title, owner: t.assignee, required: t.required, independent: true };
}

// The index is a read-only projection. No report bodies are opened on a scan.
// Access is tested separately for each endpoint, even when a link is known.
class Inventory {
  readonly tasks: StoredTask[];
  readonly byTask: Map<string, StoredTask>;
  readonly facts: Map<string, DeliveryFacts>;
  readonly sources = new Map<string, Source>();
  readonly groups = new Map<string, Source[]>();
  readonly reverse = new Map<string, ResolutionLink[]>();
  readonly events = new Map<string, Event[]>();
  readonly artifacts = new Map<string, StoredTask>();
  readonly scope: string;
  readonly now: number;
  readonly readable?: Set<string>;
  readonly excluded = new Set<string>();
  readonly view = new Map<string, Resolution>();
  readonly regressions = new Set<string>();

  constructor(
    readonly store: Store,
    chief?: string,
    tasks?: StoredTask[],
    facts?: Map<string, DeliveryFacts>,
  ) {
    this.now = store.resolutionClock();
    this.scope = hash([store.workspaceId, store.getSetting('reset.generation') ?? 'initial']);
    this.tasks = tasks ?? store.listTasks();
    this.byTask = new Map(this.tasks.map(t => [t.taskId, t]));
    this.facts = facts ?? store.deliveryFacts(this.tasks);
    if (chief) {
      if (!byRole(store, chief)) deny('仅 Chief 可盘点历史任务');
      this.readable = new Set(
        store
          .readableVersions({ chiefId: chief })
          .filter(
            r =>
              r.artifact &&
              !r.reconciling &&
              r.produced === r.revision &&
              r.attempt === 'succeeded' &&
              ['accepted', 'delivered'].includes(String(r.verdict)),
          )
          .map(r => String(r.artifact)),
      );
    }
    for (const row of store.resolutionRows()) {
      const event: Event = {
        ...JSON.parse(String(row.payload_json)),
        seq: Number(row.seq),
        at: Number(row.created_at),
        slot: String(row.slot),
      };
      if (event.kind === 'reopen' && event.target) this.regressions.add(slot(event.target));
      append(this.events, String(row.source_ref), event);
    }
    const assigned = store.resolutionExclusions();
    for (const t of this.tasks) {
      const f = this.facts.get(t.taskId)!;
      if (f.artifactId && (f.deliveryState === 'delivered' || f.deliveryState === 'accepted'))
        this.artifacts.set(f.artifactId, t);
      if ((t.helper && f.checkReceipt) || (assigned.has(t.taskId) && (t.helper || t.status !== 'succeeded')))
        this.excluded.add(t.taskId);
      for (const id of f.acceptance?.missing ?? []) if (id !== t.taskId) this.excluded.add(id);
      if (t.status !== 'succeeded' && f.acceptance?.items.some(i => i.sourceRefs?.length)) this.excluded.add(t.taskId);
      if (t.helper && this.byTask.get(t.helper.parent) && !ended(this.byTask.get(t.helper.parent)!.status) && ended(t.status))
        this.excluded.add(t.taskId);
    }
    for (const t of this.tasks) {
      if (this.excluded.has(t.taskId)) continue;
      const f = this.facts.get(t.taskId)!;
      for (const base of obligations(t, f)) {
        if (this.regressions.has(slot({ ...identity(t), checkId: base.checkId }))) continue;
        this.add(t, f, base);
      }
    }
    for (const [id, group] of this.groups) this.view.set(id, this.describe(group));
    for (const [id, origins] of this.reverse) {
      const r = this.view.get(id) ?? blank();
      r.origins = origins;
      if (!r.total) r.label = '收尾任务';
      this.view.set(id, r);
    }
  }

  private add(t: StoredTask, f: DeliveryFacts, base: Origin, part?: string) {
    const sourceRef =
      'src-' + hash([this.scope, t.waveId, t.taskId, t.revision, f.artifactId, base.kind, base.checkId, base.findingId, part]);
    const events = this.events.get(sourceRef) ?? [];
    const readable = f.artifactId
      ? this.artifacts.has(f.artifactId) && (!this.readable || this.readable.has(f.artifactId))
      : t.status !== 'succeeded' &&
        (!this.readable ||
          this.store.getPrincipal(t.assignee)?.role === 'chief' ||
          (t.helper && this.store.getPrincipal(this.byTask.get(t.helper.parent)?.assignee ?? '')?.role === 'chief')) === true;
    const split = events.find(e => e.kind === 'split');
    if (split?.parts && readable && base.kind === 'legacy') {
      split.parts.forEach((p, n) => this.add(t, f, { ...base, ...p, kind: 'part' }, sourceRef + '.' + n));
      return;
    }
    const source: Source = {
      ...base,
      ...identity(t),
      sourceRef,
      ref: f.artifactId,
      readable,
      events,
      seq: events.at(-1)?.seq ?? 0,
      links: [],
      state: 'pending',
    };
    if (readable) this.project(source);
    else source.state = 'unavailable';
    this.sources.set(sourceRef, source);
    append(this.groups, t.taskId, source);
  }

  // Only a sealed receipt for this exact task revision and assessed candidate
  // can be used. A later passing task with the same title carries no authority.
  proof(s: Source, t: Target, negative = false) {
    const f = this.facts.get(t.taskId),
      a = f?.acceptance;
    const i = a?.items.find(x => x.id === t.checkId);
    const v = i?.candidate;
    if (
      !a?.final ||
      a.revision !== t.revision ||
      f?.implicit ||
      f?.artifactId !== t.ref ||
      !t.ref ||
      !this.artifacts.has(t.ref) ||
      !i ||
      !v ||
      !v.build ||
      !i.observed ||
      !i.evidence ||
      !i.proofRef
    )
      return false;
    if (
      a.missing.length ||
      (a.conflict && a.state === 'passed') ||
      (s.required && !i.required) ||
      (s.method && i.method !== s.method) ||
      (s.environment && (i.environment !== s.environment || i.observed !== s.environment))
    )
      return false;
    const material = this.artifacts.get(v.ref),
      proof = this.artifacts.get(i.proofRef);
    if (
      material?.taskId !== v.taskId ||
      material.revision !== v.revision ||
      material.assignee !== v.author ||
      this.facts.get(v.taskId)?.implicit ||
      this.facts.get(proof?.taskId ?? '')?.implicit ||
      !proof ||
      proof.waveId !== t.waveId ||
      material.waveId !== t.waveId
    )
      return false;
    if (s.independent || negative || i.independent) {
      const origin = proof.helper?.reviewOf;
      if (
        !i.verifier ||
        i.verifier === v.author ||
        proof.assignee !== i.verifier ||
        origin?.evidenceRef !== v.ref ||
        origin.author !== v.author ||
        origin.taskId !== v.taskId
      )
        return false;
    }
    if (s.kind === 'part' && !i.coversAll) return false;
    return negative ? i.state === 'failed' : i.state === 'passed' && i.findings.every(x => x.state === 'resolved');
  }

  private project(s: Source) {
    const control = s.events.find(e => e.slot === 'control');
    const request = s.events.find(e => e.slot === 'question');
    const barrier = s.events.filter(e => e.kind === 'reopen').at(-1);
    let invalidated = false,
      hiddenProof = false;
    for (const e of s.events) {
      const t = e.target;
      if (!t || !t.checkId) continue;
      const task = this.byTask.get(t.taskId);
      if (task?.revision !== t.revision || task.waveId !== t.waveId) {
        invalidated = true;
        continue;
      }
      const f = this.facts.get(t.taskId),
        i = f?.acceptance?.items.find(x => x.id === t.checkId);
      if (!i) {
        invalidated = true;
        continue;
      }
      if (t.ref && !this.artifacts.has(t.ref)) {
        invalidated = true;
        continue;
      }
      if (this.readable && (t.ref ? !this.readable.has(t.ref) : this.store.getPrincipal(task.assignee)?.role !== 'chief')) {
        hiddenProof = true;
        continue;
      }
      const live = !ended(task.status);
      let state: State = 'pending';
      if (e.kind === 'revoke' || e.kind === 'release') state = 'reopened';
      else if (e.kind === 'claim' && live) state = i.awaiting ? 'decision' : i.candidate ? 'retest' : 'active';
      else if (e.kind === 'claim' && !live) state = 'reopened';
      else if (barrier && barrier.seq >= e.seq) state = 'reopened';
      else if (i.state === 'deferred' && i.decision && f?.artifactId === t.ref) state = 'deferred';
      else if (this.proof(s, t)) state = 'resolved';
      else if (i.state === 'passed') state = 'reopened';
      if (state === 'reopened') invalidated = true;
      const link: ResolutionLink = {
        ...t,
        linkId: e.seq,
        sourceRef: s.sourceRef,
        reason: e.reason,
        at: e.at,
        state,
        owner: i.decision?.owner ?? i.owner,
        due: i.decision?.due,
        build: i.candidate?.build,
        verifier: i.verifier,
      };
      s.links.push(link);
      append(this.reverse, t.taskId, { ...link, ...identity(this.byTask.get(s.taskId)!), checkId: s.checkId, ref: s.ref });
    }
    const current = s.links.filter(l => !control || l.linkId > control.seq);
    const deferred = current.filter(l => l.state === 'deferred').at(-1);
    const chosen = current.find(l => ['active', 'retest', 'decision'].includes(l.state));
    if (s.links.some(l => l.state === 'resolved')) s.state = 'resolved';
    else if (control?.kind === 'dismiss') s.state = 'dismissed';
    else if (chosen) s.state = chosen.state;
    else if (hiddenProof) s.state = 'unavailable';
    else if ((control?.kind === 'defer' && control.seq > (barrier?.seq ?? 0)) || deferred || (s.due && !invalidated)) {
      s.owner = deferred?.owner ?? control?.owner ?? s.owner;
      s.due = deferred?.due ?? control?.due ?? s.due;
      s.state = (deadline(s.due) ?? Infinity) <= this.now ? 'overdue' : 'deferred';
    } else if (invalidated || barrier) s.state = 'reopened';
    if (request?.kind === 'ask' && request.inputId && this.store.getUserInput(request.inputId)?.status === 'pending')
      s.state = 'decision';
  }

  private describe(g: Source[]): Resolution {
    const r = blank();
    r.total = g.length;
    r.resolved = g.filter(x => x.state === 'resolved').length;
    r.dismissed = g.filter(x => x.state === 'dismissed').length;
    r.deferred = g.filter(x => x.state === 'deferred').length;
    r.remaining = r.total - r.resolved - r.dismissed;
    r.open = g.filter(x => x.kind === 'finding' && !closed(x.state)).length;
    r.updatedAt = Math.max(...g.map(x => x.events.at(-1)?.at ?? 0));
    r.links = g.flatMap(x => x.links);
    r.attention = g.some(x => x.required && !closed(x.state) && x.state !== 'deferred');
    const priorities: State[] = ['decision', 'overdue', 'reopened', 'retest', 'active', 'unavailable', 'pending', 'deferred'];
    r.state = !r.remaining
      ? r.dismissed
        ? 'dismissed'
        : 'resolved'
      : r.resolved + r.dismissed
        ? 'partial'
        : (priorities.find(st => g.some(x => x.state === st)) ?? 'pending');
    r.label = labels[r.state] + (r.state === 'partial' ? ' · 未收尾 ' + r.remaining + '/' + r.total : '');
    return r;
  }

  source(ref: unknown, seq: unknown) {
    const s = typeof ref === 'string' ? this.sources.get(ref) : undefined;
    if (!s || !s.readable || s.state === 'unavailable') deny('历史来源不可读、已变化或不在当前工作区');
    if (this.store.goalControl(s.waveId).paused) deny('原目标已暂停，请先核对暂停原因');
    if (s.seq !== seq) deny('历史来源已更新，请重新盘点并核对当前序号');
    return s;
  }
}

function describeSource(s: Source) {
  const { events, links, readable, ...fields } = s;
  const link = links.at(-1);
  return !readable || s.state === 'unavailable'
    ? { taskId: s.taskId, waveId: s.waveId, state: 'unavailable', label: labels.unavailable }
    : {
        ...fields,
        label: labels[s.state],
        link,
        next: closed(s.state)
          ? '查阅回执'
          : s.kind === 'legacy'
            ? '核对原文并拆分'
            : s.state === 'active' || s.state === 'retest'
              ? '已有跟进，核对进度'
              : s.state === 'decision'
                ? '等待用户答复'
                : s.state === 'deferred'
                  ? '按期补验'
                  : s.kind === 'execution'
                    ? '核对是否重做'
                    : s.independent
                      ? '独立复验'
                      : '补充验证',
      };
}

export function decorateResolutions(store: Store, tasks: StoredTask[], facts: Map<string, DeliveryFacts>) {
  const index = new Inventory(store, undefined, tasks, facts);
  for (const [id, r] of index.view) {
    // Keep the streaming task list compact. Detailed links are available with the report.
    facts.get(id)!.resolution = { ...r, links: r.links.slice(-8), origins: r.origins.slice(-8) };
  }
}

export function resolutionDetail(store: Store, t: StoredTask, before?: number) {
  const index = new Inventory(store);
  const resolution = index.view.get(t.taskId);
  if (!resolution) return {};
  const rows = store.resolutionHistory(t.taskId, before);
  const history = rows.slice(0, 30).map(row => {
    const c: Change = JSON.parse(String(row.payload_json));
    return {
      seq: Number(row.seq),
      sourceRef: String(row.source_ref),
      taskId: String(row.source_task),
      at: Number(row.created_at),
      kind: c.kind,
      reason: c.reason,
      actor: c.actor,
      target: c.target,
      owner: c.owner,
      due: c.due,
    };
  });
  return {
    resolution,
    resolutionHistory: { at: index.now, events: history, before: rows.length > 30 ? history.at(-1)?.seq : undefined },
    sources: index.groups.get(t.taskId)?.map(describeSource),
  };
}

// A keyset cursor fixes the upper task boundary. Removing or closing earlier
// rows cannot shift the following page. A cursor never grants access.
export function unresolved(store: Store, args: Record<string, unknown>, chief?: string, excludeWave?: string) {
  return store.readSnapshot(() => {
    const { waveId, taskId, from, to, limit = 30, cursor, includeClosed = false } = args;
    if (
      [waveId, taskId].some(v => v !== undefined && (typeof v !== 'string' || !v)) ||
      [from, to].some(v => v !== undefined && !Number.isSafeInteger(v)) ||
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof includeClosed !== 'boolean'
    )
      fail('盘点范围无效，from 和 to 使用毫秒，limit 为 1 至 100');
    const index = new Inventory(store, chief);
    const order = store.resolutionOrder();
    const scope = hash([index.scope, chief, waveId, taskId, from, to, includeClosed]);
    let upper = Array.from(order.values()).at(-1) ?? 0;
    let after = 0,
      last = '';
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 256) return fail('盘点游标无效');
      try {
        const [key, top, n, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (
          key !== scope ||
          !Number.isSafeInteger(top) ||
          top > upper ||
          !Number.isSafeInteger(n) ||
          n < 0 ||
          n > top ||
          typeof id !== 'string'
        )
          throw Error();
        upper = top;
        after = n;
        last = id;
      } catch {
        return fail('请使用原范围的盘点游标');
      }
    }
    const entries: object[] = [];
    const counts = {
      tasks: 0,
      items: 0,
      findings: 0,
      unavailable: 0,
      active: 0,
      unsubmitted: 0,
      deferred: 0,
      resolved: 0,
      dismissed: 0,
      skipped: 0,
    };
    let more = false,
      nextRow = 0,
      nextRef = '',
      bytes = 0;
    for (const [id, n] of order) {
      const t = index.byTask.get(id)!;
      if (
        n > upper ||
        (waveId && t.waveId !== waveId) ||
        (taskId && id !== taskId) ||
        (typeof from === 'number' && t.createdAt < from) ||
        (typeof to === 'number' && t.createdAt > to)
      )
        continue;
      if (t.waveId === excludeWave || index.excluded.has(id)) {
        counts.skipped++;
        continue;
      }
      const put = (k: string, data: object) => {
        if (more || n < after || (n === after && k <= last)) return;
        const size = Buffer.byteLength(JSON.stringify(data));
        if (entries.length >= limit || (entries.length && bytes + size > 48000)) {
          more = true;
          return;
        }
        entries.push(data);
        bytes += size;
        nextRow = n;
        nextRef = k;
      };
      if (!ended(t.status)) {
        counts.active++;
        put('', {
          taskId: id,
          waveId: t.waveId,
          status: t.status,
          state: 'live',
          owner: t.assignee,
          next: '在原目标中核对进度，不重复派单',
        });
        continue;
      }
      const group = index.groups.get(id);
      if (!group) continue;
      const distinct = new Set<string>();
      let seen = false,
        hidden = false;
      for (const s of [...group].sort((a, b) => (a.sourceRef < b.sourceRef ? -1 : 1))) {
        if (s.state === 'unavailable') {
          if (!hidden) {
            counts.unavailable++;
            put(s.sourceRef, describeSource(s));
            hidden = true;
          }
          continue;
        }
        if (closed(s.state)) {
          if (s.state === 'resolved') counts.resolved++;
          else counts.dismissed++;
          if (!includeClosed) continue;
        } else {
          if (s.state === 'deferred') counts.deferred++;
          if (s.kind === 'execution') counts.unsubmitted++;
          if (s.kind === 'finding') counts.findings++;
          distinct.add(s.checkId ?? s.sourceRef);
        }
        seen = true;
        const f = index.facts.get(id)!;
        put(s.sourceRef, { ...describeSource(s), status: t.status, assessment: f.assessment, implicit: f.implicit });
      }
      if (seen) counts.tasks++;
      counts.items += distinct.size;
    }
    return {
      entries,
      counts,
      upper,
      at: index.now,
      nextCursor: more ? Buffer.from(JSON.stringify([scope, upper, nextRow, nextRef])).toString('base64url') : null,
    };
  });
}

function write(store: Store, s: Source, key: string, e: Change) {
  return store.recordResolution(s.taskId, s.sourceRef, key, e, e.target?.taskId);
}
function ensureFree(s: Source) {
  if (['active', 'retest', 'decision'].includes(s.state))
    deny('历史来源已有跟进或待答问题，请勿重复派单', { owner: s.links.at(-1)?.taskId });
}

export function claimSources(store: Store, t: StoredTask, a: Acceptance, added: AcceptanceItem[]) {
  const linked = added.filter(i => i.sourceRefs?.length);
  if (added.some(i => !i.sourceRefs && (i.sourceSeqs || i.coverage))) deny('覆盖说明和来源序号必须绑定历史来源');
  if (!linked.length) return;
  if (t.helper || !byRole(store, t.assignee)) deny('仅 Chief 的根任务可以认领历史来源');
  const index = new Inventory(store, t.assignee);
  const seen = new Set<string>();
  for (const i of linked) {
    if (!i.coverage || (i.sourceSeqs && i.sourceSeqs.length !== i.sourceRefs!.length))
      fail('请提供 coverage 并逐项核对来源序号 sourceSeqs');
    for (const [k, ref] of i.sourceRefs!.entries()) {
      if (seen.has(ref) || a.items.some(x => x !== i && x.sourceRefs?.includes(ref))) deny('同一来源只能绑定一个验收项');
      seen.add(ref);
      const held = index.sources.get(ref);
      if (held?.readable) ensureFree(held);
      const s = index.source(ref, i.sourceSeqs?.[k] ?? 0);
      ensureFree(s);
      if (s.waveId === t.waveId || closed(s.state) || s.kind === 'legacy') deny('请选用其他目标的未解决来源，旧报告须先拆分');
      if (
        (s.required && !i.required) ||
        (s.independent && !i.independent) ||
        (s.environment && s.environment !== i.environment) ||
        (s.method && s.method !== i.method)
      )
        deny('请沿用原验证方法、环境、必验和独立评审要求');
      const target = { ...identity(t), checkId: i.id };
      store.setSetting('followUpOnly:' + t.taskId, true);
      write(store, s, slot(target), { kind: 'claim', actor: t.assignee, target, reason: i.coverage });
    }
  }
}

// Seal cross-goal evidence only in the transaction that produced the root
// artifact. The projection revalidates both sides on later reads.
export function settleSources(store: Store, t: StoredTask, a: Acceptance, artifactId: string) {
  if (t.helper || !a.final) return;
  for (const i of a.items) {
    const due = deadline(i.decision?.due);
    if (!i.sourceRefs && due !== undefined) store.scheduleResolution(t.taskId, due);
  }
  if (!a.items.some(i => i.sourceRefs?.length)) return;
  const principal = byRole(store, t.assignee) ? t.assignee : undefined;
  const index = new Inventory(store, principal);
  for (const i of a.items)
    for (const ref of i.sourceRefs ?? []) {
      const target = { ...identity(t), checkId: i.id, ref: artifactId };
      const s = index.sources.get(ref);
      if (!s || !s.events.some(e => e.slot === slot(target) && e.kind === 'claim')) continue;
      if (!principal || !s.readable) {
        write(store, s, slot(target), { kind: 'release', actor: t.assignee, target, reason: '来源已不可读，保留原状' });
        continue;
      }
      write(store, s, slot(target), { kind: 'settle', actor: t.assignee, target, reason: i.coverage! });
      const due = deadline(i.decision?.due);
      if (due !== undefined) store.scheduleResolution(s.taskId, due);
    }
}

export function resolutionAction(store: Store, t: StoredTask, action: string, args: Record<string, unknown>, reason: string) {
  if (t.helper || !byRole(store, t.assignee)) deny('只有 Chief 在根任务内可以核对历史来源');
  if (reason.length > 500) fail('请用 500 字以内说明覆盖情况');
  const index = new Inventory(store, t.assignee);
  const s = index.source(args.sourceRef, args.expectedSeq);
  ensureFree(s);
  if (s.waveId === t.waveId) deny('只能关联其他目标的历史来源');
  if (action === 'split') {
    if (s.kind !== 'legacy' || closed(s.state) || !s.ref) deny('仅未处理的旧报告可以拆分');
    const parts = LegacyPartsSchema.parse(args.parts);
    const body = store.readEvidence(store.getArtifact(s.ref)!) ?? '';
    if (new Set(parts.map(p => p.title)).size !== parts.length || parts.some(p => !body.includes(p.quote)))
      deny('请逐项提供不同的标题和可定位的原文片段');
    const seq = write(store, s, 'split', { kind: 'split', reason, parts, actor: t.assignee });
    return { seq, taskId: s.taskId, parts: parts.length, next: '重新查询该任务的来源编号，复验时明确核对原文覆盖范围' };
  }
  if (s.kind === 'legacy') deny('先拆分原报告，不能用单项证据直接销掉整份旧报告');
  const task = typeof args.taskId === 'string' && index.byTask.get(args.taskId);
  if (
    !task ||
    task.helper ||
    task.waveId === s.waveId ||
    task.revision !== args.revision ||
    typeof args.checkId !== 'string' ||
    typeof args.evidenceRef !== 'string' ||
    !index.readable?.has(args.evidenceRef)
  )
    deny('请指定可读的后续根任务、修订和正式交付');
  const target = { ...identity(task), ref: args.evidenceRef, checkId: args.checkId };
  const item = index.facts.get(task.taskId)?.acceptance?.items.find(i => i.id === args.checkId);
  const original = index.facts.get(s.taskId);
  const lastRegression = s.events.filter(e => e.kind === 'reopen').at(-1)?.target?.ref;
  const after = lastRegression ?? original?.artifactId;
  if (!item || item.sourceRefs?.length || (after && store.deliveryOrder(args.evidenceRef) <= store.deliveryOrder(after)))
    deny('须使用直接覆盖原问题的后续证据');
  const negative = action === 'reopen';
  if (!index.proof(s, target, negative)) deny('后续证据未覆盖原验收条件，或版本、复验关系已失效');
  if (negative) {
    if (s.state !== 'resolved') deny('只能重开已解决的问题');
    if (s.links.some(l => l.state === 'resolved' && l.ref && store.deliveryOrder(l.ref) >= store.deliveryOrder(target.ref!)))
      deny('反例必须晚于原销项证据');
  } else if (s.state === 'dismissed' || s.events.some(e => e.slot === slot(target))) deny('该来源已由用户结束或已登记此项证据');
  const seq = write(store, s, negative ? 'regression:' + slot(target) : slot(target), {
    kind: negative ? 'reopen' : 'associate',
    target,
    reason,
    actor: t.assignee,
  });
  return { seq, sourceRef: s.sourceRef, target };
}

type Request = { decision: ResolutionDecision; root: Target; seqs: number[] };
const confirmation = { dismiss: '确认不再跟进', defer: '同意延期', revoke: '确认撤销关联' };
const requestKey = (id: string) => 'resolutionRequest:' + id;

function checkDecision(s: Source, decision: ResolutionDecision, linkId?: number) {
  if (decision.action === 'revoke') {
    const link = s.links.find(l => l.linkId === linkId && l.state === 'resolved');
    if (!link) deny('只能纠正当前有效的具体关联');
    return link;
  }
  if (closed(s.state)) deny('该来源已处理');
  if (decision.action === 'defer' && (!decision.owner || !decision.due)) deny('延期需指定补验人和期限');
}

export function prepareResolution(store: Store, t: StoredTask, attemptId: string, raw: unknown) {
  if (t.helper || !byRole(store, t.assignee)) deny('请由 Chief 在根任务申请历史处理决定');
  const decision = ResolutionDecisionSchema.parse(raw);
  if (new Set(decision.sources.map(x => x.sourceRef)).size !== decision.sources.length) fail('同一批决定不能重复指定来源');
  const index = new Inventory(store, t.assignee);
  const lines = decision.sources.map(({ sourceRef, expectedSeq, linkId }) => {
    const s = index.source(sourceRef, expectedSeq);
    if (s.waveId === t.waveId) deny('不能处置正在执行的收尾目标');
    ensureFree(s);
    const link = checkDecision(s, decision, linkId);
    return [s.taskId, '修订 ' + s.revision, s.checkId, s.findingId, s.title, link && '撤销 #' + linkId + ' → ' + link.taskId]
      .filter(Boolean)
      .join(' · ');
  });
  const inputId = 'ui-step-' + attemptId;
  store.setSetting(requestKey(inputId), { decision, root: identity(t), lines });
}

export function resolutionQuestion(store: Store, t: StoredTask, attemptId: string) {
  const inputId = 'ui-step-' + attemptId;
  const req = store.getSetting<Request & { lines: string[] }>(requestKey(inputId));
  if (!req || req.root.taskId !== t.taskId || t.revision !== req.root.revision || !byRole(store, t.assignee)) return;
  const { decision: d, lines } = req;
  const index = new Inventory(store, t.assignee);
  const refs = d.sources.map(x => index.sources.get(x.sourceRef));
  if (refs.some((s, i) => !s?.readable || s.seq !== d.sources[i]!.expectedSeq)) return;
  const seqs = refs.map(s => write(store, s!, 'question', { kind: 'ask', reason: d.reason, actor: t.assignee, inputId }));
  store.setSetting(requestKey(inputId), { ...req, seqs });
  const allow = confirmation[d.action] + ' ' + refs.length + ' 项';
  const question = [
    '历史收尾 · ' + allow,
    d.reason,
    d.owner,
    d.due,
    ...lines,
    '同意请完整回复「' + allow + '」，其他答复保留原状。',
  ]
    .filter(Boolean)
    .join('\n');
  return { id: 'answer', question, options: [{ label: allow }, { label: '保留原状' }] };
}

export function answerResolution(store: Store, inputId: string, actor: ActorKey, answers: Record<string, string[]>) {
  const req = store.getSetting<Request>(requestKey(inputId));
  if (!req?.seqs) return;
  if (!actor.startsWith('user:')) deny('仅用户可决定是否处理历史来源');
  const t = store.getTask(req.root.taskId);
  const d = req.decision;
  const approval =
    t &&
    t.revision === req.root.revision &&
    t.waveId === req.root.waveId &&
    byRole(store, t.assignee) &&
    ['paused', 'running', 'awaiting_human'].includes(t.status) &&
    Object.keys(answers).length === 1 &&
    Array.isArray(answers.answer) &&
    answers.answer.length === 1 &&
    answers.answer[0] === confirmation[d.action] + ' ' + d.sources.length + ' 项';
  const index = new Inventory(store, t && byRole(store, t.assignee) ? t.assignee : undefined);
  const actorLabel = actor.startsWith('user:remote') ? '用户（Remote）' : '用户（本机）';
  const results = d.sources.map(({ sourceRef, linkId }, n) => {
    const s = index.sources.get(sourceRef);
    if (!s || !s.readable || s.seq !== req.seqs[n] || s.events.at(-1)?.inputId !== inputId)
      return { sourceRef, status: '已变化，未处理' };
    const link = s.links.find(l => l.linkId === linkId && l.state === 'resolved');
    if (!approval || (d.action === 'revoke' && !link)) {
      write(store, s, 'question', { kind: 'decline', inputId, reason: '保留原状', actor: actorLabel });
      return { sourceRef, status: '保留原状' };
    }
    const change: Change = { kind: d.action, inputId, reason: d.reason, actor: actorLabel };
    if (d.action === 'defer') {
      Object.assign(change, { due: d.due, owner: d.owner });
      const due = deadline(d.due);
      if (due !== undefined) store.scheduleResolution(s.taskId, due);
    }
    if (link)
      change.target = { taskId: link.taskId, waveId: link.waveId, revision: link.revision, ref: link.ref, checkId: link.checkId };
    write(store, s, link ? slot(link) : 'control', change);
    return { sourceRef, status: confirmation[d.action] };
  });
  store.setSetting('resolutionAnswer:' + inputId, results);
  store.appendEvent('wave.control_report', {
    agentId: 'chief',
    waveId: req.root.waveId,
    text: '历史收尾 · ' + results.map(r => r.sourceRef + ' ' + r.status).join('，'),
  });
}

export function remindResolutions(store: Store, now: number) {
  const due = store.dueResolutions(now);
  if (!due.length) return;
  store.transaction(() => {
    const index = new Inventory(store);
    for (const row of due) {
      if (!store.takeResolution(row.taskId, row.due)) continue;
      const sources = index.groups.get(row.taskId)?.filter(s => s.state === 'overdue' && deadline(s.due) === row.due);
      if (!sources?.length) continue;
      store.appendEvent('wave.control_report', {
        agentId: 'chief',
        waveId: sources[0]!.waveId,
        text: '历史收尾 · ' + row.taskId + ' 有 ' + sources.length + ' 项补验已到期，请核对进度。',
      });
      store.appendEvent('task.resolution', { taskId: row.taskId, overdue: true });
    }
  });
}
