// Stored alongside task state. A restart must never turn a partially prepared checkout into a writer.
export interface AutomaticTree {
  id: string;
  branch: string;
  requested?: boolean;
  prepared?: string;
  approved?: string;
  verify?: string;
  issue?: string;
  /** When a problem paused the task: equal to the task's pausedAt while that pause lasts. Any other pause is a person's. */
  blockedAt?: number;
}
