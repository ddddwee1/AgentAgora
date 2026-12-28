import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import YAML from 'yaml';

export function readConfig(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Configuration must be a regular file');
  return readFileSync(path, 'utf8');
}

export function fingerprint(value?: string) {
  return value === undefined ? null : createHash('sha256').update(value).digest('hex');
}

/** A backup of an earlier release may name an approval mode. No workspace has one any more, and nobody can edit a backup. */
export function withoutApprovalMode(content: string): string {
  const doc = YAML.parseDocument(content);
  if (doc.errors.length || !doc.hasIn(['runtime', 'defaultPermissionMode'])) return content;
  doc.deleteIn(['runtime', 'defaultPermissionMode']);
  return String(doc);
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
