import type { PersistentWorkspaceEvent } from '@agora/protocol';

// History pages include scheduling and tool telemetry. Only user messages and
// member replies belong in the conversation, including terminal-only providers.
export function conversationPage(agentId: string, events: readonly PersistentWorkspaceEvent[]) {
  const messages = new Map<string, string>();
  const result: { seq: number; text: string }[] = [];
  for (const { eventType, payload: p, workspaceSeq: seq } of events) {
    if (eventType === 'channel.message' && p.toActor === 'agent:' + agentId &&
        String(p.fromActor).startsWith('user:') && typeof p.body === 'string') {
      result.push({ seq, text: '› ' + p.body });
      continue;
    }
    if (eventType === 'channel.message' && p.scopeId === 'project:' + agentId.split('/')[0] &&
        String(p.body).startsWith('[ORG_REORG')) result.push({ seq, text: String(p.body) });
    if (p.agentId !== agentId) continue;
    const text = eventType === 'turn.message_final' ? p.text :
      eventType === 'turn.terminal' && !p.mirrorsMessage ? p.finalText : undefined;
    if (typeof text !== 'string' || !text) continue;
    const turn = String(p.turnId ?? '');
    if (turn && messages.get(turn) === text) continue;
    if (turn) messages.set(turn, text);
    result.push({ seq, text });
  }
  return result;
}
