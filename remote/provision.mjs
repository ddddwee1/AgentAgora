// The only file copied to the relay contains a salted verifier and a device key digest.
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { credentials, randomKey } from './auth.mjs';

const home = process.env.AGORA_HOME || join(homedir(), '.agora');
const keyPath = join(home, 'remote.key');
if (process.stdout.isTTY)
  throw new Error('Redirect stdout to a protected credentials file outside the repository');
const input = createInterface({ input: process.stdin, terminal: false });
let username, password;
try {
  const lines = input[Symbol.asyncIterator]();
  username = (await lines.next()).value;
  password = (await lines.next()).value;
} finally {
  input.close();
}
mkdirSync(home, { mode: 0o700, recursive: true });
if (!existsSync(keyPath)) writeFileSync(keyPath, randomKey(), { mode: 0o600, flag: 'wx' });
if (statSync(keyPath).mode & 0o077) throw new Error('Pairing file must be private');
const config = await credentials(username, password, readFileSync(keyPath, 'utf8').trim());
process.stdout.write(JSON.stringify(config) + '\n');
