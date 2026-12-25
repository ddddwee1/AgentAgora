import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';

export const MAX_YAML_ALIAS_COUNT = 100;
type Doc = YAML.Document<YAML.Node, boolean>;
type Path = readonly string[];
type Paths = readonly Path[];
interface EditState { expansions: number; active: Set<YAML.Node> }

export function createYamlIsolationState(): EditState {
  return { expansions: 0, active: new Set() };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readOwnValue(record: Record<string, unknown> | undefined, key: string): unknown {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function readOwnRecord(record: Record<string, unknown> | undefined, key: string) {
  const value = readOwnValue(record, key);
  return isPlainRecord(value) ? value : undefined;
}

export function getResolvedPath(root: unknown, path: Path) {
  return path.reduce<unknown>((node, key) => isPlainRecord(node) ? readOwnValue(node, key) : undefined, root);
}

function withComments<T extends YAML.Node>(from: unknown, to: T): T {
  if (YAML.isNode(from)) {
    to.comment ??= from.comment;
    to.commentBefore ??= from.commentBefore;
    to.spaceBefore ??= from.spaceBefore;
  }
  return to;
}

// Resolve against the original document: a later anchor can reuse the same name.
function copyNode(doc: Doc, node: YAML.Node, state: EditState): YAML.Node {
  if (state.active.has(node)) throw new Error('YAML 存在自引用循环');
  if (YAML.isAlias(node)) {
    if (++state.expansions > MAX_YAML_ALIAS_COUNT) throw new Error('YAML 别名展开超过限制');
    const source = node.resolve(doc as YAML.Document);
    if (!source) throw new Error('YAML 包含未解析的别名 ' + node.source);
    return withComments(node, copyNode(doc, source, state));
  }
  state.active.add(node);
  const clone = (value: unknown) => YAML.isNode(value) ? copyNode(doc, value, state) : value;
  try {
    if (YAML.isMap(node)) {
      const map = new YAML.YAMLMap();
      map.items = node.items.map(p => new YAML.Pair(clone(p.key), clone(p.value)));
      return withComments(node, map);
    }
    if (YAML.isSeq(node)) {
      const seq = new YAML.YAMLSeq();
      seq.items = node.items.map(clone);
      return withComments(node, seq);
    }
    const copy = node.clone() as YAML.Scalar;
    delete copy.anchor;
    return copy;
  } finally {
    state.active.delete(node);
  }
}

// Isolate aliases that depend on the edited ancestor or the replaced subtree.
// All unrelated anchors, comments and aliases stay in the original document.
function detach(doc: Doc, node: unknown, state: EditState, subtree: boolean) {
  if (!YAML.isNode(node)) return;
  const targets = new Set<YAML.Node>();
  function collect(n: unknown) {
    if (YAML.isNode(n) && !YAML.isAlias(n) && n.anchor) targets.add(n);
  }
  if (subtree) YAML.visit(node, (_, n) => collect(n));
  else collect(node);
  if (!targets.size) return;
  YAML.visit(doc as YAML.Document, {
    Alias(_, alias) {
      const target = alias.resolve(doc as YAML.Document);
      if (target && targets.has(target)) return copyNode(doc, alias, state);
    },
  });
  for (const target of targets) if (!YAML.isAlias(target)) delete target.anchor;
}

/** The text of a changed document, with the line ends of the file it came from. The library writes only `\n`. */
export function yamlText(doc: Doc, original: string | undefined, options?: Parameters<Doc['toString']>[0]): string {
  const text = doc.toString(options);
  // The ends that most lines of the file have. A single stray one does not decide for the whole file.
  const windows = (original?.match(/\r\n/g)?.length ?? 0) * 2 > (original?.match(/\n/g)?.length ?? 0);
  return windows ? text.replace(/\r?\n/g, '\r\n') : text;
}

/** Writes only what differs between two values, so that comments, anchors and the layout around everything else stay. */
export function updateYamlPath(doc: Doc, path: Path, before: unknown, after: unknown, state = createYamlIsolationState()): void {
  if (isDeepStrictEqual(before, after)) return;
  if (!isPlainRecord(before) || !isPlainRecord(after)) return setYamlPathIsolated(doc, path, after, { state });
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const next = readOwnValue(after, key);
    if (next !== undefined) updateYamlPath(doc, [...path, key], readOwnValue(before, key), next, state);
    else if (Object.hasOwn(before, key)) setYamlPathIsolated(doc, [...path, key], undefined, { state });
  }
}

/** Without a value the entry is removed. */
export function setYamlPathIsolated(doc: Doc, path: Path, value: unknown,
  options: { state?: EditState; replaceableInvalidContainers?: Paths } = {}) {
  if (!path.length) throw new Error('YAML path must not be empty');
  const state = options.state ?? createYamlIsolationState();
  function asMap(node: unknown, prefix: Path): YAML.YAMLMap {
    const child = YAML.isAlias(node) ? copyNode(doc, node, state) : node;
    if (YAML.isMap(child)) {
      detach(doc, child, state, false);
      return child;
    }
    const allowed = options.replaceableInvalidContainers?.some(p => isDeepStrictEqual(p, prefix));
    if (child != null && !(YAML.isScalar(child) && child.value == null) && !allowed) {
      throw new Error('YAML 路径不是映射 ' + prefix.join('.'));
    }
    detach(doc, child, state, true);
    return withComments(child, new YAML.YAMLMap());
  }
  let map = asMap(doc.contents, []);
  doc.contents = map;
  for (const [i, key] of path.entries()) {
    let pair = map.items.find(({ key: k }) => {
      const field = YAML.isAlias(k) ? k.resolve(doc as YAML.Document) : k;
      return (YAML.isScalar(field) ? String(field.value) : field) === key;
    });
    if (!pair) {
      pair = new YAML.Pair(doc.createNode(key), null);
      map.add(pair);
    }
    if (i === path.length - 1) {
      detach(doc, pair.value, state, true);
      if (value === undefined) {
        const index = map.items.indexOf(pair);
        map.items.splice(index, 1);
        // The library keeps the comment above the first entry with the mapping. Its last paragraph describes that entry
        // and goes with it. What a blank line separates from the entry is about the whole list and stays.
        if (index === 0 && map.commentBefore) {
          const paragraphs = map.commentBefore.split(/\n[ \t]*\n/);
          // The trailing empty line keeps the blank line between that comment and the entry that is first now.
          map.commentBefore = paragraphs.length > 1 ? paragraphs.slice(0, -1).join('\n\n') + '\n' : undefined;
        }
      }
      else pair.value = withComments(pair.value, doc.createNode(value));
    } else {
      map = asMap(pair.value, path.slice(0, i + 1));
      pair.value = map;
    }
  }
}

export function assertNonTargetFieldsUnchanged(before: unknown, after: unknown, allowed: Paths, replaceable: Paths = []) {
  function compare(left: unknown, right: unknown, path: Path, paths: Paths) {
    if (paths.some(p => !p.length) || isDeepStrictEqual(left, right)) return;
    const canReplace = left == null || replaceable.some(p => isDeepStrictEqual(p, path));
    const source = canReplace && !isPlainRecord(left) ? {} : left;
    if (!paths.length || !isPlainRecord(source) || !isPlainRecord(right)) {
      throw new Error('配置修改意外影响了非目标字段 ' + (path.join('.') || '<root>'));
    }
    for (const key of new Set([...Object.keys(source), ...Object.keys(right)])) {
      const children = paths.filter(p => p[0] === key).map(p => p.slice(1));
      compare(readOwnValue(source, key), readOwnValue(right, key), [...path, key], children);
    }
  }
  compare(before, after, [], allowed);
}
