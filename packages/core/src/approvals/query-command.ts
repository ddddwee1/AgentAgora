// Decides whether a shell command only looks at things. A read-only session may then run it outside the engine sandbox
// without a question. Everything that is not plainly a query is left to the user, so these lists name what is allowed and
// can stay short. This keeps honest work from changing things. It is no sandbox: a repository can still configure what git starts.

import { hostname } from 'node:os';

interface Word {
  readonly text: string;
  /** Unquoted `*`, `?` or `[`, which the shell replaces by file names. */
  readonly glob: boolean;
  /** Starts with a pattern or a variable, so the program may receive something that looks like an option. */
  readonly open: boolean;
  /**
   * Holds a value that this check cannot know, from the environment or from an earlier command of the line. Without quotes a
   * shell also splits it into several words, and only the first of them starts like the word.
   */
  readonly dynamic: boolean;
}
type Check = (words: readonly Word[]) => boolean;
const any: Check = () => true;

interface Options {
  /** Letters without a value. They can be written together. */
  readonly flags?: string;
  /** Letters that take a value, attached or as the next word. */
  readonly values?: string;
  /** Full names. Many programs also accept any unique beginning, which is not on the list and therefore refused. */
  readonly long?: string;
  /** Names with a value. One that can also stand alone is on both lists. */
  readonly longValues?: string;
}
interface Parsed { readonly operands: readonly Word[]; readonly used: ReadonlySet<string>; readonly given: ReadonlyMap<string, readonly string[]> }

/**
 * Operands and options of a program, or null when one of them is not on its list. Programs disagree about which options take
 * the next word. So neither a value nor anything after `--` may look like an option, and no disagreement can hide one.
 */
function parse(words: readonly Word[], { flags = '', values = '', long = '', longValues = '' }: Options, stopAtOperand = false): Parsed | null {
  const operands: Word[] = [], used = new Set<string>(), given = new Map<string, string[]>();
  const plain = new Set(long.split(' ')), valued = new Set(longValues.split(' '));
  const give = (name: string, value: string | undefined) => {
    if (value === undefined) return false;
    given.set(name, [...given.get(name) ?? [], value]);
    return true;
  };
  let i = 0;
  // What a word says is only known when it holds no value of the environment.
  const next = () => {
    const word = words[++i];
    return !word || word.open || word.dynamic || word.glob || word.text.startsWith('-') ? undefined : word.text;
  };
  for (; i < words.length; i++) {
    const { text, open, dynamic } = words[i]!;
    if (open || dynamic) return null;
    if (text === '--') {
      const rest = words.slice(i + 1);
      if (rest.some((word) => word.open || word.dynamic || word.text.startsWith('-'))) return null;
      operands.push(...rest);
      break;
    }
    if (text === '-' || !text.startsWith('-')) {
      if (stopAtOperand) { operands.push(...words.slice(i)); break; }
      operands.push(words[i]!);
    } else if (text.startsWith('--')) {
      const at = text.indexOf('='), name = text.slice(2, at < 0 ? undefined : at);
      used.add(name);
      if (at < 0 && plain.has(name)) continue;
      if (!valued.has(name) || !give(name, at < 0 ? next() : text.slice(at + 1))) return null;
    } else {
      for (let at = 1; at < text.length; at++) {
        const letter = text[at]!;
        used.add(letter);
        if (flags.includes(letter)) continue;
        if (!values.includes(letter) || !give(letter, text.slice(at + 1) || next())) return null;
        break;
      }
    }
  }
  return { operands, used, given };
}
const only = (options: Options, test?: (parsed: Parsed) => boolean): Check => (words) => {
  const parsed = parse(words, options);
  return !!parsed && (!test || test(parsed));
};

const gitRead: Options = {
  flags: 'abcdefghilmnopqrstuvwxzABDEFHIMPRTW0123456789', values: 'CGLSUX',
  long: 'abbrev abbrev-commit abbrev-ref absolute-git-dir ahead-behind all all-match always ancestry-path binary boundary branch branches cached cc check cherry-pick ' +
    'color color-words column compact-summary contains count date-order decorate deleted dereference directory dirstat dirty error-unmatch exact-match exclude-standard ' +
    'exit-code extended-regexp files-with-matches files-without-match find-copies find-renames first-parent fixed-strings follow full-history full-index full-name ' +
    'function-context git-common-dir git-dir graph heads histogram ignore-all-space ignore-blank-lines ignore-case ignore-space-at-eol ignore-space-change ignored ' +
    'invert-grep invert-match is-ancestor is-bare-repository is-inside-git-dir is-inside-work-tree is-shallow-repository left-only left-right line-number long merge-base merges minimal ' +
    'modified name-only name-status no-abbrev no-abbrev-commit no-ahead-behind no-color no-decorate no-empty-directory no-ext-diff no-index no-merges no-notes no-patch ' +
    'no-prefix no-renames no-textconv no-walk null numstat oneline others parents patch patch-with-stat patience perl-regexp pickaxe-all pickaxe-regex porcelain ' +
    'pretty quiet raw relative remotes reverse right-only root shortstat short show-cdup show-current show-prefix show-stash show-toplevel ' +
    'simplify-by-decoration stage staged stat summary symbolic-full-name tags text topo-order unmerged untracked untracked-files use-mailmap verify walk-reflogs ' +
    'word-diff word-regexp',
  longValues: 'abbrev after author before branches candidates color column committer date decorate diff-algorithm diff-filter dirstat dirty encoding exclude find-copies ' +
    'find-renames format glob grep ignored match max-count max-depth max-parents min-parents porcelain pretty relative remotes since skip sort stat tags threads ' +
    'unified until untracked-files word-diff',
};
/** Names after these options are patterns. Without one of them they would be created. */
const lists = ['list', 'contains', 'no-contains', 'merged', 'no-merged', 'points-at'];
const gitNames: Options = { flags: 'arvn0123456789', long: 'list merged no-merged all remotes show-current ignore-case abbrev color no-color column no-column verbose',
  longValues: 'abbrev color column contains no-contains merged no-merged points-at sort format' };
const named = (extra: Options = {}) => only({ ...gitNames, ...extra }, ({ operands, used }) => !operands.length || lists.some((name) => used.has(name)));
const gitQueries = new Set(['status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'blame',
  'describe', 'shortlog', 'merge-base', 'for-each-ref', 'name-rev', 'grep', 'count-objects', 'diff-tree', 'show-ref']);
const gitOther: Record<string, Check> = {
  branch: named(),
  tag: only({ ...gitNames, flags: gitNames.flags + 'l' }, ({ operands, used }) => !operands.length || used.has('l') || lists.some((name) => used.has(name))),
  remote: (words) => words.every(({ text }) => text === '-v') || (words[0]!.text === 'get-url' && only({ long: 'all push' })(words.slice(1))),
  stash: (words) => ['list', 'show'].includes(words[0]?.text ?? '') && only(gitRead)(words.slice(1)),
  'ls-remote': only({ flags: 'htq', long: 'heads tags refs exit-code symref quiet get-url' }, ({ operands }) => operands.every(({ text }) => !text.includes('::'))),
  submodule: (words) => words[0]?.text === 'status' && only({ long: 'cached recursive' })(words.slice(1)),
  worktree: (words) => words[0]?.text === 'list' && only({ flags: 'vz', long: 'porcelain verbose' })(words.slice(1)),
  config: only({ flags: 'lz', long: 'get get-all get-regexp list global local system worktree show-origin show-scope name-only includes null', longValues: 'type default' },
    ({ used, operands }) => ['get', 'get-all', 'get-regexp'].some((mode) => used.has(mode)) || ((used.has('l') || used.has('list')) && !operands.length)),
};
const git: Check = (words) => {
  let i = 0;
  for (; words[i]?.text.startsWith('-'); i++) {
    if (words[i]!.text === '-C') { if (words[++i]?.open || words[i]?.dynamic || words[i]?.glob) return false; }
    else if (!['--no-pager', '-P', '--no-optional-locks', '--literal-pathspecs'].includes(words[i]!.text)) return false;
  }
  const name = words[i]?.text ?? '', rest = words.slice(i + 1);
  return gitQueries.has(name) ? only(gitRead)(rest) : Object.hasOwn(gitOther, name) && gitOther[name]!(rest);
};

/** This computer under one of its names, with or without a user in front. */
const here = (host: string) => /^(?:localhost\.?|127\..*|0(?:\.0)*|\[?::1?\]?|ip6-localhost)$/i.test(host.replace(/^.*@/, '')) ||
  host.replace(/^.*@/, '').replace(/\.local$/, '').toLowerCase() === hostname().replace(/\.local$/, '').toLowerCase();
// Nothing that ssh or the local shell it starts for a proxy could read as more than a name.
const plainValue = /^(?!-)[\w.@:,%+=~\/[\]-]+$/;
const sshSettings = /^(?:BatchMode|ConnectTimeout|ConnectionAttempts|StrictHostKeyChecking|ServerAlive(?:Interval|CountMax)|LogLevel|User|Port|HostName|IdentityFile|IdentitiesOnly|PreferredAuthentications|RequestTTY|Control(?:Master|Path|Persist)|UserKnownHostsFile(?=[= ]\/dev\/null$))[= ](.*)$/i;
// The account on the other side decides what a remote command may do. Here only local side effects count.
const ssh: Check = (words) => {
  let host = false;
  for (let i = 0; i < words.length; i++) {
    const { text, open, glob, dynamic } = words[i]!;
    if (open) return false;
    // The remote command may hold values of this computer. Before it, ssh or a proxy command reads each word.
    if (host && !text.startsWith('-')) return true;
    if (dynamic) return false;
    if (text.startsWith('-')) {
      // Also read after the host, up to the first word of the remote command.
      if (host && text === '--') return true;
      const [, letter = '', attached] = /^-([oipJl])([^]*)$/.exec(text) ?? [];
      if (!letter) { if (/^-[46CTqtvxna]+$/.test(text)) continue; return false; }
      const value = attached || (words[++i]?.open || words[i]?.dynamic ? '' : words[i]?.text ?? '');
      const setting = letter === 'o' ? sshSettings.exec(value)?.[1] ?? '' : value;
      if (!plainValue.test(setting) || (/^HostName/i.test(value) && here(setting))) return false;
    } else if (!glob && plainValue.test(text) && !here(text)) host = true;
    else return false;
  }
  return host;
};

const timeout: Check = (words) => {
  const parsed = parse(words, { flags: 'v', values: 'ks', long: 'foreground preserve-status verbose', longValues: 'kill-after signal' }, true);
  const [duration, ...rest] = parsed?.operands ?? [];
  return !!duration && !duration.open && /^(?:\d+\.?\d*|\.\d+)[smhd]?$/.test(duration.text) && isQueryWords(rest);
};

const findTests = new Set(('-name -iname -path -ipath -wholename -iwholename -regex -iregex -regextype -type -xtype -size -perm -user -group -uid -gid -links -inum ' +
  '-mtime -atime -ctime -mmin -amin -cmin -newer -anewer -cnewer -samefile -maxdepth -mindepth -printf -fstype -used').split(' '));
const findWords = new Set(('( ) ! , -a -and -o -or -not -true -false -empty -print -print0 -ls -prune -quit -depth -d -xdev -mount -x -s -follow -noleaf -readable ' +
  '-writable -executable -nouser -nogroup -L -H -P -E -X -daystart -ignore_readdir_race -nowarn -warn').split(' '));
const find: Check = (words) => {
  for (let i = 0; i < words.length; i++) {
    const { text, open, dynamic } = words[i]!;
    if (open || dynamic) return false;
    if (findTests.has(text) || /^-newer[aBcm][aBcmt]$/.test(text)) { if (words[++i]?.open || words[i]?.dynamic) return false; }
    else if (/^[-(),!]/.test(text) && !findWords.has(text)) return false;
  }
  return true;
};

// Print chosen lines. Every other command of sed can write a file, and with GNU sed even start a program.
const sedAddress = String.raw`(?:\d+|\$|\/(?:[^\/\\]|\\.)+\/I?)`;
const sedStatement = new RegExp(String.raw`^(?:${sedAddress}(?:,\+?${sedAddress})?)? ?!? ?[p=q]?$`);
// Each statement alone. A `;` inside a pattern makes two halves of it, and neither of them is one.
const sedScript = (script: string) => script.length < 300 && script.replace(/\{[p=q; ]*\}/g, 'p').split(/[;\n]/).every((part) => sedStatement.test(part.trim()));
const sed = only({ flags: 'nEr', values: 'e', long: 'quiet silent regexp-extended', longValues: 'expression' }, ({ operands, used, given }) => {
  if (!['n', 'quiet', 'silent'].some((name) => used.has(name))) return false;
  const scripts = [...given.values()].flat(), [first] = operands;
  if (!scripts.length) { if (!first || first.open || first.glob) return false; scripts.push(first.text); }
  return scripts.every(sedScript);
});

// zsh calculates everything that it takes for a number, and a calculation can set a variable or run a command.
const fileTests = new Set('-b -c -d -e -f -g -h -k -L -n -p -r -s -S -u -w -x -z -O -G -N -a -o -nt -ot -ef'.split(' '));
const plainNumber = (word?: Word) => !!word && /^-?\d+$/.test(word.text);
const test: Check = (words) => words.every((word, i) => !word.text.startsWith('-') || fileTests.has(word.text) || plainNumber(word) ||
  (/^-(?:eq|ne|lt|le|gt|ge)$/.test(word.text) && plainNumber(words[i - 1]) && plainNumber(words[i + 1])));
/** Texts only. Other conversions calculate, and `%n` sets a variable. */
const printf: Check = ([format]) => !!format && !format.open && !format.dynamic && !format.glob && !format.text.startsWith('-') &&
  !format.text.replace(/%(?:%|-?\d*(?:\.\d+)?[sbc])/g, '').includes('%');

const programs: Record<string, Check> = {
  cd: any, pwd: any, true: any, echo: any, sleep: any, ls: any, cat: any, head: any, tail: any, wc: any, cut: any, tr: any, nl: any, stat: any,
  du: any, df: any, basename: any, dirname: any, realpath: any, readlink: any, which: any, whoami: any, id: any, uname: any, ps: any,
  diff: any, cmp: any, comm: any, jq: any, shasum: any, sha256sum: any, md5: any, md5sum: any, grep: any, egrep: any, fgrep: any,
  printf, test, '[': (words) => words.at(-1)?.text === ']' && test(words.slice(0, -1)),
  // A bare operand would set the clock.
  date: (words) => words.every(({ text, open, dynamic }) => !open && !dynamic && /^(?:\+[^]*|-[uRj]+|-I\w*|-v[+-]?\d+[a-zA-Z]|--(?:utc|date=[^]*|iso-8601(?:=\w+)?))$/.test(text)),
  rg: only({ flags: 'abcFhHiIlLnNopPqsSuUvVwx0', values: 'ABCEefgjmMrtTd',
    long: 'after-context before-context binary block-buffered byte-offset case-sensitive column count count-matches crlf debug files files-with-matches files-without-match ' +
      'fixed-strings follow glob-case-insensitive heading hidden ignore-case include-zero invert-match json line-buffered line-number line-regexp max-columns-preview ' +
      'multiline multiline-dotall no-config no-filename no-heading no-ignore no-ignore-parent no-ignore-vcs no-line-number no-messages null null-data one-file-system ' +
      'only-matching passthru pcre2 pretty quiet smart-case stats text trim type-list unrestricted vimgrep with-filename word-regexp',
    longValues: 'after-context before-context color colors context context-separator encoding engine field-match-separator file glob iglob ignore-file max-columns max-count ' +
      'max-depth max-filesize path-separator regexp replace sort sortr threads type type-add type-not' }),
  sort: only({ flags: 'bcCdfghiMmnRrsuVz', values: 'ktS', long: 'ignore-leading-blanks dictionary-order ignore-case general-numeric-sort human-numeric-sort month-sort ' +
    'numeric-sort reverse version-sort unique stable zero-terminated check', longValues: 'key field-separator buffer-size sort' }),
  // The second name is a file to write, and on macOS everything after the first one is a name.
  uniq: (words) => {
    const parsed = parse(words, { flags: 'cdiuDz', values: 'fsw', long: 'count repeated unique ignore-case zero-terminated', longValues: 'skip-fields skip-chars check-chars' }, true);
    return !!parsed && parsed.operands.length < 2 && !parsed.operands.some(({ glob }) => glob);
  },
  file: only({ flags: 'bhiIkLnNrs0', long: 'brief mime mime-type mime-encoding dereference no-dereference no-pad keep-going raw' }),
  tree: only({ flags: 'adfilpsuhgDtrcCnASFqNvUJX', values: 'LPI', long: 'noreport dirsfirst filelimit gitignore du si inodes device prune', longValues: 'charset filelimit' }),
  find, sed, git, ssh, timeout, gtimeout: timeout,
};

function isQueryWords([command, ...words]: readonly Word[]): boolean {
  if (!command || command.open || command.dynamic || command.glob) return false;
  const name = /^\/(?:usr\/|usr\/local\/|opt\/homebrew\/)?bin\/([\w.+-]+|\[)$/.exec(command.text)?.[1] ?? command.text;
  return Object.hasOwn(programs, name) && programs[name]!(words);
}

// These hold a directory or a number, and no command of the line can change that. `cd` changes PWD.
const directory = '(?:HOME|TMPDIR)';
const known = new RegExp(String.raw`\$(?:\?|${directory}(?![\w[:])|\{${directory}\}(?![[:]))`, 'y');
// Any other name. zsh reads `:` or `[` behind it, and a sign before it, as an operation that this cannot follow.
const variable = /\$(?:[A-Za-z_]\w*(?![\w[:])|\{[A-Za-z_]\w*\}(?![[:]))/y;
/** Names a revision such as `stash@{0}`. Without a comma or two dots nothing is expanded. */
const revision = /@\{(?![^}]*\.\.)[\w.\/-]+\}/y;
// Not `&>`, which a plain sh reads as the start of a background job.
const redirection = /(?:[12]?>[ \t]*\/dev\/null|<[ \t]*\/dev\/null|[12]?>&[12])(?=[\s;|&]|$)/y;
const at = (pattern: RegExp, line: string, index: number) => { pattern.lastIndex = index; return pattern.exec(line)?.[0]; };

/** The simple commands of a line, or null when it uses more of the shell than this can judge. */
function simpleCommands(line: string): Word[][] | null {
  const commands: Word[][] = [[]];
  let text: string | null = null, glob = false, open = false, dynamic = false;
  const end = () => {
    // Alone it is the name of a command.
    if (text === '[') glob = open = false;
    if (text !== null) commands.at(-1)!.push({ text, glob, open, dynamic });
    text = null; glob = open = dynamic = false;
  };
  const value = (i: number, quoted: boolean) => {
    const found = at(known, line, i);
    if (found) {
      // Without quotes a shell splits the name of a directory at its spaces.
      if (!quoted && !text && found !== '$?') open = true;
      text = (text ?? '') + (found === '$?' ? '0' : '/directory');
      return found.length;
    }
    const other = at(variable, line, i);
    if (!other) return 0;
    if (!text) open = true;
    dynamic = true;
    text = (text ?? '') + 'value';
    return other.length;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (text === null) {
      const away = at(redirection, line, i);
      if (away) { i += away.length - 1; continue; }
    }
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) return null;
      text = (text ?? '') + line.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      text ??= '';
      for (i++; line[i] !== '"'; i++) {
        if (i >= line.length || line[i] === '`') return null;
        // Only these can follow a sign that starts an expansion, in one shell or another. Otherwise it is the sign itself.
        if (line[i] === '$' && /[\w{(@*#?$!\-=~^+[]/.test(line[i + 1] ?? '')) {
          const length = value(i, true);
          if (!length) return null;
          i += length - 1;
        } else if (line[i] === '\\' && /[$`"\\\n]/.test(line[i + 1] ?? '')) {
          if (line[++i] !== '\n') text += line[i];
        } else text += line[i];
      }
    } else if (c === '\\') {
      if (line[++i] === '\n') continue;
      text = (text ?? '') + (line[i] ?? '');
    } else if (c === '$') {
      const length = value(i, false);
      if (!length) return null;
      i += length - 1;
    } else if (c === '@' && at(revision, line, i)) {
      const name = at(revision, line, i)!;
      text = (text ?? '') + name;
      i += name.length - 1;
    } else if (c === ' ' || c === '\t') end();
    else if (c === '\n' || c === ';' || c === '|' || c === '&') {
      if (c === '&' && line[i + 1] !== '&') return null; // starts a background job
      if ((c === '|' || c === '&') && line[i + 1] === c) i++;
      end();
      commands.push([]);
    } else if (/[`<>(){}#!]/.test(c)) return null;
    else {
      if (/[*?[]/.test(c)) { glob = true; if (!text) open = true; }
      text = (text ?? '') + c;
    }
  }
  end();
  return commands.filter((words) => words.length);
}

export function isQuery(command: string): boolean {
  // Characters that a shell or a reader may take for something else.
  if (/[\0-\x08\x0b-\x1f\x7f-\xa0\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/.test(command)) return false;
  const commands = simpleCommands(command);
  return !!commands?.length && commands.every(isQueryWords);
}
