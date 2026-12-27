import YAML from 'yaml';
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

/** A restore may recover a team but must not silently relax its current permission policy. */
export function planConfig(text:string|undefined) {
  const doc=YAML.parseDocument(text?.trim()?text:'version: 1');
  if(doc.errors.length) throw doc.errors[0];
  if(doc.getIn(['runtime','defaultPermissionMode'])==='plan') return;
  doc.setIn(['runtime','defaultPermissionMode'],'plan');
  return doc.toString();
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
