import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, runDoctor } from '../index.js';

describe('Phase 4 CLI (`doctor`)', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p4-cli-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('treats the CLI versions as diagnostics and leaves capability negotiation to session startup', async () => {
    // Stand-ins for every engine: the real ones on PATH never start. The Claude one is signed in.
    for (const name of ['agy', 'codex', 'claude']) {
      writeFileSync(join(tempDir, name), '#!/bin/sh\n[ "$1" = auth ] && echo \'{"loggedIn":true,"authMethod":"claude.ai"}\' && exit 0\necho "test 47.0.999"\n', {mode: 0o700});
    }
    // And for the program that the process guard needs on Linux.
    writeFileSync(join(tempDir, 'bwrap'), '#!/bin/sh\nexit 0\n', {mode: 0o700});
    vi.stubEnv('PATH', tempDir + ':' + process.env.PATH);
    try {
      const { checks } = await runDoctor({});
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(3);
      expect(engines.find(c => c.name === 'engine.claude-code')?.metadata).toMatchObject({ loggedIn: true, authMethod: 'claude.ai' });
      for (const engine of engines) {
        expect(engine).toMatchObject({ status: 'ok', metadata: { detected: '47.0.999', supported: true } });
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses to act for the user when a member runs agora, whichever command it is', async () => {
    const home = join(realpathSync(tempDir), 'home'), other = join(tempDir, 'other');
    for (const dir of [home, other]) mkdirSync(dir);
    vi.stubEnv('AGORA_HOME', home);
    vi.stubEnv('AGORA_MEMBER_OF', home);
    const run = async (...argv: string[]) => {
      let out = '', err = '';
      const code = await runCli(argv, { stdout: (text) => { out += text; }, stderr: (text) => { err += text; } });
      return { code, out, err };
    };
    for (const argv of [['status'], ['auto', 'do it'], ['kb', 'search', 'x'], ['remote', 'unpair'], ['daemon', 'stop'],
      ['status', '--socket', join(home, 'daemon.sock')]])
      expect(await run(...argv), argv.join(' ')).toMatchObject({ code: 1, out: '', err: expect.stringContaining('不能代替用户操作 Agora') });
    // An upgrade waits for the turns at work, and a member that waits for the upgrade would hold both up.
    for (const argv of [['upgrade'], ['upgrade', 'full']])
      expect(await run(...argv), argv.join(' ')).toMatchObject({ code: 1, out: '', err: expect.stringContaining('请追加 --background') });
    expect(readdirSync(home)).toEqual([]);
    expect(await run('help')).toMatchObject({ code: 0, err: '' });
    expect(await run('upgrade', 'status')).toMatchObject({ code: 0, out: '暂无升级记录\n' });
    // The one that the user asked for goes ahead, here as far as the wrong name.
    expect(await run('upgrade', 'elsewhere', '--background')).toMatchObject({ code: 1, err: expect.stringContaining('升级范围须为') });
    // A member that works on Agora itself may try it in another home.
    vi.stubEnv('AGORA_HOME', other);
    expect(await run('remote', 'elsewhere')).toMatchObject({ code: 1, err: expect.stringContaining('remote pair') });
  });
});
