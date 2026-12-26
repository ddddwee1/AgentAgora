import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { EffortSchema, type ModelCatalog, type CatalogEntry, type ProductionEngineKind } from '@agora/protocol';
import { claudeEnvironment } from './claude/claude-event-mapper.js';
import { JsonRpcStdioTransport, type SpawnFunction } from './json-rpc-stdio.js';

const exec = promisify(execFile);
const validId = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,139}$/.test(s);
const title = (label: unknown, id: string) =>
  typeof label === 'string' && label.trim() && !/[\x00-\x1f\x7f]/.test(label) ? label.trim().slice(0, 100) : id;
const levels = EffortSchema.options;

export function parseCodexCatalog(raw: string): CatalogEntry[] {
  const value = JSON.parse(raw);
  const rows: unknown[] = Array.isArray(value) ? value : value?.models;
  if (!Array.isArray(rows)) return [];
  const result = new Map<string, CatalogEntry>();
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = row.slug;
    if (!validId(id) || result.has(id) || (row.visibility && row.visibility !== 'list')) continue;
    const supported = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.map(v => typeof v === 'string' ? v : v?.effort) : [];
    const efforts = levels.filter(e => supported.includes(e));
    result.set(id, { id, label: title(row.display_name, id), efforts,
      defaultEffort: efforts.find(e => e === row.default_reasoning_level) });
  }
  return [...result.values()];
}

export function parseAgyCatalog(raw: string): CatalogEntry[] {
  const groups = new Map<string, CatalogEntry>();
  for (const line of raw.split(/\r?\n/)) {
    const [model, display] = line.trim().split(/\t+/);
    if (!validId(model) || !display) continue;
    const suffix = levels.find(e => model.endsWith('-' + e));
    const id = suffix ? model.slice(0, -suffix.length - 1) : model;
    if (!validId(id)) continue;
    let item = groups.get(id);
    if (!item) {
      const label = suffix ? display.replace(/\s*\((none|low|medium|high|xhigh|max|ultra)\)$/i, '') : display;
      item = { id, label: title(label, id), efforts: [] };
      groups.set(id, item);
    }
    if (suffix) {
      item.defaultEffort ??= suffix;
      (item.variants ??= {})[suffix] = model;
    }
  }
  for (const item of groups.values()) item.efforts = levels.filter(e => item.variants?.[e]);
  return [...groups.values()];
}

/**
 * The models Claude Code offers, as its first answer lists them. An alias such as `opus` and the full name it stands for
 * are one model, named by the full name, which is also what the engine reports for a session.
 */
export function parseClaudeCatalog(raw: string): CatalogEntry[] {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows)) return [];
  const result = new Map<string, CatalogEntry>();
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (row.value === 'default') continue;
    const id = typeof row.resolvedModel === 'string' ? row.resolvedModel : row.value;
    if (!validId(id) || result.has(id)) continue;
    const supported = Array.isArray(row.supportedEffortLevels) ? row.supportedEffortLevels : [];
    result.set(id, { id, label: title(row.displayName, id), efforts: levels.filter(e => supported.includes(e)) });
  }
  return [...result.values()];
}

/** Asks the local `claude` for its models. This starts no model session and sends no prompt. */
export async function readClaudeModels(binary = 'claude', spawnFn?: SpawnFunction): Promise<string> {
  const transport = new JsonRpcStdioTransport({
    command: binary,
    args: ['-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--await-initialize',
      '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'],
    cwd: homedir(), env: claudeEnvironment(), wire: 'claude-stream', ...(spawnFn ? { spawnFn } : {}),
  });
  try {
    const answer = await transport.request<Record<string, unknown>>('initialize', {}, { timeoutMs: 15_000 });
    return JSON.stringify(Array.isArray(answer.models) ? answer.models : []);
  } finally {
    await transport.close();
  }
}

export function claudeModelCatalog(binary?: string, spawnFn?: SpawnFunction) {
  return modelDiscovery('claude-code', () => readClaudeModels(binary, spawnFn));
}

// Cache only normalized metadata. Neither CLI needs a project, model session or prompt.
export function modelDiscovery(adapter: ProductionEngineKind, read: () => Promise<string>) {
  let cached: ModelCatalog | undefined;
  let expires = 0;
  let inFlight: Promise<ModelCatalog> | undefined;
  async function discover(): Promise<ModelCatalog> {
    try {
      const text = await read();
      const parse = adapter === 'agy-acp' ? parseAgyCatalog : adapter === 'claude-code' ? parseClaudeCatalog : parseCodexCatalog;
      const models = parse(text).slice(0, 200);
      if (!models.length) throw new Error('empty catalog');
      expires = Date.now() + 300_000;
      return cached = { adapter, status: 'ready', models };
    } catch {
      expires = Date.now() + 15_000;
      return cached = { adapter, status: cached?.models.length ? 'stale' : 'unavailable', models: cached?.models ?? [] };
    }
  }
  return (refresh = false): Promise<ModelCatalog> => {
    if (inFlight) return inFlight;
    if (cached && !refresh && Date.now() < expires) return Promise.resolve(cached);
    inFlight = discover().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

export function cliModelCatalog(adapter: ProductionEngineKind, binary?: string) {
  const codex = adapter === 'codex-app-server';
  return modelDiscovery(adapter, async () => {
    const { stdout } = await exec(binary ?? (codex ? 'codex' : 'agy'),
      codex ? ['debug', 'models'] : ['models'], {
        encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024, cwd: homedir(),
        env: { ...process.env, NO_COLOR: '1' },
      });
    return stdout;
  });
}
