import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// An engine sandbox lets a command read the data folder and open its socket, but never write there.
// So a client shows that it runs outside of one by creating a file. The daemon chooses the name for each connection,
// which makes a file seen by someone else useless. A secret would prove nothing, because a sandboxed command can read it.
const folder = (socketPath: string) => join(dirname(socketPath), 'operator');

export function prepareProofs(socketPath: string): void {
  mkdirSync(folder(socketPath), { recursive: true, mode: 0o700 });
  for (const name of readdirSync(folder(socketPath)))
    if (/^[0-9a-f]{32}$/.test(name)) withdrawProof(socketPath, name);
}

export const newChallenge = () => randomBytes(16).toString('hex');

export function giveProof(socketPath: string, challenge: string): void {
  if (!/^[0-9a-f]{32}$/.test(challenge)) throw new Error('Unexpected challenge');
  mkdirSync(folder(socketPath), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder(socketPath), challenge), '', { flag: 'wx', mode: 0o600 });
}

export function hasProof(socketPath: string, challenge: string): boolean {
  return !!lstatSync(join(folder(socketPath), challenge), { throwIfNoEntry: false })?.isFile();
}

export function withdrawProof(socketPath: string, challenge: string): void {
  rmSync(join(folder(socketPath), challenge), { force: true });
}
