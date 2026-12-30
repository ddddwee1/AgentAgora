import type { ScriptedTurnHandler } from '@agora/adapters/testing';

export function confirming(handler: ScriptedTurnHandler): ScriptedTurnHandler {
  return ctx=>handler({...ctx,emit(ev){
    ctx.emit(ctx.prompt.includes('action="report"') && ev.type==='turn.completed' && ev.finalText.trim()
      ? {...ev,report:ev.report??{}} : ev);
  }});
}
