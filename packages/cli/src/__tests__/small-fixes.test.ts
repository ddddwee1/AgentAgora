import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
