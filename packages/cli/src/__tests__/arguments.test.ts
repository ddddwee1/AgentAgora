import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseFlags, parseLine, toArgv } from '../arguments.js';
import { runCli } from '../commands.js';
import { commandReceipt } from '../tui/results.js';
import { RemoteSession, remoteArgs } from '../tui/remote.js';
import { help } from '../user-commands.js';

describe('command line options', () => {
  it.each([
    [['auto', '检查依赖', '--norepo-write'], /--norepo-write，是否想用 --no-repo-write/],
    [['auto', '--read-only', '检查依赖'], /auto 不支持 --read-only。只读模式已移除.*命令未执行/],
    [['auto', 'do', 'not', 'use', '--force'], /正文/],
    [['auto', '检查依赖', '--project'], /auto 不支持 --project。一个工作区只对应一个目录.*命令未执行/],
    [['auto', '检查依赖', '--worker='], /auto 不支持 --worker。直接在正文里告诉 Chief/],
    [['auto', '--wave', 'wave-1', '继续'], /继续一个目标请用 agora resume <目标编号>/],
    [['status', '--wave', 'wave-1'], /status 不支持 --wave。查看目标请用 agora status <目标编号>/],
    [['resume', 'task-1', '--run'], /resume 不支持 --run/],
    [['reconcile', 'intent', '--confirmed-stopped'], /reconcile 命令已移除，中断的任务核对已停止后，用 agora resume <任务编号> 继续/],
    [['stauts'], /没有 stauts 命令，是否想用 status/],
    [['constructor'], /没有 constructor 命令/],
    [['daemon'], /^agora daemon stop$/m],
    [['daemon', 'stop', 'now'], /^agora daemon stop$/m],
    [['remote'], /尚未配对，请运行 agora remote pair/],
    [['remote', 'unpair', '--name', 'x'], /^agora remote \| remote pair/],
    [['upgrade', 'everything'], /升级范围须为 full、local 或 remote/],
    [['upgrade', 'full', 'now'], /^agora upgrade \[full \| remote/],
    [['upgrade', 'full', '--package', 'x'], /^agora upgrade \[full \| remote/],
  ])('refuses %j before anything starts', async (argv, message) => {
    const home = mkdtempSync(join(tmpdir(), 'agora-arguments-'));
    vi.stubEnv('AGORA_HOME', join(home, 'state'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    let error = '';
    expect(await runCli(argv, { stdout() {}, stderr: (text) => { error += text; } })).toBe(1);
    expect(error).toMatch(message);
    expect(existsSync(join(home, 'state'))).toBe(false);
  });

  it('opens the source for development only on this computer and in the source itself', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agora-arguments-'));
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    onTestFinished(() => {
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty); else Reflect.deleteProperty(process.stdin, 'isTTY');
      rmSync(home, { recursive: true, force: true });
    });
    let error = '';
    expect(await runCli(['--self-dev', '--root', home, '--socket', join(home, 'none.sock')], { stdout() {}, stderr: (text) => { error += text; } })).toBe(1);
    expect(error).toContain('--self-dev 只能在本机 AgentAgora 源码根目录中使用');
    expect(readdirSync(home)).toEqual([]);
  });

  it('reads values, switches, inline values and options in front of the command', () => {
    expect(parseFlags(['--workspace', 'demo', '--json', 'auto', '检查 --all 参数', '--no-repo-write=false']))
      .toEqual({ positionals: ['auto', '检查 --all 参数'], flags: { workspace: 'demo', json: true } });
    expect(parseFlags(['--socket', 's', 'auto', '检查'])).toEqual({ positionals: ['auto', '检查'], flags: { socket: 's' } });
    expect(parseFlags(['commit', 'a.ts', '--message', '--amend 不可用'])).toEqual({ positionals: ['commit', 'a.ts'], flags: { message: '--amend 不可用' } });
    expect(parseFlags(['auto', '--no-repo-write', '--', '--force', '是什么'])).toEqual({ positionals: ['auto', '--force', '是什么'], flags: { 'no-repo-write': true } });
    expect(parseFlags(['model', 'set', 'codex', 'gpt', '--effort=high'])).toEqual({ positionals: ['model', 'set', 'codex', 'gpt'], flags: { effort: 'high' } });
    expect(parseFlags(['pause','wave-1','--drain'])).toEqual({positionals:['pause','wave-1'],flags:{drain:true}});
    expect(parseFlags(['pause','task-2','--interrupt'])).toEqual({positionals:['pause','task-2'],flags:{interrupt:true}});
    expect(() => parseFlags(['resume','task-2','--interrupt'])).toThrow();
    expect(parseFlags([])).toEqual({ positionals: [], flags: {} });
    expect(parseFlags(['--no-mouse', '--workspace', 'demo'])).toEqual({ positionals: [], flags: { 'no-mouse': true, workspace: 'demo' } });
    expect(() => parseFlags(['status', '--no-mouse'])).toThrow(/^status 不支持 --no-mouse/);
    expect(() => parseFlags(['--no-mose'])).toThrow(/^不支持 --no-mose，是否想用 --no-mouse。命令未执行。$/);
  });

  it('turns receipts into readable messages, while normal chat still uses its message event',()=>{
    expect(commandReceipt(['auto'],'{"agentId":"lead","status":"next_turn","messageId":"m1"}')).toContain('下一轮');
    expect(commandReceipt(['auto'],'{"waveId":"w","exitCode":0,"status":"succeeded"}')).toContain('已交付');
    const answer='已记住 · main · 设计先评审';
    expect(commandReceipt(['auto','记住，设计先评审'],JSON.stringify({answer,status:'remembered'}))).toBe(answer);
    expect(commandReceipt(['auto','问题'],JSON.stringify({answer,status:'turn.completed'}))).toBe('');
    expect(commandReceipt(['model','catalog'],JSON.stringify([{adapter:'agy-acp',status:'ready',models:[{id:'gemini-4-neon',label:'Neon',efforts:['high','xhigh']}]},
      {adapter:'claude-code',status:'missing',models:[]}]))).toBe('agy-acp · 1 个型号\n  gemini-4-neon · high xhigh\nclaude-code · 0 个型号 · missing');
    const backup={id:'b1',at:'2026-12-29T01:00:00.000Z',version:'0.37.0',valid:true};
    expect(commandReceipt(['workspace'],JSON.stringify({workspaces:['one'],unavailable:{two:'文件损坏'},backups:[backup,{id:'b2',valid:false}]})))
      .toBe('工作区\n  one\n  two · 无法打开 · 文件损坏\n本工作区的备份，用 /workspace restore <编号> 恢复\n  b1 · '+new Date(backup.at).toLocaleString()+' · 0.37.0\n  b2 · 已损坏');
  });

  it('accepts every option that the help text offers', () => {
    const samples: Record<string, string[]> = {
      '': ['no-mouse', 'self-dev', 'workspace', 'config', 'socket', 'help'], upgrade: ['package', 'background'],
      auto: ['no-repo-write'], pause: ['drain','interrupt'], model: ['refresh', 'effort'], quota: ['refresh', 'json'], commit: ['message'],
      kb: ['tag','limit','offset','ref','title','file','tags','scope','kind','target','expected','base','local-only','shareable','hardware','op','confirm'],
      workspace: ['keep-config','dry-run','confirm'],
      remote: ['name'],
    };
    const offered = new Set([...help.matchAll(/--([a-z][a-z-]+)/g)].map(match => match[1]!));
    for (const [name, options] of Object.entries(samples)) for (const option of options) {
      const parse = (...more: string[]) => parseFlags([name, '--' + option, ...more].filter(Boolean)).flags[option];
      let value;
      try { value = parse(); } catch { value = parse('x'); }
      expect(value).toBeTruthy();
      offered.delete(option);
    }
    // --version stands alone, and --words is an example in the text.
    expect([...offered].sort()).toEqual(['version', 'words']);
  });
});

/** What the CLI receives for a line typed into the terminal. */
const typed = (line: string) => parseFlags(toArgv(parseLine(line), ['--socket', 's', '--workspace', 'w']));

describe('typed commands', () => {
  it.each([
    ['auto @core/a do not use --force when pushing, clone with --depth 1 please', '@core/a do not use --force when pushing, clone with --depth 1 please'],
    ["auto @core/a don't touch it, it's fine", "@core/a don't touch it, it's fine"],
    ['auto "修复" 改成 "解决"', '"修复" 改成 "解决"'],
    ['auto "两个  空格"', '两个  空格'],
    ['auto -- "带引号"', '"带引号"'],
    ['answer input-1 {"a": ["b  c"]}', '{"a": ["b  c"]}'],
    ['auto 解释 --read-only 的作用', '解释 --read-only 的作用'],
    ['auto -- 停一下 --worktree', '停一下 --worktree'],
    ['auto --     if a:\n        b', '    if a:\n        b'],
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
    expect(own('auto "检查模块依赖" --no-repo-write')).toEqual(['检查模块依赖', { 'no-repo-write': true }]);
    expect(own('auto fix the title --no-repo-write')).toEqual(['fix the title', { 'no-repo-write': true }]);
    expect(own('commit a.ts --message="两个  词"')).toEqual(['a.ts', { message: '两个  词' }]);
    expect(own('kb show "a b" --scope shared')).toEqual(['a b', { scope: 'shared' }]);
  });

  it('stays in its workspace when a command without a message contains a lone --', () => {
    expect(typed('status --')).toEqual({ positionals: ['status'], flags: { socket: 's', workspace: 'w' } });
    expect(typed('commit --message "x y" -- a.ts')).toEqual({ positionals: ['commit', 'a.ts'], flags: { message: 'x y', socket: 's', workspace: 'w' } });
  });

  // A removed restriction at the end of the line must not reach the member as words of the message.
  it.each(['auto 检查依赖 --norepo-write', 'auto "检查依赖" --norepo-write', 'auto 检查依赖 --read-only', 'auto check --readonly',
    'auto 检查依赖 --proejct web', 'auto "检查依赖" --dry-run', 'auto fix the title --project web',
    'auto "检查模块依赖" --project main --worker gemini --worktree', 'auto 继续 --wave wave-1'])('refuses "%s"', (line) => {
    expect(() => typed(line)).toThrow(/auto 不支持 .*命令未执行/);
  });
});

it('upgrades this computer alone, unless the line typed in the terminal names more', async () => {
  const store = { getViewState: () => ({ workspaceId: 'demo' }) };
  const remote = new RemoteSession(store as never, {} as never, async () => ({ ok: true }), undefined, '/source');
  const upgrade = vi.spyOn(remote, 'upgrade').mockResolvedValue();
  const say = (line: string) => remote.perform(line.split(' '), 'chief');
  for (const [line, mode] of [['upgrade', 'local'], ['upgrade local', 'local'], ['upgrade full', 'full'], ['upgrade remote', 'remote']] as const) {
    await say(line);
    expect(upgrade).toHaveBeenLastCalledWith(mode);
  }
  expect(await say('upgrade status')).toEqual({ ok: true, message: '暂无升级记录' });
  await expect(say('upgrade everything')).rejects.toThrow('升级范围须为');
  await expect(say('upgrade full now')).rejects.toThrow('/upgrade [full | remote | status]');
  expect(upgrade).toHaveBeenCalledTimes(4);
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

  await act({ line: 'auto @core/a 推送不要加  --force' });
  expect(ran.at(-1)).toEqual(['auto', '--socket', 's', '--', '@core/a 推送不要加  --force']);
  await act({ args: ['auto', '--force是什么'], verbatim: true });
  expect(ran.at(-1)).toEqual(['auto', '--socket', 's', '--', '--force是什么']);
  await act({ args: ['answer', 'input-1', '--strict模式'], verbatim: true });
  expect(ran.at(-1)).toEqual(['answer', 'input-1', '--socket', 's', '--', '--strict模式']);
  // A page from before this version sends only words.
  await act({ args: ['auto', '--no-repo-write', '检查'] });
  expect(ran.at(-1)).toEqual(['auto', '--no-repo-write', '--socket', 's', '--', '检查']);
  expect(replies.every(reply => reply.ok && !('refused' in reply))).toBe(true);

  expect(ran).toHaveLength(4);
  expect(await act({ line: 'auto 检查 --norepo-write' })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('--no-repo-write') });
  // The same page may still hold the button that asked for a read-only turn.
  expect(await act({ args: ['auto', '--read-only', '检查'] })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('--read-only') });
  expect(await act({ line: 'staus' })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('是否想用 status') });
  for (const line of ['library list --workspace other', 'message core/a 好', 'auto --socket=x 好', 'daemon stop', 'setup --apply', 'approve a1'])
    expect(await act({ line })).toMatchObject({ ok: false, refused: true });
  expect(await act({ line: 'consult main 评估' })).toMatchObject({ ok: false, refused: true, message: expect.stringContaining('consult 命令已移除') });
  expect(ran).toHaveLength(4);
});

describe('the one set of commands', () => {
  const gone = ['task', 'wave', 'reconcile', 'inbox', 'changes', 'approve', 'deny', 'setup', 'project', 'worker', 'reorg',
    'consult', 'checks', 'prefs', 'worktree', 'library', 'message', 'tui', 'attach', 'init', 'board'];

  it.each(gone)('says what replaces %s, and runs nothing', async name => {
    expect(() => parseFlags([name, 'list', '--json'])).toThrow(new RegExp('^' + name + ' 命令已移除，[^。]+。$'));
    let error = '';
    expect(await runCli([name, '--socket', '/nonexistent/agora.sock'], { stdout() {}, stderr: text => { error += text; } })).toBe(1);
    expect(error).toMatch(new RegExp('^' + name + ' 命令已移除，'));
  });

  it.each([
    ['model list', 'agora model'], ['model default codex gpt', 'agora model set codex'], ['model inherit lead', 'agora model set <成员> preset'],
    ['workspace list', 'agora workspace'], ['workspace backups', 'agora workspace'], ['remote status', 'agora remote'], ['daemon start', '自动启动'],
    ['kb status', 'agora kb'], ['kb pending', 'agora kb'], ['kb list', 'agora kb search'], ['kb receipt op', '重新执行原命令'],
    ['kb history a', '网页'], ['kb report a spam', '网页'], ['kb admin purge a', '网页'], ['kb push a --expected 1 --accept note', '网页'],
    ['upgrade --local', '默认只升级本机'], ['upgrade --full', 'agora upgrade full'], ['upgrade --remote', 'agora upgrade remote'],
  ])('answers the earlier spelling "%s" with the present one, and runs nothing', async (line, now) => {
    let error = '';
    expect(await runCli([...line.split(' '), '--socket', '/nonexistent/agora.sock'], { stdout() {}, stderr: text => { error += text; } })).toBe(1);
    expect(error).toContain(now);
    expect(error).toMatch(/^\S+ (?:\S+ 已移除，|不支持 --).*命令未执行。\n$/);
  });

  it('shows every command in about fifteen lines and none of the removed ones', () => {
    const lines = help.trimEnd().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(12);
    expect(lines.length).toBeLessThanOrEqual(16);
    const verbs = lines.slice(1).map(line => line.trim().split(/[\s|]/)[0]!).filter(word => /^[a-z]+$/.test(word));
    for (const name of gone) expect(verbs).not.toContain(name);
    expect(new Set(verbs)).toEqual(new Set(['auto', 'answer', 'status', 'pause', 'commit', 'model', 'quota', 'kb', 'workspace', 'remote', 'upgrade', 'doctor']));
    expect(help).toContain('pause|resume|cancel <wave>|<task>');
    expect(help).toContain('doctor | daemon stop | help');
    for (const name of [...verbs, 'resume', 'cancel', 'daemon', 'help']) expect(() => parseFlags([name])).not.toThrow();
    for (const word of ['--project', '--worker', '--worktree', '--chief', '--read-only', 'approve', 'setup', 'consult', 'reconcile', 'library'])
      expect(help).not.toContain(word);
  });

  it('lets Remote run only the commands of this set, without the options of earlier releases', () => {
    for (const args of [['auto', '检查'], ['auto', '--no-repo-write', '--', '检查'], ['pause', 'wave-1'], ['resume', 'task-1'],
      ['pause', 'wave-1', '--seen', '0'], ['resume', 'wave-1', '--seen', '1'], ['cancel', 'wave-1'],
      ['answer', 'input-1', '--', '好'], ['model'], ['model', 'catalog'], ['model', 'set', 'codex', 'gpt'], ['model', 'set', 'lead', 'codex-app-server', 'gpt', '--effort', 'high'],
      ['status'], ['status', 'task-1'], ['commit'], ['commit', 'a.ts', '--message', '说明'], ['kb', 'search'], ['kb', 'search', '规则'], ['kb', 'show', 'a'], ['help']])
      expect(remoteArgs(args)).toEqual(args);
    for (const name of gone) expect(() => remoteArgs([name, 'list'])).toThrow(name + ' 命令已移除');
    for (const args of [['daemon', 'stop'], ['workspace'], ['workspace', 'reset'], ['remote'], ['remote', 'unpair'], ['doctor'], ['upgrade'], ['kb'],
      ['auto', '--worktree', '检查'], ['auto', '--project', 'web', '检查'], ['auto', '--wave', 'wave-1', '继续'], ['resume', 'task-1', '--run'],
      ['status', '--wave', 'wave-1'], ['commit', '--project', 'web'], ['kb', 'pull'], ['pause', 'wave-1', '--workspace', 'other'], ['auto', '--socket=x', '好']])
      expect(() => remoteArgs(args)).toThrow();
  });
});
