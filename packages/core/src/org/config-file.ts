import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

export function readConfig(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Configuration must be a regular file');
  return readFileSync(path, 'utf8');
}

export function fingerprint(value?: string) {
  return value === undefined ? null : createHash('sha256').update(value).digest('hex');
}

export function replaceConfig(path: string, content: string): void {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600 });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
