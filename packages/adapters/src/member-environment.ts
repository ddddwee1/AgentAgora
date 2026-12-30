import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const physical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
const agoraHome = () => physical(process.env.AGORA_HOME || join(homedir(), '.agora'));

const MEMBER_OF = 'AGORA_MEMBER_OF';

/** The environment of a member's engine. Its commands inherit the mark that names the Agora they work for. */
export function memberEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, [MEMBER_OF]: agoraHome() };
}

/** Whether a member of the Agora in `home` started this process. It stops a mistake, not a command that drops the mark. */
export function startedByMember(home: string): boolean {
  return process.env[MEMBER_OF] === physical(home);
}

/** Agora's credentials and knowledge. A knowledge review, which only thinks, may not read them. */
export function protectedProviderPaths() {
  const base = agoraHome();
  const denied = [join(homedir(), '.config', 'agora-knowledge'),
    ...['tokens', 'contributors', 'libraries', 'operator', 'archives', 'libraries.yaml', 'remote.key'].map(n => join(base, n))];
  return [...new Set(denied.flatMap(p => existsSync(p) ? [p, realpathSync(p)] : [p]))];
}
