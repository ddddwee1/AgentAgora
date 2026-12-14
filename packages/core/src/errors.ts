export class AgoraCoreError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, statusCode: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AgoraCoreError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class PolicyForbiddenError extends AgoraCoreError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('POLICY_FORBIDDEN', 403, message, details);
    this.name = 'PolicyForbiddenError';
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
    this.name = 'StaleGenerationError';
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
    this.name = 'IdempotencyConflictError';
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
    this.name = 'RevisionConflictError';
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
    this.name = 'AlreadyDecidedError';
  }
}

export class ReconcileConflictError extends AgoraCoreError {
  constructor(intentId: string, reason: string) {
    super('RECONCILE_CONFLICT', 409, `Reconciliation rejected for "${intentId}": ${reason}`, { intentId, reason });
    this.name = 'ReconcileConflictError';
  }
}

export class DirectoryLockError extends AgoraCoreError {
  constructor(code: 'LOCK_HELD' | 'RECONCILIATION_PROTECTED', targetDir: string, message: string) {
    super(code, 409, message, { targetDir });
    this.name = 'DirectoryLockError';
  }
}

export class BudgetExhaustedError extends AgoraCoreError {
  constructor(waveId: string, reason: string) {
    super('BUDGET_EXHAUSTED', 409, `Wave "${waveId}" budget exhausted: ${reason}`, { waveId, reason });
    this.name = 'BudgetExhaustedError';
  }
}

export class EntityNotFoundError extends AgoraCoreError {
  constructor(entity: string, id: string) {
    super('NOT_FOUND', 404, `${entity} "${id}" not found`, { entity, id });
    this.name = 'EntityNotFoundError';
  }
}
