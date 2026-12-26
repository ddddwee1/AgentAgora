// After an upgrade the old installs go: all but the new one, the one before it and those that running programs
// started from. Nothing that is not an install of Agora goes, whatever its name.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { pruneVersions, versionsInUse } from '../upgrade/prune.js';

function versions() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-versions-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const install = (name: string, packageName = '@agora/cli') => {
    mkdirSync(join(dir, name, 'dist'), { recursive: true });
    writeFileSync(join(dir, name, 'package.json'), JSON.stringify({ name: packageName, version: name.split('-')[0] }));
    writeFileSync(join(dir, name, 'dist', 'bin.js'), '');
    return join(dir, name);
  };
  return { dir, install };
}

describe('old versions', () => {
  it('go, except the new one, the one before it and those in use', () => {
    const { dir, install } = versions();
    const oldest = install('0.21.0-a50c907e7421-1798086716549');
    install('0.22.0-57d9c6b98aaa-1798161460803');
    const running = install('0.22.4-35ca39b467c8-1798201430529');
    const previous = install('0.22.9-c9f0842bdc4e-1798246442360');
    const next = install('0.23.0-614255169936-1798258251264');
    symlinkSync(next, join(dir, 'current'), 'dir');
    // Not an install of Agora, or not one at all.
    install('0.20.0-7088cc6c3bd4-1797900991550', 'something-else');
    mkdirSync(join(dir, '.backup-up-1'));
    mkdirSync(join(dir, '.staging-abc'));
    writeFileSync(join(dir, '0.19.0-753bfbffd383-1797811325247'), 'a file');
    mkdirSync(join(dir, 'notes'));

    const result = pruneVersions(dir, [next, previous], new Set(['0.22.4-35ca39b467c8-1798201430529']));
    expect(result).toEqual({ removed: expect.arrayContaining(['0.21.0-a50c907e7421-1798086716549', '0.22.0-57d9c6b98aaa-1798161460803']), failed: [] });
    expect(result.removed).toHaveLength(2);
    expect(existsSync(oldest)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['.backup-up-1', '.staging-abc', '0.19.0-753bfbffd383-1797811325247',
      '0.20.0-7088cc6c3bd4-1797900991550', '0.22.4-35ca39b467c8-1798201430529', '0.22.9-c9f0842bdc4e-1798246442360',
      '0.23.0-614255169936-1798258251264', 'current', 'notes']);
    expect(existsSync(running)).toBe(true);
  });

  it('keep the newest three, for a command that only names the link', () => {
    const { dir, install } = versions();
    for (const name of ['0.22.7-1a2b3c4d5e6f-1798230000000', '0.22.8-2a2b3c4d5e6f-1798240000000', '0.22.9-3a2b3c4d5e6f-1798250000000',
      '0.23.0-4a2b3c4d5e6f-1798260000000']) install(name);
    const next = install('0.23.1-5a2b3c4d5e6f-1798270000000');
    expect(pruneVersions(dir, [next], new Set()).removed.sort()).toEqual(['0.22.7-1a2b3c4d5e6f-1798230000000', '0.22.8-2a2b3c4d5e6f-1798240000000']);
    expect(readdirSync(dir).sort()).toEqual(['0.22.9-3a2b3c4d5e6f-1798250000000', '0.23.0-4a2b3c4d5e6f-1798260000000', '0.23.1-5a2b3c4d5e6f-1798270000000']);
  });

  it('all stay when the running programs cannot be listed', () => {
    const { dir, install } = versions();
    install('0.21.0-a50c907e7421-1798086716549');
    const next = install('0.23.0-614255169936-1798258251264');
    expect(pruneVersions(dir, [next], null)).toEqual({ removed: [], failed: ['正在运行的程序无法列出，旧版本全部保留'] });
    expect(readdirSync(dir)).toHaveLength(2);
  });

  it('in use are found by the command lines of running programs', async () => {
    const { dir, install } = versions();
    const old = install('0.22.4-35ca39b467c8-1798201430529');
    writeFileSync(join(old, 'dist', 'terminal.js'), 'setTimeout(() => {}, 60_000);');
    const child = spawn(process.execPath, [join(old, 'dist', 'terminal.js')], { stdio: 'ignore' });
    onTestFinished(() => { child.kill(); });
    await new Promise((resolve) => child.once('spawn', resolve));
    expect(versionsInUse(dir)?.has('0.22.4-35ca39b467c8-1798201430529')).toBe(true);
    expect(pruneVersions(dir, [], versionsInUse(dir), 0).removed).toEqual([]);
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    expect(pruneVersions(dir, [], versionsInUse(dir), 0).removed).toEqual(['0.22.4-35ca39b467c8-1798201430529']);
  });
});
