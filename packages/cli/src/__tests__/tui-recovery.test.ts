import { fork } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgoraOrchestrator } from '@agora/core';
import { AgoraDaemonServer } from '@agora/daemon';
import type { AccountQuota, PersistentWorkspaceEvent, ProductionEngineKind } from '@agora/protocol';
import { TuiStreamStore } from '../tui/index.js';
import { launchTui } from '../tui/launcher.js';
import { runCli } from '../commands.js';
import { startLocalDaemon } from '../startup.js';

const lines = (count: number, word = 'line') => Array.from({ length: count }, (_, i) => word + ' ' + (i + 1) + '.').join('\n\n');

it('keeps private proposal details out of the Remote transcript even when a note spans many lines',()=>{
  const {store,all}=transcript({maxCharsPerLine:60});
  store.note('chief','public');
  store.note('chief','private\n'+('draft '.repeat(100))+'\nend private',false,true);
  expect(all()).toContain('private');
  expect(store.remoteTranscript('chief').lines).toEqual(['[NOTE] public']);
});

function transcript(options = {}, earlier?: (org: AgoraOrchestrator) => void) {
  const org = new AgoraOrchestrator({ workspaceId: 'demo', dbPath: ':memory:', providers: {} });
  onTestFinished(() => org.shutdown());
  org.registerAgent({ agentId: 'chief', role: 'chief', workspaceId: 'demo', projectId: null, generation: 1, allowedScopes: ['root'],
    fileScope: { projectRoots: [process.cwd()], writableRoots: [], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] } }, { engineKind: 'scripted-mock', model: 'm' });
  earlier?.(org);
  const store = new TuiStreamStore(org.buildWorkspaceSnapshot(), options);
  store.setViewport(80, 20);
  const events = [...org.store.listEventsAfter(0)];
  const add = (eventType: string, payload: Record<string, unknown>) => {
    const event = { workspaceSeq: (events.at(-1)?.workspaceSeq ?? 0) + 1, eventType, payload, daemonEpoch: 1, workspaceId: 'demo', createdAt: Date.now() } as PersistentWorkspaceEvent;
    events.push(event);
    store.ingestPersistentEvent(event);
  };
  const say = (body: string) => add('channel.message', { fromActor: 'user:cli', toActor: 'agent:chief', body });
  const reply = (turnId: string, text: string) => {
    add('turn.message_final', { agentId: 'chief', turnId, text });
    // Every turn ends with its last message once more.
    add('turn.terminal', { agentId: 'chief', turnId, terminalType: 'turn.completed', mirrorsMessage: true, finalText: text });
  };
  const stream = (turnId: string, delta: string) => {
    store.ingestTransientDelta({ daemonEpoch: 1, workspaceId: 'demo', hostSessionId: 'demo:chief', turnId, deltaType: 'message.delta', delta, timestamp: Date.now() });
    store.flushTransientDeltas();
  };
  // What the user gets to see by scrolling from the bottom to the top.
  const all = () => {
    store.scrollViewport(-Infinity);
    const seen: string[] = [];
    for (;;) {
      const { focusedLines, scrollOffset } = store.getViewState();
      store.scrollViewport(20);
      const moved = store.getViewState().scrollOffset - scrollOffset;
      seen.unshift(...focusedLines.slice(-20).slice(-(moved || 20)));
      if (!moved) break;
    }
    store.scrollViewport(-Infinity);
    return seen.join('\n');
  };
  const older = (count = Infinity) => {
    const upToSeq = store.historyCursor('chief'), afterSeq = Math.max(0, upToSeq - count);
    return store.prependHistoryEvents('chief', events.filter((e) => e.workspaceSeq > afterSeq && e.workspaceSeq <= upToSeq), afterSeq);
  };
  return { store, events, say, reply, stream, all, older, add };
}

describe('a long reply in the terminal', () => {
  it('can be read from its first line, together with the question before it', () => {
    const { say, reply, all } = transcript();
    for (let i = 0; i < 40; i++) reply('early-' + i, 'early ' + i + '\n' + lines(3));
    say('please write it all');
    reply('long', lines(300));
    const text = all();
    expect(text).toContain('please write it all');
    for (const n of [1, 2, 103, 299, 300]) expect(text).toMatch(new RegExp('^\\s*line ' + n + '\\.', 'm'));
    expect(text).not.toContain('…（');
  });

  it('leaves no gap between what the screen still holds and the history', () => {
    const { say, reply, all, older } = transcript();
    for (let i = 0; i < 80; i++) { say('question ' + i + ' end'); reply('turn-' + i, 'answer ' + i + ' end\n' + lines(6)); }
    expect(all()).not.toContain('question 3 end');
    expect(older()).toBeGreaterThan(0);
    // More replies push messages off the screen while the history is open.
    for (let i = 80; i < 120; i++) { say('question ' + i + ' end'); reply('turn-' + i, 'answer ' + i + ' end\n' + lines(6)); }
    const text = all();
    for (let i = 0; i < 120; i++) for (const kind of ['question', 'answer'])
      expect(text.split(kind + ' ' + i + ' end').length, kind + ' ' + i).toBe(2);
  });

  it('shows only the end of a running reply and says so, then all of it once it is finished', () => {
    const { stream, reply, all, store } = transcript();
    stream('t', 'start of the reply\n```js\n');
    for (let i = 0; i < 60; i++) stream('t', Array.from({ length: 10 }, (_, k) => 'code ' + (i * 10 + k)).join('\n') + '\n');
    const running = store.getViewState();
    expect(running.totalFocusedLines).toBeLessThan(230);
    const partial = all();
    expect(partial).toContain('回复进行中，前文将在完成后显示');
    expect(partial).toContain('code 599');
    expect(partial).not.toContain('start of the reply');
    // Still a code block, although the line that opened it is gone.
    expect(store.getViewState().focusedRows.flat().find((part) => part.text.includes('code 598'))?.color).toBe('yellow');
    reply('t', 'start of the reply\n' + lines(600, 'code'));
    expect(all()).toMatch(/start of the reply[\s\S]*code 600\./);
    expect(all()).not.toContain('回复进行中');
  });

  it.each([false, true])('stays bounded, and offers an enormous reply as a whole in the history (read before: %s)', (read) => {
    const { say, reply, all, older, store } = transcript({ maxLinesPerSession: 40 });
    for (let i = 0; i < 30; i++) { say('question ' + i); reply('early-' + i, lines(3)); }
    if (read) expect(older()).toBeGreaterThan(0);
    const known = read ? store.getViewState().totalFocusedLines : 0;
    reply('huge', Array.from({ length: 900 }, (_, i) => 'row ' + (i + 1) + '.').join('\n\n'));
    for (let i = 0; i < 20; i++) store.note('chief', 'note ' + i);
    const text = all();
    expect(text).toContain('前文较长，按 h 查看完整记录');
    expect(text).toContain('row 900.');
    expect(text).not.toMatch(/row 1\.$/m);
    expect(store.getViewState().totalFocusedLines - known).toBeLessThan(430);
    expect(older()).toBeGreaterThan(0);
    const whole = all();
    for (const n of [1, 450, 900]) expect(whole.split('row ' + n + '.'), 'row ' + n).toHaveLength(2);
    expect(whole).toMatch(/question 29[\s\S]*row 1\.[\s\S]*note 19/);
    expect(older()).toBe(0);
  });

  it('opens with the latest answers, and puts the questions between them on request', () => {
    const { say, reply, all, older, store } = transcript({}, (org) => {
      for (let i = 0; i < 40; i++) {
        org.store.appendChannelMessage({ scopeId: 'root', fromActor: 'user:cli', toActor: 'agent:chief', body: 'question ' + i + ' end' });
        for (const [eventType, text] of [['turn.message_final', 'text'], ['turn.terminal', 'finalText']] as const)
          org.store.appendEvent(eventType, { agentId: 'chief', turnId: 't' + i, terminalType: 'turn.completed', mirrorsMessage: true, [text]: 'answer ' + i + ' end' });
      }
    });
    expect(all()).toContain('answer 39 end');
    expect(all()).not.toContain('question');
    expect(older(100)).toBeGreaterThan(0);
    for (let i = 40; i < 45; i++) { say('question ' + i + ' end'); reply('t' + i, 'answer ' + i + ' end'); }
    while (older(100)) { /* until the beginning */ }
    const order = [...all().matchAll(/(question|answer) (\d+) end/g)].map((match) => match[1]! + match[2]!);
    expect(order).toEqual(Array.from({ length: 45 }, (_, i) => ['question' + i, 'answer' + i]).flat());
    // The browser shows the same conversation.
    expect(store.remoteTranscript('chief').lines.filter((line) => /question 4[34] end/.test(line))).toEqual(['› question 43 end', '› question 44 end']);
  });

  it('still offers what leaves the screen after the history was read to its beginning', () => {
    const { say, reply, all, older } = transcript();
    say('question 0 end');
    reply('turn-0', 'answer 0 end');
    expect(older()).toBe(0);
    for (let i = 1; i < 80; i++) { say('question ' + i + ' end'); reply('turn-' + i, 'answer ' + i + ' end\n' + lines(6)); }
    expect(all()).not.toContain('question 3 end');
    expect(older()).toBeGreaterThan(0);
    const text = all();
    for (let i = 0; i < 80; i++) for (const kind of ['question', 'answer'])
      expect(text.split(kind + ' ' + i + ' end').length, kind + ' ' + i).toBe(2);
  });

  it.each([60, 150])('stays where it is read when a long reply ends, %s rows above its end', (up) => {
    const { say, reply, stream, store } = transcript();
    for (let i = 0; i < 5; i++) { say('question ' + i); reply('turn-' + i, lines(3, 'answer ' + i + ' line')); }
    const parts = Array.from({ length: 140 }, (_, i) => 'paragraph ' + i + ' of the long reply.');
    // Longer than the screen keeps while nobody reads it, so its start was cut off.
    for (const part of parts) stream('long', part + '\n\n');
    store.scrollViewport(up);
    const before = store.getViewState().focusedLines.slice(-20);
    expect(before.join('\n')).toMatch(/paragraph \d+ of/);
    reply('long', parts.join('\n\n'));
    expect(store.getViewState().focusedLines.slice(-20)).toEqual(before);
  });

  it('removes the part of a running reply that the history holds, when it ends', () => {
    const { say, reply, stream, all, store } = transcript({ maxLinesPerSession: 40 });
    for (let i = 0; i < 20; i++) { say('question ' + i); reply('turn-' + i, lines(3, 'answer ' + i + ' line')); }
    store.scrollViewport(10);
    stream('split', 'first part of the reply\n');
    say('a message in between');
    for (let i = 0; i < 60; i++) store.note('chief', 'note ' + i);
    stream('split', 'second part\n');
    // The first part has left the screen for the history meanwhile.
    expect(all().split('first part of the reply')).toHaveLength(2);
    reply('split', 'first part of the reply\nsecond part\nthe end');
    expect(all().split('first part of the reply')).toHaveLength(2);
  });

  it('shows the first of the messages that an earlier page added', () => {
    const { say, reply, older, store } = transcript();
    for (let i = 0; i < 90; i++) { say('question ' + i + ' end'); reply('turn-' + i, 'answer ' + i + ' end\n' + lines(6)); }
    const top = () => Number(/question (\d+) end/.exec(store.getViewState().focusedLines.slice(-20).join('\n'))?.[1]);
    older(60);
    const first = top();
    older(60);
    expect(top()).toBe(first - 20);
  });

  it('does not skip what leaves the screen while a page is on its way', () => {
    const { say, reply, all, older, store, events } = transcript();
    const add = (i: number) => { say('question ' + i + ' end'); reply('turn-' + i, 'answer ' + i + ' end\n' + lines(6)); };
    for (let i = 0; i < 60; i++) add(i);
    const upToSeq = store.historyCursor('chief'), page = events.filter((e) => e.workspaceSeq <= upToSeq);
    for (let i = 60; i < 90; i++) add(i);
    store.prependHistoryEvents('chief', page, 0, upToSeq);
    older();
    const text = all();
    for (let i = 0; i < 90; i++) for (const kind of ['question', 'answer'])
      expect(text.split(kind + ' ' + i + ' end').length, kind + ' ' + i).toBe(2);
  });

  it('tells the browser where the rest is', () => {
    const { reply, store } = transcript();
    reply('t', 'intro\n```\n' + Array.from({ length: 300 }, (_, i) => 'code ' + (i + 1)).join('\n') + '\n```\nthe end');
    const { lines: sent } = store.remoteTranscript('chief');
    expect(sent.at(-2)).toMatch(/^\[FINAL\] …（前文较长，请打开历史查看全文）\n\n```\ncode \d+\n[\s\S]*the end$/);
  });
});

function screen() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & PassThrough;
  Object.assign(stdout, { columns: 110, rows: 30, isTTY: true });
  let raw = '';
  stdout.on('data', (chunk) => { raw += chunk; });
  const frame = () => {
    const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
    return clean.slice(clean.lastIndexOf(' AGORA '));
  };
  return { stdin, stdout, frame };
}

describe('a terminal whose background service ends', () => {
  async function open(startDaemon?: (start: () => Promise<void>) => Promise<void>, earlier?: (org: AgoraOrchestrator) => void,
      accountQuota?: (adapter: ProductionEngineKind, refresh: boolean) => Promise<AccountQuota>) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-back-')));
    vi.stubEnv('AGORA_HOME', dir);
    // screen() models an interactive terminal even when the test runner has TERM=dumb.
    vi.stubEnv('TERM', 'xterm-256color');
    const socketPath = join(dir, 'daemon.sock');
    let org!: AgoraOrchestrator, server: AgoraDaemonServer | undefined;
    const start = async () => {
      org = new AgoraOrchestrator({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), providers: {} });
      if (!org.store.getPrincipal('chief')) org.registerAgent({ agentId: 'chief', role: 'chief', workspaceId: 'demo', projectId: null, generation: 1, allowedScopes: ['root'],
        fileScope: { projectRoots: [dir], writableRoots: [], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] } }, { engineKind: 'scripted-mock', model: 'm' });
      server = new AgoraDaemonServer({ socketPath, onStop: () => {}, release: 'test', accountQuota });
      server.registerWorkspace(org);
      await server.start();
    };
    const stop = async () => { await server?.stop(); await org.shutdown(); server = undefined; };
    await start();
    earlier?.(org);
    const { stdin, stdout, frame } = screen();
    const tui = await launchTui({ socketPath, workspaceId: 'demo', stdin, stdout, stderr: stdout, mouse: false,
      ...(startDaemon && { startDaemon: () => startDaemon(start) }) }, runCli);
    onTestFinished(async () => { tui.close(); await tui.waitUntilExit(); if (server) await stop(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    const event = (text: string) => org.store.appendChannelMessage({ scopeId: 'root', fromActor: 'user:cli', toActor: 'agent:chief', body: text });
    const shown = (text: string) => vi.waitFor(() => expect(tui.store.getViewState().focusedLines.join('\n')).toContain(text), 5000);
    const type = async (text: string) => { stdin.write(text); await new Promise((resolve) => setTimeout(resolve, 40)); };
    return { start, stop, event, shown, type, frame, tui, socketPath, get org() { return org; } };
  }

  it('starts and accepts input with unavailable quota APIs and a stalled CLI, then updates each result independently', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const quota = vi.fn(async (adapter: ProductionEngineKind, refresh: boolean): Promise<AccountQuota> => {
      if (adapter === 'agy-acp') await hold;
      if (adapter === 'claude-code') return { adapter, status:'unsupported', checkedAt:Date.now(), windows:[] };
      return { adapter, status:'ready', checkedAt:Date.now(), windows:[{label:'7 天',remainingPercent:refresh ? 42 : 16.5}] };
    });
    const t = await open(undefined, undefined, quota);
    try {
      expect(quota).not.toHaveBeenCalled();
      await t.type('4');
      await vi.waitFor(() => {
        expect(t.frame()).toContain('剩余 16.5%');
        expect(t.frame()).toContain('偏低');
        expect(t.frame()).toContain('当前 CLI 不支持额度查询');
        expect(t.frame()).toContain('查询中');
      }, {timeout:4000});
      expect(t.tui.store.getViewState().quotaLoading).toBe(true);
      await t.type('1');
      t.event('active during quota check');
      await t.shown('active during quota check');
    } finally { release(); }
    await vi.waitFor(() => expect(t.tui.store.getViewState().quotaLoading).toBe(false));
    await t.type('4');
    await t.type('r');
    await vi.waitFor(() => expect(t.frame()).toContain('剩余 42%'));
    expect(quota.mock.calls.filter(call=>call[1])).toHaveLength(3);
    expect(t.tui.store.remoteTranscript('chief').lines.join('')).not.toContain('16.5%');
    expect(t.org.store.listWaves()).toEqual([]);
    expect(t.org.models.holds).toHaveLength(0);
  });

  it('keeps a terminal and the CLI usable without any quota reader', async () => {
    const t = await open();
    await t.type('4');
    await vi.waitFor(()=>expect(t.frame()).toContain('当前 CLI 不支持额度查询'),{timeout:3000});
    let text='';
    const result = await runCli(['quota','--refresh','--json','--socket',t.socketPath],
      {stdout:s=>{text+=s;},stderr:s=>{throw new Error(s);}});
    expect(result).toBe(0);
    expect(JSON.parse(text).map((q:AccountQuota)=>q.status)).toEqual(['unsupported','unsupported','unsupported']);
    await t.type('1');
    t.event('still running');
    await t.shown('still running');
  });

  it('says so, and shows what happened meanwhile once the service is back', async () => {
    const w = await open();
    w.event('before the restart');
    await w.shown('before the restart');
    await w.stop();
    await vi.waitFor(() => expect(w.frame()).toContain('后台服务已断开，画面暂停更新，恢复后自动重连'), 3000);
    await w.start();
    w.event('during the gap');
    await w.shown('during the gap');
    await vi.waitFor(() => expect(w.frame()).toContain('○ 就绪'), 3000);
    w.event('after the restart');
    await w.shown('after the restart');
    const text = w.tui.store.getViewState().focusedLines.join('\n');
    for (const part of ['before the restart', 'during the gap', 'after the restart']) expect(text.split(part)).toHaveLength(2);
  });

  it('gives a message back that could not be sent, with its line breaks', async () => {
    const w = await open();
    await w.stop();
    await vi.waitFor(() => expect(w.tui.store.getViewState().offline).toBeTruthy(), 3000);
    await w.type('i');
    await w.type('\x1b[200~first line\r\n\tsecond\rthird\x1b[201~');
    expect(w.frame()).toContain('first line↵ second↵third');
    expect(w.frame()).toContain('Enter 发送（3 行）');
    await w.type('\r');
    await w.shown('后台服务未运行，内容未发送');
    await vi.waitFor(() => expect(w.frame()).toContain('first line↵ second↵third'), 2000);
  });

  it('starts the service again for a message, and delivers it unchanged', async () => {
    const start = vi.fn((run: () => Promise<void>) => run());
    const w = await open(start);
    await w.stop();
    await vi.waitFor(() => expect(w.tui.store.getViewState().offline).toBeTruthy(), 3000);
    expect(start).not.toHaveBeenCalled();
    await w.type('i');
    await w.type('\x1b[200~\n    if a:\n\treturn b\x1b[201~');
    await w.type('\x1b\r');
    await w.type('done');
    await w.type('\r');
    await vi.waitFor(() => expect(w.org.store.listChannelMessages('root', 5).map((m) => m.body)).toContain('    if a:\n\treturn b\ndone'), 4000);
    expect(start).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(w.tui.store.getViewState().offline).toBeUndefined(), 4000);
  });

  it('gives a message back that is not accepted during an upgrade', async () => {
    const w = await open();
    await w.tui.client.request('daemon.upgrade', { action: 'drain', id: 'up' });
    await w.type('i');
    await w.type('keep these words');
    await w.type('\r');
    await w.shown('正在升级，暂停接收新任务');
    await vi.waitFor(() => expect(w.frame()).toContain('› keep these words'), 2000);
    expect(w.org.store.listChannelMessages('root', 5)).toEqual([]);
  });

  it('reads the history past pages that hold nothing of the member', async () => {
    const w = await open(undefined, (org) => {
      org.store.appendChannelMessage({ scopeId: 'root', fromActor: 'user:cli', toActor: 'agent:chief', body: 'the oldest message' });
      for (let i = 0; i < 700; i++) org.store.appendEvent('other.event', { n: i });
    });
    expect(w.tui.store.getViewState().focusedLines.join('')).not.toContain('the oldest message');
    await w.type('h');
    await w.shown('the oldest message');
    await w.type('h');
    await w.shown('没有更早的记录');
  });
});

it('does not start the service while an interrupted upgrade may still put the saved data back', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-cut-')));
  vi.stubEnv('AGORA_HOME', dir);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'upgrade-transaction.json'), '{"phase":"saved"}');
  await expect(startLocalDaemon(join(dir, 'daemon.sock'))).rejects.toThrow('之前的升级中断，请先运行 agora upgrade 完成恢复');
  expect(existsSync(join(dir, 'daemon.log'))).toBe(false);
});

it('ends the terminal although a dead connection is still open', async () => {
  const child = fork(new URL('../../dist/terminal.js', import.meta.url), ['help'], {
    silent: true, execArgv: ['--import', 'data:text/javascript,setInterval(() => {}, 1000)'],
  });
  onTestFinished(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout!.on('data', (chunk) => { out += chunk; });
  child.send({});
  expect(await new Promise((resolve) => child.once('exit', resolve))).toBe(0);
  expect(out).toContain('AgentAgora');
}, 15_000);

it('says why it cannot start when the service ends before the first snapshot', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-early-')));
  const socketPath = join(dir, 'd.sock');
  // Like a version that asks for no proof, it ends the connection at the attach.
  const server = createServer((socket) => {
    socket.on('error', () => {});
    createInterface({ input: socket }).on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'workspace.attach') socket.destroy();
      else socket.write(JSON.stringify({ id, error: { code: 'UNKNOWN', statusCode: 404, message: 'unknown' } }) + '\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  onTestFinished(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  onTestFinished(() => { process.off('unhandledRejection', unhandled); });
  await expect(launchTui({ socketPath, workspaceId: 'demo', mouse: false }, runCli)).rejects.toThrow(/Disconnected/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(unhandled).not.toHaveBeenCalled();
});
