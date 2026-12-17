import { unlinkSync } from 'node:fs';
import type { ReorgAllocation, ReorgPlan } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { fingerprint, readConfig, replaceConfig } from './config-file.js';

export interface Cutover {
  file: string;
  previous: string | null;
  output: string;
}

export function undoCutover(journal: Cutover) {
  const { file, previous, output } = journal;
  const live = readConfig(file);
  if (fingerprint(live) === fingerprint(output)) {
    if (previous === null) unlinkSync(file);
    else replaceConfig(file, previous);
  }
}

export function inspectProject(org: AgoraOrchestrator, projectId: string) {
  const {store} = org;
  return {
    projectId,
    board: store.listBoardItems('project:' + projectId),
  };
}

export function validateAllocation(org: AgoraOrchestrator, plan: ReorgPlan, allocation: ReorgAllocation) {
  const targets = new Set(plan.targets.map(t => t.projectId));
  const valid = (id?: string) => {
    if (!id || !targets.has(id)) throw new Error('缺少有效的目标项目 ' + (id ?? ''));
  };
  for (const id of Object.keys(allocation.onboardingBriefs)) valid(id);
  const sources = new Map(plan.sources.map(id => [id, inspectProject(org, id)]));
  const keys = new Set<string>();
  const unique = (key: string) => {
    if (keys.has(key)) throw new Error('重复分配 ' + key);
    keys.add(key);
  };
  for (const op of allocation.boardCarryovers) {
    valid(op.targetProjectId);
    const match = sources.get(op.sourceProjectId)?.board.find(b => b.itemId === op.itemId);
    if (match?.revision !== op.revision) throw new Error('看板修订已变化 ' + op.itemId);
    unique(['board', op.targetProjectId, op.newId ?? op.itemId].join('/'));
  }
}

// Capture the source revisions before applying the new team, which clears project boards.
export function carryBoard(org: AgoraOrchestrator, allocation: ReorgAllocation, chief: string) {
  return allocation.boardCarryovers.map(op => ({
    scopeId: 'project:' + op.targetProjectId,
    itemId: op.newId ?? op.itemId,
    content: org.store.getBoardItem('project:' + op.sourceProjectId, op.itemId)!.content,
    updatedBy: 'agent:' + chief,
  } as const));
}
