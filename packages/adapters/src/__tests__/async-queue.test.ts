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

it('keeps previews and terminal events ordered after a partial drain and compaction', async () => {
  const q = new AsyncPushQueue();
  const reader = q[Symbol.asyncIterator]();
  const base = {hostSessionId:'h', turnId:'t', timestamp:0};
  for (let i=0; i<2048; i++) q.push({...base,type:'message.final',text:String(i)});
  for (let i=0; i<1800; i++) expect((await reader.next()).value.text).toBe(String(i));
  q.push({...base,type:'message.delta',delta:'下一项'});
  q.push({...base,type:'turn.completed',finalText:'finished'});
  q.finish();
  const rest = [];
  for await (const e of q) rest.push(e);
  expect(rest).toHaveLength(250);
  expect(rest[0]).toMatchObject({text:'1800'});
  expect(rest.at(-2)).toMatchObject({delta:'下一项'});
  expect(rest.at(-1)).toMatchObject({finalText:'finished'});
  expect(q.bufferedBytes).toBe(0);
});
