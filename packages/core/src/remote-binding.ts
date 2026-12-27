import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { libraryHome as homePath } from './library-registry.js';

// Both the paired TUI and the daemon use the current, protected device record.
// Browser names and client-supplied operator IDs are not proof of a pairing.
const folder = () => join(homePath(), 'operator', 'remote');
export const bindingFile = (origin: string) => join(folder(), createHash('sha256').update(origin).digest('hex') + '.json');
export type Binding = { origin: string; name: string; deviceId: string; userId: string; username: string; key: string };
export const uuid = (s: unknown) => typeof s === 'string' && /^[0-9a-f-]{36}$/.test(s);
export const label = (s: unknown) => typeof s === 'string' && !!s && s.length <= 128 && !/[\p{Cc}\p{Cf}]/u.test(s);
export const secret = (s: unknown) => typeof s === 'string' && /^[\w-]{43}$/.test(s);
export function check(b: Binding, origin: string) {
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

export function principalOf({origin,userId,deviceId}:Binding) {
  return 'remote:'+createHash('sha256').update(JSON.stringify([origin,userId,deviceId])).digest('hex').slice(0,32);
}
export function matchesPairing(operator:string,origin:unknown) {
  if (typeof origin!=='string' || origin.length>2048 || !/^remote:[a-f0-9]{32}(:|$)/.test(operator)) return false;
  try {
    const binding=readBinding(origin);
    if (!binding) return false;
    const id=principalOf(binding);
    return operator===id || operator.startsWith(id+':');
  } catch {return false;}
}
