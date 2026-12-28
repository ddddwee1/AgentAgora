import { closest, trimMessage } from '@agora/core';
import { kbOptions } from './kb.js';

interface Command {
  /** Options that need a value. */
  readonly values?: readonly string[];
  /** Options that are either present or not. */
  readonly switches?: readonly string[];
  /** Options of earlier releases, with what to do instead. They stop the command and never turn into words of the message. */
  readonly retired?: Readonly<Record<string, string>>;
  /** Position of the free text. From there on the words belong to the user. */
  readonly text?: number;
}

const common: Command = {
  values: ['workspace', 'socket', 'root', 'config', 'command-id'],
  switches: ['help', 'json', 'no-mouse', 'self-dev'],
};

// An option that is not listed here stops the command. Ignoring a mistyped restriction would run without it.
const commands: Readonly<Record<string, Command>> = {
  help: {},
  tui: { values: ['from-seq'] },
  attach: { values: ['from-seq'], switches: ['follow', 'drop-deltas'] },
  init: {},
  workspace: {values:['confirm'],switches:['keep-config','dry-run']},
  daemon: {},
  remote: { values: ['name'] },
  doctor: { switches: ['no-probe'] },
  upgrade: { values: ['package'], switches: ['local', 'full', 'remote', 'background'] },
  checks: {},
  setup: { switches: ['dry-run', 'apply'], text: 1 },
  auto: { values: ['project', 'worker', 'create-workers', 'wave'], switches: ['chief', 'no-repo-write', 'worktree'], text: 1,
    retired: { 'read-only': '只读模式已移除，只要分析时在正文中写明不修改文件' } },
  consult: { values: ['model', 'effort', 'adapter', 'item', 'worker'], text: 2 },
  model: { values: ['effort'], switches: ['refresh'] },
  reorg: { text: 2 },
  project: {},
  worker: {},
  message: { text: 2 },
  task: { values: ['message','seen','decisions','before'], switches: ['run'] },
  prefs: { values: ['project','expected','scope'], switches:['global'] },
  status: { values: ['wave'] },
  wave: { values: ['seen'] },
  cancel: {},
  approve: {},
  deny: {},
  answer: { text: 2 },
  changes: { values: ['project'] },
  commit: { values: ['message', 'project'] },
  worktree: {
    values: ['project', 'task', 'worktree', 'id', 'phase', 'intent', 'action', 'write-gen', 'note', 'caller'],
    switches: ['confirmed-stopped', 'delete-ignored'],
  },
  inbox: { values: ['agent', 'status', 'scope', 'turn', 'generation', 'action', 'note', 'message'], switches: ['stale'] },
  reconcile: { values: ['intent', 'action', 'confirmed-stop', 'write-gen','seen','decisions'] },
  kb: kbOptions,
  library: { values: ['scope', 'query', 'ref', 'project', 'source', 'prefix', 'message', 'case', 'description', 'title', 'candidate', 'id', 'tag', 'kind','view','file','expected','resolve','revision','operation','confirm','offset','limit','at','uid','library-uid'], switches:['double','fresh','rebase','all'] },
  board: { values: ['task', 'project', 'scope', 'revision'] },
};

const command = (name: string | undefined) => name !== undefined && Object.hasOwn(commands, name) ? commands[name] : undefined;
const optionName = (token: string) => /^--([^=]*)/.exec(token)?.[1];

function kind(spec: Command | undefined, name: string): 'value' | 'switch' | undefined {
  if (spec?.values?.includes(name)) return 'value';
  if (spec?.switches?.includes(name)) return 'switch';
}
const anyKind = (spec: Command | undefined, name: string) => kind(spec, name) ?? kind(common, name);

/** A single argument that has spaces before any `=` is a sentence, even if it starts with dashes. */
function isOption(token: string) {
  const name = optionName(token);
  return !!name && !/\s/.test(name);
}
const takesNext = (token: string, spec: Command | undefined) => anyKind(spec, optionName(token)!) === 'value' && !token.includes('=');

function findCommand(argv: readonly string[]) {
  const all = Object.values(commands);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!, name = optionName(token);
    if (name === undefined) return token;
    if (token === '--') return argv[i + 1];
    // Options may precede the command, so any command may own this one.
    if (takesNext(token, common) || (!token.includes('=') && all.some(spec => kind(spec, name) === 'value') &&
        !all.some(spec => kind(spec, name) === 'switch'))) i++;
  }
}

export function parseFlags(argv: readonly string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const name = findCommand(argv) ?? 'tui';
  const spec = command(name);
  if (!spec) {
    const guess = closest(name, Object.keys(commands));
    throw new Error(`没有 ${name} 命令${guess ? `，是否想用 ${guess}` : ''}。用 agora help 查看全部命令。`);
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!isOption(token)) {
      positionals.push(token);
      continue;
    }
    const option = optionName(token)!;
    const type = anyKind(spec, option);
    if (!type) {
      const gone = spec.retired && closest(option, Object.keys(spec.retired));
      if (gone) throw new Error(`${name} 不支持 --${option}。${spec.retired![gone]}。命令未执行。`);
      const guess = closest(option, [spec, common].flatMap(s => [...s.values ?? [], ...s.switches ?? []]));
      throw new Error(`${name} 不支持 --${option}${guess ? `，是否想用 --${guess}` : ''}。命令未执行。` +
        (spec.text === undefined ? '' : '如果它是正文的一部分，请给正文加引号，或把正文放在 -- 之后。'));
    }
    const inline = token.includes('=') ? token.slice(token.indexOf('=') + 1) : undefined;
    if (type === 'switch') {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new Error(`--${option} 不需要值。命令未执行。`);
      if (inline === 'false') delete flags[option];
      else flags[option] = true;
      continue;
    }
    const next = argv[i + 1];
    const value = inline ?? (next === undefined || next === '--' || isOption(next) ? undefined : argv[++i]);
    if (!value) throw new Error(`--${option} 需要一个值。命令未执行。`);
    flags[option] = value;
  }
  return { positionals, flags };
}

/** Separate what the user wrote from the options around it. */
export function splitText(args: readonly string[]): { readonly head: string[]; readonly text: string[] } {
  const spec = command(args[0]);
  if (spec?.text === undefined) return { head: [...args], text: [] };
  const head = args.slice(0, 1), text: string[] = [];
  for (let i = 1, position = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      text.push(...args.slice(i + 1));
      break;
    }
    if (isOption(token)) {
      head.push(token);
      if (takesNext(token, spec) && i + 1 < args.length) head.push(args[++i]!);
    } else if (++position < spec.text) head.push(token);
    else text.push(token);
  }
  return { head, text };
}

/** CLI arguments for a typed command. The message goes behind `--`, so nothing in it can act as an option. */
export function toArgv(args: readonly string[], options: readonly string[]): string[] {
  const { head, text } = splitText(args);
  const end = head.includes('--') ? head.indexOf('--') : head.length;
  return [...head.slice(0, end), ...options, ...head.slice(end), ...(text.length ? ['--', ...text] : [])];
}

/**
 * Read a command typed into a terminal or browser. A message keeps its spaces, quotes and dashes.
 * Its options stand before the text, or after it when nothing but options follows.
 */
export function parseLine(line: string): string[] {
  const tokens = [...line.matchAll(/(--[^\s=]+=)?(?:"([^"]*)"|'([^']*)')|\S+/g)].map(match => {
    const [all, option, double, single] = match, inner = double ?? single;
    return { value: inner === undefined ? all : (option ?? '') + inner, quoted: inner !== undefined && !option,
      start: match.index, end: match.index + all.length };
  });
  const values = tokens.map(token => token.value);
  const spec = command(values[0]);
  if (spec?.text === undefined) return values;
  const dashes = (i: number) => i < tokens.length && !tokens[i]!.quoted && values[i]!.startsWith('--');

  let first = 1;
  for (let position = 0; first < tokens.length; first++) {
    if (!dashes(first)) {
      if (++position === spec.text) break;
    } else if (values[first] === '--') {
      return [...values.slice(0, first + 1), trimMessage(line.slice(tokens[first]!.end).replace(/^ /, ''))];
    } else if (takesNext(values[first]!, spec)) first++;
  }
  if (first >= tokens.length) return values;

  let end = first + 1;
  if (!tokens[first]!.quoted || !dashes(end)) {
    const own = [...spec.values ?? [], ...spec.switches ?? [], ...Object.keys(spec.retired ?? {})];
    // A near miss counts too. The strict parser then refuses it, instead of running without the restriction.
    const onlyOptions = (from: number) => {
      for (let i = from; i < tokens.length; i++) {
        const name = dashes(i) ? closest(optionName(values[i]!)!, own) : undefined;
        if (name === undefined) return false;
        if (kind(spec, name) === 'value' && !values[i]!.includes('=') && i + 1 < tokens.length && !dashes(i + 1)) i++;
      }
      return true;
    };
    while (end < tokens.length && !onlyOptions(end)) end++;
  }
  const text = end === first + 1 ? values[first]! : line.slice(tokens[first]!.start, tokens[end - 1]!.end);
  return [...values.slice(0, first), text, ...values.slice(end)];
}
