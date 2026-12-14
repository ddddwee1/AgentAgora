import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const name = 'agent-agora-' + version + '-' + process.platform + '-' + process.arch;
const output = resolve('dist');
mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(output, 'release-'));
const target = join(temp, name);
try {
  // The workspace uses pnpm's shared lockfile and linked local packages.
  execFileSync('pnpm', ['--filter', '@agora/cli', 'deploy', '--prod', '--legacy', '--ignore-scripts', target],
    { stdio: 'inherit' });
  copyFileSync('README.md', join(target, 'README.md'));
  mkdirSync(join(target, 'docs'));
  copyFileSync('docs/ARCHITECTURE.md', join(target, 'docs/ARCHITECTURE.md'));
  copyFileSync('agora.config.yaml', join(target, 'agora.example.yaml'));
  const bin = join(target, 'bin');
  mkdirSync(bin);
  chmodSync(join(target, 'dist/bin.js'), 0o755);
  symlinkSync('../dist/bin.js', join(bin, 'agora'));
  execFileSync(join(bin, 'agora'), ['help'], { cwd: target });
  const file = join(output, name + '.tar.gz');
  execFileSync('tar', ['-czf', file, '-C', temp, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  console.log(file);
  console.log('SHA256 ' + createHash('sha256').update(readFileSync(file)).digest('hex'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
