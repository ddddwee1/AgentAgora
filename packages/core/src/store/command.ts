import type { ActorKey } from '@agora/protocol';
import type { WorkspaceStateStore } from './state-store.js';

export function command<T>(store: Pick<WorkspaceStateStore, 'executeIdempotentCommand'>, actorKey: ActorKey,
  commandId: string, commandType: string, payload: unknown, handler: () => T) {
  return store.executeIdempotentCommand({ actorKey, commandId, commandType, payload, handler });
}
