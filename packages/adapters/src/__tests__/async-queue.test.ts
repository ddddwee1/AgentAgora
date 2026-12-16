import { expect, it } from 'vitest';
import type { AgoraEvent } from '@agora/protocol';
import { AsyncPushQueue } from '../async-queue.js';

it('coalesces adjacent previews by stream and keeps decisions and final output under backpressure', async () => {
  const queue = new AsyncPushQueue(12);
  const base = { hostSessionId: 'h', turnId: 't', timestamp: 0 };
  const delta = (itemId: string) => queue.push({ ...base, type: 'message.delta', itemId, delta: '字' });
  delta('a'); delta('a'); delta('b');
  queue.push({ ...base, type: 'approval.requested' } as AgoraEvent);
  delta('b'); delta('c');
  queue.push({ ...base, type: 'message.final', text: 'complete' });
  queue.push({ ...base, type: 'turn.completed', finalText: 'complete' });
  expect(queue.bufferedBytes).toBe(12);
  expect(queue.skippedBytes).toBe(3);
  queue.finish();
  const out = [];
  for await (const event of queue) out.push(event);
  expect(out).toMatchObject([{ delta: '字字' }, { delta: '字' }, { type: 'approval.requested' },
    { delta: '字' }, { text: 'complete' }, { type: 'turn.completed' }]);
  expect(queue.bufferedBytes).toBe(0);
});
