import { verifyIdentity, type Identity } from './identity.js';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { LibraryIdSchema } from '@agora/protocol';
import { entryLimit, fileLimit, validPath } from '../library-files.js';
import { invalid } from '../support.js';

export const byteLimit = 8 * 1024 * 1024;
export const wireLimit = 16 * 1024 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const isText = (bytes: Buffer) => isUtf8(bytes) && !bytes.includes(0);
export const isArticle = (path: string) => path.startsWith('knowledge/') && path.endsWith('.md') && validPath(path);

export type Article = {path: string; id: string; size: number; sha256: string};
export type ArticleMeta = {id?: string; title?: string; kind?: string; tags: string[]; links: string[]};
export type Manifest = {
  schema: 1;
  sourceId: string;
  revision: number;
  parent: string | null;
  treeSha256: string;
  version: string;
  articles: Article[];
};
export type Snapshot = {identity:Identity; manifest: Manifest; bodies: Buffer[]};
export type DeltaSnapshot = {identity:Identity; manifest: Manifest; delta: true; base: string; bodies: Record<string, Buffer>};

export function parseArticleMeta(text: string): ArticleMeta {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!front || front[1]!.length > 16384) return {tags: [], links: []};
  try {
    const fields = parse(front[1]!, {maxAliasCount: 0});
    if (!fields || typeof fields !== 'object') return {tags: [], links: []};
    const str = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim().slice(0, 256) : undefined;
    const list = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(x => x.trim().slice(0, 128)).slice(0, 64) : [];
    return {id: str(fields.id), title: str(fields.title), kind: str(fields.kind), tags: list(fields.tags), links: list(fields.links)};
  } catch { return {tags: [], links: []}; }
}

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

export function decodeSnapshot(raw: Buffer, expected: string): Snapshot | DeltaSnapshot {
  if (raw.length > wireLimit || !isUtf8(raw)) badSnapshot();
  const value = JSON.parse(raw.toString());
  const manifest = verifyManifest(value?.manifest, expected);
  const identity=verifyIdentity(manifest,value.identity);
  if (value.delta === true) {
    if (typeof value.base !== 'string' || !hash.test(value.base) || !value.bodies || typeof value.bodies !== 'object' || Array.isArray(value.bodies)) badSnapshot();
    const needed = new Map<string, Article>();
    for (const article of manifest.articles) needed.set(article.sha256, article);
    const bodies: Record<string, Buffer> = {};
    for (const [sha, body] of Object.entries(value.bodies as Record<string, unknown>)) {
      const article = needed.get(sha);
      if (!article || typeof body !== 'string') badSnapshot();
      const bytes = Buffer.from(body, 'base64');
      if (bytes.toString('base64') !== body) badSnapshot();
      bodies[sha] = verifyBody(article, bytes);
    }
    return {manifest,identity, delta: true, base: value.base, bodies};
  }
  if (!Array.isArray(value.bodies) || value.bodies.length !== manifest.articles.length) badSnapshot();
  const bodies = manifest.articles.map((article, index) => {
    const body = value.bodies[index];
    if (typeof body !== 'string') badSnapshot();
    const bytes = Buffer.from(body, 'base64');
    if (bytes.toString('base64') !== body) badSnapshot();
    return verifyBody(article, bytes);
  });
  return {manifest,identity, bodies};
}
