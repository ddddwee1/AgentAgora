import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { makeGitWorkspace } from './reliability-fixtures.js';

describe('model config', () => {
    it('prevents runtime models.select (user and actor) from leaking into YAML on projectChanged or configure', async () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const pm = env.org.store.getPrincipal('core/pm')!;
      const cliPm = env.org.store.getPrincipal('cli/pm')!;

      // Switch models at runtime:
      // 1) User selects runtime override for core/pm (which has declared YAML pm)
      env.org.models.select('core/pm', { adapter: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' });
      // 2) Chief (actor) selects runtime override for cli/pm (which has NO declared YAML pm!)
      env.org.models.select('cli/pm', { adapter: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' }, chief);
      // 3) User selects runtime override for core/named (which has declared YAML worker)
      env.org.models.select('core/named', { adapter: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' });

      const yamlAfterSelect = readFileSync(env.configFile, 'utf8');
      expect(yamlAfterSelect).not.toContain('gemini-4-neon-low');
      expect(yamlAfterSelect).not.toContain('gemini-4-carbon-medium');
      expect(yamlAfterSelect).not.toContain('gemini-4-neon-high');

      // Trigger projectChanged on BOTH projects via permanent worker add!
      env.org.topologyManager.createWorker(pm, 'add-core-w2', { agentId: 'core/w2' });
      env.org.topologyManager.createWorker(cliPm, 'add-cli-b', { agentId: 'cli/b' });

      const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
        projects: Record<string, { pm?: Record<string, unknown>; workers?: Record<string, Record<string, unknown>> }>;
      };

      // Declared YAML stays completely unpolluted by runtime switches!
      expect(parsed.projects.core?.pm).toEqual({ adapter: 'codex-app-server', model: 'lead', effort: 'high' });
      expect(parsed.projects.core?.workers?.named).toEqual({ adapter: 'codex-app-server', model: 'specialist', effort: 'max' });
      expect(parsed.projects.core?.workers?.w2).toEqual({ adapter: 'codex-app-server' });
      expect(parsed.projects.cli?.pm).toBeUndefined();
      expect(parsed.projects.cli?.workers?.b).toEqual({ adapter: 'codex-app-server' });

      // Trigger team.configure (rename project) -> still NEVER leaks runtime override to YAML!
      env.org.team.configure(chief, 'rename-core', 'projects: { core: { name: CoreRenamed } }', false);
      const yamlAfterConfigure = readFileSync(env.configFile, 'utf8');
      expect(yamlAfterConfigure).not.toContain('gemini-4-neon-low');
      expect(yamlAfterConfigure).not.toContain('gemini-4-neon-high');

      // SQLite still retains effective runtime overrides + config version/fingerprint across refresh & restart!
      expect(env.org.store.getSetting<number>('config.version')).toBeGreaterThanOrEqual(2);
      expect(env.org.store.getSetting<string>('config.fingerprint')).toMatch(/^[a-f0-9]{64}$/);
      env.org.models.refresh();
      expect(env.org.models.list().find((m) => m.agentId === 'core/pm')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-neon-low',
        effort: 'low',
      });
      expect(env.org.models.list().find((m) => m.agentId === 'cli/pm')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-carbon-medium',
        effort: 'medium',
      });

      const restarted = await env.restart();
      expect(restarted.models.list().find((m) => m.agentId === 'core/pm')?.model).toBe('gemini-4-neon-low');
      // Inherit cleanly reverts back to original YAML declaration!
      restarted.models.select('core/pm', 'inherit');
      expect(restarted.models.list().find((m) => m.agentId === 'core/pm')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'lead',
        effort: 'high',
      });
    });

    it('defaults promote to inheriting declared config and only writes YAML override on explicit persistRuntimeModel/pinRuntimeModel', async () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const pm = env.org.store.getPrincipal('core/pm')!;
      const wave = env.org.store.createWave({ goal: 'ephemeral helpers', budget: env.org.config.runtime.waveBudget });

      env.org.ensureRequestedWorkers(wave.waveId, pm, ['core/h-default', 'core/h-persist', 'core/h-pin'], {
        'core/h-default': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
        'core/h-persist': { engineKind: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' },
        'core/h-pin': { engineKind: 'agy-acp', model: 'gemini-4-neon-medium', effort: 'medium' },
      });
      // Also apply runtime `models.select` on h-default before promoting!
      env.org.models.select('core/h-default', { adapter: 'agy-acp', model: 'gemini-4-hydrogen-low', effort: 'low' });

      // 1) Default promote -> inherits declarative project/workspace worker config (NO runtime leak into YAML!)
      const pDef = env.org.team.promote(chief, 'core/h-default');
      expect(pDef).toMatchObject({ tenure: 'persistent', ownerWaveId: null });
      expect(env.org.models.list().find((m) => m.agentId === 'core/h-default')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'projectWorker',
        effort: 'max',
      });

      // 2) Explicit persistRuntimeModel: true -> writes runtime model into YAML
      env.org.team.promote(chief, 'core/h-persist', { persistRuntimeModel: true });
      // 3) Explicit pinRuntimeModel: true -> alias writes runtime model into YAML
      env.org.team.promote(chief, 'core/h-pin', { pinRuntimeModel: true });

      const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
        projects: { core: { workers: Record<string, Record<string, unknown>> } };
      };
      expect(parsed.projects.core.workers['h-default']).toEqual({ adapter: 'codex-app-server' });
      expect(parsed.projects.core.workers['h-persist']).toEqual({
        adapter: 'agy-acp',
        model: 'gemini-4-carbon-high',
        effort: 'high',
      });
      expect(parsed.projects.core.workers['h-pin']).toEqual({
        adapter: 'agy-acp',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
      });

      // Restart preserves both inherited and pinned members deterministically!
      const restarted = await env.restart();
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-default')).toMatchObject({
        engineKind: 'codex-app-server',
        model: 'projectWorker',
        effort: 'max',
      });
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-persist')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-carbon-high',
        effort: 'high',
      });
      expect(restarted.models.list().find((m) => m.agentId === 'core/h-pin')).toMatchObject({
        engineKind: 'agy-acp',
        model: 'gemini-4-neon-medium',
        effort: 'medium',
      });
    });

    it('[P1-7] prevents legacy DB actor model switches from leaking into YAML after upgrade and keeps defaults.worker={} default promote free of ephemeral adapter pinning', async () => {
      // 1) Old DB upgrade: pre-M2 actor model switch stored with modelInput + userSelected=false + NO runtimeOverride
      {
        const env = makeGitWorkspace();
        const legacyBinding = {
          engineKind: 'agy-acp',
          model: 'gemini-4-carbon-medium',
          effort: 'medium',
          modelInput: { engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' },
          userSelected: false,
        };
        // Overwrite SQLite row directly to simulate a pre-M2 upgraded database!
        env.org.store.upsertAgentRuntimeBinding('cli/pm', legacyBinding);
        const restarted = await env.restart();
        const cliPm = restarted.store.getPrincipal('cli/pm')!;
        const chief = restarted.store.getPrincipal('chief')!;

        // Trigger projectChanged & team.configure on `cli` (which has NO declared `pm` in YAML!)
        restarted.topologyManager.createWorker(cliPm, 'add-cli-upg', { agentId: 'cli/upg' });
        restarted.team.configure(chief, 'rename-cli-upg', 'projects: { cli: { name: CliUpgraded } }', false);

        const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          projects: { cli: { pm?: unknown; workers?: Record<string, unknown> } };
        };
        expect(parsed.projects.cli.pm).toBeUndefined();
        expect(readFileSync(env.configFile, 'utf8')).not.toContain('gemini-4-carbon-medium');
        // SQLite runtime override stays intact until explicitly inherited
        expect(restarted.models.list().find((m) => m.agentId === 'cli/pm')?.model).toBe('gemini-4-carbon-medium');
      }

      // 2) Empty `defaults.worker: {}` with no project worker template + cross-engine promote!
      {
        const env = makeGitWorkspace({
          yaml: ['defaults:', '  worker: {}', 'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]'].join('\n') + '\n',
        });
        const chief = env.org.store.getPrincipal('chief')!;
        const pm = env.org.store.getPrincipal('core/pm')!;
        const wave = env.org.store.createWave({ goal: 'empty defaults worker promote', budget: env.org.config.runtime.waveBudget });

        env.org.ensureRequestedWorkers(wave.waveId, pm, ['core/cross-def', 'core/cross-pin'], {
          'core/cross-def': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
          'core/cross-pin': { engineKind: 'agy-acp', model: 'gemini-4-carbon-high', effort: 'high' },
        });

        // Default promote MUST NOT silently pin ephemeral `agy-acp` adapter into YAML!
        env.org.team.promote(chief, 'core/cross-def');
        // Explicit pin MUST write `agy-acp` override into YAML!
        env.org.team.promote(chief, 'core/cross-pin', { persistRuntimeModel: true });

        const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          defaults: { worker: Record<string, unknown> };
          projects: { core: { workers: Record<string, Record<string, unknown>> } };
        };
        expect(parsed.defaults.worker).toEqual({});
        expect(parsed.projects.core.workers['cross-def']).toEqual({});
        expect(parsed.projects.core.workers['cross-pin']).toEqual({
          adapter: 'agy-acp',
          model: 'gemini-4-carbon-high',
          effort: 'high',
        });
        // Default promoted worker adopts workspace fallback (`codex-app-server`), NOT ephemeral `agy-acp`!
        expect(env.org.models.list().find((m) => m.agentId === 'core/cross-def')?.engineKind).toBe('codex-app-server');
        expect(env.org.models.list().find((m) => m.agentId === 'core/cross-pin')).toMatchObject({
          engineKind: 'agy-acp',
          model: 'gemini-4-carbon-high',
        });

        // Survives team.configure and restart without leaking!
        env.org.team.configure(chief, 'rename-empty-def', 'projects: { core: { name: CoreEmptyDef } }', false);
        const restarted = await env.restart();
        const parsedAfter = YAML.parse(readFileSync(env.configFile, 'utf8')) as {
          projects: { core: { workers: Record<string, Record<string, unknown>> } };
        };
        expect(parsedAfter.projects.core.workers['cross-def']).toEqual({});
        expect(restarted.models.list().find((m) => m.agentId === 'core/cross-def')?.engineKind).toBe('codex-app-server');
      }
    });

    it('[R3-NEW-P1-2] rolls back on-disk YAML byte-for-byte when config.fingerprint write throws SQLITE_BUSY during team.configure', () => {
      const env = makeGitWorkspace();
      const chief = env.org.store.getPrincipal('chief')!;
      const yamlBefore = readFileSync(env.configFile, 'utf8');
      const fpBefore = env.org.store.getSetting<string>('config.fingerprint');
      const cfgVersionBefore = env.org.store.getSetting<number>('config.version');
      const maxTurnsBefore = env.org.config.runtime.waveBudget.maxTotalTurns;

      const patchYaml = [
        'runtime:',
        '  waveBudget:',
        '    maxTotalTurns: 77',
      ].join('\n');

      // Preview first so apply matches expected preview fingerprint
      env.org.team.configure(chief, 'r4-p12-preview', patchYaml, true);

      // Inject SQLITE_BUSY strictly on the post-replaceConfig `config.fingerprint` write!
      const origSetSetting = env.org.store.setSetting.bind(env.org.store);
      let fpWriteCount = 0;
      env.org.store.setSetting = (key, value) => {
        if (key === 'config.fingerprint') {
          fpWriteCount++;
          // 1st call is inside installTeam (old fingerprint); 2nd call is immediately after replaceConfig(file, content)!
          if (fpWriteCount === 2) {
            throw new Error('SQLITE_BUSY: database is locked on config.fingerprint');
          }
        }
        return origSetSetting(key, value);
      };

      try {
        expect(() => env.org.team.configure(chief, 'r4-p12-apply', patchYaml, false)).toThrow(/SQLITE_BUSY/);
      } finally {
        env.org.store.setSetting = origSetSetting;
      }

      expect(fpWriteCount).toBe(2);
      // Disk YAML MUST be byte-for-byte identical to before, AND DB + runtime config MUST NOT diverge!
      expect(readFileSync(env.configFile, 'utf8')).toBe(yamlBefore);
      expect(env.org.store.getSetting<string>('config.fingerprint')).toBe(fpBefore);
      expect(env.org.store.getSetting<number>('config.version')).toBe(cfgVersionBefore);
      expect(env.org.config.runtime.waveBudget.maxTotalTurns).toBe(maxTurnsBefore);
    });
});
