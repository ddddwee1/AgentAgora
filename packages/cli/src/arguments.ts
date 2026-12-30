import { closest, trimMessage } from '@agora/core';
import { kbOptions } from './kb.js';

interface Command {
  /** Options that need a value. */
  readonly values?: readonly string[];
  /** Options that are either present or not. */
  readonly switches?: readonly string[];
  /** Options of earlier releases, with what to do instead. They stop the command and never turn into words of the message. */
  readonly retired?: Readonly<Record<string, string>>;
  /** Those of them that took a value: the word after one belongs to it, not to the message. */
  readonly retiredValues?: readonly string[];
  /** Second words of earlier releases, with what to do instead. */
  readonly moved?: Readonly<Record<string, string>>;
  /** Position of the free text. From there on the words belong to the user. */
  readonly text?: number;
}

const common: Command = { values: ['workspace', 'socket', 'root', 'config', 'command-id'], switches: ['help', 'json'] };
/** Without a command, agora opens the terminal interface. */
const open: Command = { switches: ['no-mouse', 'self-dev'] };

// An option that is not listed here stops the command. Ignoring a mistyped restriction would run without it.
const commands: Readonly<Record<string, Command>> = {
  help: {},
  workspace: { values: ['confirm'], switches: ['keep-config', 'dry-run'],
    moved: { list: '直接运行 agora workspace', backups: '直接运行 agora workspace' } },
  daemon: { moved: { start: '运行其他命令时会自动启动' } },
  remote: { values: ['name'], moved: { status: '直接运行 agora remote' } },
  doctor: { switches: ['no-probe'] },
  quota: { switches: ['refresh'] },
  upgrade: { values: ['package'], switches: ['background'],
    retired: { local: '默认只升级本机', full: '请用 agora upgrade full', remote: '请用 agora upgrade remote' } },
  auto: { switches: ['no-repo-write'], text: 1, retired: {
    'read-only': '只读模式已移除，只要分析时在正文中写明不修改文件', project: '一个工作区只对应一个目录，直接告诉 Chief',
    worker: '直接在正文里告诉 Chief 要谁来做', 'create-workers': '成员由 Chief 按需创建',
    worktree: '独立副本已移除，需要隔离时自己建 Git worktree，作为新工作区打开', chief: '消息默认交给 Chief',
    wave: '继续一个目标请用 agora resume <目标编号>' }, retiredValues: ['project', 'worker', 'create-workers', 'wave'] },
  model: { values: ['effort'], switches: ['refresh'], moved: {
    list: '直接运行 agora model', inherit: '用 agora model set <成员> preset',
    default: '用 agora model set codex|gemini|claude|cyberPolicy' } },
  status: { retired: { wave: '查看目标请用 agora status <目标编号>' } },
  pause: { values: ['seen'], switches:['drain','interrupt'] },
  resume: { values: ['seen'], retired: { run: 'resume 会一直跟到目标结束' } },
  cancel: {},
  answer: { text: 2 },
  commit: { values: ['message'], retired: { project: '一个工作区只对应一个目录' } },
  kb: kbOptions,
};

// Commands of earlier releases, with what to do instead.
const gone: Readonly<Record<string, string>> = {
  tui: '直接运行 agora',
  attach: '直接运行 agora 打开界面',
  init: '在项目目录里直接运行 agora，就会登记为工作区',
  board: '看板由成员维护，需要留存的内容请让 Chief 存成文档',
  task: '用 agora pause|resume|cancel|status <任务编号>',
  wave: '用 agora pause|resume|cancel|status <目标编号>',
  reconcile: '中断的任务核对已停止后，用 agora resume <任务编号> 继续',
  inbox: '送达不明的消息直接重发即可',
  changes: '不带文件运行 agora commit 查看改动',
  approve: '引擎的执行申请已自动答复，不再需要审批',
  deny: '引擎的执行申请已自动答复，不再需要审批',
  setup: '一个工作区只对应一个目录，成员由 Chief 按需创建',
  project: '一个工作区只对应一个目录，其他目录各自打开为工作区',
  worker: '成员由 Chief 按需创建',
  reorg: '一个工作区只对应一个目录，成员由 Chief 按需创建',
  consult: '直接请 Chief 安排评审',
  checks: '成员自己运行测试，不再登记检查',
  prefs: '开发约定请写进仓库的 AGENTS.md，Claude Code 成员读 CLAUDE.md',
  worktree: '需要隔离时自己建 Git worktree，作为新工作区打开',
  library: '知识库请用 agora kb',
  message: '在对话里用 @成员 给执行中的成员留言',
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
  const all = [open, ...Object.values(commands)];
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
  const name = findCommand(argv) ?? '';
  const spec = name ? command(name) : open;
  if (!spec) {
    if (Object.hasOwn(gone, name)) throw new Error(`${name} 命令已移除，${gone[name]}。`);
    const guess = closest(name, Object.keys(commands));
    throw new Error(`没有 ${name} 命令${guess ? `，是否想用 ${guess}` : ''}。用 agora help 查看全部命令。`);
  }
  const refused = (name ? name + ' ' : '') + '不支持 --';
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
      if (gone) throw new Error(`${refused}${option}。${spec.retired![gone]}。命令未执行。`);
      const guess = closest(option, [spec, common].flatMap(s => [...s.values ?? [], ...s.switches ?? []]));
      throw new Error(`${refused}${option}${guess ? `，是否想用 --${guess}` : ''}。命令未执行。` +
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
  const word = positionals[1];
  if (spec.moved && word && Object.hasOwn(spec.moved, word)) throw new Error(`${name} ${word} 已移除，${spec.moved[word]}。命令未执行。`);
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
        if ((kind(spec, name) === 'value' || spec.retiredValues?.includes(name)) && !values[i]!.includes('=') &&
            i + 1 < tokens.length && !dashes(i + 1)) i++;
      }
      return true;
    };
    while (end < tokens.length && !onlyOptions(end)) end++;
  }
  const text = end === first + 1 ? values[first]! : line.slice(tokens[first]!.start, tokens[end - 1]!.end);
  return [...values.slice(0, first), text, ...values.slice(end)];
}
