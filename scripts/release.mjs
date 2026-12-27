import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const name = 'agent-agora-' + version + '-' + process.platform + '-' + process.arch;
const output = resolve('dist');
mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(output, 'release-'));
const target = join(temp, name);
try {
  // Avoid shipping old test helpers left in dist by a previous incremental build.
  for (const name of readdirSync('packages')) {
    const dir = join('packages', name, 'dist');
    for (const file of readdirSync(dir, {recursive: true, withFileTypes: true})) {
      if (file.isDirectory() && file.name === '__tests__') rmSync(join(file.parentPath, file.name), {recursive: true});
    }
  }
  // The workspace uses pnpm's shared lockfile and linked local packages.
  execFileSync('pnpm', ['--filter', '@agora/cli', 'deploy', '--prod', '--legacy', '--ignore-scripts', target], {
    stdio: 'inherit',
  });
  // The repository version is the release version, including when only the root was bumped.
  const packageFile = join(target, 'package.json');
  const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
  if (pkg.version !== version) {
    rmSync(packageFile);
    writeFileSync(packageFile, JSON.stringify({ ...pkg, version }, null, 2) + '\n');
  }
  copyFileSync('README.md', join(target, 'README.md'));
  mkdirSync(join(target, 'docs'));
  copyFileSync('docs/ARCHITECTURE.md', join(target, 'docs/ARCHITECTURE.md'));
  copyFileSync('docs/REMOTE-MULTIUSER.md', join(target, 'docs/REMOTE-MULTIUSER.md'));
  copyFileSync('docs/KNOWLEDGE.md', join(target, 'docs/KNOWLEDGE.md'));
  copyFileSync('docs/KNOWLEDGE-0.27.md', join(target, 'docs/KNOWLEDGE-0.27.md'));
  cpSync('docs/examples/general', join(target, 'docs/examples/general'), { recursive: true });
  copyFileSync('agora.config.yaml', join(target, 'agora.example.yaml'));
  for (const file of readdirSync('packages/cli/knowledge-ui')) {
    const path = join('knowledge-ui', file);
    if (!readFileSync(join(target, path)).equals(readFileSync(join('packages/cli', path)))) {
      throw new Error('发布包中的知识审阅页面与源码不一致');
    }
  }
  const bin = join(target, 'bin');
  mkdirSync(bin);
  chmodSync(join(target, 'dist/bin.js'), 0o755);
  symlinkSync('../dist/bin.js', join(bin, 'agora'));
  chmodSync(join(target, 'dist/knowledge.js'), 0o755);
  symlinkSync('../dist/knowledge.js', join(bin, 'agora-knowledge'));
  const hash = createHash('sha256');
  for (const file of [
    'package.json',
    'pnpm-lock.yaml',
    ...readdirSync('packages/cli/knowledge-ui').sort().map(name => join('packages/cli/knowledge-ui', name)),
    ...readdirSync('packages')
      .sort()
      .flatMap((name) => {
        const dir = join('packages', name, 'dist');
        return readdirSync(dir, { recursive: true })
          .filter((f) => f.endsWith('.js'))
          .sort()
          .map((f) => join(dir, f));
      }),
  ])
    hash.update(file).update(readFileSync(file));
  writeFileSync(
    join(target, 'agora-release.json'),
    JSON.stringify({
      version,
      platform: process.platform,
      arch: process.arch,
      build: hash.digest('hex'),
    }),
  );
  execFileSync(join(bin, 'agora'), ['help'], {
    cwd: target,
    env: { ...process.env, AGORA_HOME: join(temp, 'check') },
  });
  const file = join(output, name + '.tar.gz');
  execFileSync('tar', ['-czf', file, '-C', temp, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  console.log(file);
  console.log('SHA256 ' + createHash('sha256').update(readFileSync(file)).digest('hex'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
