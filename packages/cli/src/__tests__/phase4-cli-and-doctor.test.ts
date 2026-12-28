import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { namespaceIssue } from '@agora/adapters';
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
    // And for the programs that the sandboxes need on Linux.
    for (const name of ['bwrap', 'socat']) writeFileSync(join(tempDir, name), '#!/bin/sh\nexit 0\n', {mode: 0o700});
    vi.stubEnv('PATH', tempDir + ':' + process.env.PATH);
    try {
      const { checks } = await runDoctor({});
      const engines = checks.filter(c => c.name.startsWith('engine.'));
      expect(engines).toHaveLength(3);
      expect(engines.find(c => c.name === 'engine.claude-code')?.metadata).toMatchObject({ loggedIn: true, authMethod: 'claude.ai' });
      for (const engine of engines) {
        expect(engine.metadata).toMatchObject({ detected: '47.0.999', isolationCheck: 'session' });
        // Where AppArmor decides for each program, AGY may need its permission.
        const restricted = process.platform === 'linux' && engine.name === 'engine.agy-acp' && !!namespaceIssue('agy');
        expect(engine.status).toBe(restricted ? 'warn' : 'ok');
        expect(engine.metadata).not.toHaveProperty('exactVerified');
      }
    } finally { vi.unstubAllEnvs(); }
  });
});
