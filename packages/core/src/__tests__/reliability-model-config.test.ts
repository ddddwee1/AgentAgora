import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { addMembers } from '../org/staffing.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

const model = (org: AgoraOrchestrator, agentId: string) => org.models.list().find((m) => m.agentId === agentId);
const codexPreset = { scope: 'codex', choice: { adapter: 'codex-app-server', model: 'gpt-next', effort: 'medium' } };

describe('model config', () => {
  it('keeps a runtime model choice of the user or of Chief out of the configuration file, also when an engine preset changes, and across a restart', async () => {
    const env = makeGitWorkspace();
    const chief = env.org.store.getPrincipal('chief')!;
    addWorker(env.org, 'named');
    addWorker(env.org, 'other');
    expect(model(env.org, 'named')).toMatchObject({ engineKind: 'codex-app-server', model: 'projectWorker', effort: 'max' });

    env.org.models.select('named', { adapter: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' });
    env.org.models.select('other', { adapter: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' }, chief);
    expect(readFileSync(env.configFile, 'utf8')).not.toContain('gemini-4');

    // A change of the Codex preset writes that preset, and nothing of the members.
    env.org.models.refresh(codexPreset);
    const text = readFileSync(env.configFile, 'utf8');
    expect(text).not.toContain('gemini-4');
    const parsed = YAML.parse(text) as Record<string, unknown>;
    expect(parsed).toEqual({
      chief: { adapter: 'codex-app-server', model: 'lead', effort: 'high' },
      defaults: { worker: { default: { adapter: 'codex-app-server', model: 'projectWorker', effort: 'max' } } },
      engines: { codex: { model: 'gpt-next', effort: 'medium' } },
    });

    // The database keeps both choices through a refresh and a restart.
    env.org.models.refresh();
    expect(model(env.org, 'named')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' });
    expect(model(env.org, 'other')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' });
    const restarted = await env.restart();
    expect(model(restarted, 'named')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' });
    expect(model(restarted, 'other')?.model).toBe('gemini-4-carbon-medium');
    // Chief may not overrule what the user chose.
    expect(() => restarted.models.select('named', { adapter: 'codex-app-server', model: 'lead', effort: 'high' },
      restarted.store.getPrincipal('chief')!)).toThrow('A user model selection is required');
    // Inherit returns to the preset of the workspace.
    restarted.models.select('named', 'inherit');
    expect(model(restarted, 'named')).toMatchObject({ engineKind: 'codex-app-server', model: 'projectWorker', effort: 'max' });
    expect(readFileSync(env.configFile, 'utf8')).toBe(text);
  });

  it('gives a temporary member the model Chief names, or the preset, and lets a preset change reach only the members that follow it', () => {
    const env = makeGitWorkspace();
    const wave = env.org.store.createWave({ goal: 'helpers' });
    addMembers(env.org, wave.waveId, [
      { id: 'main/h-default' },
      { id: 'main/h-gemini', model: { engineKind: 'agy-acp' } },
      { id: 'main/h-pin', model: { engineKind: 'agy-acp', model: 'gemini-4-neon-medium', effort: 'medium' } },
    ]);
    expect(model(env.org, 'main/h-default')).toMatchObject({ engineKind: 'codex-app-server', model: 'projectWorker', effort: 'max' });
    expect(model(env.org, 'main/h-pin')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-neon-medium', effort: 'medium' });
    expect(model(env.org, 'main/h-gemini')?.engineKind).toBe('agy-acp');

    // Named again with the same model, a member stays. Another model needs a new member or a selection.
    addMembers(env.org, wave.waveId, [{ id: 'main/h-pin', model: { engineKind: 'agy-acp', model: 'gemini-4-neon-medium' } }]);
    expect(() => addMembers(env.org, wave.waveId, [{ id: 'main/h-pin', model: { engineKind: 'codex-app-server' } }]))
      .toThrow(expect.objectContaining({ code: 'MODEL_MISMATCH' }));

    // Another writer in this checkout need not block Chief's configuration update.
    const record=env.org.lockManager.acquire({targetDir:env.org.store.project.rootDir,
      intentId:'writer',taskId:'writer',attemptId:'attempt',holderAgentId:'main/h-default'},true);
    env.org.models.refresh({ scope: 'gemini', choice: { adapter: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' } });
    env.org.lockManager.release(record.targetDir,record.writeGeneration);
    expect(model(env.org, 'main/h-gemini')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' });
    expect(model(env.org, 'main/h-pin')).toMatchObject({ model: 'gemini-4-neon-medium', effort: 'medium' });
    expect(model(env.org, 'main/h-default')).toMatchObject({ engineKind: 'codex-app-server', model: 'projectWorker' });
    expect(readFileSync(env.configFile, 'utf8')).not.toContain('gemini-4-neon-medium');
  });

  it('puts the configuration file back byte for byte when the preset change cannot be recorded', () => {
    const env = makeGitWorkspace();
    const before = readFileSync(env.configFile, 'utf8');
    const profiles = env.org.models.profiles();
    const setSetting = env.org.store.setSetting.bind(env.org.store);
    let writes = 0;
    // The write of the new configuration, right after the file has been replaced.
    env.org.store.setSetting = (key, value) => {
      if (key === 'config' && ++writes === 1) throw new Error('SQLITE_BUSY: database is locked');
      return setSetting(key, value);
    };
    try {
      expect(() => env.org.models.refresh(codexPreset)).toThrow(/SQLITE_BUSY/);
    } finally {
      env.org.store.setSetting = setSetting;
    }
    expect(writes).toBe(1);
    expect(readFileSync(env.configFile, 'utf8')).toBe(before);
    expect(env.org.models.profiles()).toEqual(profiles);
    expect(env.org.store.getSetting<{ engines?: unknown }>('config')?.engines).toEqual(env.org.config.engines);
    // Tried again, it goes through.
    env.org.models.refresh(codexPreset);
    expect(env.org.models.profiles().codex).toMatchObject({ model: 'gpt-next', effort: 'medium' });
  });
});
