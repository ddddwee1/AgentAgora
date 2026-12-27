import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { homePath } from './upgrade/state.js';

export const remoteUrl = () => process.env.AGORA_REMOTE_URL || 'wss://agora.ddwe.net/agent';
export function remoteOrigin(url: string) {
  const u = new URL(url);
  if (u.username || u.password || u.pathname !== '/agent' || u.search || u.hash ||
    (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(u.hostname))))
    throw Error('请检查 Remote 服务地址');
  return u.origin.replace(/^ws/, 'http');
}
const folder = () => join(homePath(), 'operator', 'remote');
export const bindingFile = (origin: string) => join(folder(), createHash('sha256').update(origin).digest('hex') + '.json');
export type Binding = { origin: string; name: string; deviceId: string; userId: string; username: string; key: string };
const uuid = (s: unknown) => typeof s === 'string' && /^[0-9a-f-]{36}$/.test(s);
const label = (s: unknown) => typeof s === 'string' && !!s && s.length <= 128 && !/[\p{Cc}\p{Cf}]/u.test(s);
const secret = (s: unknown) => typeof s === 'string' && /^[\w-]{43}$/.test(s);
function check(b: Binding, origin: string) {
  if (b?.origin !== origin || !label(b.username) || !label(b.name) || !uuid(b.userId) || !uuid(b.deviceId) || !secret(b.key))
    throw Error('设备信息与站点不匹配');
  return b;
}
function directories(create: boolean) {
  for (const dir of [join(homePath(), 'operator'), folder()]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.mode & 0o077) throw Error('请检查 Remote 配置目录权限（0700）');
  }
  return true;
}
export function readBinding(origin: string): Binding | undefined {
  const path = bindingFile(origin);
  if (!directories(false) || !lstatSync(path, { throwIfNoEntry: false })) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 4096) throw Error('请检查设备凭证权限（0600）');
    return check(JSON.parse(readFileSync(fd, 'utf8')), origin);
  } catch { throw Error('请检查设备凭证和文件权限（0600）'); }
  finally { closeSync(fd); }
}
export function saveBinding(binding: Binding) {
  const { origin } = binding;
  check(binding, origin);
  directories(true);
  writeFileSync(bindingFile(origin), JSON.stringify(binding) + '\n', { mode: 0o600, flag: 'wx' });
}
export function legacyKey(origin: string) {
  // An unscoped pre-0.30 key must never follow a change of destination.
  if (origin !== process.env.AGORA_REMOTE_LEGACY_ORIGIN && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) return;
  const key = readFileSync(join(homePath(), 'remote.key'), 'utf8').trim();
  return secret(key) ? key : undefined;
}
class RemoteError extends Error {
  constructor(readonly status: number) {
    super(status === 410 ? '配对已拒绝或过期' : status === 429 ? '请求过多，请稍后再试' :
      status === 409 ? '账号不匹配或设备已达上限' : status === 401 ? '此设备已撤销，请重新配对' :
      status === 404 ? '此站点不支持设备配对' : 'Remote 暂不可用，请检查站点和网络');
  }
}
async function post<T = { deviceId: string; userId: string }>(origin: string, route: string, body: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(origin + '/api/' + route, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Origin: origin },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout, body: JSON.stringify(body),
  });
  if (!response.ok) throw new RemoteError(response.status);
  if (response.status === 204) return;
  return await response.json() as T;
}

export async function deviceStatus(url: string, unpair = false) {
  const origin = remoteOrigin(url);
  const binding = readBinding(origin);
  if (!binding) throw Error('尚未配对，请运行 agora remote pair');
  try {
    const info = await post(origin, unpair ? 'device/unpair' : 'device/status', { key: binding.key });
    if (!unpair && (info?.userId !== binding.userId || info.deviceId !== binding.deviceId)) throw Error('请核对设备身份');
  } catch (error) {
    if (!unpair || !(error instanceof RemoteError && error.status === 401)) throw error;
  }
  if (unpair && readBinding(origin)?.deviceId === binding.deviceId) unlinkSync(bindingFile(origin));
  return { origin, username: binding.username, name: binding.name, deviceId: binding.deviceId, paired: !unpair };
}

export type PairStep = { message: string; confirm?: (ok: boolean) => void };
export async function pairComputer(url: string, signal: AbortSignal, show: (step: PairStep) => void,
  name = hostname().replace(/\.[^.]+$/, '').slice(0, 60) || 'Mac') {
  const origin = remoteOrigin(url);
  const existing = readBinding(origin);
  if (existing) {
    try {
      await deviceStatus(url);
      throw Error('已配对 ' + existing.username + '。更换账号请先用 agora remote unpair 撤销设备');
    } catch (error) {
      if (!(error instanceof RemoteError && error.status === 401)) throw error;
      if (readBinding(origin)?.deviceId === existing.deviceId) unlinkSync(bindingFile(origin));
    }
  }
  const start = await post<{ origin: string; code: string; ticket: string }>(origin, 'pair/start', { name }, signal);
  if (start?.origin !== origin || typeof start.code !== 'string' || !secret(start.ticket) || !/^[A-Z2-9]{8}$/.test(start.code)) throw Error('请核对 Remote 站点');
  const ticket = start.ticket;
  show({ message: '登录 ' + origin + ' → 我的设备，输入 ' + start.code.slice(0, 4) + '-' + start.code.slice(4) + '（5 分钟有效）' });
  const until = Date.now() + 300000;
  while (Date.now() < until) {
    await delay(3000, undefined, { signal });
    const info = await post<{ status: string; userId: string; username: string }>(origin, 'pair/poll', { ticket }, signal);
    if (info?.status === 'pending') continue;
    if (info?.status !== 'approved' || !uuid(info.userId) || !label(info.username)) throw Error('配对信息不完整');
    const confirmed = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => finish(false), Math.max(0, until - Date.now()));
      const cancel = () => finish(false);
      function finish(ok: boolean) {
        signal.removeEventListener('abort', cancel);
        clearTimeout(timer);
        resolve(ok);
      }
      signal.addEventListener('abort', cancel, { once: true });
      show({ message: '确认将 ' + name + ' 绑定到 ' + origin + ' 的账号 ' + info.username + '？', confirm: finish });
    });
    if (!confirmed || signal.aborted) throw Error('配对已取消或过期');
    show({ message: '正在保存配对…' });
    const data = await post<Binding>(origin, 'pair/finish', { ticket, userId: info.userId }, signal);
    if (!data) throw Error('配对失败');
    const binding = check({ ...data, origin }, origin);
    try {
      if (binding.userId !== info.userId || binding.username !== info.username || signal.aborted) throw Error('配对已变更');
      saveBinding(binding);
    } catch {
      try { await post(origin, 'device/unpair', { key: binding.key }); }
      catch { throw Error('保存失败，请在网页「我的设备」撤销此次配对'); }
      throw Error('无法保存配对，请检查配置目录和网页中的设备列表');
    }
    return '已配对 ' + info.username + '。请在目标终端开启分享。';
  }
  throw Error('配对已过期');
}

export async function pairCli(url: string, output: (s: string) => void, name?: string) {
  if (!process.stdin.isTTY) throw Error('请在本机交互终端确认配对');
  const controller = new AbortController();
  const input = createInterface({ input: process.stdin, output: process.stdout });
  input.on('SIGINT', () => controller.abort());
  input.on('close', () => controller.abort());
  try {
    return await pairComputer(url, controller.signal, step => {
      if (step.confirm) {
        void input.question(step.message + ' [y/N] ', { signal: controller.signal })
          .then(answer => step.confirm?.(answer.toLowerCase() === 'y'), () => step.confirm?.(false));
      } else output(step.message + '\n');
    }, name);
  } finally { input.close(); }
}
