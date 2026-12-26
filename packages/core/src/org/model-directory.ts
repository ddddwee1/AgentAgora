import { EffortSchema, type ModelCatalog, type ModelChoice } from '@agora/protocol';
import { invalid } from '../support.js';

// A provider can be offline during configuration. Known IDs remain usable but
// a prefix alone never chooses a provider.
const stock = {
  'codex-app-server': ['gpt-6.2-sol', 'gpt-6.3-astra'],
  'agy-acp': ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'],
  'claude-code': ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
} as const;
const normalize = (text: string) => text.toLowerCase().replace(/[\s_-]+/g, '');
function entries(catalogs: readonly ModelCatalog[]) {
  return (Object.keys(stock) as Array<keyof typeof stock>).flatMap(adapter => {
    const catalog = catalogs.find(c => c.adapter === adapter);
    const models: ModelCatalog['models'] = catalog?.models.length ? catalog.models :
      stock[adapter].map(id => ({ id, label: id, efforts: [] }));
    return models.map(model => ({ ...model, adapter }));
  });
}

export function catalogChoice(request: string, catalogs: readonly ModelCatalog[], adapter?: ModelChoice['adapter'],
  effort?: ModelChoice['effort']): ModelChoice {
  const needle = normalize(request);
  const matches = entries(catalogs).filter(row => (!adapter || row.adapter === adapter) &&
    [row.id, row.label, ...Object.values(row.variants ?? {})].some(id => normalize(id) === needle));
  if (matches.length !== 1) {
    if (!matches.length && adapter && !catalogs.some(c => c.adapter === adapter && c.status === 'ready'))
      return { adapter, model: request, effort };
    invalid('MODEL_SELECTION_REQUIRED', '无法唯一确认模型 ' + request + '，请从目录选择型号和引擎');
  }
  const row = matches[0]!;
  const embedded = EffortSchema.options.find(level => normalize(row.variants?.[level] ?? '') === needle);
  if ((effort && embedded && effort !== embedded) || (effort && row.efforts.length && !row.efforts.includes(effort)))
    invalid('INVALID_EFFORT', '推理强度与所选型号不符，请重新选择');
  const selected = effort ?? embedded ?? row.defaultEffort;
  return { adapter: row.adapter, model: selected && row.variants?.[selected] || row.id, effort: selected };
}
