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
