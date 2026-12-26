import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

/** The name of an installed version: its version, build and the time it was installed, as prepare names it. */
const installed = /^\d+\.\d+\.\d+[^/]*-[0-9a-f]{6,}-\d{10,}$/;

/**
 * The versions that running programs started from, found by their command lines. A terminal or a Daemon of an older
 * version names its folder there. Null when the processes could not be listed: then nothing counts as unused.
 */
export function versionsInUse(versions: string): Set<string> | null {
  const { status, stdout, error } = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 << 20 });
  if (error || status !== 0) return null;
  const roots = new Set([versions]);
  try { roots.add(realpathSync(versions)); } catch { /* The folder is gone: nothing runs from it. */ }
  const used = new Set<string>();
  for (const line of stdout.split('\n')) {
    for (const root of roots) {
      for (let at = line.indexOf(root + '/'); at >= 0; at = line.indexOf(root + '/', at + 1)) {
        const name = line.slice(at + root.length + 1).split(/[/\s]/)[0];
        if (name) used.add(name);
      }
    }
  }
  return used;
}

export interface PruneResult {
  readonly removed: string[];
  /** Folders that could not go, with the reason. */
  readonly failed: string[];
}

/**
 * Removes installed versions other than those in `keep`, the `newest` installed last and those that running programs
 * started from. A command started through ~/.local/bin/agora names only the link, whatever version it runs: the newest
 * few stay for such a one. A folder that is not an Agora release (no package.json of @agora/cli) stays, whatever its name.
 */
export function pruneVersions(versions: string, keep: readonly string[], used = versionsInUse(versions), newest = 3): PruneResult {
  const removed: string[] = [], failed: string[] = [];
  if (used === null) return { removed, failed: ['正在运行的程序无法列出，旧版本全部保留'] };
  const kept = new Set<string>();
  for (const path of [...keep, join(versions, 'current')]) {
    try { kept.add(basename(realpathSync(path))); } catch { kept.add(basename(path)); }
  }
  let names: string[];
  try { names = readdirSync(versions); } catch { return { removed, failed }; } // No versions installed yet.
  const stamp = (name: string) => Number(/-(\d{10,})$/.exec(name)?.[1] ?? 0);
  for (const name of names.filter((name) => installed.test(name)).sort((a, b) => stamp(b) - stamp(a)).slice(0, newest)) kept.add(name);
  for (const name of names) {
    if (!installed.test(name) || kept.has(name) || used.has(name)) continue;
    const path = join(versions, name);
    try {
      if (!lstatSync(path).isDirectory()) continue;
      if (JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).name !== '@agora/cli') continue;
    } catch {
      continue; // Not a release that Agora installed.
    }
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 2 });
      removed.push(name);
    } catch (error) {
      failed.push(path + '（' + ((error as NodeJS.ErrnoException).code ?? String(error)) + '）');
    }
  }
  return { removed, failed };
}
