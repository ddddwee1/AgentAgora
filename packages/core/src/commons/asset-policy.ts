import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  isToolEligibleForAutoApprove, type LocalAssetPolicyEntry, type LocalPolicyDocument,
  type ToolPermissions, type ToolRevocationTombstone,
} from '@agora/protocol';
import { isPermissionUpgrade, parseSkillSnapshotDir, parseToolSnapshotDir } from './tool-snapshot.js';

type Kind = 'tool' | 'skill';

export function* versionDirectories(root: string, filter?: string, includePrivate = false) {
  for (const name of readdirSync(root).sort()) {
    if ((!includePrivate && name.startsWith('_')) || name.startsWith('.') || (filter && name !== filter)) continue;
    const dir = join(root, name);
    if (!statSync(dir).isDirectory()) continue;
    for (const version of readdirSync(dir).sort()) {
      if (version.startsWith('.')) continue;
      const path = join(dir, version);
      if (statSync(path).isDirectory()) yield path;
    }
  }
}

export function policyEntry(old?: LocalAssetPolicyEntry): LocalAssetPolicyEntry {
  return old ? { ...old, locallyRevokedVersions: [...old.locallyRevokedVersions], versions: { ...old.versions } }
    : { enabledVersion: null, previousEnabledVersion: null, locallyRevokedVersions: [], versions: {} };
}

export function enable(entry: LocalAssetPolicyEntry, version: string, snapshotHash: string,
  updatedAt: string, permissions?: ToolPermissions) {
  const previous = entry.enabledVersion;
  if (previous && previous !== version) {
    entry.previousEnabledVersion = previous;
    const old = entry.versions[previous];
    if (old?.state === 'enabled') entry.versions[previous] = { ...old, state: 'disabled', updatedAt };
  }
  entry.enabledVersion = version;
  if (permissions) entry.approvedPermissions = permissions;
  entry.versions[version] = {
    version, snapshotHash, ...(permissions ? { permissions } : {}), state: 'enabled',
    permissionUpgrade: false, revocationReason: null, updatedAt,
  };
}

export function reconcileAssets(kind: Kind, root: string, policy: LocalPolicyDocument, updatedAt: string,
  tombstones: ToolRevocationTombstone[], pending: string[], revoked: string[]) {
  const tombs = new Map(tombstones.map(t => [t.name + '@' + t.version, t]));
  const entries = kind === 'tool' ? policy.tools : policy.skills;
  let count = 0;
  for (const path of versionDirectories(root)) {
    try {
      const parsed = kind === 'tool' ? parseToolSnapshotDir(path) : parseSkillSnapshotDir(path);
      count++;
      const { snapshotHash, manifest } = parsed;
      const { name, version } = manifest;
      const permissions = 'permissions' in manifest ? manifest.permissions : undefined;
      const entry = policyEntry(entries[name]);
      const key = name + '@' + version;
      const label = kind === 'tool' ? key : 'skill:' + key;
      const tomb = tombs.get(key);
      const old = entry.versions[version];
      const common = { version, snapshotHash, ...(permissions ? { permissions } : {}), updatedAt };
      if (tomb || entry.locallyRevokedVersions.includes(version)) {
        entry.versions[version] = {
          ...common, state: tomb ? 'revoked_global' : 'revoked_local', permissionUpgrade: false,
          revocationReason: tomb?.reason ?? old?.revocationReason ?? 'Locally revoked',
        };
        if (entry.enabledVersion === version) entry.enabledVersion = null;
        if (tomb) revoked.push(label);
      } else if (!old || old.snapshotHash !== snapshotHash) {
        const permissionUpgrade = !!permissions && isPermissionUpgrade(entry.approvedPermissions, permissions);
        const auto = permissions && policy.autoEnableSyncedSafeTools && !permissionUpgrade &&
          !entry.enabledVersion && isToolEligibleForAutoApprove(permissions);
        if (auto) {
          entry.enabledVersion = version;
          entry.approvedPermissions = permissions;
        } else pending.push(label);
        entry.versions[version] = {
          ...common, state: auto ? 'enabled' : 'pending_local_enable', permissionUpgrade, revocationReason: null,
        };
      } else if (old.state === 'pending_local_enable') pending.push(label);
      entries[name] = entry;
    } catch {
      // Ignore malformed snapshots independently.
    }
  }
  // A tool may have been pruned before its revocation arrived.
  if (kind === 'tool') for (const [key, tomb] of tombs) {
    const entry = entries[tomb.name];
    if (!entry) continue;
    if (entry.enabledVersion === tomb.version) {
      entry.enabledVersion = null;
      if (!revoked.includes(key)) revoked.push(key);
    }
    const old = entry.versions[tomb.version];
    if (old && old.state !== 'revoked_global') {
      entry.versions[tomb.version] = { ...old, state: 'revoked_global', revocationReason: tomb.reason, updatedAt };
    }
  }
  return count;
}
