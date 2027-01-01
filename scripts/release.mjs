import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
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
  // Incremental tsc leaves output for deleted sources, including retired modules and tests.
  for (const name of readdirSync('packages')) {
    const dir = join('packages', name, 'dist');
    for (const file of readdirSync(dir, {recursive: true})) {
      const stem = file.replace(/\.(?:js|d\.ts)(?:\.map)?$/, '');
      if (file === stem) continue;
      const source = join('packages', name, 'src', stem);
      if (file.includes('__tests__/') || !(existsSync(source+'.ts') || existsSync(source+'.tsx'))) rmSync(join(dir, file));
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
  for (const guide of ['GUIDE.md', 'DEVELOPMENT.md', 'ARCHITECTURE.md', 'REMOTE-MULTIUSER.md', 'REMOTE-AGENTS.md',
    'KNOWLEDGE.md', 'ROADMAP-0.45.md', 'ROADMAP-0.46.md', 'ROADMAP-0.47.md', 'ROADMAP-0.51.md', 'ROADMAP-0.52.md']) {
    copyFileSync(join('docs', guide), join(target, 'docs', guide));
  }
  cpSync('docs/examples/general', join(target, 'docs/examples/general'), { recursive: true });
  copyFileSync('docs/examples/acceptance-0.51.mjs', join(target, 'docs/examples/acceptance-0.51.mjs'));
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
