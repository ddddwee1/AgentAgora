import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ProjectConfig } from '@agora/protocol';
import { PolicyForbiddenError } from '../errors.js';

export function validateFocus(root: string, spec: ProjectConfig) {
  const paths = spec.focusPaths ?? [];
  if (new Set(paths).size !== paths.length) throw new Error('focusPaths 中有重复路径');
  for (const path of paths) {
    let current = root;
    for (const part of path.split('/')) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break; // New modules need not exist yet.
      const rel = relative(root, realpathSync(current));
      if (stat.isSymbolicLink() || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ||
          (stat.isDirectory() && existsSync(join(current, '.git')))) {
        throw new PolicyForbiddenError('职责路径必须位于同一仓库内 ' + path);
      }
    }
  }
}

// Inspect only regular manifests. Return script names and internal edges, never script bodies.
function packageInfo(dir: string) {
  const file = join(dir, 'package.json');
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const p = JSON.parse(readFileSync(file, 'utf8'));
      return {
        name: typeof p.name === 'string' ? p.name : undefined,
        scripts: ['build', 'typecheck', 'test', 'test:regression', 'test:remote'].filter(s => typeof p.scripts?.[s] === 'string'),
        deps: Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.peerDependencies }),
      };
    }
  } catch { /* Missing or incomplete manifests are common during scaffolding. */ }
}

export function repositories(root: string, dirs: string[]) {
  const paths = ['.', ...dirs];
  const has = (dir: string, file: string) => existsSync(join(root, dir, file));
  const roots = paths.filter(dir => dir === '.' || has(dir, '.git'));
  const deepestFirst = [...roots].reverse();
  return roots.map(dir => {
    const owned = paths.filter(path => deepestFirst.find(r => r === '.' || path === r || path.startsWith(r + '/')) === dir);
    const packages = owned.flatMap(path => {
      const info = packageInfo(join(root, path));
      return info ? [{ path: relative(join(root, dir), join(root, path)) || '.', ...info }] : [];
    });
    const names = new Set(packages.map(p => p.name));
    const pnpm = has(dir, 'pnpm-workspace.yaml');
    const git = has(dir, '.git');
    return {
      rootDir: dir, git, pnpm, monorepo: pnpm || packages.length > 1,
      modules: packages.map(({ deps, ...p }) => ({ ...p, dependsOn: deps.filter(name => names.has(name)) })),
    };
  });
}
