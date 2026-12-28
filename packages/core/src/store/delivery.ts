import type { Task } from '@agora/protocol';
import { reviewMaterial, sharedBoard } from '../runtime/review-material.js';
import { findTargetTaskInvalidation } from '../waitgroup/waitgroup-engine.js';
import type { StoredTask, WorkspaceStateStore } from './state-store.js';

export type DeliveryFacts = Pick<Task,'deliveryState'|'checksPassed'|'requestedBy'|'reviewers'|'assessment'|
  'replacedBy'|'summary'|'interrupted'|'coverageReason'|'localPassed'|'coverageLocal'> & {artifactId?:string};

// Resolve only explicit edges. A successful turn may itself contain a negative
// review, and a later revision may invalidate a previously usable report.
export function resolveDeliveries(store:WorkspaceStateStore, tasks:Map<string,StoredTask>, facts:Map<string,DeliveryFacts>) {
  const next = new Map<string,string | null>();
  for (const t of tasks.values()) {
    const h=t.helper;
    if (!h || (h.parentRevision??1)!==tasks.get(h.parent)?.revision) continue;
    if (t.status==='failed' && t.required && h.replacement) {
      facts.get(t.taskId)!.interrupted=true;
      const id=h.coverage?.taskId ?? h.replacement;
      if (id!=='pending') next.set(t.taskId,id);
    }
    if (h.coverage?.sourceArtifactId && t.status==='succeeded' && t.readOnly && h.action==='review' &&
        h.coverage.sourceArtifactId===facts.get(t.taskId)?.artifactId &&
        ['accepted','delivered'].includes(facts.get(t.taskId)?.deliveryState??'')) next.set(t.taskId,h.coverage.taskId);
    // Only previously recorded delivery edges carry priorArtifact. New follow-ups
    // store a contextRef and never establish or extend an acceptance chain.
    if (!h.followUp || !h.priorArtifact || facts.get(h.followUp)?.artifactId!==h.priorArtifact ||
        tasks.get(h.followUp)?.helper?.coverage) continue;
    // Parallel follow-ups are independent. Never choose a winner by iteration order.
    next.set(h.followUp,next.has(h.followUp) ? null : t.taskId);
  }

  const seen = new Set<string>();
  const verifiedAt = new Map<string,number>();
  function resolve(id:string):string|undefined {
    const entry=facts.get(id)!;
    if (seen.has(id)) return entry.replacedBy;
    seen.add(id);
    const to=next.get(id);
    const t=tasks.get(id)!;
    const h=t.helper;
    const other=to && tasks.get(to);
    if (!h || !other || !other.helper || t.waveId!==other.waveId || t.projectId!==other.projectId ||
        t.projectEpoch!==other.projectEpoch || h.action!==other.helper.action ||
        (!h.coverage?.sourceArtifactId && h.itemId!==other.helper.itemId) ||
        (t.required && !other.required) || !!t.readOnly!==!!other.readOnly ||
        (!h.coverage && !h.missingReport && !h.refused && t.assignee!==other.assignee) || (h.parentRevision??1)!==tasks.get(h.parent)?.revision ||
        (other.helper.parentRevision??1)!==tasks.get(other.helper.parent)?.revision) return;
    if (h.parent!==other.helper.parent) {
      const owner=tasks.get(other.helper.parent);
      if (entry.interrupted || h.coverage || owner?.helper?.followUp!==h.parent || owner.assignee!==tasks.get(h.parent)?.assignee) return;
    }
    const finalId=!h.coverage && next.has(other.taskId) ? resolve(other.taskId) : other.taskId;
    if (!finalId) return;
    const final=tasks.get(finalId)!;
    const report=facts.get(finalId)!;
    const local = h.coverage?.localOnly;
    if (local && (!h.coverage?.sourceArtifactId || h.action!=='review' || !t.readOnly || entry.interrupted ||
        !report.localPassed || !report.assessment?.includes('unverified') || report.assessment.includes('failed'))) return;
    if (!report.artifactId || final.status!=='succeeded' || !['accepted','delivered'].includes(report.deliveryState??'') ||
        report.checksPassed===false || (entry.checksPassed===false && report.checksPassed!==true) ||
        (!local && report.assessment?.some(a=>a!=='passed')) ||
        (!report.assessment?.length && (!entry.interrupted || h.coverage || h.action==='review'))) return;
    // A long chain shares a single final report. Read it once per snapshot.
    if (!verifiedAt.has(finalId)) {
      const art=store.getArtifact(report.artifactId);
      if (!art || reviewMaterial(store,final,art.attemptId)?.needsReview) return;
      verifiedAt.set(finalId,art.createdAt);
    }
    if (entry.interrupted) {
      if (final.helper?.parent!==h.parent || final.assignee===tasks.get(h.parent)?.assignee ||
          (h.action==='review' && !final.readOnly) ||
          !store.listDependencies({targetTaskId:finalId}).some(d=>d.stage==='adopted' && d.requesterTaskId===h.parent) ||
          findTargetTaskInvalidation(store,finalId)) return;
    }
    if (h.coverage) {
      if (verifiedAt.get(finalId)!<t.updatedAt || h.coverage.artifactId!==report.artifactId || h.coverage.taskId!==finalId ||
          final.assignee===tasks.get(h.parent)?.assignee || findTargetTaskInvalidation(store,finalId)) return;
      if (h.coverage.sourceArtifactId && h.itemId &&
          h.coverage.sourceRevision!==store.getBoardItem(sharedBoard(store,t),h.itemId)?.revision) return;
      entry.coverageReason=h.coverage.reason;
      if (local) entry.coverageLocal=true;
    }
    return entry.replacedBy=finalId;
  }
  for (const id of next.keys()) resolve(id);
}
