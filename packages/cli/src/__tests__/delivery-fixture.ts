import type { ScriptedTurnHandler } from '@agora/adapters/testing';

// Positive fixtures model an agent explicitly confirming delivery. The raw
// adapter remains available for incomplete and malformed replies.
export function confirming(handler: ScriptedTurnHandler): ScriptedTurnHandler {
  return ctx => handler({...ctx, emit(ev) {
    const marker = ctx.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1);
    ctx.emit(marker && ev.type === 'turn.completed' && ev.finalText.trim()
      ? {...ev, finalText:ev.finalText + '\n' + marker} : ev);
  }});
}
