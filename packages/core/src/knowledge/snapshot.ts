import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { LibraryIdSchema } from '@agora/protocol';
import { entryLimit, fileLimit, validPath } from '../library-files.js';
import { invalid } from '../support.js';

export const byteLimit = 8 * 1024 * 1024;
export const wireLimit = 16 * 1024 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const isText = (bytes: Buffer) => isUtf8(bytes) && !bytes.includes(0);
export const isArticle = (path: string) => path.startsWith('knowledge/') && path.endsWith('.md') && validPath(path);

export type Article = {path: string; id: string; size: number; sha256: string};
export type Manifest = {
  schema: 1;
  sourceId: string;
  revision: number;
  parent: string | null;
  treeSha256: string;
  version: string;
  articles: Article[];
};
export type Snapshot = {manifest: Manifest; bodies: Buffer[]};

export function badSnapshot(): never {
  invalid('LIBRARY_SNAPSHOT', '知识快照的来源、版本、目录或正文校验失败');
}

const hash = /^[a-f0-9]{64}$/;
export function manifestFor(sourceId: string, revision: number, parent: string | null, treeSha256: string, articles: Article[]): Manifest {
  if (!LibraryIdSchema.safeParse(sourceId).success || !Number.isSafeInteger(revision) || revision < 1 ||
      (revision === 1 ? parent !== null : typeof parent !== 'string' || !hash.test(parent)) ||
      typeof treeSha256 !== 'string' || !hash.test(treeSha256) || !Array.isArray(articles) || articles.length > entryLimit) badSnapshot();
  const ids = new Set<string>();
  let bytes = 0, previous = '';
  // Explicit field order makes the revision independent of JSON object order.
  const entries = articles.map(item => {
    if (!item || typeof item !== 'object') badSnapshot();
    const {path, id, size, sha256} = item;
    if (typeof path !== 'string' || !isArticle(path) || path <= previous ||
        typeof id !== 'string' || !id.trim() || id.length > 1024 || /\p{C}/u.test(id) || ids.has(id) ||
        !Number.isSafeInteger(size) || size < 0 || size > fileLimit || (bytes += size) > byteLimit ||
        typeof sha256 !== 'string' || !hash.test(sha256)) badSnapshot();
    ids.add(id);
    previous = path;
    return {path, id, size, sha256};
  });
  const version = digest(JSON.stringify([1, sourceId, revision, parent, treeSha256, entries]));
  return {schema: 1, sourceId, revision, parent, treeSha256, version, articles: entries};
}

export function verifyManifest(value: Manifest, expected: string) {
  if (!value || value.schema !== 1 || value.sourceId !== expected) badSnapshot();
  const manifest = manifestFor(expected, value.revision, value.parent, value.treeSha256, value.articles);
  if (manifest.version !== value.version) badSnapshot();
  return manifest;
}

export function verifyBody(article: Article, bytes: Buffer) {
  if (bytes.length !== article.size || digest(bytes) !== article.sha256 || !isText(bytes)) badSnapshot();
  return bytes;
}

export function decodeSnapshot(raw: Buffer, expected: string): Snapshot {
  if (raw.length > wireLimit || !isUtf8(raw)) badSnapshot();
  const value = JSON.parse(raw.toString());
  const manifest = verifyManifest(value?.manifest, expected);
  if (!Array.isArray(value.bodies) || value.bodies.length !== manifest.articles.length) badSnapshot();
  const bodies = manifest.articles.map((article, index) => {
    const body = value.bodies[index];
    if (typeof body !== 'string') badSnapshot();
    const bytes = Buffer.from(body, 'base64');
    if (bytes.toString('base64') !== body) badSnapshot();
    return verifyBody(article, bytes);
  });
  return {manifest, bodies};
}
