import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const digest = (value) => createHash('sha256').update(value).digest();
const passwordKey = (value, salt) => derive(value, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 });
export const randomKey = () => randomBytes(32).toString('base64url');

// One customer can hold a whole IPv6 /48, so limit the network instead of each address.
function network(ip) {
  if (!isIPv6(ip) || ip.startsWith('::ffff:')) return ip;
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.slice(0, 3).map((group) => parseInt(group, 16)).join(':');
}

export async function credentials(username, password, deviceKey) {
  if (!username?.trim() || !password || password.length < 10 || !/^[a-zA-Z0-9_-]{43}$/.test(deviceKey)) {
    throw new Error('Provide a username, a long password and a valid local pairing key');
  }
  const salt = randomKey();
  return {
    username, salt,
    verifier: (await passwordKey(password, salt)).toString('hex'),
    deviceHash: digest(deviceKey).toString('hex'),
  };
}

export function auth(config, secure, sessionFile, origin = '') {
  const { username, salt, verifier, deviceHash } = config;
  if (!username || !salt || !/^[a-f0-9]{128}$/.test(verifier) || !/^[a-f0-9]{64}$/.test(deviceHash)) {
    throw new Error('Invalid credentials file');
  }
  const verifierBuf = Buffer.from(verifier, 'hex'), deviceBuf = Buffer.from(deviceHash, 'hex'), userDigest = digest(username);
  const sessions = new Map(), recent = new Map();
  const cookie = secure ? '__Host-agora' : 'agora-test', lifetime = 8 * 3600;
  // Only hashes and expirations survive a container swap. A change to the
  // account, deployment origin or pairing configuration invalidates the file.
  const scope = digest(JSON.stringify([origin, secure, username, salt, verifier, deviceHash])).toString('hex');
  const sessionHash = (token) => token && digest(token).toString('hex');
  if (sessionFile) {
    try {
      const saved = JSON.parse(readFileSync(sessionFile, 'utf8'));
      if (saved.scope === scope && Array.isArray(saved.sessions)) {
        for (const [hash, until] of saved.sessions.slice(-32)) {
          if (/^[a-f0-9]{64}$/.test(hash) && Number.isSafeInteger(until) &&
              until > Date.now() && until <= Date.now() + lifetime * 1000) sessions.set(hash, until);
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('Cannot load Remote login state');
    }
  }
  function save() {
    if (!sessionFile) return;
    const tmp = sessionFile + '.tmp';
    writeFileSync(tmp, JSON.stringify({ scope, sessions: [...sessions] }), { mode: 0o600 });
    renameSync(tmp, sessionFile);
  }
  // A candidate with an unwritable login volume must fail before becoming healthy.
  if (sessionFile) save();
  let checking = 0;
  const waiting = [];
  // A check is slow on purpose and only two run at a time. Queue the others, or a few wrong guesses would refuse the owner.
  async function prove(password) {
    if (checking < 2) checking++;
    else await new Promise((resume) => waiting.push(resume));
    try {
      return await passwordKey(password, salt);
    } finally {
      if (waiting.length) waiting.shift()();
      else checking--;
    }
  }
  const key = (req) =>
    (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(cookie + '='))?.slice(cookie.length + 1);
  const cookieHeader = (session, seconds) =>
    `${cookie}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  return {
    valid: (session) => (sessions.get(sessionHash(session)) || 0) > Date.now(),
    session: key,
    device: (token) => typeof token === 'string' && timingSafeEqual(digest(token), deviceBuf),
    logout(req, res) {
      sessions.delete(sessionHash(key(req)));
      save();
      res.setHeader('Set-Cookie', cookieHeader('', 0));
    },
    async login(req, res, body) {
      if (typeof body?.password !== 'string' || typeof body?.username !== 'string') return 400;
      const address = network(req.headers['cf-connecting-ip'] || req.socket.remoteAddress), now = Date.now();
      for (const [ip, rate] of recent) if (now >= rate.until) recent.delete(ip);
      const rate = recent.get(address) ?? { until: now + 60000, count: 0 };
      if (waiting.length >= 24 || ++rate.count > 6) return 429;
      // A full table forgets its oldest entry. Refusing everyone would lock the owner out.
      if (recent.size >= 2048 && !recent.has(address)) recent.delete(recent.keys().next().value);
      recent.set(address, rate);
      const proof = await prove(body.password);
      if (!timingSafeEqual(proof, verifierBuf) || !timingSafeEqual(digest(body.username), userDigest)) return 401;
      recent.delete(address);
      const token = randomKey();
      sessions.delete(sessionHash(key(req)));
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
      sessions.set(sessionHash(token), Date.now() + lifetime * 1000);
      save();
      res.setHeader('Set-Cookie', cookieHeader(token, lifetime));
      return 204;
    },
  };
}
