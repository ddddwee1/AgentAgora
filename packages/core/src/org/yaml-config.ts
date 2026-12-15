import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';

export const MAX_YAML_ALIAS_COUNT = 100;

type AnchorableNode = YAML.Scalar | YAML.YAMLMap | YAML.YAMLSeq;
type AnyDocument = YAML.Document<YAML.Node, boolean>;

export interface YamlIsolationState {
  expansions: number;
  readonly active: Set<YAML.Node>;
}

export interface SetYamlPathOptions {
  /**
   * Intermediate paths (e.g. ['runtime', 'waveBudget']) whose invalid non-map value
   * may be replaced with a fresh YAMLMap after detaching any anchors in it.
   */
  readonly replaceableInvalidContainers?: readonly (readonly string[])[];
  readonly state?: YamlIsolationState;
}

export function createYamlIsolationState(): YamlIsolationState {
  return { expansions: 0, active: new Set<YAML.Node>() };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readOwnValue(record: Record<string, unknown> | undefined, key: string): unknown {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function readOwnRecord(
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = readOwnValue(record, key);
  return isPlainRecord(value) ? value : undefined;
}

export function getResolvedPath(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function isAnchorable(node: unknown): node is AnchorableNode {
  return YAML.isScalar(node) || YAML.isMap(node) || YAML.isSeq(node);
}

function copyTrivia(from: YAML.Node, to: YAML.Node): void {
  if (from.comment && !to.comment) to.comment = from.comment;
  if (from.commentBefore && !to.commentBefore) to.commentBefore = from.commentBefore;
  if (from.spaceBefore && !to.spaceBefore) to.spaceBefore = from.spaceBefore;
}

function pathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function isReplaceableContainer(path: readonly string[], options?: SetYamlPathOptions): boolean {
  if (!options?.replaceableInvalidContainers?.length) return false;
  const target = pathKey(path);
  return options.replaceableInvalidContainers.some(candidate => pathKey(candidate) === target);
}

function resolveMapKeyString(doc: AnyDocument, keyNode: unknown): string | undefined {
  let node: unknown = keyNode;
  if (YAML.isAlias(node)) {
    node = node.resolve(doc as YAML.Document);
  }
  if (YAML.isScalar(node)) {
    return node.value === null || node.value === undefined ? undefined : String(node.value);
  }
  return typeof node === 'string' ? node : undefined;
}

function findPairInMap(doc: AnyDocument, map: YAML.YAMLMap, segment: string): YAML.Pair | undefined {
  return map.items.find(pair => resolveMapKeyString(doc, pair.key) === segment);
}

/**
 * Produces a deep, fully independent clone of `node` with all anchors stripped
 * and all nested aliases materialized against `doc` (preventing anchor duplication,
 * rebinding to redefined anchors, or dangling aliases after mutations).
 */
function cloneDetached(doc: AnyDocument, node: YAML.Node, state: YamlIsolationState): YAML.Node {
  if (YAML.isAlias(node)) {
    state.expansions++;
    if (state.expansions > MAX_YAML_ALIAS_COUNT) {
      throw new Error('YAML 别名展开超过限制，已拒绝修改');
    }
    const target = node.resolve(doc as YAML.Document);
    if (!target) {
      throw new Error(`YAML 包含未解析的别名 *${node.source}`);
    }
    if (state.active.has(target)) {
      throw new Error('YAML 包含循环别名引用，无法安全修改');
    }
    const materialized = cloneDetached(doc, target, state);
    copyTrivia(node, materialized);
    return materialized;
  }
  if (state.active.has(node)) {
    throw new Error('YAML 包含循环引用，无法安全修改');
  }
  if (YAML.isMap(node)) {
    state.active.add(node);
    try {
      const copy = node.clone() as YAML.YAMLMap;
      delete copy.anchor;
      copy.items = node.items.map(pair => {
        const key = YAML.isNode(pair.key) ? cloneDetached(doc, pair.key, state) : pair.key;
        const value = YAML.isNode(pair.value) ? cloneDetached(doc, pair.value, state) : pair.value;
        return new YAML.Pair(key, value);
      });
      return copy;
    } finally {
      state.active.delete(node);
    }
  }
  if (YAML.isSeq(node)) {
    state.active.add(node);
    try {
      const copy = node.clone() as YAML.YAMLSeq;
      delete copy.anchor;
      copy.items = node.items.map(item => (YAML.isNode(item) ? cloneDetached(doc, item, state) : item));
      return copy;
    } finally {
      state.active.delete(node);
    }
  }
  const copy = node.clone() as YAML.Scalar;
  delete copy.anchor;
  return copy;
}

/**
 * Isolates an anchored node before mutation by materializing every alias in `doc`
 * that resolves to `target` (using object identity to handle duplicate anchor names)
 * and removing `target.anchor`.
 */
function detachAnchor(doc: AnyDocument, target: YAML.Node, state: YamlIsolationState): void {
  if (!isAnchorable(target) || !target.anchor) return;
  let selfReferenced = false;
  YAML.visit(target, {
    Alias(_key, alias) {
      if (alias.resolve(doc as YAML.Document) === target) {
        selfReferenced = true;
        return YAML.visit.BREAK;
      }
    },
  });
  if (selfReferenced) {
    throw new Error(`YAML 锚点 &${target.anchor} 存在自引用循环，无法安全修改`);
  }
  YAML.visit(doc as YAML.Document, {
    Alias(_key, alias) {
      if (alias.resolve(doc as YAML.Document) !== target) return;
      state.expansions++;
      if (state.expansions > MAX_YAML_ALIAS_COUNT) {
        throw new Error('YAML 别名展开超过限制，已拒绝修改');
      }
      const replacement = cloneDetached(doc, target, state);
      copyTrivia(alias, replacement);
      return replacement;
    },
  });
  delete target.anchor;
}

function detachAllAnchorsInSubtree(doc: AnyDocument, root: YAML.Node, state: YamlIsolationState): void {
  const anchored: AnchorableNode[] = [];
  YAML.visit(root, (_key, node) => {
    if (isAnchorable(node) && node.anchor) anchored.push(node);
  });
  for (const node of anchored) {
    detachAnchor(doc, node, state);
  }
}

/**
 * Sets a value at `path` inside `doc` while preserving unrelated comments and
 * strictly isolating shared YAML anchors/aliases along the path and replaced subtree.
 */
export function setYamlPathIsolated(
  doc: AnyDocument,
  path: readonly string[],
  value: unknown,
  options?: SetYamlPathOptions,
): void {
  if (!path.length) throw new Error('YAML path must not be empty');
  const state = options?.state ?? createYamlIsolationState();

  let currentMap: YAML.YAMLMap;
  const root = doc.contents;
  if (root === null || (YAML.isScalar(root) && root.value === null)) {
    if (YAML.isNode(root)) detachAnchor(doc, root, state);
    currentMap = new YAML.YAMLMap();
    if (YAML.isNode(root)) copyTrivia(root, currentMap);
    doc.contents = currentMap;
  } else if (YAML.isAlias(root)) {
    const resolved = root.resolve(doc as YAML.Document);
    if (!resolved) throw new Error(`YAML 包含未解析的别名 *${root.source}`);
    if (!YAML.isMap(resolved)) throw new Error('YAML 根节点不是映射，无法局部修改');
    currentMap = cloneDetached(doc, resolved, state) as YAML.YAMLMap;
    copyTrivia(root, currentMap);
    doc.contents = currentMap;
  } else if (YAML.isMap(root)) {
    detachAnchor(doc, root, state);
    currentMap = root;
  } else {
    throw new Error('YAML 根节点不是映射，无法局部修改');
  }

  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i]!;
    const currentPath = path.slice(0, i + 1);
    const pair = findPairInMap(doc, currentMap, segment);
    if (!pair) {
      const nextMap = new YAML.YAMLMap();
      currentMap.add(new YAML.Pair(doc.createNode(segment), nextMap));
      currentMap = nextMap;
      continue;
    }
    const child = pair.value;
    if (child === null || child === undefined || (YAML.isScalar(child) && child.value === null)) {
      if (YAML.isNode(child)) detachAnchor(doc, child, state);
      const nextMap = new YAML.YAMLMap();
      if (YAML.isNode(child)) copyTrivia(child, nextMap);
      pair.value = nextMap;
      currentMap = nextMap;
    } else if (YAML.isAlias(child)) {
      const resolved = child.resolve(doc as YAML.Document);
      if (!resolved) throw new Error(`YAML 包含未解析的别名 *${child.source}`);
      if (YAML.isMap(resolved)) {
        const expanded = cloneDetached(doc, resolved, state) as YAML.YAMLMap;
        copyTrivia(child, expanded);
        pair.value = expanded;
        currentMap = expanded;
      } else if ((YAML.isScalar(resolved) && resolved.value === null) || isReplaceableContainer(currentPath, options)) {
        const nextMap = new YAML.YAMLMap();
        copyTrivia(child, nextMap);
        pair.value = nextMap;
        currentMap = nextMap;
      } else {
        throw new Error(`YAML 路径 ${currentPath.join('.')} 不是映射，无法局部修改`);
      }
    } else if (YAML.isMap(child)) {
      detachAnchor(doc, child, state);
      currentMap = child;
    } else if (isReplaceableContainer(currentPath, options)) {
      if (YAML.isNode(child)) detachAllAnchorsInSubtree(doc, child, state);
      const nextMap = new YAML.YAMLMap();
      if (YAML.isNode(child)) copyTrivia(child, nextMap);
      pair.value = nextMap;
      currentMap = nextMap;
    } else {
      throw new Error(`YAML 路径 ${currentPath.join('.')} 不是映射，无法局部修改`);
    }
  }

  const leafKey = path[path.length - 1]!;
  const existingPair = findPairInMap(doc, currentMap, leafKey);
  const replacement = doc.createNode(value);
  if (!existingPair) {
    currentMap.add(new YAML.Pair(doc.createNode(leafKey), replacement));
    return;
  }
  const oldValue = existingPair.value;
  if (YAML.isNode(oldValue)) {
    detachAllAnchorsInSubtree(doc, oldValue, state);
    copyTrivia(oldValue, replacement);
  }
  existingPair.value = replacement;
}

type AllowedTree = true | Map<string, AllowedTree>;

function buildAllowedTree(paths: readonly (readonly string[])[]): Map<string, AllowedTree> {
  const root = new Map<string, AllowedTree>();
  for (const path of paths) {
    if (!path.length) continue;
    let current = root;
    for (let i = 0; i < path.length; i++) {
      const seg = path[i]!;
      const isLast = i === path.length - 1;
      const existing = current.get(seg);
      if (existing === true) break;
      if (isLast) {
        current.set(seg, true);
      } else {
        let next = existing;
        if (!(next instanceof Map)) {
          next = new Map<string, AllowedTree>();
          current.set(seg, next);
        }
        current = next;
      }
    }
  }
  return root;
}

function findUnexpectedDiff(
  before: unknown,
  after: unknown,
  allowed: AllowedTree,
  currentPath: readonly string[],
  replaceableSet: ReadonlySet<string>,
): string | undefined {
  if (allowed === true) return undefined;
  if (isDeepStrictEqual(before, after)) return undefined;

  const beforeMissing = before === undefined || before === null;
  const beforeReplaceable = !isPlainRecord(before) && replaceableSet.has(pathKey(currentPath));
  if (beforeMissing || beforeReplaceable) {
    if (!isPlainRecord(after)) {
      return currentPath.join('.') || '<root>';
    }
    for (const key of Object.keys(after)) {
      const childAllowed = allowed.get(key);
      if (!childAllowed) {
        return [...currentPath, key].join('.');
      }
      const mismatch = findUnexpectedDiff(undefined, after[key], childAllowed, [...currentPath, key], replaceableSet);
      if (mismatch) return mismatch;
    }
    return undefined;
  }

  if (!isPlainRecord(before) || !isPlainRecord(after)) {
    return currentPath.join('.') || '<root>';
  }

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const childPath = [...currentPath, key];
    const childAllowed = allowed.get(key);
    if (childAllowed) {
      const mismatch = findUnexpectedDiff(
        Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined,
        childAllowed,
        childPath,
        replaceableSet,
      );
      if (mismatch) return mismatch;
    } else if (Object.hasOwn(before, key) !== Object.hasOwn(after, key) || !isDeepStrictEqual(before[key], after[key])) {
      return childPath.join('.');
    }
  }
  return undefined;
}

/**
 * Verifies that every resolved YAML field outside `allowedPaths` remained
 * deeply identical before and after mutation. Throws on any unexpected change.
 */
export function assertNonTargetFieldsUnchanged(
  before: unknown,
  after: unknown,
  allowedPaths: readonly (readonly string[])[],
  replaceableInvalidContainers?: readonly (readonly string[])[],
): void {
  const allowedTree = buildAllowedTree(allowedPaths);
  const replaceableSet = new Set((replaceableInvalidContainers ?? []).map(pathKey));
  const mismatch = findUnexpectedDiff(before, after, allowedTree, [], replaceableSet);
  if (mismatch) {
    throw new Error(`配置修改意外影响了非目标字段 ${mismatch}，已拒绝写入`);
  }
}
