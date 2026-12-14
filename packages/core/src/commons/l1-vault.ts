import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KnowledgeEntry, KnowledgeKind, KnowledgeSearchHit } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import {
  generateKnowledgeId,
  parseKnowledgeMarkdown,
  type ParsedKnowledgeDocument,
  serializeKnowledgeMarkdown,
} from './knowledge-markdown.js';

export interface L1VaultEntryDocument extends ParsedKnowledgeDocument {
  readonly projectId: string;
  readonly filePath: string;
}

/**
 * Project-scoped L1 private Knowledge Vault (`projects/<projectId>/vault/knowledge/`).
 * Workers propose L1 drafts, Project PMs verify/deprecate L1 entries and nominate immutable snapshots for L2.
 */
export class ProjectKnowledgeVault {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  private getProjectKnowledgeDir(projectId: string): string {
    return join(this.baseDir, 'projects', projectId, 'vault', 'knowledge');
  }

  private getEntryPath(projectId: string, entryId: string): string {
    const safeId = entryId.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeId || safeId !== entryId) {
      throw new Error(`Invalid knowledge entry ID "${entryId}"`);
    }
    return join(this.getProjectKnowledgeDir(projectId), `${safeId}.md`);
  }

  proposeEntry(input: {
    readonly projectId: string;
    readonly id?: string;
    readonly title: string;
    readonly kind: KnowledgeKind;
    readonly body: string;
    readonly tags?: readonly string[];
    readonly links?: readonly string[];
    readonly supersedes?: readonly string[];
    readonly evidence?: readonly string[];
    readonly author: string;
    readonly initialStatus?: 'draft' | 'verified';
    readonly reviewedBy?: string | null;
    readonly now?: number;
  }): L1VaultEntryDocument {
    const now = input.now ?? Date.now();
    const id = input.id ?? generateKnowledgeId(input.title, now);
    const dir = this.getProjectKnowledgeDir(input.projectId);
    mkdirSync(dir, { recursive: true });
    const entry: KnowledgeEntry = {
      id,
      title: input.title,
      kind: input.kind,
      scope: `project:${input.projectId}`,
      status: input.initialStatus ?? 'draft',
      supersedes: [...(input.supersedes ?? [])],
      tags: [...(input.tags ?? [])],
      links: [...(input.links ?? [])],
      evidence: [...(input.evidence ?? [])],
      author: input.author,
      reviewedBy: input.reviewedBy ?? null,
      updatedAt: new Date(now).toISOString(),
    };
    const markdown = serializeKnowledgeMarkdown(entry, input.body);
    const filePath = this.getEntryPath(input.projectId, id);
    writeFileSync(filePath, markdown, 'utf8');
    return {
      ...parseKnowledgeMarkdown(markdown),
      projectId: input.projectId,
      filePath,
    };
  }

  reviewEntry(input: {
    readonly projectId: string;
    readonly entryId: string;
    readonly verdict: 'verified' | 'deprecated';
    readonly reviewedBy: string;
    readonly now?: number;
  }): L1VaultEntryDocument {
    const existing = this.readEntry(input.projectId, input.entryId);
    if (!existing) throw new EntityNotFoundError('L1KnowledgeEntry', input.entryId);
    const now = input.now ?? Date.now();
    const updated: KnowledgeEntry = {
      ...existing.entry,
      status: input.verdict,
      reviewedBy: input.reviewedBy,
      updatedAt: new Date(now).toISOString(),
    };
    const markdown = serializeKnowledgeMarkdown(updated, existing.body);
    writeFileSync(existing.filePath, markdown, 'utf8');
    return {
      ...parseKnowledgeMarkdown(markdown),
      projectId: input.projectId,
      filePath: existing.filePath,
    };
  }

  readEntry(projectId: string, entryId: string): L1VaultEntryDocument | null {
    const filePath = this.getEntryPath(projectId, entryId);
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    return {
      ...parseKnowledgeMarkdown(raw),
      projectId,
      filePath,
    };
  }

  listEntries(projectId: string): L1VaultEntryDocument[] {
    const dir = this.getProjectKnowledgeDir(projectId);
    if (!existsSync(dir)) return [];
    const docs: L1VaultEntryDocument[] = [];
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.md')) continue;
      const filePath = join(dir, file);
      try {
        const parsed = parseKnowledgeMarkdown(readFileSync(filePath, 'utf8'));
        docs.push({ ...parsed, projectId, filePath });
      } catch {
        // skip malformed markdown files
      }
    }
    return docs;
  }

  searchEntries(
    projectId: string,
    query: string,
    options?: { readonly kind?: KnowledgeKind; readonly includeDrafts?: boolean; readonly limit?: number },
  ): KnowledgeSearchHit[] {
    const docs = this.listEntries(projectId).filter((d) => {
      if (options?.kind && d.entry.kind !== options.kind) return false;
      if (!options?.includeDrafts && d.entry.status === 'draft') return false;
      return true;
    });
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const backlinksById = new Map<string, Set<string>>();
    for (const d of docs) {
      for (const link of d.extractedLinks) {
        let set = backlinksById.get(link);
        if (!set) {
          set = new Set();
          backlinksById.set(link, set);
        }
        set.add(d.entry.id);
      }
    }

    const hits: KnowledgeSearchHit[] = [];
    for (const d of docs) {
      const hayTitle = d.entry.title.toLowerCase();
      const hayTags = d.entry.tags.join(' ').toLowerCase();
      const hayBody = d.body.toLowerCase();
      let score = 0;
      if (terms.length === 0) {
        score = 1;
      } else {
        for (const term of terms) {
          if (hayTitle.includes(term)) score += 3;
          if (hayTags.includes(term)) score += 2;
          if (hayBody.includes(term)) score += 1;
        }
      }
      if (score <= 0) continue;
      hits.push({
        id: d.entry.id,
        title: d.entry.title,
        kind: d.entry.kind,
        scope: d.entry.scope,
        layer: 'L1',
        status: d.entry.status,
        effectiveStatus: d.entry.status,
        tags: d.entry.tags,
        links: [...d.extractedLinks],
        backlinks: [...(backlinksById.get(d.entry.id) ?? [])].sort(),
        supersedes: d.entry.supersedes,
        divergedWith: [],
        author: d.entry.author,
        reviewedBy: d.entry.reviewedBy ?? null,
        updatedAt: d.entry.updatedAt,
        score,
        snippet: d.body.slice(0, 200),
        filePath: d.filePath,
        snapshotHash: d.snapshotHash,
      });
    }
    hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updatedAt.localeCompare(a.updatedAt));
    return hits.slice(0, options?.limit ?? 20);
  }
}
