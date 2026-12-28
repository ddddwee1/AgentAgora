import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homePath } from './state.js';

export const modes = ['full', 'local', 'remote'] as const;
export type UpgradeMode = typeof modes[number];

export function upgradeMode(value: unknown): UpgradeMode {
  if (value === 'full' || value === 'local' || value === 'remote') return value;
  throw new Error('升级范围须为 full、local 或 remote');
}

export interface Deployment {
  source: string;
  ssh: string;
  site: string;
  repository: string;
  branch: string;
}

// Authority is local. Neither a workspace file nor a browser action can supply deployment coordinates.
export function deployment(source: string): Deployment | undefined {
  const file = join(homePath(), 'deploy.json');
  if (!existsSync(file)) return;
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('请将本机 deploy.json 权限设为 600');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!data || data.source !== realpathSync(source)) return;
  const { ssh, site, repository, branch = 'main' } = data;
  if (typeof ssh !== 'string' || !/^(?:[a-z_][a-z0-9_-]*@)?[a-z0-9][a-z0-9._-]*$/i.test(ssh) ||
      typeof site !== 'string' || !/^https:\/\/[a-z0-9][a-z0-9.-]*$/i.test(site) ||
      typeof repository !== 'string' || !/^(?:https:\/\/github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+(?:\.git)?$/.test(repository) ||
      typeof branch !== 'string' || !/^[\w][\w.-]*$/.test(branch) || branch.includes('..')) {
    throw new Error('请在本机检查 deploy.json 的 SSH 主机、站点、GitHub 仓库和分支');
  }
  return { source: data.source, ssh, site, repository, branch };
}

export function targetKey(target: Deployment, workspace: string) {
  return createHash('sha256').update(JSON.stringify([target, workspace])).digest('hex');
}

export function preferences(source?: string, workspace = '') {
  let target: Deployment | undefined;
  try { target = source ? deployment(source) : undefined; }
  catch { return { enabled: false, problem: '请在本机检查 deploy.json 配置及权限' }; }
  if (!target) return { enabled: false };
  return { enabled: true, key: targetKey(target, workspace), site: target.site, destination: target.repository + ' · ' + target.branch };
}
