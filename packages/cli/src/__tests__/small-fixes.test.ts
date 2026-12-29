import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { formatDoctorReport, runDoctor } from '../index.js';
import { nodeNetworkFlags } from '../node-flags.js';
import { displayWidth, truncateToDisplayWidth, wrapRows } from '../tui/text-width.js';

describe('the width of a row on screen', () => {
  it('counts check marks, crosses and other emoji as the two columns that terminals draw', () => {
    expect(displayWidth('✅ 发布前')).toBe(9);
    expect(displayWidth('❌')).toBe(2);
    expect(displayWidth('⚠️')).toBe(2);
    expect(displayWidth('⚠')).toBe(1);
    expect(displayWidth('👍🏽')).toBe(2);
    expect(displayWidth('e\u0301')).toBe(1);
    expect(displayWidth('a\u200bb')).toBe(2);
    expect(displayWidth('中文 abc')).toBe(8);
  });

  it('never loses the end of a row that holds them', () => {
    const text = '结论：✅ 单元测试通过，❌ 回归测试失败，⚠️ 发布前请复核';
    for (const columns of [8, 13, 20, 41]) {
      const rows = wrapRows(text, columns);
      expect(rows.join('')).toBe(text);
      for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(columns);
    }
    expect(displayWidth(truncateToDisplayWidth(text, 12))).toBeLessThanOrEqual(12);
    expect(truncateToDisplayWidth('✅✅✅', 5)).toBe('✅✅…');
    expect(wrapRows('AB中文C', 4)).toEqual(['AB中', '文C']);
  });
});

/** A PATH with Git and stand-ins for the programs given, and nothing else. */
function onlyOnPath(programs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'agora-doctor-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(), join(dir, 'git'));
  for (const [name, script] of Object.entries(programs)) writeFileSync(join(dir, name), '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  vi.stubEnv('PATH', dir);
  return dir;
}
/** What the process guard needs on Linux. */
const guard = { bwrap: 'exit 0' };

describe('agora doctor', () => {
  it('fails when no engine is installed, since no member could work', async () => {
    onlyOnPath(guard);
    const report = await runDoctor({});
    expect(report.healthy).toBe(false);
    expect(report.checks.find((c) => c.name === 'engine.none')).toMatchObject({ status: 'error' });
    expect(formatDoctorReport(report)).toContain('没有找到可用的引擎');
  });

  it('is content with one engine', async () => {
    onlyOnPath({ ...guard, codex: 'echo "test 1.2.3"' });
    const report = await runDoctor({});
    expect(report.checks.some((c) => c.name === 'engine.none')).toBe(false);
    expect(report.checks.find((c) => c.name === 'engine.agy-acp')?.status).toBe('warn');
  });

  it.runIf(process.platform === 'linux')('names what the process guard lacks on Linux, without which no member starts', async () => {
    const engines = { codex: 'echo "test 1.2.3"' };
    const state = async (programs: Record<string, string>) => {
      onlyOnPath(programs);
      const { healthy, checks } = await runDoctor({});
      const of = (name: string) => checks.find((c) => c.name === name)!;
      return { healthy, guard: of('sandbox.bubblewrap'), codex: of('engine.codex-app-server') };
    };
    const none = await state(engines);
    expect(none).toMatchObject({ healthy: false, guard: { status: 'error' }, codex: { status: 'error', metadata: { supported: false } } });
    expect(none.guard.detail).toContain('sudo apt install bubblewrap');
    const refused = await state({ ...engines, bwrap: 'echo "bwrap: No permissions to create new namespace" >&2; exit 1' });
    expect(refused).toMatchObject({ healthy: false, codex: { status: 'error' } });
    expect(refused.guard.detail).toContain('No permissions to create new namespace');
    expect(await state({ ...engines, ...guard })).toMatchObject({ healthy: true, guard: { status: 'ok' }, codex: { status: 'ok' } });
  });
});

describe('agora doctor and Claude Code', () => {
  it('warns about a Claude Code that is installed but signed out, and names no account', async () => {
    onlyOnPath({ ...guard, claude: '[ "$1" = auth ] && echo \'{"loggedIn":false,"authMethod":"none","email":"someone@example.invalid"}\' && exit 1\necho "2.1.358 (Claude Code)"' });
    const report = await runDoctor({});
    const claude = report.checks.find((c) => c.name === 'engine.claude-code');
    expect(claude).toMatchObject({ status: 'warn', metadata: { detected: '2.1.358', loggedIn: false, authMethod: 'none' } });
    expect(claude?.detail).toContain('未登录');
    expect(JSON.stringify(report)).not.toContain('someone@example.invalid');
  });

  it('warns that a sign-in kept in the settings file does not reach members, naming no value', async () => {
    const dir = onlyOnPath({ ...guard, claude: '[ "$1" = auth ] && echo \'{"loggedIn":true,"authMethod":"apiKeyHelper"}\' && exit 0\necho "2.1.358 (Claude Code)"' });
    const config = join(dir, 'config');
    mkdirSync(config);
    const secret = 'sk-' + Math.random().toString(36).slice(2);
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ apiKeyHelper: '/srv/bin/key ' + secret,
      env: { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', EDITOR: 'vim', AWS_PROFILE: 'work' } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    const report = await runDoctor({});
    const claude = report.checks.find((c) => c.name === 'engine.claude-code');
    expect(claude?.status).toBe('warn');
    expect(claude?.detail).toContain('apiKeyHelper、ANTHROPIC_API_KEY、ANTHROPIC_BASE_URL');
    expect(claude?.detail).not.toContain('EDITOR');
    // A cloud profile by itself signs nobody in.
    expect(claude?.detail).not.toContain('AWS_PROFILE');
    expect(JSON.stringify(report)).not.toContain(secret);
  });
});

describe('nodeNetworkFlags', () => {
  const both = new Set(['--use-env-proxy', '--use-system-ca']);

  it('enables env proxy and system CA flags when supported and not overridden', () => {
    expect(nodeNetworkFlags({}, both)).toEqual(['--use-env-proxy', '--use-system-ca']);
    expect(nodeNetworkFlags({}, new Set())).toEqual([]);
    expect(nodeNetworkFlags({ NODE_USE_ENV_PROXY: '0' }, both)).toEqual(['--use-system-ca']);
    expect(nodeNetworkFlags({ NODE_USE_ENV_PROXY: '1' }, both)).toEqual(['--use-system-ca']);
    expect(nodeNetworkFlags({ NODE_OPTIONS: '--use-bundled-ca --no-use-env-proxy' }, both)).toEqual([]);
    expect(nodeNetworkFlags({ NODE_OPTIONS: '--use-openssl-ca' }, both)).toEqual(['--use-env-proxy']);
    expect(nodeNetworkFlags({ NODE_OPTIONS: '--use-system-ca --use-env-proxy' }, both)).toEqual([]);
  });

  it('only produces flags accepted by the current Node runtime', () => {
    const flags = nodeNetworkFlags({});
    const out = execFileSync(process.execPath, [...flags, '-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
    expect(out).toBe('ok');
  });
});
