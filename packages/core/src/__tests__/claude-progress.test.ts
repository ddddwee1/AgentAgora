// What the timeline and the usage counters make of a Claude Code member's turn.
import { describe, expect, it } from 'vitest';
import { operation } from '../runtime/progress.js';

describe('the timeline of a Claude Code member', () => {
  it('names its file, search and Agora tools as it names those of the other engines', () => {
    expect(['Write', 'Edit', 'NotebookEdit'].map((name) => operation(name))).toEqual(['修改文件', '修改文件', '修改文件']);
    expect(['Read', 'Grep', 'WebSearch'].map((name) => operation(name))).toEqual(['查阅资料', '查阅资料', '查阅资料']);
    expect(operation('mcp__agora__agora_commit')).toBe('agora_commit');
    expect(operation('Bash', { command: 'pnpm vitest run' })).toBe('运行测试');
    // A tool that only shares a word of the name stays a tool.
    expect(operation('WriteAll')).toBe('工具执行');
  });
});
