import { expect, it } from 'vitest';
import { catalogChoice } from '../org/model-directory.js';
import type { ModelCatalog } from '@agora/protocol';

const catalogs: ModelCatalog[] = [
  { adapter: 'agy-acp', status: 'ready', models: [{ id: 'blue-model', label: 'Model name', efforts: ['high'], variants: { high: 'blue-model-high' } }] },
  { adapter: 'codex-app-server', status: 'ready', models: [{ id: 'red-model', label: 'Model name', efforts: ['low'] }] },
];
it('resolves only unique catalog choices and rejects ambiguity or conflicting effort', () => {
  expect(catalogChoice('Blue Model', catalogs, undefined, 'high')).toMatchObject({ adapter: 'agy-acp', model: 'blue-model-high' });
  expect(() => catalogChoice('Model name', catalogs)).toThrow();
  expect(() => catalogChoice('blue-model-high', catalogs, undefined, 'low')).toThrow();
  expect(() => catalogChoice('gemini-not-listed', catalogs)).toThrow();
});
