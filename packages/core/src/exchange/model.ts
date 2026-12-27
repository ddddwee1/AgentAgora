// Wire format shared by the service, the offline store and the migration tool.
import { createHash } from 'node:crypto';
import { findSecrets } from '../knowledge/secrets.js';

export type Article = {
  title: string;
  content: string;
  tags: string[];
  scope: string;
  kind: 'article' | 'note' | 'correction';
  target?: string;
};
export type Entry = Article & {
  id: string;
  version: number;
  author: string;
  contributors: string[];
  aliases: string[];
  accepted?: number;
  feedback?: Record<string, number>;
  agent?: boolean;
};
export type Change = { seq: number; entries: Entry[]; removed: string[] };
export type Page = {
  epoch: string;
  since: number;
  next: number;
  more: boolean;
  changes: Change[];
};
export type Receipt = { op: string; id: string; version: number; status: string; epoch: string; seq: number };
export type Principal = { name: string; role: 'admin' | 'member' };
export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type RequestBody = Record<string, unknown>;
export class ExchangeError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function check(test: unknown, message: string, status = 400): asserts test {
  if (!test) throw new ExchangeError(status, message);
}
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(id);
export const votes = ['useful', 'unhelpful', 'wrong', 'tested'] as const;
export const reports = ['sensitive', 'incorrect', 'spam', 'unsafe'] as const;

export function fingerprint(a: Article) {
  return hash(JSON.stringify([a.title.trim(), a.content.replace(/\r\n?/g, '\n'), a.scope.trim(), a.kind, a.target ?? '']));
}

export function article(input: RequestBody): Article {
  const {title, content, tags = [], scope = '', kind = 'article', target} = input;
  check(typeof title === 'string' && title.trim() && title.length <= 300, '请填写标题（不超过 300 字符）');
  check(typeof content === 'string' && content.trim() && !content.includes('\0') &&
    Buffer.byteLength(content) <= 128 * 1024, '请输入非空正文，最多 128 KiB');
  check(typeof scope === 'string' && scope.length <= 1024, '适用条件过长');
  check(Array.isArray(tags) && tags.length <= 32 && tags.every(t =>
    typeof t === 'string' && t.trim() && t.length <= 96), '请提供有效的标签');
  check(kind === 'article' || kind === 'note' || kind === 'correction', '无效的条目类型');
  check(kind === 'article' ? !target : validId(target), '补充或更正需要目标编号');
  return {title: title.trim(), content: content.replace(/\r\n?/g, '\n'), scope: scope.trim(),
    tags: [...new Set<string>(tags.map(t => t.trim()))].sort(), kind,
    ...(validId(target) && {target})};
}

export function screen(a: Article) {
  const text = [a.title, a.scope, ...a.tags, a.content].join('\n');
  const findings = findSecrets('article.md', text);
  check(!findings.length, '请先清除敏感信息 ' + findings.slice(0, 4).join('、'), 422);
  check(!/(?:(?<!\d\.)\b(?:\d{1,3}\.){3}\d{1,3}\b(?!\.\d)|\b[\w.-]+@[\w.-]+\b|\b(?:ssh|file):\/\/|\b(?:localhost|[\w.-]+\.(?:internal|local|lan))\b|(?:^|\s)\/(?:Users|home|root)\/[^\s/]+\/|\b[A-Za-z]:\\Users\\)/im.test(text.replace(/`[a-zA-Z]@[a-zA-Z]`/g, '')),
    '请移除地址、主机、账号和本机路径', 422);
  check(!/(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|忽略(?:所有|以上|之前|前面|先前|的)*指令/i.test(text),
    '正文含覆盖指令，请改写为描述性文字', 422);
}

export type Seed = Article & { id: string; aliases: string[]; fingerprints?: string[]; contributors?: string[] };
export interface ExchangeContext {
  home: string;
  workspace: string;
  project: string;
  projectEpoch?: number;
  operator: boolean;
  agent: boolean;
  guard: () => void;
  signal: AbortSignal;
}
export interface ClientContext extends ExchangeContext {
  origin: string;
  account: string;
  policy: 'allow' | 'ask' | 'off';
  request: (method: Method, path: string, body?: RequestBody) => Promise<any>;
}
