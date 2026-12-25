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

/** The known name that a mistyped one most likely meant. Case and separators are not mistakes. */
/** Empty lines around a message say nothing. The first line of pasted code keeps its indentation. */
export const trimMessage = (text: string) => text.trim().includes('\n') ? text.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : text.trim();

export function closest(name: string, known: Iterable<string>): string | undefined {
  const plain = (text: string) => text.toLowerCase().replace(/[-_]/g, '');
  const wanted = plain(name);
  let best: string | undefined, least = Math.min(2, Math.ceil(wanted.length / 3)) + 1;
  for (const candidate of known) {
    const other = plain(candidate);
    let row = Array.from({ length: other.length + 1 }, (_, i) => i);
    for (let i = 1; i <= wanted.length; i++) {
      const next = [i];
      for (let j = 1; j <= other.length; j++)
        next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (wanted[i - 1] === other[j - 1] ? 0 : 1));
      row = next;
    }
    if (row[other.length]! < least) {
      least = row[other.length]!;
      best = candidate;
    }
  }
  return best;
}
