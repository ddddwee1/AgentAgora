import type { PersistentWorkspaceEvent } from '@agora/protocol';

export interface TranscriptMessage {
  text: string;
  createdAt?: number;
  turnId?: string;
}

// Only adjacent outputs from the same model turn share a secondary divider.
export function continuesTurn(messages: readonly TranscriptMessage[], index: number) {
  const turn = messages[index]?.turnId;
  return !!turn && messages[index - 1]?.turnId === turn;
}

export function dividerIndices(messages: readonly TranscriptMessage[]) {
  return messages.flatMap((_, i) => continuesTurn(messages, i) ? [i] : []);
}

// Keep user messages, replies and startup failures. Omit routine scheduling and tool events.
export function conversationRecords(agentId: string, events: readonly PersistentWorkspaceEvent[]) {
  const messages = new Map<string, string>();
  const result: (TranscriptMessage & { seq: number; role: 'user' | 'assistant' | 'system' })[] = [];
  for (const { eventType, payload: p, workspaceSeq: seq, createdAt } of events) {
    if (eventType === 'channel.message' && p.toActor === 'agent:' + agentId &&
        String(p.fromActor).startsWith('user:') && typeof p.body === 'string') {
      result.push({ seq, createdAt, role: 'user', text: p.body });
      continue;
    }
    if (p.agentId !== agentId) continue;
    const text = eventType === 'wave.control_report' ? p.text :
      eventType === 'task.start_failed' ? p.message :
      eventType === 'turn.message_final' ? p.text :
      eventType === 'turn.terminal' && !p.mirrorsMessage ? p.turnError ?? p.finalText : undefined;
    if (typeof text !== 'string' || !text) continue;
    const turn = String(p.turnId ?? '');
    if (turn && messages.get(turn) === text) continue;
    if (turn) messages.set(turn, text);
    const reply = eventType === 'turn.message_final' || (eventType === 'turn.terminal' && !p.turnError);
    result.push({ seq, createdAt, text, turnId: turn, role: reply ? 'assistant' : 'system' });
  }
  return result;
}

export function conversationPage(agentId: string, events: readonly PersistentWorkspaceEvent[]) {
  return conversationRecords(agentId, events).map(({ role, ...message }) =>
    role === 'user' ? { ...message, text: '› ' + message.text } : message);
}

/** As much of a text as one frame to the page can hold, whole lines where there are any, and then the note. */
export function frameText(text: string, note: string, limit = 900_000): string {
  const fits = (length: number) => Buffer.byteLength(JSON.stringify(text.slice(0, length))) <= limit;
  if (fits(text.length)) return text;
  let room = 0;
  for (let beyond = text.length; beyond - room > 1;) {
    const middle = Math.floor((room + beyond) / 2);
    if (fits(middle)) room = middle;
    else beyond = middle;
  }
  const end = text.lastIndexOf('\n', room);
  return text.slice(0, end > 0 ? end : room) + '\n' + note;
}

/** Fit the history frame below the relay's 1 MiB limit. If the page fills up,
 * leave the next whole message for the following request. */
export function remoteHistory(agent: string, events: readonly PersistentWorkspaceEvent[], afterSeq: number) {
  const page = conversationPage(agent, events);
  const entries: string[] = [];
  let before = afterSeq;
  let left = 900_000;
  for (let i = page.length - 1; i >= 0; i--) {
    const {seq, text} = page[i]!;
    const line = '#' + seq + '  ' + text;
    const size = Buffer.byteLength(JSON.stringify(line)) + 1;
    if (size > left && entries.length) { before = seq; break; }
    entries.push(size <= left ? line : line.slice(0, 128_000) + '…（记录过长，已截断）');
    left -= size;
  }
  const shown = page.slice(page.length - entries.length);
  return {entries: entries.reverse(), timestamps: shown.map(m => m.createdAt), dividers: dividerIndices(shown), before};
}
