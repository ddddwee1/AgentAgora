import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// No test sees the engines, accounts and workspaces of the person at this machine.
const home = mkdtempSync(join(tmpdir(), 'agora-test-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));

export default defineConfig({
  test: {
    // Units next to their source, whole processes of the built CLI in tests/, the relay and its page in remote/test/.
    include: ['packages/*/src/**/*.test.ts', 'tests/*.test.mjs', 'remote/test/*.test.mjs'],
    env: { HOME: home, USERPROFILE: home, AGORA_HOME: join(home, 'state'), CI: 'true', NO_COLOR: '1' },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: '60%',
  },
});
