import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { describe, expect, it, vi } from 'vitest';
import { GlobalDirectoryLockCoordinator } from '../locks/directory-write-lock.js';
import { startAssignment } from '../org/staffing.js';
import { updateYamlPath } from '../org/yaml-config.js';
import { narrowScope } from '../runtime/write-scope.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

// macOS by default: `package.json` opens under any spelling.
const anyCase = existsSync(join(process.cwd(), 'PACKAGE.JSON'));

it('ends the planning of a goal with the process that was planning it', async () => {
  const env = makeGitWorkspace();
  const { store } = env.org;
  addWorker(env.org, 'named');
  const { waveId } = store.createWave({ goal: 'interrupted' });
  store.createTask({ taskId: 'only', waveId, projectId: 'main', title: 'only', assignee: 'named', acceptanceCriteria: 'ok' });
  store.setSetting('planning:' + waveId, true);
  store.updateTask('only', { status: 'succeeded' });
  expect(env.org.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ status: 'running' });
  const org = await env.restart();
  // What the conversation had not handed out yet is missing. The goal does not count as reached.
  expect(org.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ status: 'partial_success', reason: 'planning_interrupted' });
});

it('keeps the directory of a member out of .git, also through a link and before the directory exists', () => {
  const { org, root } = makeGitWorkspace();
  const roots = addWorker(org, 'a').fileScope.writableRoots;
  symlinkSync('.git', join(root, 'link'));
  for (const path of ['link', 'link/hooks', '.git/hooks', 'packages/../.git'])
    expect(() => narrowScope(roots, path), path).toThrow(/授权目录内/);
  rmSync(join(root, '.git/hooks'), { recursive: true, force: true });
  for (const path of ['link/hooks', '.git/hooks', 'packages/../.git/x/y']) expect(() => narrowScope(roots, path), path).toThrow();
  expect(narrowScope(roots, 'packages/core')).toBe(join(root, 'packages/core'));
});

describe.runIf(anyCase)('a file system that ignores upper and lower case', () => {
  it('gives one directory one lock', () => {
    const { org, root } = makeGitWorkspace();
    org.lockManager.attachGlobalCoordinator(new GlobalDirectoryLockCoordinator());
    const roots = addWorker(org, 'a').fileScope.writableRoots;
    const usual = narrowScope(roots, 'packages/core'), odd = narrowScope(roots, 'Packages/Core');
    expect(statSync(odd).ino).toBe(statSync(usual).ino);
    expect(odd).toBe(usual);
    const lock = (id: string, targetDir: string) => org.lockManager.acquire({ targetDir, intentId: id, taskId: id, attemptId: id, holderAgentId: 'a' });
    const held = lock('one', usual);
    for (const other of [join(root, 'Packages/Core'), join(root, 'PACKAGES'), join(root, 'packages/CORE/not/there/yet')])
      expect(() => lock('two', other), other).toThrow(/currently held/);
    org.lockManager.release(usual, held.writeGeneration);
    lock('three', join(root, 'Packages/Core'));
    expect(() => lock('four', usual)).toThrow(/currently held/);
    // Neither exists yet, and they are one directory all the same. Made under a third spelling, it is still the same.
    const early = lock('five', join(root, 'packages/new'));
    expect(() => lock('six', join(root, 'packages/NEW')), 'before').toThrow(/currently held/);
    mkdirSync(join(root, 'packages/New'));
    expect(() => lock('six', join(root, 'packages/nEW')), 'after').toThrow(/currently held/);
    expect(org.lockManager.release(join(root, 'packages/new'), early.writeGeneration)).toBe(true);
    lock('six', join(root, 'packages/NEW'));
  });

  it('keeps members out of .git however it is spelled', () => {
    const { org, root } = makeGitWorkspace();
    const member = addWorker(org, 'named');
    mkdirSync(join(root, '.git/hooks'), { recursive: true });
    for (const path of ['.git/hooks', '.GIT/hooks', '.Git', 'packages/../.gIt/hooks'])
      expect(() => narrowScope(member.fileScope.writableRoots, path), path).toThrow(/授权目录内/);
    const { waveId } = org.store.createWave({ goal: 'g' });
    org.store.updateWave(waveId, { status: 'running' });
    vi.spyOn(org, 'delegationWave').mockReturnValue(waveId);
    vi.spyOn(org, 'chatOf').mockReturnValue({ goal: 'g', actor: 'user:cli' });
    expect(() => startAssignment(org, org.store.getPrincipal('chief')!, 'd', { action: 'delegate', agent: 'named', text: 'tidy', scopeDir: '.GIT/hooks' }))
      .toThrow(/授权目录内/);
    expect(org.store.listTasks({ waveId })).toEqual([]);
    expect(narrowScope(member.fileScope.writableRoots, 'Packages/CORE')).toBe(join(root, 'packages/core'));
  });
});

describe('the configuration file', () => {
  const yaml = `# workspace notes
chief: &lead { adapter: codex-app-server, model: lead, effort: high } # do NOT lower effort
engines: # house defaults
  codex: { model: gpt-6.2-sol, effort: max } # billing: team A
  gemini: { model: gemini-4-neon, effort: high }
defaults:
  # Members that Chief takes on. Ask before changing models.
  worker:
    default: *lead
    review: { adapter: agy-acp } # on loan
`;
  // The library lays the whole file out anew. Beyond that, only the named lines may change.
  const laidOut = YAML.parseDocument(yaml).toString({ lineWidth: 0 });
  const changed = (after: string) => {
    const lost = [...laidOut.split('\n')];
    for (const line of after.split('\n')) if (lost.includes(line)) lost.splice(lost.indexOf(line), 1);
    return lost;
  };

  it.each<[string, { scope: string; choice: unknown }, string[]]>([
    ['the Codex preset', { scope: 'codex', choice: { adapter: 'codex-app-server', model: 'gpt-7', effort: 'high' } }, ['codex:']],
    ['the Gemini preset', { scope: 'gemini', choice: { adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'medium' } }, ['gemini:']],
    ['a new Claude preset', { scope: 'claude', choice: { adapter: 'claude-code', model: 'claude-opus-5-6', effort: 'high' } }, []],
    ['the engine that takes over refused work', { scope: 'cyberPolicy', choice: { adapter: 'claude-code', model: 'claude-opus-5-6', effort: 'high' } }, []],
  ])('keeps its comments and shared settings through a change of %s', async (_, update, gone) => {
    const env = makeGitWorkspace({ yaml });
    env.org.models.refresh(update);
    const after = readFileSync(env.configFile, 'utf8');
    const lost = changed(after);
    expect(lost).toHaveLength(gone.length);
    gone.forEach((text, i) => expect(lost[i]).toContain(text));
    for (const note of ['# workspace notes', '# do NOT lower effort', '# house defaults', '# Members that Chief takes on. Ask before changing models.', '# on loan'])
      expect(after).toContain(note);
    // The daemon reads the same settings from it again.
    const parsed = YAML.parse(after) as { chief: unknown; defaults: { worker: unknown } };
    const config = (await env.restart()).config;
    expect(parsed.chief).toEqual({ adapter: 'codex-app-server', model: 'lead', effort: 'high' });
    expect(config.chief).toMatchObject({ adapter: 'codex-app-server', model: 'lead', effort: 'high' });
    expect(parsed.defaults.worker).toEqual({ default: parsed.chief, review: { adapter: 'agy-acp' } });
  });

  it('changes a preset that shares its values with Chief through an alias, and leaves Chief as it was', () => {
    const env = makeGitWorkspace({ yaml: yaml.replace('codex: { model: gpt-6.2-sol, effort: max }', 'codex: *lead') });
    env.org.models.refresh({ scope: 'codex', choice: { adapter: 'codex-app-server', model: 'gpt-7', effort: 'medium' } });
    const parsed = YAML.parse(readFileSync(env.configFile, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(parsed.engines!.codex).toEqual({ model: 'gpt-7', effort: 'medium' });
    expect(parsed.chief).toEqual({ adapter: 'codex-app-server', model: 'lead', effort: 'high' });
    expect((parsed.defaults!.worker as Record<string, unknown>).default).toEqual(parsed.chief);
  });

  it('keeps the line ends of a file written on Windows', async () => {
    const env = makeGitWorkspace({ yaml: yaml.replace(/\n/g, '\r\n') });
    env.org.models.refresh({ scope: 'claude', choice: { adapter: 'claude-code', model: 'claude-opus-5-6', effort: 'high' } });
    const after = readFileSync(env.configFile, 'utf8');
    expect(after).toContain('claude:');
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect((await env.restart()).config.engines).toMatchObject({ claude: { model: 'claude-opus-5-6', effort: 'high' } });
  });

  it('holds exactly the wanted values after any change', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const value = (depth: number): unknown => depth && random(3) ? Object.fromEntries(Array.from({ length: random(4) }, () => ['k' + random(5), value(depth - 1)]))
      : [random(9), 'text ' + random(9), null, true, [random(3), { a: random(3) }]][random(5)];
    const change = (from: unknown, depth: number): unknown => {
      if (!from || typeof from !== 'object' || Array.isArray(from) || !random(6)) return value(depth);
      const next: Record<string, unknown> = {};
      for (const [key, old] of Object.entries(from)) if (random(5)) next[key] = random(3) ? old : change(old, depth - 1);
      if (!random(3)) next['k' + random(5)] = value(depth - 1);
      return next;
    };
    for (let i = 0; i < 400; i++) {
      const shared = value(2), before = { projects: { k0: value(3), k1: { shared }, k2: { again: shared }, k3: value(3) }, other: { shared } };
      const doc = YAML.parseDocument(new YAML.Document(before).toString());
      const after = change(before.projects, 3);
      updateYamlPath(doc, ['projects'], before.projects, after);
      const result = YAML.parse(doc.toString());
      if (!isDeepStrictEqual(result, { ...before, projects: after })) expect(result, JSON.stringify(before)).toEqual({ ...before, projects: after });
    }
  });
});
