import type { UserInputRecord } from '@agora/protocol';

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

// A short-lived receipt for one confirmed turn, kept only on the live engine session.
export interface PromptReceipt {
  taskId:string;
  revision:number;
  turnId:string;
  parts:Map<string,string>;
}

export interface DispatchPromptContext {
  readonly previous?:PromptReceipt;
  readonly sending?:PromptReceipt;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly attemptId: string;
  readonly turnId: string;
  readonly answeredUserInputs: readonly UserInputRecord[];
  readonly resumedGroups?: ReadonlySet<string>;
  readonly freshSession?: boolean;
}
