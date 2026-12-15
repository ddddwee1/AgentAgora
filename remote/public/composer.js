export function enterAction(event, narrow, coarse) {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  return narrow || coarse || event.shiftKey ? 'newline' : 'send';
}
