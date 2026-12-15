import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { parseAgoraConfig } from '@agora/protocol';
import { ManualClock } from '../clock.js';
import { openWorkspace } from '../workspace.js';
import {
  MAX_YAML_ALIAS_COUNT,
  assertNonTargetFieldsUnchanged,
  setYamlPathIsolated,
} from '../org/yaml-config.js';

function createTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ag-yaml-'));
  const app = join(root, 'app');
  mkdirSync(app);
  const dbPath = join(root, 'state.sqlite');
  const configFile = join(root, 'agora.config.yaml');
  const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
  const clock = new ManualClock();
  const opened = new Set<ReturnType<typeof openWorkspace>>();
  const close = async (org: ReturnType<typeof openWorkspace>) => {
    if (!opened.delete(org)) return;
    await org.shutdown();
  };
  onTestFinished(async () => {
    for (const org of [...opened]) {
      await close(org);
    }
    rmSync(root, { recursive: true, force: true });
  });
  const open = (overrideConfigFile?: string) => {
    const org = openWorkspace({
      workspaceId: 'ws',
      dbPath,
      rootDir: root,
      configFile: overrideConfigFile,
      providers: { 'codex-app-server': mock, 'agy-acp': mock },
      clock,
    });
    opened.add(org);
    return org;
  };
  return { root, app, dbPath, configFile, open, close };
}

describe('yaml-config isolation and invariance helpers', () => {
  it('isolates scalar anchors on waveBudget referenced by sibling runtime fields', () => {
    const src = [
      'runtime:',
      '  waveBudget:',
      '    maxParallelBranches: &n 4 # keep branch comment',
      '    maxTotalTurns: 40',
      '  concurrency:',
      '    worker: *n',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'waveBudget', 'maxParallelBranches'], 8);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after).toEqual({
      runtime: {
        waveBudget: { maxParallelBranches: 8, maxTotalTurns: 40 },
        concurrency: { worker: 4 },
      },
    });
    expect(content).toContain('# keep branch comment');
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'waveBudget', 'maxParallelBranches']])).not.toThrow();
    expect(parseAgoraConfig(after).runtime.concurrency.worker).toBe(4);
    expect(parseAgoraConfig(after).runtime.waveBudget.maxParallelBranches).toBe(8);
  });

  it('replaces scalar alias on waveBudget without altering the source anchor', () => {
    const src = [
      'runtime:',
      '  concurrency:',
      '    worker: &n 6',
      '  waveBudget:',
      '    maxParallelBranches: *n',
      '    maxTotalTurns: 40',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'waveBudget', 'maxParallelBranches'], 9);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after).toEqual({
      runtime: {
        concurrency: { worker: 6 },
        waveBudget: { maxParallelBranches: 9, maxTotalTurns: 40 },
      },
    });
    expect(content).toContain('worker: &n 6');
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'waveBudget', 'maxParallelBranches']])).not.toThrow();
  });

  it('expands mapping aliases for waveBudget and isolates external anchors/redefinitions', () => {
    const src = [
      'a: &x 25',
      'x-budget: &wb',
      '  # shared template comment',
      '  maxTotalTurns: &t 50',
      '  maxDurationMin: *x',
      '  maxParallelBranches: 5',
      'c: &x 99',
      'runtime:',
      '  waveBudget: *wb',
      'x-turns: *t',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'waveBudget', 'maxParallelBranches'], 8);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after['x-budget']).toEqual({ maxTotalTurns: 50, maxDurationMin: 25, maxParallelBranches: 5 });
    expect(after['x-turns']).toBe(50);
    expect(after.c).toBe(99);
    expect(after.runtime.waveBudget).toEqual({ maxTotalTurns: 50, maxDurationMin: 25, maxParallelBranches: 8 });
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'waveBudget', 'maxParallelBranches']])).not.toThrow();
  });

  it('handles duplicate anchor names using resolved node identity', () => {
    const src = [
      'first: &a 10',
      'use1: *a',
      'runtime:',
      '  waveBudget:',
      '    maxParallelBranches: &a 4',
      '  concurrency:',
      '    worker: *a',
      'third: &a 99',
      'use3: *a',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'waveBudget', 'maxParallelBranches'], 7);
    const after = YAML.parse(doc.toString({ lineWidth: 0 }), { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after.use1).toBe(10);
    expect(after.runtime.concurrency.worker).toBe(4);
    expect(after.runtime.waveBudget.maxParallelBranches).toBe(7);
    expect(after.use3).toBe(99);
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'waveBudget', 'maxParallelBranches']])).not.toThrow();
  });

  it('isolates anchored waveBudget maps referenced externally and rejects self-referencing cycles', () => {
    const anchoredMap = [
      'runtime:',
      '  waveBudget: &wb',
      '    maxTotalTurns: 60',
      '    maxDurationMin: 15',
      'x-copy: *wb',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(anchoredMap);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'waveBudget', 'maxTotalTurns'], 90);
    const after = YAML.parse(doc.toString({ lineWidth: 0 }), { maxAliasCount: MAX_YAML_ALIAS_COUNT });
    expect(after['x-copy']).toEqual({ maxTotalTurns: 60, maxDurationMin: 15 });
    expect(after.runtime.waveBudget).toEqual({ maxTotalTurns: 90, maxDurationMin: 15 });
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'waveBudget', 'maxTotalTurns']])).not.toThrow();

    const cyclic = [
      'runtime: &rt',
      '  waveBudget:',
      '    maxTotalTurns: 40',
      '  self: *rt',
    ].join('\n') + '\n';
    const cyclicDoc = YAML.parseDocument(cyclic);
    expect(() => setYamlPathIsolated(cyclicDoc, ['runtime', 'waveBudget', 'maxTotalTurns'], 80)).toThrow(/自引用循环/);
  });

  it('rejects any unexpected modification to non-target fields', () => {
    const before = {
      runtime: {
        concurrency: { worker: 4 },
        waveBudget: { maxTotalTurns: 40, maxParallelBranches: 4 },
      },
      'x-budget': { maxTotalTurns: 40, maxParallelBranches: 4 },
    };
    const mutatedConcurrency = {
      runtime: {
        concurrency: { worker: 8 },
        waveBudget: { maxTotalTurns: 40, maxParallelBranches: 8 },
      },
      'x-budget': { maxTotalTurns: 40, maxParallelBranches: 4 },
    };
    const mutatedTemplate = {
      runtime: {
        concurrency: { worker: 4 },
        waveBudget: { maxTotalTurns: 40, maxParallelBranches: 8 },
      },
      'x-budget': { maxTotalTurns: 40, maxParallelBranches: 8 },
    };
    expect(() =>
      assertNonTargetFieldsUnchanged(before, mutatedConcurrency, [['runtime', 'waveBudget', 'maxParallelBranches']]),
    ).toThrow(/runtime\.concurrency/);
    expect(() =>
      assertNonTargetFieldsUnchanged(before, mutatedTemplate, [['runtime', 'waveBudget', 'maxParallelBranches']]),
    ).toThrow(/x-budget/);
  });
});

describe('openWorkspace strict firstOpen and fault-tolerant alias/container restore', () => {
  it('keeps strict full validation on firstOpen and cleans up incomplete database', () => {
    const env = createTempWorkspace();
    writeFileSync(env.configFile, 'runtime:\n  waveBudget:\n    maxTotalTurns: 0\n');
    expect(() => env.open(env.configFile)).toThrow();
    expect(existsSync(env.dbPath)).toBe(false);
  });

  it('syncs scalar and mapping aliases on restore while tolerating abnormal containers and alias bombs without clearing checkpoints', async () => {
    const env = createTempWorkspace();
    const org1 = env.open();
    org1.store.upsertSessionCheckpoint({
      hostSessionId: 'ws:chief',
      agentId: 'chief',
      engineKind: 'agy-acp',
      nativeSessionId: 'native-1',
      principalGeneration: 1,
      lastTaskId: null,
    });
    await env.close(org1);

    // Scalar alias + mapping alias sync without clearing checkpoint
    writeFileSync(
      env.configFile,
      [
        'x-budget: &wb',
        '  maxTotalTurns: 70',
        '  maxDurationMin: 20',
        'runtime:',
        '  concurrency:',
        '    worker: &n 6',
        '  waveBudget: *wb',
      ].join('\n') + '\n',
    );
    const org2 = env.open();
    expect(org2.config.runtime.waveBudget).toEqual({
      maxTotalTurns: 70,
      maxDurationMs: 1_200_000,
      maxParallelBranches: 4,
    });
    expect(org2.store.getSessionCheckpoint('ws:chief')?.nativeSessionId).toBe('native-1');
    await env.close(org2);

    // Scalar alias from concurrency.worker -> waveBudget.maxParallelBranches
    writeFileSync(
      env.configFile,
      [
        'runtime:',
        '  concurrency:',
        '    worker: &n 6',
        '  waveBudget:',
        '    maxParallelBranches: *n',
      ].join('\n') + '\n',
    );
    const org3 = env.open();
    expect(org3.config.runtime.waveBudget).toEqual({
      maxTotalTurns: 70,
      maxDurationMs: 1_200_000,
      maxParallelBranches: 6,
    });
    expect(org3.store.getSessionCheckpoint('ws:chief')?.nativeSessionId).toBe('native-1');
    await env.close(org3);

    // Abnormal containers (non-map runtime / waveBudget) stay fault-tolerant
    for (const badYaml of [
      'runtime: "broken"\n',
      'runtime:\n  waveBudget: "broken"\n',
      'runtime:\n  waveBudget: [1, 2, 3]\n',
      [
        'a: &a [1, 2]',
        'b: &b [*a, *a]',
        'c: &c [*b, *b]',
        'd: &d [*c, *c]',
        'e: &e [*d, *d]',
        'f: &f [*e, *e]',
        'g: &g [*f, *f]',
        'h: &h [*g, *g]',
        'runtime:',
        '  waveBudget:',
        '    maxTotalTurns: 999',
      ].join('\n') + '\n',
    ]) {
      writeFileSync(env.configFile, badYaml);
      const restored = env.open();
      expect(restored.config.runtime.waveBudget).toEqual({
        maxTotalTurns: 70,
        maxDurationMs: 1_200_000,
        maxParallelBranches: 6,
      });
      expect(restored.store.getSessionCheckpoint('ws:chief')?.nativeSessionId).toBe('native-1');
      await env.close(restored);
    }

    // Repairing an invalid non-map waveBudget via TeamConfiguration.configure preserves external aliases
    writeFileSync(
      env.configFile,
      [
        'runtime:',
        '  defaultPermissionMode: yolo',
        '  waveBudget: &wb "broken"',
        'x-old: *wb',
      ].join('\n') + '\n',
    );
    const org4 = env.open();
    const chief = org4.store.getPrincipal('chief')!;
    const applied = org4.team.configure(
      chief,
      'repair-non-map',
      'runtime:\n  waveBudget:\n    maxTotalTurns: 85\n    maxDurationMin: 15\n    maxParallelBranches: 5\n',
      false,
    );
    expect(applied.waveBudget).toEqual({ maxTotalTurns: 85, maxDurationMin: 15, maxParallelBranches: 5 });
    const parsedWritten = YAML.parse(readFileSync(env.configFile, 'utf8'), { maxAliasCount: MAX_YAML_ALIAS_COUNT });
    expect(parsedWritten['x-old']).toBe('broken');
    expect(parsedWritten.runtime.defaultPermissionMode).toBe('yolo');
    expect(parsedWritten.runtime.waveBudget).toEqual({
      maxTotalTurns: 85,
      maxDurationMin: 15,
      maxParallelBranches: 5,
    });
    expect(parseAgoraConfig(parsedWritten).runtime.waveBudget).toEqual({
      maxTotalTurns: 85,
      maxDurationMs: 900_000,
      maxParallelBranches: 5,
    });
  });
});
