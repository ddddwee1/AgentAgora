import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from './errors.js';

export function required<T>(value: T | null | undefined, entity: string, id: string): T {
  if (value == null) throw new EntityNotFoundError(entity, id);
  return value;
}

export function fail(code: string, status: number, message: string, details?: Record<string, unknown>): never {
  throw new AgoraCoreError(code, status, message, details);
}

/** A path as the file system spells it. macOS also opens `Packages` for `packages`, and compared as typed the two would pass for different places. */
export function physicalPath(path: string): string {
  return realpathSync.native(path);
}

/** The nearest part of a path that exists, as the file system spells it, and the names below it that do not exist yet. */
function existingPart(path: string): { real: string; rest: string[] } {
  const rest: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try { return { real: physicalPath(current), rest }; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || dirname(current) === current) throw error;
      rest.unshift(basename(current));
    }
  }
}

/**
 * Where a path leads, also before it exists: its existing part resolved, with links and the spelling on the disk,
 * and the rest as typed. A link to `.git` or another spelling of it is found here, before a directory is made.
 */
export function plannedPath(path: string): string {
  const { real, rest } = existingPart(path);
  return join(real, ...rest);
}

/**
 * One key for one place, whatever its spelling and whether it exists yet. Upper and lower case always count as the same:
 * where the disk tells them apart, two directories that differ only in case merely wait for each other. Folding only
 * some paths could miss that one directory lies inside another, as across a volume mounted inside another one.
 */
export function placeKey(path: string): string {
  return plannedPath(path).normalize('NFC').toLowerCase();
}

/** A relative path that leads into a Git directory. Git itself takes every spelling of `.git` for its own. */
export const insideGit = (relativePath: string) => relativePath.split(sep).some(part => part.toLowerCase() === '.git');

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

/** A name that is safe in a path, a channel and a key of a record. */
export function validName(value: string, label: string): string {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u.test(value) || Object.hasOwn(Object.prototype, value))
    invalid('INVALID_NAME', 'Invalid ' + label + ' ' + value);
  return value;
}

/** Empty lines around a message say nothing. The first line of pasted code keeps its indentation. */
export const trimMessage = (text: string) => text.trim().includes('\n') ? text.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : text.trim();

/** The known name that a mistyped one most likely meant. Case and separators are not mistakes. */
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
