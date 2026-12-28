import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  it('isolates scalar anchors on concurrency referenced by sibling runtime fields', () => {
    const src = [
      'runtime:',
      '  concurrency:',
      '    execution: &n 4 # keep branch comment',
      '    interaction: 40',
      '  maxResidentProcesses: *n',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'concurrency', 'execution'], 8);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after).toEqual({
      runtime: {
        concurrency: { execution: 8, interaction: 40 },
        maxResidentProcesses: 4,
      },
    });
    expect(content).toContain('# keep branch comment');
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'concurrency', 'execution']])).not.toThrow();
    expect(parseAgoraConfig(after).runtime.maxResidentProcesses).toBe(4);
    expect(parseAgoraConfig(after).runtime.concurrency.execution).toBe(8);
  });

  it('replaces scalar alias on limits without altering the source anchor', () => {
    const src = [
      'runtime:',
      '  concurrency:',
      '    execution: &n 6',
      '  limits:',
      '    parallel: *n',
      '    count: 40',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'limits', 'parallel'], 9);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after).toEqual({
      runtime: {
        concurrency: { execution: 6 },
        limits: { parallel: 9, count: 40 },
      },
    });
    expect(content).toContain('execution: &n 6');
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'limits', 'parallel']])).not.toThrow();
  });

  it('expands mapping aliases for limits and isolates external anchors/redefinitions', () => {
    const src = [
      'a: &x 25',
      'x-limits: &wb',
      '  # shared template comment',
      '  count: &t 50',
      '  duration: *x',
      '  parallel: 5',
      'c: &x 99',
      'runtime:',
      '  limits: *wb',
      'x-turns: *t',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'limits', 'parallel'], 8);
    const content = doc.toString({ lineWidth: 0 });
    const after = YAML.parse(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after['x-limits']).toEqual({ count: 50, duration: 25, parallel: 5 });
    expect(after['x-turns']).toBe(50);
    expect(after.c).toBe(99);
    expect(after.runtime.limits).toEqual({ count: 50, duration: 25, parallel: 8 });
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'limits', 'parallel']])).not.toThrow();
  });

  it('handles duplicate anchor names using resolved node identity', () => {
    const src = [
      'first: &a 10',
      'use1: *a',
      'runtime:',
      '  limits:',
      '    parallel: &a 4',
      '  concurrency:',
      '    execution: *a',
      'third: &a 99',
      'use3: *a',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(src);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'limits', 'parallel'], 7);
    const after = YAML.parse(doc.toString({ lineWidth: 0 }), { maxAliasCount: MAX_YAML_ALIAS_COUNT });

    expect(after.use1).toBe(10);
    expect(after.runtime.concurrency.execution).toBe(4);
    expect(after.runtime.limits.parallel).toBe(7);
    expect(after.use3).toBe(99);
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'limits', 'parallel']])).not.toThrow();
  });

  it('isolates anchored limits maps referenced externally and rejects self-referencing cycles', () => {
    const anchoredMap = [
      'runtime:',
      '  limits: &wb',
      '    count: 60',
      '    duration: 15',
      'x-copy: *wb',
    ].join('\n') + '\n';
    const doc = YAML.parseDocument(anchoredMap);
    const before = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    setYamlPathIsolated(doc, ['runtime', 'limits', 'count'], 90);
    const after = YAML.parse(doc.toString({ lineWidth: 0 }), { maxAliasCount: MAX_YAML_ALIAS_COUNT });
    expect(after['x-copy']).toEqual({ count: 60, duration: 15 });
    expect(after.runtime.limits).toEqual({ count: 90, duration: 15 });
    expect(() => assertNonTargetFieldsUnchanged(before, after, [['runtime', 'limits', 'count']])).not.toThrow();

    const cyclic = [
      'runtime: &rt',
      '  limits:',
      '    count: 40',
      '  self: *rt',
    ].join('\n') + '\n';
    const cyclicDoc = YAML.parseDocument(cyclic);
    expect(() => setYamlPathIsolated(cyclicDoc, ['runtime', 'limits', 'count'], 80)).toThrow(/自引用循环/);
  });

  it('rejects any unexpected modification to non-target fields', () => {
    const before = {
      runtime: {
        concurrency: { execution: 4 },
        limits: { count: 40, parallel: 4 },
      },
      'x-limits': { count: 40, parallel: 4 },
    };
    const mutatedConcurrency = {
      runtime: {
        concurrency: { execution: 8 },
        limits: { count: 40, parallel: 8 },
      },
      'x-limits': { count: 40, parallel: 4 },
    };
    const mutatedTemplate = {
      runtime: {
        concurrency: { execution: 4 },
        limits: { count: 40, parallel: 8 },
      },
      'x-limits': { count: 40, parallel: 8 },
    };
    expect(() =>
      assertNonTargetFieldsUnchanged(before, mutatedConcurrency, [['runtime', 'limits', 'parallel']]),
    ).toThrow(/runtime\.concurrency/);
    expect(() =>
      assertNonTargetFieldsUnchanged(before, mutatedTemplate, [['runtime', 'limits', 'parallel']]),
    ).toThrow(/x-limits/);
  });
});

describe('openWorkspace strict firstOpen and fault-tolerant alias/container restore', () => {
  it('keeps strict full validation on firstOpen and cleans up incomplete database', () => {
    const env = createTempWorkspace();
    writeFileSync(env.configFile, 'runtime:\n  concurrency:\n    execution: 0\n');
    expect(() => env.open(env.configFile)).toThrow();
    expect(existsSync(env.dbPath)).toBe(false);
  });

  it('reloads the two scheduler limits and resident cap without discarding checkpoints', async () => {
    const env = createTempWorkspace();
    const org = env.open();
    org.store.upsertSessionCheckpoint({hostSessionId:'ws:chief',agentId:'chief',engineKind:'agy-acp',
      nativeSessionId:'saved',principalGeneration:1,lastTaskId:null});
    await env.close(org);
    writeFileSync(env.configFile, 'runtime: {concurrency: {interaction: 1, execution: 2}, maxResidentProcesses: 3}');
    const next=env.open();
    expect(next.scheduler.getStatusSnapshot(next.store)).toMatchObject({
      interaction:{limit:1},execution:{limit:2},maxResidentProcesses:3,
    });
    expect(next.store.getSessionCheckpoint('ws:chief')?.nativeSessionId).toBe('saved');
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

    for (const yaml of [
      'mode: &m yolo\nruntime: {defaultPermissionMode: *m}',
      'base: &r { defaultPermissionMode: yolo }\nruntime: *r',
      'runtime: bad', 'runtime: [invalid]', 'runtime: {maxResidentProcesses: broken}',
      'runtime: &r {maxResidentProcesses: *r}',
    ]) {
      writeFileSync(env.configFile, yaml);
      const org = env.open();
      expect(org.store.getSessionCheckpoint('ws:chief')?.nativeSessionId).toBe('native-1');
      await env.close(org);
    }
  });

  it('does not open a workspace whose file still asks for approvals, and opens it once the line is gone', async () => {
    const env = createTempWorkspace();
    writeFileSync(env.configFile, 'runtime: {defaultPermissionMode: plan}');
    expect(() => env.open(env.configFile)).toThrow(/审批模式已移除.*defaultPermissionMode/);
    expect(existsSync(env.dbPath)).toBe(false);
    writeFileSync(env.configFile, 'runtime: {defaultPermissionMode: yolo}');
    const org = env.open(env.configFile);
    // Saved by an earlier release. Nothing reads it any more.
    org.store.setSetting('config', { ...org.config, runtime: { ...org.config.runtime, defaultPermissionMode: 'ask' } });
    await env.close(org);
    for (const mode of ['plan', 'ask', 'broken']) {
      writeFileSync(env.configFile, 'runtime: {defaultPermissionMode: ' + mode + '}');
      expect(() => env.open()).toThrow(env.configFile);
    }
    writeFileSync(env.configFile, 'version: 1\n');
    await env.close(env.open());
  });
});
