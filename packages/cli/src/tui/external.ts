import { createHash, randomUUID } from 'node:crypto';
import type { AgoraDaemonClient } from '@agora/daemon';
import type { TuiViewState } from './stream-store.js';
import { conversationRecords, frameText } from './history.js';
import { assessmentView } from './results.js';

export interface ExternalRequest {
  id: string;
  grant: string;
  method: 'sessions' | 'tasks' | 'messages' | 'send';
  params: { limit?: number; offset?: number; agent?: string; before?: number; text?: string; requestId?: string };
}

const hash = (values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const validInt = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;

// The relay gets only the requested fields. Never construct a browser snapshot,
// forward a raw event or take a command line from an external client.
export async function externalRequest(
  { grant, method, params }: ExternalRequest, state: TuiViewState, client: AgoraDaemonClient, principal: string,
  current: () => boolean, reply: (status: number, result?: object) => void,
  execute: (args: string[], target: string, operator: string) => Promise<{ok: boolean}>,
) {
  if (!params || typeof grant !== 'string' || !/^[0-9a-f-]{36}$/.test(grant)) return reply(400);
  const { workspaceId, orgNodes, tasks = [], lastSeq } = state;
  const { limit = 20, offset = 0, before, text, requestId } = params;
  if (!validInt(limit, 1) || limit > 50 || !validInt(offset, 0) || (before !== undefined && !validInt(before, 1)))
    return reply(400);
  if (method === 'sessions') {
    return reply(200, { agents: orgNodes.map(({ agentId, role, running }) => ({ agentId, role, running })) });
  }
  if (method === 'tasks') {
    const end = Math.max(0, tasks.length - offset);
    const rows = tasks.slice(Math.max(0, end - limit), end).reverse().map(
      t => {
        const { taskId, waveId, title, assignee, status, deliveryState, createdAt, updatedAt, acceptance:a }=t;
        return { taskId, waveId, title: title.slice(0, 1024), assignee, status, deliveryState, createdAt, updatedAt,
          ...(t.resolution?.total && {resolution:{state:t.resolution.state,total:t.resolution.total,resolved:t.resolution.resolved,
            remaining:t.resolution.remaining,deferred:t.resolution.deferred,dismissed:t.resolution.dismissed}}),
          ...(a ? {acceptance:{state:a.state,passed:a.passed,total:a.total,open:a.open}} :
            deliveryState ? {acceptance:{state:assessmentView(t).state}} : {}) };
      });
    return reply(200, { tasks: rows, total: tasks.length, nextOffset: end > limit ? offset + limit : null });
  }
  const agent = params.agent ?? orgNodes.find(n => n.role === 'chief')?.agentId ?? 'chief';
  if (!orgNodes.some(n => n.agentId === agent && n.active !== false)) return reply(404);
  if (method === 'messages') {
    const upToSeq = before === undefined ? lastSeq : Math.min(lastSeq, before - 1);
    const afterSeq = Math.max(0, upToSeq - 100);
    const page = await client.getEventsPage({ workspaceId, afterSeq, upToSeq, limit: 100 });
    const rows = conversationRecords(agent, page.events);
    const messages = rows.slice(-limit).map(({ seq, createdAt, role, text }) => {
      const shown = frameText(text, '…（已截断）', 12000);
      return { seq, createdAt, role, text: shown, truncated: text !== shown };
    });
    const nextBefore = rows.length > limit ? messages[0]!.seq : afterSeq > 0 ? afterSeq + 1 : null;
    return reply(200, { agent, messages, nextBefore });
  }
  if (method !== 'send' || typeof requestId !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(requestId) ||
      typeof text !== 'string' || !text.trim() || text.length > 8000 || text.includes('\0')) return reply(400);

  // The durable receipt precedes the HTTP acknowledgement, even for two
  // simultaneous calls over different transports. The model can take minutes.
  const claim = { workspaceId, operatorId: principal, requestId: 'api-' + hash([grant, requestId]),
    owner: randomUUID(), digest: hash([agent, text]) };
  const receipt = await client.request<{ claimed: boolean; outcome?: {ok: boolean} }>('remote.receipt', claim);
  const result = (status: string) => reply(200, { requestId, agent, status });
  if (!receipt.claimed) return result(!receipt.outcome ? 'unconfirmed' : receipt.outcome.ok ? 'completed' : 'failed');
  let ok = false;
  try {
    if (!current()) return reply(503);
    // Address exactly one member. An @ or / in the text is literal content.
    const running = execute(['auto', '--', '@' + agent + ' ' + text], agent, principal + ':API-' + grant.slice(0, 8));
    result('accepted');
    ok = (await running).ok;
  } finally {
    await client.request('remote.receipt', { ...claim, outcome: { ok, message: ok ? '已完成' : '未确认完成' } });
  }
}
