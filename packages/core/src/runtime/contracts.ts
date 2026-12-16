import type { AgentPrincipal, UserInputRecord } from '@agora/protocol';

export type SimulatedCrashPoint =
  | 'after_resume_intent_before_execution_intent'
  | 'after_execution_intent_before_dispatch'
  | 'after_dispatch_before_result'
  | 'after_commit_before_receipt';

export class SimulatedCrashError extends Error {
  constructor(readonly crashPoint: SimulatedCrashPoint) {
    super(`Simulated Daemon crash at "${crashPoint}"`);
    this.name = 'SimulatedCrashError';
  }
}

export interface RunWaveOptions {
  readonly maxTicks?: number;
  readonly signal?: AbortSignal;
}

export interface DispatchPromptContext {
  readonly taskId: string;
  readonly taskRevision: number;
  readonly attemptId: string;
  readonly turnId: string;
  readonly answeredUserInputs: readonly UserInputRecord[];
  readonly resumedGroups?: ReadonlySet<string>;
}

// A PM keeps its identity and MCP tools while doing project work. Coordination
// uses dispatchCoordinationTurn and therefore never competes for an execution slot.
export function taskPool(role: AgentPrincipal['role']): AgentPrincipal['role'] {
  return role === 'pm' ? 'worker' : role;
}
