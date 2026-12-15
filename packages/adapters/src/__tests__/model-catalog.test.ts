import { expect, it, vi } from 'vitest';
import { modelDiscovery, parseAgyCatalog, parseCodexCatalog } from '../model-catalog.js';

const codex = JSON.stringify({ models: [
  { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', default_reasoning_level: 'high',
    supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'high' }],
    model_messages: { private: 'not for display' } },
  { slug: 'gpt-reserve', visibility: 'hide' }, { slug: 'not an id' }, { slug: '--help' }, { slug: 'gpt-6.3-astra' },
] });

it('exposes only selectable Codex models, supported effort and safe display metadata', () => {
  expect(parseCodexCatalog(codex)).toEqual([
    { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['high', 'xhigh', 'ultra'], defaultEffort: 'high' },
  ]);
});

it('groups AGY variants but keeps distinct orchestrators and all exact engine IDs', () => {
  expect(parseAgyCatalog([
    'unexpected status', 'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)', 'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  ].join('\r\n'))).toEqual([
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['low','high'], defaultEffort: 'high',
      variants: { low: 'gemini-4-carbon-low', high: 'gemini-4-carbon-high' } },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['medium'], defaultEffort: 'medium',
      variants: { medium: 'claude-opus-5-5-medium' } },
  ]);
});

it('coalesces concurrent refreshes and preserves the last known catalog on failure', async () => {
  const read = vi.fn(async () => codex);
  const discover = modelDiscovery('codex-app-server', read);
  const [one, two] = await Promise.all([discover(), discover(true)]);
  expect(one.status).toBe('ready');
  expect(two).toBe(one);
  expect(await discover()).toBe(one);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockRejectedValueOnce(new Error('diagnostics should remain local'));
  expect(await discover(true)).toEqual({ ...one, status: 'stale' });
  expect((await discover(true)).status).toBe('ready');
  expect(await modelDiscovery('agy-acp', async () => '')()).toEqual({ adapter: 'agy-acp', status: 'unavailable', models: [] });
});
