import {
  CheckIdsSchema,
  DeferSchema,
  PlanSchema,
  type Acceptance,
  type AcceptanceEvent,
  type AcceptanceItem,
  type ActorKey,
  type Artifact,
  type Check,
  type CheckReceipt,
  type Deferral,
  type Report,
} from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore as Store } from '../store/state-store.js';
import { deny, invalid } from '../support.js';
import {claimSources, settleSources} from './resolution.js';

type Scope = Pick<Acceptance, 'rootId' | 'revision'>;
type Binding = Scope & { waveId: string; seq: number; items: { id: string; seq: number }[] };
type Decision = Scope & { request: Deferral; seq: number; ref?: string };
const scopeKey = (s: Scope) => s.rootId + ':' + s.revision;
const own = (t: StoredTask): Scope => ({ rootId: t.taskId, revision: t.revision });
const key = (s: Scope) => 'acceptance:' + scopeKey(s);
const bindingKey = (t: StoredTask) => 'checkBinding:' + t.taskId + ':' + t.revision;
const decisionKey = (id: string) => 'deferRequest:' + id;
const logKey = (a: Scope, seq: number) => 'acceptanceEvent:' + scopeKey(a) + ':' + seq;
const problem = (message: string): never => invalid('INVALID_ACCEPTANCE', message);
const pending = (i: AcceptanceItem) => i.findings.filter(f => f.state !== 'resolved');
const itemFor = (a: Acceptance, id: string) => a.items.find(i => i.id === id) ?? problem('未知验收项 ' + id);
const read = (store: Store, s: Scope) => store.getSetting<Acceptance>(key(s));
const bound = (store: Store, t: StoredTask) => store.getSetting<Binding>(bindingKey(t));

export function summarizeAcceptance(a: Acceptance) {
  const required = a.items.filter(i => i.required);
  const has = (state: AcceptanceItem['state']) => required.some(i => i.state === state);
  a.total = required.length;
  a.passed = required.filter(i => i.state === 'passed').length;
  a.open = required.reduce((n, i) => n + pending(i).length, 0);
  if (a.items.some(i => i.awaiting)) a.state = 'decision';
  else if (has('failed')) a.state = 'failed';
  else if (has('retest') || a.open) a.state = 'retest';
  else if (has('unverified') || a.missing.length) a.state = 'unverified';
  else if (has('deferred')) a.state = 'deferred';
  else a.state = a.final ? 'passed' : 'ready';
}

// All writes run inside the command/settlement transaction. The replaceable
// projection stays small. Each immutable log row is addressable by revision and seq.
function record(store: Store, a: Acceptance, t: StoredTask, notes: string[], ref?: string, actor = t.assignee) {
  summarizeAcceptance(a);
  const seq = ++a.seq;
  const ev = store.appendEvent('task.acceptance', { taskId: a.rootId, waveId: t.waveId, revision: a.revision, seq });
  const label = actor.startsWith('user:remote') ? '用户（Remote）' : actor.startsWith('user:') ? '用户（本机）' : actor;
  const row: AcceptanceEvent = { seq, taskId: t.taskId, at: ev.createdAt, actor: label, ref, notes };
  store.setSetting(logKey(a, seq), row);
  store.setSetting(key(a), a);
}
export function acceptanceHistory(store: Store, t: StoredTask, before?: number) {
  const a = read(store, own(t));
  if (!a) return;
  const end = Math.min(a.seq, Number.isSafeInteger(before) && before! > 0 ? before! - 1 : a.seq);
  const events: AcceptanceEvent[] = [];
  let bytes = 0;
  for (let seq = end; seq > 0 && events.length < 30; seq--) {
    const row = store.getSetting<AcceptanceEvent>(logKey(a, seq));
    if (row) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (events.length && bytes > 64000) break;
      events.push(row);
    }
  }
  const oldest = events.at(-1)?.seq;
  return { events, ...(oldest && oldest > 1 && { before: oldest }) };
}

export function planAcceptance(store: Store, t: StoredTask, args: Record<string, unknown>, reason: string) {
  if (t.helper) deny('只可在根任务约定验收清单');
  const criteria = PlanSchema.parse(args.criteria);
  const prior = read(store, own(t));
  if (prior && (prior.final || prior.seq !== args.expectedSeq)) deny('请先读取当前验收清单，更新时传 expectedSeq');
  if (new Set(criteria.map(i => i.id)).size !== criteria.length || !criteria.some(i => i.required))
    problem('验收编号不能重复，至少需要一项必验条件');
  if (reason.length > 500) problem('请用 500 字以内说明验收范围');
  // Additions only. A participant cannot erase a failed condition or lower
  // the bar after seeing a result. Scope changes require a new revision.
  const items: AcceptanceItem[] = criteria.map(c => {
    const old = prior?.items.find(i => i.id === c.id);
    if (
      old &&
      (old.title !== c.title ||
        old.owner !== c.owner ||
        old.method !== c.method ||
        JSON.stringify(old.sourceRefs)!==JSON.stringify(c.sourceRefs) ||
        JSON.stringify(old.sourceSeqs)!==JSON.stringify(c.sourceSeqs) || old.coverage!==c.coverage ||
        old.environment !== c.environment ||
        old.independent !== c.independent ||
        old.required !== c.required)
    )
      deny('已有验收条件不可替换，请保留原项并补充新条件');
    return old ?? { ...c, state: 'unverified', seq: (prior?.seq ?? 0) + 1, findings: [] };
  });
  if (prior?.items.some(i => !items.some(x => x.id === i.id))) deny('不可删除已约定的验收项');
  const a: Acceptance = {
    ...own(t),
    seq: prior?.seq ?? 0,
    items,
    total: 0,
    passed: 0,
    open: 0,
    missing: [],
    covered: [],
    final: false,
    state: 'unverified',
  };
  const added=items.filter(i=>i.seq>a.seq);
  claimSources(store,t,a,added);
  record(store, a, t, ['约定验收 · ' + reason, ...added.map(i => i.id + ' ' + i.title)]);
  return { acceptance: a };
}

// The root chooses exactly which items a child may affect. The assignee
// cannot retarget its review by writing a task or artifact ID in a report.
export function bindChecks(store: Store, root: StoredTask, child: StoredTask, raw: unknown) {
  if (raw === undefined) return;
  const a = read(store, own(root));
  if (root.helper || !a || a.final || child.helper?.parent !== root.taskId) deny('只有已约定验收清单的根任务可以指定 checkIds');
  const review = child.helper.reviewOf;
  if (child.helper.action === 'review' && !review) deny('指定验收项的评审必须使用 reviewOf 绑定交付');
  const items = [...new Set(CheckIdsSchema.parse(raw))].map(id => {
    const item = itemFor(a, id);
    if (review && (item.candidate?.ref !== review.evidenceRef || item.candidate.author === child.assignee))
      deny('评审对象必须是该项当前交付，且评审者独立于作者');
    return { id, seq: item.seq };
  });
  const binding: Binding = { ...own(root), waveId: root.waveId, seq: a.seq, items };
  store.setSetting(bindingKey(child), binding);
}

export function acceptanceContext(store: Store, t: StoredTask): Acceptance | undefined {
  const b = t.helper ? bound(store, t) : undefined;
  if (
    t.helper &&
    (!b || b.waveId !== t.waveId || t.helper.parent !== b.rootId || store.getTask(b.rootId)?.revision !== b.revision)
  )
    return;
  const a = read(store, b ?? own(t));
  if (!a) return;
  if (!b) return a;
  const items = a.items.filter(i => b.items.some(x => x.id === i.id)).map(({sourceRefs,sourceSeqs,...item})=>item);
  return { ...a, items, missing: [], covered: [] };
}

export function validateChecks(store: Store, t: StoredTask, checks: Check[]) {
  const a = acceptanceContext(store, t);
  if (!a || (a.final && !t.helper)) deny('请先用 plan 约定清单，子任务需由根任务明确指定 checkIds');
  if (new Set(checks.map(c => c.id)).size !== checks.length) problem('同一验收项只能报告一次');
  const review = t.helper?.reviewOf;
  const full = read(store, a)!;
  if (full.items.reduce((n, i) => n + i.findings.length, 0) + checks.reduce((n, c) => n + (c.findings?.length ?? 0), 0) > 64)
    problem('当前清单最多记录 64 条发现，请合并重复项或拆分任务');
  if (new Set(checks.map(c => c.build).filter(Boolean)).size > 1) problem('同一份交付需对应一个被测版本');
  for (const c of checks) {
    const i = itemFor(a, c.id);
    if(c.coversAll && (!review || c.outcome!=='passed'))deny('仅独立复验通过时可以确认原文覆盖完整');
    if ((c.outcome === 'passed' || c.outcome === 'failed' || c.addresses) && (!c.build || !c.environment))
      problem('请列出被测版本 build 和实际环境 environment');
    if (c.findings && (!review || c.outcome !== 'failed')) deny('仅独立评审的未通过项可以登记发现');
    if (c.addresses && !review && c.outcome !== 'passed') problem('提交修复须先自测通过，未修复时保留原问题');
    if (c.resolves && (!review || c.outcome !== 'passed')) deny('只有对应版本的独立复验可以关闭发现');
    if (c.addresses && review && c.outcome !== 'failed') problem('复验通过用 resolves，复验失败用 addresses 指出原问题');
    for (const id of [...(c.addresses ?? []), ...(c.resolves ?? [])])
      if (!i.findings.some(f => f.id === id)) problem('问题编号不属于此验收项');
  }
}

function currentEvidence(store: Store, ref: string, taskId?: string, revision?: number) {
  const artifact = store.getArtifact(ref);
  if (!artifact || !['delivered', 'accepted'].includes(artifact.verdict)) return false;
  const task = store.getTask(artifact.taskId);
  const attempt = store.getAttempt(artifact.attemptId);
  return (
    task?.status === 'succeeded' &&
    (!taskId || (task.taskId === taskId && task.revision === revision)) &&
    attempt?.status === 'succeeded' &&
    attempt.taskRevision === task.revision &&
    store.listArtifacts(task.taskId).at(-1)?.artifactId === ref
  );
}

function verifyTarget(store: Store, t: StoredTask, i: AcceptanceItem, c: Check, b: Binding) {
  const reviewed = t.helper?.reviewOf;
  const v = i.candidate;
  if (!reviewed || !v || reviewed.evidenceRef !== v.ref || reviewed.taskId !== v.taskId || v.build !== c.build)
    return '被审交付或版本已变化';
  if (!currentEvidence(store, v.ref, v.taskId, v.revision) || store.getTask(v.taskId)?.assignee !== v.author)
    return '原交付已失效';
  if (t.assignee === v.author || t.assignee === reviewed.author) return '作者不能自验';
  if (i.environment && c.environment !== i.environment) return '实测环境不符';
  if (i.seq > b.seq && (i.decision || i.awaiting || c.outcome === 'unverified' || c.outcome === 'deferred'))
    return '已有较新的核验或用户决定';
  if (i.findings.some(f => c.addresses?.includes(f.id) && f.changed > b.seq)) return '复验期间发现已更新';
  if (
    c.outcome === 'passed' &&
    (i.findings.some(f => c.resolves?.includes(f.id) && (f.changed > b.seq || f.state !== 'retest')) ||
      (i.state === 'failed' && i.seq > b.seq))
  )
    return '发现已更新或尚未提交修复';
}

function applyReview(a: Acceptance, i: AcceptanceItem, t: StoredTask, c: Check, artifact: Artifact) {
  const seq = a.seq + 1;
  if (c.outcome === 'failed') {
    for (const f of i.findings)
      if (c.addresses?.includes(f.id)) {
        f.state = 'open';
        f.changed = seq;
      }
    for (const f of c.findings ?? []) {
      const id = 'F' + (a.items.reduce((n, x) => n + x.findings.length, 0) + 1);
      i.findings.push({ ...f, id, owner: i.candidate!.author, state: 'open', changed: seq, origin: artifact.artifactId });
    }
  }
  for (const f of i.findings)
    if (c.resolves?.includes(f.id)) {
      f.state = 'resolved';
      f.changed = seq;
    }
  const left = pending(i);
  i.state =
    c.outcome === 'failed' || left.some(f => f.state === 'open')
      ? 'failed'
      : left.length
        ? 'retest'
        : c.outcome === 'passed'
          ? 'passed'
          : 'unverified';
  i.verifier = t.assignee;
  i.coversAll=c.coversAll;
}

function applyCandidate(a: Acceptance, i: AcceptanceItem, t: StoredTask, c: Check, artifact: Artifact) {
  i.candidate = {
    taskId: t.taskId,
    revision: t.revision,
    author: t.assignee,
    ref: artifact.artifactId,
    version: artifact.versionRef,
    build: c.build ?? '',
  };
  i.verifier = undefined;
  i.coversAll=undefined;
  for (const f of pending(i)) {
    f.owner = t.assignee;
    f.state = c.addresses?.includes(f.id) ? 'retest' : 'open';
    f.changed = a.seq + 1;
  }
  const left = pending(i);
  i.state =
    c.outcome === 'failed' || left.some(f => f.state === 'open')
      ? 'failed'
      : left.length
        ? 'retest'
        : c.outcome === 'passed' && !i.independent && (!i.environment || i.environment === c.environment)
          ? 'passed'
          : 'unverified';
}

export const checkNames = { passed: '通过', failed: '未通过', unverified: '待验证', retest: '待复验', deferred: '用户同意延期' };
export function acceptanceLines(a: Acceptance) {
  return a.items.map(i =>
    [
      i.id + ' ' + i.title,
      i.required ? '必验' : '建议',
      i.awaiting ? '等待用户决定' : checkNames[i.state],
      '负责人 ' + i.owner,
      i.method,
      i.environment && '要求 ' + i.environment,
      i.candidate && '版本 ' + (i.candidate.build || '未指定') + ' (' + i.candidate.ref + ')',
      i.verifier && '复验 ' + i.verifier,
      i.evidence,
      i.observed && '环境 ' + i.observed,
      ...i.findings.map(f =>
        [
          f.id,
          f.state === 'resolved' ? '已解决' : f.state === 'retest' ? '待复验' : '待修复',
          f.owner,
          '复现 ' + f.steps,
          '期望 ' + f.expected,
          '实测 ' + f.actual,
        ].join(' · '),
      ),
      i.decision && '用户同意延期 · ' + i.decision.reason + ' · ' + i.decision.owner + ' · ' + i.decision.due,
    ]
      .filter(Boolean)
      .join(' · '),
  );
}

// A required child that stopped is still counted as undelivered. Only explicit
// assignments with passing replacement evidence can cover its responsibility.
function requiredReceipts(store: Store, root: StoredTask, a: Acceptance) {
  const tasks = store.listTasks({ waveId: root.waveId });
  const byId = new Map(tasks.map(t => [t.taskId, t]));
  for (const child of tasks) {
    if (
      !child.helper ||
      !child.required ||
      (child.status === 'succeeded' && !store.getSetting('implicit:' + store.listAttempts(child.taskId).at(-1)?.attemptId))
    )
      continue;
    let current: StoredTask | undefined = child;
    while (current?.helper) {
      const parent: StoredTask | undefined = byId.get(current.helper.parent);
      if (!parent || parent.revision !== (current.helper.parentRevision ?? 1)) {
        current = undefined;
        break;
      }
      current = parent;
    }
    if (current?.taskId !== root.taskId) continue;
    const b = bound(store, child);
    const covered =
      b?.items.length &&
      b.items.every(x => {
        const item = a.items.find(i => i.id === x.id);
        return item?.state === 'passed' && item.candidate?.taskId !== child.taskId && item.seq > b.seq;
      });
    (covered ? a.covered : a.missing).push(child.taskId);
  }
}

function receiptNote(c: Check, i: AcceptanceItem, seq: number) {
  return [
    c.id,
    checkNames[i.state],
    c.build,
    c.environment,
    c.evidence,
    ...i.findings
      .filter(f => f.changed === seq)
      .map(f => f.id + ' ' + (f.state === 'open' ? '待修复' : f.state === 'retest' ? '待复验' : '已解决')),
  ]
    .filter(Boolean)
    .join(' · ');
}

// Called once when the actual artifact is delivered. No provisional report,
// interrupted attempt, or superseded revision can mutate the root projection.
export function settleAcceptance(store: Store, t: StoredTask, artifact: Artifact, report: Report | undefined, implicit: boolean) {
  const b = t.helper ? bound(store, t) : undefined;
  if (t.helper && !b) return;
  const a = read(store, b ?? own(t));
  if (!a) return;
  const checks = report?.checks ?? [];
  const notes: string[] = [];
  const ids = b?.items.map(x => x.id) ?? checks.map(c => c.id);
  const receipt: CheckReceipt = { rootId: a.rootId, revision: a.revision, ids, notes, findings: [], open: [], ignored: false };
  const root = store.getTask(a.rootId);
  const stale =
    !root ||
    root.waveId !== t.waveId ||
    root.revision !== a.revision ||
    a.final ||
    (b && (b.waveId !== t.waveId || t.helper?.parent !== root.taskId || t.helper.parentRevision !== root.revision));
  if (stale) {
    receipt.ignored = true;
    notes.push('未采纳 · 根任务已结算或修订已变化');
    store.setSetting('checkReceipt:' + artifact.artifactId, receipt);
    return;
  }
  let invalidReason = '';
  if (implicit || !report) invalidReason = '未提交正式报告';
  else if (checks.length) {
    try {
      validateChecks(store, t, checks);
    } catch {
      invalidReason = '验收项或证据无效';
    }
  }
  if (!invalidReason && b && !t.helper?.reviewOf && b.items.some(x => itemFor(a, x.id).seq !== x.seq))
    invalidReason = '该项已更新，请先核对新交付';
  if (invalidReason) {
    receipt.ignored = true;
    notes.push('未采纳 · ' + invalidReason);
  } else {
    const reviewing = !!t.helper?.reviewOf;
    const missing = ids.filter(id => !checks.some(c => c.id === id));
    if (missing.length) notes.push('缺少逐项结论 · ' + missing.join('、'));
    // Replacing an artifact invalidates all evidence attached to that version.
    // A new delivery cannot silently keep an old test for an unreported item.
    if (!reviewing && ids.length) {
      const old = new Set(a.items.filter(i => ids.includes(i.id) && i.candidate).map(i => i.candidate!.ref));
      for (const i of a.items) if (i.candidate && old.has(i.candidate.ref) && !ids.includes(i.id)) missing.push(i.id);
      for (const id of missing) {
        const i = itemFor(a, id);
        i.state = pending(i).length ? 'failed' : 'unverified';
        delete i.candidate;
        delete i.decision;
        delete i.awaiting;
        delete i.evidence;
        delete i.proofRef;
        delete i.observed;
        delete i.verifier;
        i.seq = a.seq + 1;
        notes.push(id + ' · 版本变化，需补验');
      }
    }
    for (const c of checks) {
      const i = itemFor(a, c.id);
      const reason = reviewing && b && verifyTarget(store, t, i, c, b);
      if (reason) {
        notes.push(c.id + ' 未采纳 · ' + reason);
        receipt.ignored = true;
        continue;
      }
      if (reviewing) applyReview(a, i, t, c, artifact);
      else applyCandidate(a, i, t, c, artifact);
      i.seq = a.seq + 1;
      i.evidence = c.evidence;
      i.observed = c.environment;
      i.proofRef = artifact.artifactId;
      i.decision = undefined;
      i.awaiting = undefined;
      notes.push(receiptNote(c, i, i.seq));
      receipt.findings.push(...i.findings.filter(f => f.changed === i.seq).map(f => f.id));
      receipt.open.push(...pending(i).map(f => f.id));
    }
  }
  if (!t.helper) {
    // Re-check both the material and its verification when sealing the
    // receipt. A revision may have changed after the review arrived.
    for (const i of a.items) {
      const v = i.candidate;
      if (!v || v.ref === artifact.artifactId) continue;
      if (!currentEvidence(store, v.ref, v.taskId, v.revision) || (i.proofRef && !currentEvidence(store, i.proofRef))) {
        if (i.state !== 'failed') i.state = pending(i).length ? 'retest' : 'unverified';
        i.decision = undefined;
        notes.push(i.id + ' · 交付或复验记录已失效，需要重新核对');
      }
    }
    requiredReceipts(store, t, a);
    a.final = true;
    if (invalidReason) a.missing.push(t.taskId);
    summarizeAcceptance(a);
    a.conflict =
      (!!report?.assessment?.includes('passed') && a.state !== 'passed') ||
      (a.state === 'passed' && !!report?.assessment?.some(v => v !== 'passed')) ||
      undefined;
    if (a.conflict) notes.push('自报结论与逐项验收不一致，请核对原文');
    notes.push('根报告 · 必验通过 ' + a.passed + '/' + a.total + '，未解决 ' + a.open);
  }
  store.setSetting('checkReceipt:' + artifact.artifactId, receipt);
  record(store, a, t, notes, artifact.artifactId);
  settleSources(store,t,a,artifact.artifactId);
}

// Only the ordinary operator answer to this exact, currently pending input
// may authorize a deferral. Agent messages and words in reports never do.
export function prepareDeferral(store: Store, t: StoredTask, attemptId: string, raw: unknown) {
  const request = DeferSchema.parse(raw);
  const a = read(store, own(t));
  if (t.helper || !a || a.final) deny('只有根任务可以为已约定的验收项申请延期');
  const i = itemFor(a, request.id);
  if (i.state !== 'unverified' || pending(i).length || i.awaiting) deny('只能为待验证且无阻塞发现的项目申请延期');
  const decision: Decision = { ...own(t), seq: i.seq, request, ref: i.candidate?.ref };
  store.setSetting('deferDraft:' + attemptId, decision);
}

export function deferralQuestion(store: Store, t: StoredTask, attemptId: string) {
  const d = store.getSetting<Decision>('deferDraft:' + attemptId);
  if (d) store.setSetting('deferDraft:' + attemptId, undefined);
  const a = d && read(store, d);
  if (!d || !a || a.final || t.taskId !== d.rootId || t.revision !== d.revision) return;
  const i = itemFor(a, d.request.id);
  if (i.seq !== d.seq || i.state !== 'unverified') return;
  const { id, owner, reason, due } = d.request;
  const inputId = 'ui-step-' + attemptId;
  i.awaiting = inputId;
  store.setSetting(decisionKey(inputId), d);
  record(store, a, t, ['申请延期 ' + id + ' · ' + reason + ' · ' + owner + ' · ' + due]);
  const allow = '同意延期 ' + id;
  return {
    id: 'answer',
    question:
      '申请延期 ' +
      id +
      ' ' +
      i.title +
      ' · ' +
      reason +
      ' · 补验人 ' +
      owner +
      ' · 期限 ' +
      due +
      '。同意请回复「' +
      allow +
      '」，其他答复保持待验证。',
    options: [{ label: allow }, { label: '继续验证' }],
  };
}

export function answerDeferral(store: Store, id: string, actor: ActorKey, answers: Record<string, string[]>) {
  const d = store.getSetting<Decision>(decisionKey(id));
  if (!d) return;
  if (!actor.startsWith('user:')) deny('仅限用户决定验收延期');
  const root = store.getTask(d.rootId);
  const a = read(store, d);
  if (!a || a.final || !root || root.revision !== d.revision || !['awaiting_human', 'paused', 'running'].includes(root.status))
    return;
  const i = itemFor(a, d.request.id);
  if (i.awaiting !== id || i.seq !== d.seq || d.ref !== i.candidate?.ref || i.state !== 'unverified') return;
  i.awaiting = undefined;
  const approved =
    Object.keys(answers).length === 1 &&
    Array.isArray(answers.answer) &&
    answers.answer.length === 1 &&
    answers.answer[0] === '同意延期 ' + i.id;
  if (approved) {
    i.decision = { ...d.request, inputId: id, actor };
    i.state = 'deferred';
  }
  i.seq = a.seq + 1;
  record(store, a, root, [(approved ? '用户同意延期 ' : '未同意延期 ') + i.id], undefined, actor);
}
