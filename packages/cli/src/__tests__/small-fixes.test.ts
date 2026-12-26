import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { formatDoctorReport, runDoctor } from '../index.js';
import { commandReceipt } from '../tui/results.js';
import { displayWidth, inputViewport, truncateToDisplayWidth, wrapRows } from '../tui/text-width.js';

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
    expect(displayWidth(inputViewport('✅'.repeat(40), 20))).toBeLessThanOrEqual(20);
  });
});

describe('agora doctor', () => {
  function pathWith(...engines: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'agora-doctor-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(), join(dir, 'git'));
    for (const name of engines) writeFileSync(join(dir, name), '#!/bin/sh\necho "test 1.2.3"\n', { mode: 0o700 });
    vi.stubEnv('PATH', dir);
    onTestFinished(() => { vi.unstubAllEnvs(); });
  }

  it('fails when no engine is installed, since no member could work', async () => {
    pathWith();
    const report = await runDoctor({});
    expect(report.healthy).toBe(false);
    expect(report.checks.find((c) => c.name === 'engine.none')).toMatchObject({ status: 'error' });
    expect(formatDoctorReport(report)).toContain('没有找到可用的引擎');
  });

  it('is content with one engine', async () => {
    pathWith('codex');
    const report = await runDoctor({});
    expect(report.checks.some((c) => c.name === 'engine.none')).toBe(false);
    expect(report.checks.find((c) => c.name === 'engine.agy-acp')?.status).toBe('warn');
  });
});

describe('the receipt of a discarded copy', () => {
  const worktree = { worktreeId: 'wt-1', status: 'removed' };
  it('names the branch that keeps what the project does not have', () => {
    expect(commandReceipt(['worktree', 'discard', 'wt-1'], JSON.stringify({ worktree, keptBranch: 'agora/core/t/wt-1', savedChanges: true })))
      .toBe('wt-1 · 副本已丢弃。未合并的改动（含未提交的部分）保存在分支 agora/core/t/wt-1，不需要时运行 git branch -D agora/core/t/wt-1');
    expect(commandReceipt(['worktree', 'discard', 'wt-1'], JSON.stringify({ worktree, keptBranch: null, savedChanges: false })))
      .toBe('wt-1 · 副本已丢弃，没有未合并的改动');
  });
});

describe('agora doctor and Claude Code', () => {
  it('warns about a Claude Code that is installed but signed out, and names no account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agora-doctor-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(), join(dir, 'git'));
    writeFileSync(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = auth ] && echo \'{"loggedIn":false,"authMethod":"none","email":"someone@example.invalid"}\' && exit 1\necho "2.1.358 (Claude Code)"\n', { mode: 0o700 });
    vi.stubEnv('PATH', dir);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const report = await runDoctor({});
    const claude = report.checks.find((c) => c.name === 'engine.claude-code');
    expect(claude).toMatchObject({ status: 'warn', metadata: { detected: '2.1.358', loggedIn: false, authMethod: 'none' } });
    expect(claude?.detail).toContain('未登录');
    expect(JSON.stringify(report)).not.toContain('someone@example.invalid');
  });

  it('warns that a sign-in kept in the settings file does not reach members, naming no value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agora-doctor-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    symlinkSync(execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(), join(dir, 'git'));
    writeFileSync(join(dir, 'claude'), '#!/bin/sh\n[ "$1" = auth ] && echo \'{"loggedIn":true,"authMethod":"apiKeyHelper"}\' && exit 0\necho "2.1.358 (Claude Code)"\n', { mode: 0o700 });
    const config = join(dir, 'config');
    mkdirSync(config);
    const secret = 'sk-' + Math.random().toString(36).slice(2);
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ apiKeyHelper: '/srv/bin/key ' + secret,
      env: { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', EDITOR: 'vim', AWS_PROFILE: 'work' } }));
    vi.stubEnv('PATH', dir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    onTestFinished(() => { vi.unstubAllEnvs(); });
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
