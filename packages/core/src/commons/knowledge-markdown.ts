import { createHash, randomBytes } from 'node:crypto';
import { type KnowledgeEntry, KnowledgeEntrySchema } from '@agora/protocol';
import YAML from 'yaml';

export interface ParsedKnowledgeDocument {
  readonly entry: KnowledgeEntry;
  readonly body: string;
  readonly markdown: string;
  readonly snapshotHash: string;
  readonly extractedLinks: readonly string[];
}

export function computeSnapshotHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function slugifyKnowledgeTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii || 'note';
}

/** Generates a collision-free global knowledge ID safe for multi-machine Git commits without merge conflicts. */
export function generateKnowledgeId(titleOrSlug: string, now = Date.now()): string {
  const slug = slugifyKnowledgeTitle(titleOrSlug);
  const ts = now.toString(36);
  const rand = randomBytes(4).toString('hex');
  return `${slug}-${ts}-${rand}`;
}

export function extractWikiLinks(body: string): string[] {
  const links = new Set<string>();
  const regex = /\[\[([a-zA-Z0-9._:/-]+)\]\]/g;
  let match: RegExpExecArray | null = null;
  while ((match = regex.exec(body)) !== null) {
    if (match[1]) links.add(match[1]);
  }
  return [...links];
}

export function serializeKnowledgeMarkdown(entry: KnowledgeEntry, body: string): string {
  const validated = KnowledgeEntrySchema.parse(entry);
  const frontmatterObj: Record<string, unknown> = {
    id: validated.id,
    title: validated.title,
    kind: validated.kind,
    scope: validated.scope,
    status: validated.status,
    supersedes: validated.supersedes,
    tags: validated.tags,
    links: validated.links,
    evidence: validated.evidence,
    author: validated.author,
    reviewedBy: validated.reviewedBy ?? null,
    updatedAt: validated.updatedAt,
  };
  const yamlText = YAML.stringify(frontmatterObj, { lineWidth: 0 }).trimEnd();
  const cleanBody = body.trim();
  return `---\n${yamlText}\n---\n\n${cleanBody}\n`;
}

export function parseKnowledgeMarkdown(raw: string): ParsedKnowledgeDocument {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new Error('Knowledge Markdown document is missing YAML frontmatter delimited by ---');
  }
  const frontmatterRaw = YAML.parse(match[1] ?? '');
  const entry = KnowledgeEntrySchema.parse(frontmatterRaw);
  const body = (match[2] ?? '').trim();
  const wikiLinks = extractWikiLinks(body);
  const extractedLinks = [...new Set([...entry.links, ...wikiLinks])];
  return {
    entry,
    body,
    markdown: normalized,
    snapshotHash: computeSnapshotHash(normalized),
    extractedLinks,
  };
}
