import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { EffortSchema, type ModelCatalog, type CatalogEntry, type ProductionEngineKind } from '@agora/protocol';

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

// Cache only normalized metadata. Neither CLI needs a project, model session or prompt.
export function modelDiscovery(adapter: ProductionEngineKind, read: () => Promise<string>) {
  let cached: ModelCatalog | undefined;
  let expires = 0;
  let inFlight: Promise<ModelCatalog> | undefined;
  async function discover(): Promise<ModelCatalog> {
    try {
      const text = await read();
      const models = (adapter === 'agy-acp' ? parseAgyCatalog(text) : parseCodexCatalog(text)).slice(0, 200);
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
