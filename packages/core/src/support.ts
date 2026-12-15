import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from './errors.js';

export function required<T>(value: T | null | undefined, entity: string, id: string): T {
  if (value == null) throw new EntityNotFoundError(entity, id);
  return value;
}

export function fail(code: string, status: number, message: string, details?: Record<string, unknown>): never {
  throw new AgoraCoreError(code, status, message, details);
}

export function invalid(code: string, message: string): never {
  fail(code, 400, message);
}

export function conflict(code: string, message: string): never {
  fail(code, 409, message);
}

export function deny(message: string, details?: Record<string, unknown>): never {
  throw new PolicyForbiddenError(message, details);
}

// Always project a fixed field list. Never spread untrusted input into a record or event.
export function fields<T extends object, K extends keyof T>(source: T, ...keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.map(key => [key, source[key]])) as Pick<T, K>;
}
