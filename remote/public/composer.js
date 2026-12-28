/** Empty lines around a message say nothing. The first line of pasted code keeps its indentation. */
export const tidy = (text) => text.trim().includes('\n') && !/^\s*[@/]/.test(text) ? text.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : text.trim();

// Pin a draft to its recipient. A leading @ overrides it. Busy/idle here is
// only a preview; the daemon makes the actual decision at submission.
export function chatDestination(nodes, selected, mode, text) {
  const auto = mode === 'auto' || mode === 'inspect';
  const mention = auto && /^@(\S+)\s/.exec(text.trimStart())?.[1]?.toLowerCase();
  let target = mode === 'setup' ? 'chief' : selected;
  if (mention) {
    const active = nodes.filter(n => n.active);
    const exact = active.find(n => n.agentId.toLowerCase() === mention);
    const matches = active.filter(n => n.agentId.split('/').at(-1)?.toLowerCase() === mention);
    target = exact?.agentId ?? (matches.length === 1 ? matches[0].agentId : selected);
  }
  const body = tidy(text);
  return {
    target,
    running: nodes.some(n => n.agentId === target && n.running),
    body: auto && target !== 'chief' && !/^[@/]/.test(body) ? '@' + target + ' ' + body : body,
  };
}

/**
 * What the words up to the caret ask to complete: a member after a leading @, a command after a leading /. Inside a word,
 * or before the rest of a command, there is nothing to complete: whoever is there corrects what is written.
 */
export function completing(text, caret) {
  const head = text.slice(0, caret), after = text[caret];
  if (after !== undefined && after !== '\n' && (head.trimStart()[0] === '/' || /\S/.test(after))) return;
  const found = /^\s*(?:@(\S*)|\/([^\n]*))$/.exec(head);
  if (!found) return;
  const member = found[1] !== undefined, query = found[1] ?? found[2];
  return { kind: member ? 'member' : 'command', query, from: head.length - query.length - 1 };
}

/** The entries that hold every word of the query, best first: by the start of the title or the command, then of a word in the title, then anywhere. */
export function search(entries, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...entries];
  const rank = ({ title, sub = '', keys = '' }) => {
    const name = title.toLowerCase(), all = [name, sub, keys].join(' ').toLowerCase();
    if (!words.every((word) => all.includes(word))) return -1;
    return name.startsWith(words[0]) || sub.toLowerCase().startsWith('/' + words[0]) ? 0 : name.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(words[0])) ? 1 : name.includes(words[0]) ? 2 : 3;
  };
  return entries.map((entry) => [rank(entry), entry]).filter(([at]) => at >= 0).sort(([a], [b]) => a - b).map(([, entry]) => entry);
}

// Commands that only read. Any other one asks before it runs.
const READING = [['status'], ['help'], ['changes'], ['model', 'list'], ['model', 'catalog'], ['worktree', 'list'],
  ['kb', 'search'], ['kb', 'show'], ['library', 'sources'], ['library', 'list'], ['library', 'search'], ['library', 'read'], ['task', 'report'], ['wave', 'status']];
export const onlyReads = (words) => !words.includes('--wave') && READING.some((start) => start.every((word, i) => words[i] === word));

// The keyboard owns deletion, IME composition, undo and newline insertion.
// Only an unmodified desktop Enter is a submit shortcut.
export function enterAction(event, narrow, touch) {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  return narrow || touch || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ? 'newline' : 'send';
}

export function bindEditor(field, submit, closePanels, touchScreen) {
  let composing = false;
  field.addEventListener('compositionstart', () => { composing = true; });
  field.addEventListener('compositionend', () => { composing = false; });
  field.addEventListener('keydown', event => {
    if (composing || !event.cancelable || enterAction(event, false, touchScreen()) !== 'send') return;
    event.preventDefault();
    if (!event.repeat) submit();
  });
  // A false return from document.onkeydown used to cancel every key except Escape.
  field.ownerDocument.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) closePanels();
  });
}
