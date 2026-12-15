import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KnowledgeDivergenceGroup, KnowledgeKind, KnowledgeSearchHit, KnowledgeStatus } from '@agora/protocol';
import { parseKnowledgeMarkdown, type ParsedKnowledgeDocument } from './knowledge-markdown.js';

export abstract class KnowledgeIndex {
  abstract readonly knowledgeDir: string;
  abstract readonly indexDbPath: string;
  abstract readonly indexMdPath: string;
  protected abstract ensureDirectoryLayout(): void;

  /** Rebuild the local FTS, backlink and divergence indexes from the published Markdown files. */
  rebuildDerivedIndex(): {
    readonly totalEntries: number;
    readonly divergences: KnowledgeDivergenceGroup[];
  } {
    this.ensureDirectoryLayout();
    const docs: Array<ParsedKnowledgeDocument & { readonly filePath: string }> = [];

    for (const file of readdirSync(this.knowledgeDir).sort()) {
      if (!file.endsWith('.md')) continue;
      const filePath = join(this.knowledgeDir, file);
      try {
        const parsed = parseKnowledgeMarkdown(readFileSync(filePath, 'utf8'));
        docs.push({ ...parsed, filePath });
      } catch {
        // skip non-entry markdown files
      }
    }

    // Build supersedes graph & backlinks
    const supersededBy = new Map<string, Set<string>>();
    const backlinksById = new Map<string, Set<string>>();
    const docById = new Map(docs.map(doc => [doc.entry.id, doc]));
    const link = (map: Map<string, Set<string>>, key: string, value: string) => {
      const set = map.get(key) ?? new Set<string>();
      set.add(value);
      map.set(key, set);
    };
    for (const { entry, extractedLinks } of docs) {
      for (const id of entry.supersedes) link(supersededBy, id, entry.id);
      for (const id of extractedLinks) link(backlinksById, id, entry.id);
    }

    // Determine which entries are themselves superseded by at least one non-deprecated successor
    const isSuperseded = (id: string): boolean => {
      const succs = supersededBy.get(id);
      if (!succs || succs.size === 0) return false;
      for (const succId of succs) {
        const succ = docById.get(succId);
        if (succ && succ.entry.status !== 'deprecated') return true;
      }
      return false;
    };

    // Detect cross-machine divergences: >= 2 active (non-superseded, non-deprecated) entries superseding the SAME oldId!
    const divergedWith = new Map<string, Set<string>>();
    const divergences: KnowledgeDivergenceGroup[] = [];
    for (const [oldId, successors] of [...supersededBy.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const activeCompeting = [...successors]
        .filter((sid) => {
          const s = docById.get(sid);
          return s && s.entry.status !== 'deprecated' && !isSuperseded(sid);
        })
        .sort();
      if (activeCompeting.length >= 2) {
        divergences.push({
          supersededId: oldId,
          competingIds: activeCompeting,
          status: 'open',
        });
        for (const id of activeCompeting) {
          for (const other of activeCompeting) if (other !== id) link(divergedWith, id, other);
        }
      }
    }

    const computeEffectiveStatus = (d: ParsedKnowledgeDocument): KnowledgeStatus => {
      if (d.entry.status === 'deprecated') return 'deprecated';
      if (isSuperseded(d.entry.id)) return 'superseded';
      if ((divergedWith.get(d.entry.id)?.size ?? 0) > 0) return 'diverged';
      return d.entry.status;
    };

    // Rebuild index.sqlite cleanly with FTS5
    const indexDb = new DatabaseSync(this.indexDbPath);
    try {
      indexDb.exec(`
        PRAGMA journal_mode = WAL;
        DROP TABLE IF EXISTS kb_entries;
        DROP TABLE IF EXISTS kb_divergences;
        DROP TABLE IF EXISTS kb_fts;

        CREATE TABLE kb_entries (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT NOT NULL,
          status TEXT NOT NULL,
          effective_status TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          links_json TEXT NOT NULL,
          backlinks_json TEXT NOT NULL,
          supersedes_json TEXT NOT NULL,
          diverged_with_json TEXT NOT NULL,
          author TEXT NOT NULL,
          reviewed_by TEXT,
          updated_at TEXT NOT NULL,
          body TEXT NOT NULL,
          file_path TEXT NOT NULL,
          snapshot_hash TEXT NOT NULL
        );

        CREATE TABLE kb_divergences (
          superseded_id TEXT PRIMARY KEY,
          competing_ids_json TEXT NOT NULL,
          status TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE kb_fts USING fts5(
          entry_id UNINDEXED,
          title,
          tags,
          body,
          tokenize = 'unicode61'
        );
      `);

      const insertEntry = indexDb.prepare(
        `INSERT INTO kb_entries (
           id, title, kind, scope, status, effective_status, tags_json, links_json, backlinks_json,
           supersedes_json, diverged_with_json, author, reviewed_by, updated_at, body, file_path, snapshot_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = indexDb.prepare(`INSERT INTO kb_fts (entry_id, title, tags, body) VALUES (?, ?, ?, ?)`);
      const insertDiv = indexDb.prepare(
        `INSERT INTO kb_divergences (superseded_id, competing_ids_json, status) VALUES (?, ?, ?)`,
      );

      indexDb.exec('BEGIN IMMEDIATE');
      try {
        for (const d of docs) {
          const eff = computeEffectiveStatus(d);
          const backlinks = [...(backlinksById.get(d.entry.id) ?? [])].sort();
          const peers = [...(divergedWith.get(d.entry.id) ?? [])].sort();
          insertEntry.run(
            d.entry.id,
            d.entry.title,
            d.entry.kind,
            d.entry.scope,
            d.entry.status,
            eff,
            JSON.stringify(d.entry.tags),
            JSON.stringify(d.extractedLinks),
            JSON.stringify(backlinks),
            JSON.stringify(d.entry.supersedes),
            JSON.stringify(peers),
            d.entry.author,
            d.entry.reviewedBy ?? null,
            d.entry.updatedAt,
            d.body,
            d.filePath,
            d.snapshotHash,
          );
          insertFts.run(d.entry.id, d.entry.title, d.entry.tags.join(' '), d.body);
        }
        for (const div of divergences) {
          insertDiv.run(div.supersededId, JSON.stringify(div.competingIds), div.status);
        }
        indexDb.exec('COMMIT');
      } catch (err) {
        indexDb.exec('ROLLBACK');
        throw err;
      }
    } finally {
      indexDb.close();
    }

    // Generate derived _index.md (gitignored)
    const lines: string[] = [
      '# AgentAgora L2 Knowledge Commons Index (Derived — Do Not Commit)',
      '',
      `Entries: ${docs.length} · Open Divergences: ${divergences.length}`,
      '',
    ];
    if (divergences.length > 0) {
      lines.push('## Open Divergences (Requires Resolution)', '');
      for (const div of divergences) {
        lines.push(`- \`${div.supersededId}\` superseded concurrently by: ${div.competingIds.map((c) => `\`${c}\``).join(', ')}`);
      }
      lines.push('');
    }
    lines.push('## Knowledge Entries', '');
    for (const d of docs) {
      const eff = computeEffectiveStatus(d);
      const backlinks = [...(backlinksById.get(d.entry.id) ?? [])].sort();
      const blText = backlinks.length > 0 ? ` · backlinks: ${backlinks.join(', ')}` : '';
      lines.push(`- [${d.entry.title}](./knowledge/${d.entry.id}.md) (\`${d.entry.id}\`, ${d.entry.kind}, **${eff}**)${blText}`);
    }
    writeFileSync(this.indexMdPath, `${lines.join('\n')}\n`, 'utf8');

    return { totalEntries: docs.length, divergences };
  }

  private readIndex<T>(query: (db: DatabaseSync) => T): T {
    if (!existsSync(this.indexDbPath)) this.rebuildDerivedIndex();
    const db = new DatabaseSync(this.indexDbPath, { readOnly: true });
    try {
      return query(db);
    } finally {
      db.close();
    }
  }

  searchKnowledge(query: string, options?: {
    readonly kind?: KnowledgeKind;
    readonly includeSuperseded?: boolean;
    readonly limit?: number;
  }): KnowledgeSearchHit[] {
    return this.readIndex(db => {
      const select = (where: string, args: string[], ranked = false) => {
        const score = ranked ? 'bm25(kb_fts)' : '0';
        const source = ranked ? 'kb_fts JOIN kb_entries e ON e.id = kb_fts.entry_id' : 'kb_entries e';
        const clauses = [where];
        if (options?.kind) {
          clauses.push('e.kind = ?');
          args.push(options.kind);
        }
        if (!options?.includeSuperseded) clauses.push("e.effective_status NOT IN ('superseded', 'deprecated')");
        const order = ranked ? 'rank_score ASC, e.updated_at DESC' : 'e.updated_at DESC';
        const sql = `SELECT e.*, ${score} AS rank_score FROM ${source} WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT ?`;
        return db.prepare(sql).all(...args, options?.limit ?? 20).map(r => this.mapIndexEntryRow(r));
      };
      const text = query.trim();
      if (!text) return select('1=1', []);
      const terms = text.split(/[\s"'*^():\-/\\]+/).filter(Boolean);
      if (terms.length) {
        const hits = select('kb_fts MATCH ?', [terms.map(term => `"${term}"`).join(' OR ')], true);
        if (hits.length) return hits;
      }
      // unicode61 can treat a continuous CJK phrase as one token.
      const columns = ['id', 'title', 'tags_json', 'body'];
      const like = columns.map(column => `LOWER(e.${column}) LIKE ?`).join(' OR ');
      return select('(' + like + ')', columns.map(() => '%' + text.toLowerCase() + '%'));
    });
  }

  readKnowledge(entryId: string): (KnowledgeSearchHit & { readonly body: string; readonly markdown: string }) | null {
    return this.readIndex(db => {
      const row = db.prepare('SELECT * FROM kb_entries WHERE id = ?').get(entryId);
      if (!row) return null;
      const hit = this.mapIndexEntryRow(row);
      const body = String(row.body ?? '');
      const markdown = existsSync(hit.filePath) ? readFileSync(hit.filePath, 'utf8') : body;
      return { ...hit, body, markdown };
    });
  }

  listDivergences(): KnowledgeDivergenceGroup[] {
    return this.readIndex(db => db.prepare('SELECT * FROM kb_divergences ORDER BY superseded_id').all().map(r => ({
      supersededId: String(r.superseded_id),
      competingIds: JSON.parse(String(r.competing_ids_json)) as string[],
      status: String(r.status) as 'open' | 'resolved',
    })));
  }

  private mapIndexEntryRow(r: Record<string, unknown>): KnowledgeSearchHit {
    return {
      id: String(r.id),
      title: String(r.title),
      kind: String(r.kind) as KnowledgeKind,
      scope: String(r.scope),
      layer: 'L2',
      status: String(r.status) as KnowledgeStatus,
      effectiveStatus: String(r.effective_status) as KnowledgeStatus,
      tags: JSON.parse(String(r.tags_json)) as string[],
      links: JSON.parse(String(r.links_json)) as string[],
      backlinks: JSON.parse(String(r.backlinks_json)) as string[],
      supersedes: JSON.parse(String(r.supersedes_json)) as string[],
      divergedWith: JSON.parse(String(r.diverged_with_json)) as string[],
      author: String(r.author),
      reviewedBy: r.reviewed_by === null ? null : String(r.reviewed_by),
      updatedAt: String(r.updated_at),
      score: r.rank_score !== undefined ? Number(r.rank_score) : undefined,
      snippet: String(r.body ?? '').slice(0, 200),
      filePath: String(r.file_path),
      snapshotHash: String(r.snapshot_hash),
    };
  }

}
