// One-time offline importer. No Git dependency in the server or client.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import { KnowledgeStore } from '../packages/core/dist/knowledge/store.js';
import { digest } from '../packages/core/dist/knowledge/snapshot.js';

const [repo, target, id, ...extra] = process.argv.slice(2);
if (!repo || !target || !id || extra.length) throw new Error('node scripts/import-knowledge.mjs <clone> <state> <id>');
process.umask(0o077);
const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
  '--git-dir=' + resolve(repo, '.git'), ...args], {env: {PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'}, maxBuffer: 16 * 1024 * 1024});
const ref = 'refs/remotes/origin/published';
const tip = git('show-ref', '--verify', '--hash', ref).toString().trim();
const revisions = git('rev-list', '--reverse', '--parents', tip).toString().trim().split('\n');
if (git('rev-parse', '--is-shallow-repository').toString().trim() !== 'false' ||
    revisions.some((line, n) => line.split(' ').length !== (n ? 2 : 1))) throw new Error('需要完整、线性的发布历史');
const home = resolve(target);
mkdirSync(home, {recursive: true, mode: 0o700});
const store = new KnowledgeStore(join(home, 'knowledge.sqlite'));
if (store.head(id)) { store.close(); throw new Error('目标目录已存在知识库 ' + id); }
const audit = [];
let base = null;
try {
  for (const line of revisions) {
    const commit = line.split(' ')[0];
    const tree = git('ls-tree', '-rz', commit);
    if (!isUtf8(tree)) throw new Error('非 UTF-8 路径');
    const files = tree.toString().split('\0').filter(Boolean).map(entry => {
      const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
      if (!match) throw new Error('发现未支持的文件类型，已停止迁移');
      return {path: match[2], bytes: git('cat-file', 'blob', match[1])};
    });
    const manifest = store.publish(id, base, files, commit);
    base = manifest.version;
    const exported = new Map(store.export(id, manifest.revision).map(f => [f.path, f.bytes]));
    if (exported.size !== files.length || files.some(f => !exported.get(f.path)?.equals(f.bytes)))
      throw new Error('逐字节复核失败 ' + commit);
    audit.push({commit, revision: manifest.revision, version: base, documents: manifest.articles.length,
      files: files.map(f => ({path: f.path, size: f.bytes.length, sha256: digest(f.bytes)}))});
  }
} finally { store.close(); }
const report = {sourceId: id, tip, revisions: audit.length, verifiedFiles: audit.reduce((n, r) => n + r.files.length, 0)};
const reportFile = existsSync(join(home, 'migration.json')) ? 'migration-' + id + '.json' : 'migration.json';
writeFileSync(join(home, reportFile), JSON.stringify({...report, audit}, null, 2) + '\n', {flag: 'wx'});
console.log(JSON.stringify(report));
