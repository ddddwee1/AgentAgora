export class AgoraCoreError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string,
    readonly details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
  }
}

export class PolicyForbiddenError extends AgoraCoreError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('POLICY_FORBIDDEN', 403, message, details);
  }
}

export class StaleGenerationError extends AgoraCoreError {
  constructor(agentId: string, provided: number, current: number) {
    super(
      'STALE_GENERATION',
      403,
      `Agent "${agentId}" presented stale generation ${provided} (current active generation: ${current})`,
      { agentId, provided, current },
    );
  }
}

export class IdempotencyConflictError extends AgoraCoreError {
  constructor(actorKey: string, commandId: string) {
    super(
      'IDEMPOTENCY_CONFLICT',
      409,
      `Idempotency conflict for (${actorKey}, ${commandId}): commandId already used with a different commandType or payload`,
      { actorKey, commandId },
    );
  }
}

export class RevisionConflictError extends AgoraCoreError {
  constructor(entity: string, expected: number, actual: number) {
    super(
      'REVISION_CONFLICT',
      409,
      `Revision conflict on ${entity}: expected revision ${expected}, actual ${actual}`,
      { entity, expected, actual },
    );
  }
}

export class AlreadyDecidedError extends AgoraCoreError {
  constructor(entity: string, id: string, currentState: string) {
    super(
      'ALREADY_DECIDED',
      409,
      `${entity} "${id}" is already in state "${currentState}"`,
      { entity, id, currentState },
    );
  }
}

export class ReconcileConflictError extends AgoraCoreError {
  constructor(intentId: string, reason: string) {
    super('RECONCILE_CONFLICT', 409, `Reconciliation rejected for "${intentId}": ${reason}`, { intentId, reason });
  }
}

export class DirectoryLockError extends AgoraCoreError {
  constructor(code: 'LOCK_HELD' | 'RECONCILIATION_PROTECTED', targetDir: string, message: string) {
    super(code, 409, message, { targetDir });
  }
}

export class BudgetExhaustedError extends AgoraCoreError {
  constructor(waveId: string, reason: string) {
    super('BUDGET_EXHAUSTED', 409, `Wave "${waveId}" budget exhausted: ${reason}`, { waveId, reason });
  }
}

export class EntityNotFoundError extends AgoraCoreError {
  constructor(entity: string, id: string) {
    super('NOT_FOUND', 404, `${entity} "${id}" not found`, { entity, id });
  }
}
