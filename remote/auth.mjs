import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const digest = (value) => createHash('sha256').update(value).digest();
const passwordKey = (value, salt) => derive(value, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 });
export const randomKey = () => randomBytes(32).toString('base64url');

export async function credentials(username, password, deviceKey) {
  if (!username?.trim() || password?.length < 10 || !password || !/^[a-zA-Z0-9_-]{43}$/.test(deviceKey)) {
    throw new Error('Provide a username, a long password and a valid local pairing key');
  }
  const salt = randomKey();
  return {
    username,
    salt,
    verifier: (await passwordKey(password, salt)).toString('hex'),
    deviceHash: digest(deviceKey).toString('hex'),
  };
}

export function auth(config, secure) {
  const { username, salt, verifier, deviceHash } = config;
  if (!username || !salt || !/^[a-f0-9]{128}$/.test(verifier) || !/^[a-f0-9]{64}$/.test(deviceHash)) {
    throw new Error('Invalid credentials file');
  }
  const sessions = new Map();
  const recent = new Map();
  const cookie = secure ? '__Host-agora' : 'agora-test';
  const lifetime = 8 * 3600;
  let checking = 0;
  const key = (req) =>
    (req.headers.cookie || '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookie + '='))
      ?.slice(cookie.length + 1);
  const header = (session, seconds) =>
    cookie +
    '=' +
    session +
    '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
    seconds +
    (secure ? '; Secure' : '');
  return {
    valid: (session) => (sessions.get(session) || 0) > Date.now(),
    session: key,
    device: (token) => typeof token === 'string' && timingSafeEqual(digest(token), Buffer.from(deviceHash, 'hex')),
    logout(req, res) {
      sessions.delete(key(req));
      res.setHeader('Set-Cookie', header('', 0));
    },
    async login(req, res, body) {
      const address = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
      const now = Date.now();
      for (const [ip, rate] of recent) if (now >= rate.until) recent.delete(ip);
      const rate = recent.get(address) ?? { until: now + 60000, count: 0 };
      if (checking >= 2 || recent.size >= 2048 || ++rate.count > 6) return 429;
      recent.set(address, rate);
      if (typeof body?.password !== 'string' || typeof body?.username !== 'string') return 400;
      checking++;
      try {
        const proof = await passwordKey(body.password, salt);
        if (
          !timingSafeEqual(proof, Buffer.from(verifier, 'hex')) ||
          !timingSafeEqual(digest(body.username), digest(username))
        )
          return 401;
      } finally {
        checking--;
      }
      recent.delete(address);
      const token = randomKey();
      sessions.delete(key(req));
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
      sessions.set(token, Date.now() + lifetime * 1000);
      res.setHeader('Set-Cookie', header(token, lifetime));
      return 204;
    },
  };
}
