import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseFlags, parseLine, toArgv } from '../arguments.js';
import { runCli } from '../commands.js';
import { commandReceipt } from '../tui/results.js';
import { RemoteSession } from '../tui/remote.js';
import { help } from '../user-commands.js';

describe('command line options', () => {
  it.each([
    [['auto', '检查依赖', '--norepo-write'], /--norepo-write，是否想用 --no-repo-write/],
    [['auto', '检查依赖', '--no_repo_write'], /是否想用 --no-repo-write/],
    [['auto', '--read-only', '检查依赖'], /auto 不支持 --read-only。只读模式已移除.*命令未执行/],
    [['auto', '检查依赖', '--readonly'], /auto 不支持 --readonly。只读模式已移除/],
    [['auto', '检查依赖', '--dry-run'], /auto 不支持 --dry-run/],
    [['auto', 'do', 'not', 'use', '--force'], /正文/],
    [['auto', '检查依赖', '--project'], /--project 需要一个值/],
    [['auto', '检查依赖', '--project', '--worktree'], /--project 需要一个值/],
    [['auto', '检查依赖', '--worker='], /--worker 需要一个值/],
    [['auto', '检查依赖', '--worktree=yes'], /--worktree 不需要值/],
    [['auto', '检查依赖', '--create-worker=a, b'], /是否想用 --create-workers/],
    [['reconcile', 'intent', '--confirmed-stopped'], /reconcile 不支持 --confirmed-stopped/],
    [['stauts'], /没有 stauts 命令，是否想用 status/],
    [['constructor'], /没有 constructor 命令/],
  ])('refuses %j before anything starts', async (argv, message) => {
    const home = mkdtempSync(join(tmpdir(), 'agora-arguments-'));
    vi.stubEnv('AGORA_HOME', join(home, 'state'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    let error = '';
    expect(await runCli(argv, { stdout() {}, stderr: (text) => { error += text; } })).toBe(1);
    expect(error).toMatch(message);
    expect(existsSync(join(home, 'state'))).toBe(false);
  });

  it('reads values, switches, inline values and options in front of the command', () => {
    expect(parseFlags(['--workspace', 'demo', '--json', 'auto', '检查 --all 参数', '--project=web', '--no-repo-write=false', '--worktree']))
      .toEqual({ positionals: ['auto', '检查 --all 参数'], flags: { workspace: 'demo', json: true, project: 'web', worktree: true } });
    expect(parseFlags(['--project', 'web', 'auto', '检查'])).toEqual({ positionals: ['auto', '检查'], flags: { project: 'web' } });
    expect(parseFlags(['commit', 'a.ts', '--message', '--amend 不可用'])).toEqual({ positionals: ['commit', 'a.ts'], flags: { message: '--amend 不可用' } });
    expect(parseFlags(['auto', '--worktree', '--', '--force', '是什么'])).toEqual({ positionals: ['auto', '--force', '是什么'], flags: { worktree: true } });
    expect(parseFlags([])).toEqual({ positionals: [], flags: {} });
  });

  it('shows a private remember receipt, while normal chat still uses its message event',()=>{
    const answer='已记住 · main · 设计先评审';
    expect(commandReceipt(['auto','记住，设计先评审'],JSON.stringify({answer,status:'remembered'}))).toBe(answer);
    expect(commandReceipt(['auto','问题'],JSON.stringify({answer,status:'turn.completed'}))).toBe('');
  });

  it('accepts every option that the help text offers', () => {
    const samples: Record<string, string[]> = {
      tui: ['no-mouse', 'self-dev', 'workspace', 'config', 'socket'], upgrade: ['local', 'full', 'remote', 'package', 'background'],
      setup: ['dry-run', 'apply'], auto: ['project', 'worker', 'worktree', 'chief', 'no-repo-write', 'create-workers', 'wave'],
      consult: ['model', 'effort', 'item', 'worker'], model: ['refresh', 'effort'], inbox: ['action', 'generation'],
      task: ['message', 'run', 'seen','decisions','before'], prefs:['project','expected','scope','global'],
      reconcile:['action','confirmed-stop','seen','write-gen','decisions'], status: ['wave'], changes: ['project'], commit: ['message', 'project'],
      worktree: ['action', 'write-gen', 'confirmed-stopped', 'delete-ignored'], library: ['query', 'ref', 'scope', 'project', 'source', 'prefix', 'case', 'double', 'fresh','expected','view','file','resolve','revision','operation','confirm','offset','limit','at','uid','library-uid', 'description', 'candidate', 'rebase', 'all', 'tag', 'kind', 'id'],
      kb: ['tag','limit','offset','ref','project','title','file','tags','scope','kind','target','expected','base','local-only','shareable','merge','merge-base','accept','hardware','version','to','op','confirm'],
      workspace: ['keep-config','dry-run','confirm'],
      remote: ['name'],
      board: ['revision', 'workspace', 'task', 'project', 'scope'],
    };
    const offered = new Set([...help.matchAll(/--([a-z][a-z-]+)/g)].map(match => match[1]!));
    for (const [name, options] of Object.entries(samples)) for (const option of options) {
      const parse = (...more: string[]) => parseFlags([name, '--' + option, ...more]).flags[option];
      let value;
      try { value = parse(); } catch { value = parse('x'); }
      expect(value).toBeTruthy();
      offered.delete(option);
    }
    expect([...offered].sort()).toEqual(['words']);
  });
});

/** What the CLI receives for a line typed into the terminal. */
const typed = (line: string) => parseFlags(toArgv(parseLine(line), ['--socket', 's', '--workspace', 'w']));

describe('typed commands', () => {
  it.each([
    ['message core/a do not use --force when pushing, clone with --depth 1 please', 'do not use --force when pushing, clone with --depth 1 please'],
    ['message core/a run  agora --help', 'run  agora --help'],
    ["message core/a don't touch it, it's fine", "don't touch it, it's fine"],
    ['message core/a "修复" 改成 "解决"', '"修复" 改成 "解决"'],
    ['message core/a "两个  空格"', '两个  空格'],
    ['message core/a -- "带引号"', '"带引号"'],
    ['answer input-1 {"a": ["b  c"]}', '{"a": ["b  c"]}'],
    ['auto 解释 --worktree 的作用', '解释 --worktree 的作用'],
    ['auto 解释 --read-only 的作用', '解释 --read-only 的作用'],
    ['auto 推送时不要加 --force', '推送时不要加 --force'],
    ['auto -- 停一下 --worktree', '停一下 --worktree'],
    ['message core/a --     if a:\n        b', '    if a:\n        b'],
  ])('keeps the message of "%s"', (line, text) => {
    const { positionals, flags } = typed(line);
    expect(positionals.at(-1)).toBe(text);
    expect(flags).toEqual({ socket: 's', workspace: 'w' });
  });

  it('still reads options before the text or at the end of the line', () => {
    const own = (line: string) => {
      const { positionals, flags: { socket, workspace, ...flags } } = typed(line);
      return [positionals.at(-1), flags];
    };
    expect(own('auto --no-repo-write 检查包依赖')).toEqual(['检查包依赖', { 'no-repo-write': true }]);
    expect(own('auto "检查模块依赖" --project main --worker gemini --worktree')).toEqual(['检查模块依赖', { project: 'main', worker: 'gemini', worktree: true }]);
    expect(own('auto fix the title --project web')).toEqual(['fix the title', { project: 'web' }]);
    expect(own('consult main "评估  风险" --worker gpt')).toEqual(['评估  风险', { worker: 'gpt' }]);
    expect(own('setup --dry-run 两个项目')).toEqual(['两个项目', { 'dry-run': true }]);
    expect(own('task link a b --message "覆盖  依据"')).toEqual(['b', { message: '覆盖  依据' }]);
    expect(own('commit a.ts --message="两个  词"')).toEqual(['a.ts', { message: '两个  词' }]);
    expect(own('library read "a b.md" --scope shared')).toEqual(['a b.md', { scope: 'shared' }]);
  });

  it('stays in its workspace when a command without a message contains a lone --', () => {
    expect(typed('status --')).toEqual({ positionals: ['status'], flags: { socket: 's', workspace: 'w' } });
    expect(typed('commit --message "x y" -- a.ts')).toEqual({ positionals: ['commit', 'a.ts'], flags: { message: 'x y', socket: 's', workspace: 'w' } });
  });

  // A removed restriction at the end of the line must not reach the member as words of the message.
  it.each(['auto 检查依赖 --norepo-write', 'auto "检查依赖" --norepo-write', 'auto 检查依赖 --read-only', 'auto check --readonly', 'auto 检查依赖 --proejct web', 'auto "检查依赖" --dry-run'])('refuses "%s"', (line) => {
    expect(() => typed(line)).toThrow(/auto 不支持 .*命令未执行/);
  });
});

it('runs browser commands by the same rules and returns the text of a refused one', async () => {
  const ran: string[][] = [];
  const replies: Record<string, unknown>[] = [];
  const node = { agentId: 'core/a', running: false };
  const store = { getViewState: () => ({ workspaceId: 'demo', orgNodes: [node], pendingApprovals: [] }), note() {} };
  const client = { request: async (_: string, claim: { outcome?: unknown }) => claim.outcome ?? { claimed: true } };
  const remote = new RemoteSession(store as never, client as never, async (args) => {
    ran.push(toArgv(args, ['--socket', 's']));
    return { ok: true };
  }) as unknown as { socket: object; viewers: Map<string, object>; handle(...args: unknown[]): Promise<void> };
  remote.socket = { readyState: 1, send: (text: string) => { replies.push(JSON.parse(text).body); } };
  remote.viewers.set('viewer', { agent: 'core/a' });
  let id = 0;
  const act = async (body: object) => {
    await remote.handle('viewer', 'action', { id: 'request-' + ++id, agent: 'core/a', ...body });
    return replies.at(-1);
  };

  await act({ line: 'message core/a 推送不要加  --force' });
  expect(ran.at(-1)).toEqual(['message', 'core/a', '--socket', 's', '--', '推送不要加  --force']);
  await act({ args: ['auto', '--force是什么'], verbatim: true });
  expect(ran.at(-1)).toEqual(['auto', '--socket', 's', '--', '--force是什么']);
  await act({ args: ['consult', 'main', '--model', 'gpt', '--effort', 'high', '--item', 'a b', '--strict模式'], verbatim: true });
  expect(ran.at(-1)).toEqual(['consult', 'main', '--model', 'gpt', '--effort', 'high', '--item', 'a b', '--socket', 's', '--', '--strict模式']);
  // A page from before this version sends only words.
  await act({ args: ['auto', '--no-repo-write', '检查'] });
  expect(ran.at(-1)).toEqual(['auto', '--no-repo-write', '--socket', 's', '--', '检查']);
  expect(replies.every(reply => reply.ok && !('refused' in reply))).toBe(true);

  expect(ran).toHaveLength(4);
  expect(await act({ line: 'auto 检查 --norepo-write' })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('--no-repo-write') });
  // The same page may still hold the button that asked for a read-only turn.
  expect(await act({ args: ['auto', '--read-only', '检查'] })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('--read-only') });
  expect(await act({ line: 'staus' })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('是否想用 status') });
  for (const line of ['library list --workspace other', 'message core/a --socket=x 好', 'daemon stop'])
    expect(await act({ line })).toMatchObject({ ok: false, refused: true });
  expect(ran).toHaveLength(4);
});
