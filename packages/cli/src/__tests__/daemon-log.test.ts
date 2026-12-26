// The Daemon writes problems that do not stop the work to daemon.log, a few of each kind a minute. The file stays
// below a size, and `agora doctor` sums up the last day.
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatLog, log, logFailure, parseLog, setLogSink } from '@agora/protocol';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { daemonLogSink, recentProblems, rotateLog, rotateOpenLog } from '../daemon-log.js';
import { runDoctor } from '../doctor.js';

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'agora-log-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => setLogSink(undefined));

describe('log entries', () => {
  it('read back as written, on one line', () => {
    const entry = { at: Date.parse('2026-12-26T08:00:00.000Z'), level: 'warn' as const, area: 'session', message: '没能关闭\n会话' };
    const line = formatLog(entry);
    expect(line).toBe('2026-12-26T08:00:00.000Z WARN [session] 没能关闭 ⏎ 会话');
    expect(parseLog(line)).toEqual({ ...entry, message: '没能关闭 ⏎ 会话' });
    expect(parseLog('Error: crashed')).toBeUndefined();
  });

  it('come a few of a kind a minute, and say how many were left out', () => {
    let now = 1_000_000;
    const lines: string[] = [];
    setLogSink((line) => lines.push(line), () => now);
    for (let i = 0; i < 8; i++) log('warn', 'session', '取消轮次的请求失败 · ' + i, '取消轮次的请求失败');
    log('warn', 'session', '另一类问题');
    expect(lines).toHaveLength(6);
    now += 60_000;
    log('warn', 'session', '取消轮次的请求失败 · 8', '取消轮次的请求失败');
    expect(lines.at(-1)).toContain('取消轮次的请求失败 · 8 · 此前一分钟内另有 3 次');
  });

  it('never fail for what they are given, whatever it is', () => {
    const lines: string[] = [];
    setLogSink((line) => lines.push(line), () => 1_000_000);
    const hostile = { toString() { throw new Error('no text'); } };
    expect(() => logFailure('session', '关闭会话失败')(Object.create(null))).not.toThrow();
    expect(() => logFailure('session', '取消轮次失败')(hostile)).not.toThrow();
    const getter = new Error('x');
    Object.defineProperty(getter, 'message', { get() { throw new Error('no message'); } });
    expect(() => logFailure('session', '停止失败')(getter)).not.toThrow();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('关闭会话失败 · 无法描述的错误');
  });

  it('name what did not happen, and why', () => {
    const lines: string[] = [];
    setLogSink((line) => lines.push(line));
    logFailure('session', '停止时没能关闭会话')(Object.assign(new Error('socket closed'), { code: 'EPIPE' }));
    logFailure('timer', '检查超时任务失败', 'error')('busy');
    expect(lines[0]).toMatch(/ WARN \[session\] 停止时没能关闭会话 · socket closed \(EPIPE\)$/);
    expect(lines[1]).toMatch(/ ERROR \[timer\] 检查超时任务失败 · busy$/);
  });

  it('go nowhere without a sink, and a sink that fails does not fail the work', () => {
    expect(() => log('error', 'x', 'nobody listens')).not.toThrow();
    setLogSink(() => { throw new Error('disk full'); });
    expect(() => log('error', 'x', 'the disk is full')).not.toThrow();
  });
});

describe('daemon.log', () => {
  it('moves aside before a start once it is full, keeping two older files', () => {
    const dir = folder(), path = join(dir, 'daemon.log');
    rotateLog(path, 10);
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, 'short\n');
    rotateLog(path, 10);
    expect(readFileSync(path, 'utf8')).toBe('short\n');
    for (const round of ['first', 'second', 'third']) {
      writeFileSync(path, round + ' round of lines\n');
      rotateLog(path, 10);
    }
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(path + '.1', 'utf8')).toBe('third round of lines\n');
    expect(readFileSync(path + '.2', 'utf8')).toBe('second round of lines\n');
    expect(existsSync(path + '.3')).toBe(false);
  });

  it('is copied aside and emptied in place while the Daemon writes to it', () => {
    const dir = folder(), path = join(dir, 'daemon.log');
    const fd = openSync(path, 'a');
    onTestFinished(() => closeSync(fd));
    const sink = daemonLogSink(path, fd, 100);
    for (let i = 0; i < 4; i++) sink('line ' + i + ' ' + 'x'.repeat(30), undefined as never);
    expect(statSync(path).size).toBeLessThan(100);
    expect(readFileSync(path + '.1', 'utf8')).toContain('line 2');
    sink('after the move', undefined as never);
    expect(readFileSync(path, 'utf8')).toContain('after the move');
    expect(readFileSync(path, 'utf8')).not.toContain('\0');
  });

  it('is left alone when the output goes elsewhere', () => {
    const dir = folder(), path = join(dir, 'daemon.log'), other = join(dir, 'terminal');
    writeFileSync(path, 'x'.repeat(200));
    const fd = openSync(other, 'a');
    onTestFinished(() => closeSync(fd));
    const sink = daemonLogSink(path, fd, 100);
    for (let i = 0; i < 5; i++) sink('line ' + i + ' ' + 'y'.repeat(30), undefined as never);
    expect(statSync(path).size).toBe(200);
    expect(existsSync(path + '.1')).toBe(false);
  });

  it('sums up the warnings and errors of the last day for doctor', async () => {
    const dir = folder(), path = join(dir, 'daemon.log'), now = Date.parse('2026-12-26T12:00:00.000Z');
    const at = (hours: number) => now - hours * 3_600_000;
    writeFileSync(path + '.1', [
      formatLog({ at: at(30), level: 'error', area: 'timer', message: '检查超时任务失败 · too old' }),
      formatLog({ at: at(20), level: 'warn', area: 'session', message: '取消轮次的请求失败 · first' }),
    ].join('\n') + '\n');
    writeFileSync(path, [
      'Error: a crash that is not an entry',
      formatLog({ at: at(5), level: 'info', area: 'session', message: '没能关闭已停用成员的会话 · busy' }),
      formatLog({ at: at(3), level: 'warn', area: 'session', message: '取消轮次的请求失败 · second' }),
      formatLog({ at: at(1), level: 'error', area: 'timer', message: '检查超时任务失败 · locked' }),
    ].join('\n') + '\n');
    const summary = recentProblems(path, at(24));
    expect(summary.errors).toBe(1);
    expect(summary.warnings).toBe(2);
    expect(summary.latest.map((entry) => entry.message)).toEqual(['检查超时任务失败 · locked', '取消轮次的请求失败 · second']);

    const report = await runDoctor({ home: dir, now, probeBinaries: false });
    const check = report.checks.find((item) => item.name === 'daemon.log')!;
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('最近 24 小时记录了 1 条错误、2 条警告');
    expect(check.detail).toContain('[timer] 检查超时任务失败 · locked');
    // Past problems are worth a look, but no reason to call the setup broken.
    expect(report.healthy).toBe(true);
    expect((await runDoctor({ home: folder(), now, probeBinaries: false })).checks.find((item) => item.name === 'daemon.log'))
      .toMatchObject({ status: 'ok', detail: '最近 24 小时没有记录问题' });
  });
});

describe('rotation of daemon.log', () => {
  it('leaves a link to a file elsewhere as it is', () => {
    const dir = folder(), target = join(dir, 'elsewhere.log'), path = join(dir, 'daemon.log');
    writeFileSync(target, 'x'.repeat(2048));
    symlinkSync(target, path);
    rotateLog(path, 1024);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(existsSync(path + '.1')).toBe(false);
    expect(readFileSync(target, 'utf8')).toHaveLength(2048);
  });

  it('keeps the content of a file that was renamed under the Daemon', () => {
    const dir = folder(), path = join(dir, 'daemon.log');
    writeFileSync(path, '');
    const fd = openSync(path, 'a');
    onTestFinished(() => closeSync(fd));
    writeFileSync(fd, 'the daemon\'s own lines\n'.repeat(100));
    // Someone moves it aside and a new file takes its name, as a second start might.
    renameSync(path, path + '.1');
    writeFileSync(path, 'another file\n');
    rotateOpenLog(path, fd, 1024);
    expect(readFileSync(path + '.1', 'utf8')).toContain("the daemon's own lines");
    expect(statSync(path + '.1').size).toBeGreaterThan(1024);
    expect(readFileSync(path, 'utf8')).toBe('another file\n');
  });
});
