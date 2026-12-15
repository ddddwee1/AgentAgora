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
