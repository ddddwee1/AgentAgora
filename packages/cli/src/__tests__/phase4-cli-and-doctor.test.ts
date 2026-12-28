import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from '../index.js';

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
    vi.stubEnv('PATH', tempDir + ':' + process.env.PATH);
    try {
      const { checks } = await runDoctor({});
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(3);
      expect(engines.find(c => c.name === 'engine.claude-code')?.metadata).toMatchObject({ loggedIn: true, authMethod: 'claude.ai' });
      for (const engine of engines) {
        expect(engine.metadata).toMatchObject({ detected: '47.0.999', isolationCheck: 'session' });
        expect(engine.status).toBe(process.platform === 'darwin' ? 'ok' : 'error');
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });
});
