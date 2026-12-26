// Build once per candidate. Workers run portable checks; the host runs the full gate.
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const worker = process.argv[2] === '--worker';
if (process.argv.length !== (worker ? 3 : 2)) throw new Error('Usage: node scripts/verify.mjs [--worker]');
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'agora-check-'));
const env = { ...process.env, CI: 'true', NO_COLOR: '1', AGORA_RUN_LIVE_PROBES: '0',
  AGORA_HOME: join(scratch, 'state'), AGORA_COMMONS_DIR: join(scratch, 'commons') };
delete env.FORCE_COLOR;
// Neither provider settings nor test workspaces belong in the operator's home.
const isolated = { ...env, HOME: scratch, USERPROFILE: scratch };
const node = process.execPath;
const hostSuites = ['autonomous-req01-e2e', 'daemon-cli-attach', 'org-tree-tui',
  'phase4-cli-and-doctor', 'phase5-workspace', 'pm-direct-execution', 'evolution', 'workspace-isolation'];

function check(label, cmd, args, environment = env, cwd = root) {
  const log = join(scratch, label + '.log');
  const fd = openSync(log, 'w', 0o600);
  let result;
  try {
    result = spawnSync(cmd, args, { cwd, stdio: ['ignore', fd, fd], env: environment });
  } finally {
    closeSync(fd);
  }
  const lines = readFileSync(log, 'utf8').split('\n');
  if (result.status !== 0) {
    const errors = lines.filter(line => /error TS|^not ok| FAIL |Error:|ERR_/.test(line));
    console.error([...new Set([...errors.slice(0, 16), ...lines.slice(-14)])].join('\n').slice(0, 3200));
    throw new Error(label + ' failed: ' + (result.error?.message ?? result.signal ?? result.status) + '. Log: ' + log);
  }
  const summary = lines.filter(line => /^\s*Tests\s+\d|^# (pass|fail|skipped) /.test(line)).map(line => line.trim());
  console.log(label + ' OK', summary.join(' '));
}
try {
  check('typecheck', 'pnpm', ['typecheck']);
  check('build', 'pnpm', ['build']);
  const filters = worker ? hostSuites.flatMap(name => ['--exclude', '**/' + name + '.test.ts']) : [];
  check('unit', node, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...filters], isolated);
  if (worker) {
    console.log('PARTIAL. Host still required: ' + hostSuites.join(', ') + ', regression, remote. Run pnpm verify on the host.');
  } else {
    const files = readdirSync(join(root, 'tests')).filter(f => f.endsWith('.mjs')).sort().map(f => 'tests/' + f);
    // Node holds each whole file to this limit, not only each test in it: the longest file takes some 17 s alone.
    check('regression', node, ['--import', 'tsx', '--test', '--test-concurrency=2', '--test-timeout=120000', ...files], isolated);
    check('remote', 'npm', ['test'], isolated, join(root, 'remote'));
  }
  rmSync(scratch, { recursive: true, force: true });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
