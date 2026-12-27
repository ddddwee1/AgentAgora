import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const digest = (value) => createHash('sha256').update(value).digest();
export const passwordKey = (value, salt) => derive(value, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 });
export const randomKey = () => randomBytes(32).toString('base64url');

// One spelling for each address: IPv4 as written, IPv6 lower case and shortened, an IPv4 address in IPv6 dress as
// IPv4. No zone, which names a network interface of the sender's own and could be anything: the URL parser refuses
// one. Not an address: ''.
export function canonical(ip = '') {
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return '';
  let host;
  try { host = new URL('http://[' + ip + ']').hostname.slice(1, -1); } catch { return ''; }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const [a, b] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [a >> 8, a & 255, b >> 8, b & 255].join('.');
}

// One customer can hold a whole IPv6 /48, so limit the network instead of each address.
export function network(ip) {
  if (!isIPv6(ip) || ip.startsWith('::ffff:')) return ip;
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.slice(0, 3).map((group) => parseInt(group, 16)).join(':');
}

// A short name for the browser that signed in, enough to tell one's own devices apart.
export function browserLabel(agent = '') {
  const system = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android'
    : /Mac OS X|Macintosh/.test(agent) ? 'macOS' : /Windows/.test(agent) ? 'Windows' : /CrOS/.test(agent) ? 'ChromeOS'
    : /Linux/.test(agent) ? 'Linux' : '';
  const browser = /Edg\//.test(agent) ? 'Edge' : /OPR\//.test(agent) ? 'Opera' : /Firefox\/|FxiOS/.test(agent) ? 'Firefox'
    : /Chrome\/|CriOS/.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : '';
  return [browser, system].filter(Boolean).join('·') || '未知浏览器';
}

// As a person reads it: an IPv4 address, or the IPv6 network that the limit counts.
export function shown(ip = '') {
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.slice(0, 3).map((group) => parseInt(group, 16).toString(16)).join(':') + '::/48';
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
  // Sign-ins and refusals are kept apart, so that no flood of refusals pushes a sign-in out of the record.
  const sessions = new Map(), recent = new Map(), labels = new Map(), signins = [], refusals = [];
  // Newest first, by arrival. A clock that steps back does not reorder them.
  let arrivals = 0;
  const logins = () => [...signins, ...refusals].sort((a, b) => b.seq - a.seq).map(({ seq, ...entry }) => entry);
  const cookie = secure ? '__Host-agora' : 'agora-test', lifetime = 8 * 3600;
  // Only hashes and expirations survive a container swap. A change to the
  // account, deployment origin or pairing configuration invalidates the file.
  const scope = digest(JSON.stringify([origin, secure, username, salt, verifier, deviceHash])).toString('hex');
  const sessionHash = (token) => token && digest(token).toString('hex');
  if (sessionFile) {
    try {
      const saved = JSON.parse(readFileSync(sessionFile, 'utf8'));
      if (saved.scope === scope && Array.isArray(saved.sessions)) {
        for (const [hash, until, browser, at] of saved.sessions.slice(-32)) {
          if (/^[a-f0-9]{64}$/.test(hash) && Number.isSafeInteger(until) &&
              until > Date.now() && until <= Date.now() + lifetime * 1000) {
            sessions.set(hash, until);
            if (typeof browser === 'string' && Number.isSafeInteger(at)) labels.set(hash, { browser: browser.slice(0, 40), at });
          }
        }
        for (const entry of Array.isArray(saved.logins) ? saved.logins.slice(-200) : []) {
          if (Number.isSafeInteger(entry?.at) && typeof entry.ok === 'boolean' && typeof entry.address === 'string' && typeof entry.browser === 'string')
            (entry.ok ? signins : refusals).push({ at: entry.at, ok: entry.ok, address: entry.address.slice(0, 64), browser: entry.browser.slice(0, 40),
              count: Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 1, seq: ++arrivals });
        }
        for (const list of [signins, refusals]) list.splice(0, Math.max(0, list.length - 50));
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('Cannot load Remote login state');
    }
  }
  function save() {
    if (!sessionFile) return;
    const tmp = sessionFile + '.tmp';
    for (const hash of labels.keys()) if (!sessions.has(hash)) labels.delete(hash);
    const saved = [...sessions].map(([hash, until]) => labels.has(hash) ? [hash, until, labels.get(hash).browser, labels.get(hash).at] : [hash, until]);
    writeFileSync(tmp, JSON.stringify({ scope, sessions: saved, logins: logins().reverse() }), { mode: 0o600 });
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
  // The last 50 sign-ins and 50 refusals: when, from where, with which browser. Refusals from one network within
  // 10 minutes count as one, also when others come in between.
  function note(ok, address, agent) {
    const at = Date.now(), browser = browserLabel(agent), list = ok ? signins : refusals;
    const same = !ok && refusals.findLast((entry) => entry.address === address && at - entry.at < 10 * 60000);
    if (same) refusals.splice(refusals.indexOf(same), 1);
    list.push(same ? { ...same, at, count: same.count + 1, seq: ++arrivals } : { at, ok, address: address.slice(0, 64), browser, count: 1, seq: ++arrivals });
    if (list.length > 50) list.splice(0, list.length - 50);
  }
  const cookieHeader = (session, seconds) =>
    `${cookie}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  return {
    valid: (session) => (sessions.get(sessionHash(session)) || 0) > Date.now(),
    /** The browser and time of a session's sign-in. */
    label: (session) => labels.get(sessionHash(session)),
    /** Newest first. */
    logins,
    /** The sign-in that arrived last. */
    lastSignin: () => { const { seq, ...entry } = signins.at(-1) ?? {}; return signins.length ? entry : undefined; },
    session: key,
    device: (token) => typeof token === 'string' && timingSafeEqual(digest(token), deviceBuf),
    logout(req, res) {
      sessions.delete(sessionHash(key(req)));
      save();
      res.setHeader('Set-Cookie', cookieHeader('', 0));
    },
    async login(req, res, body) {
      if (typeof body?.password !== 'string' || typeof body?.username !== 'string') return 400;
      // The address that Cloudflare reports, when it is one. Anything else in that header is not an address.
      const ip = canonical(String(req.headers['cf-connecting-ip'] ?? '')) || canonical(req.socket.remoteAddress) || 'unknown';
      const address = network(ip), now = Date.now();
      for (const [ip, rate] of recent) if (now >= rate.until) recent.delete(ip);
      const rate = recent.get(address) ?? { until: now + 60000, count: 0 };
      if (waiting.length >= 24 || ++rate.count > 6) return 429;
      // A full table forgets its oldest entry. Refusing everyone would lock the owner out.
      if (recent.size >= 2048 && !recent.has(address)) recent.delete(recent.keys().next().value);
      recent.set(address, rate);
      const proof = await prove(body.password);
      const agent = String(req.headers['user-agent'] ?? '');
      if (!timingSafeEqual(proof, verifierBuf) || !timingSafeEqual(digest(body.username), userDigest)) {
        note(false, shown(ip), agent);
        try { save(); } catch { /* the refusal stands */ }
        return 401;
      }
      recent.delete(address);
      const token = randomKey();
      sessions.delete(sessionHash(key(req)));
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
      sessions.set(sessionHash(token), Date.now() + lifetime * 1000);
      note(true, shown(ip), agent);
      labels.set(sessionHash(token), { browser: signins.at(-1).browser, at: signins.at(-1).at });
      save();
      res.setHeader('Set-Cookie', cookieHeader(token, lifetime));
      return 204;
    },
  };
}
