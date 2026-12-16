import type { AgoraEvent } from '@agora/protocol';

function fragment(event: AgoraEvent) {
  if (event.type === 'message.delta' || event.type === 'thinking.delta')
    return { stream: event.itemId, text: event.delta };
  if (event.type === 'tool.progress') return { stream: event.toolCallId, text: event.outputDelta };
  return null;
}

// Only transient display data can be shed. Decisions, final text, tool receipts
// and terminal events always pass in order, even when the consumer is slow.
export class AsyncPushQueue implements AsyncIterable<AgoraEvent> {
  private readonly items: ({ event: AgoraEvent; bytes: number } | undefined)[] = [];
  private head = 0;
  private readonly waiters: { resolve: (r: IteratorResult<AgoraEvent>) => void; reject: (e: Error) => void }[] = [];
  private ended = false;
  private failure: Error | null = null;
  private queuedBytes = 0;
  private skipped = 0;
  constructor(private readonly maxTransientBytes = 512 * 1024) {}

  get skippedBytes() { return this.skipped; }
  get bufferedBytes() { return this.queuedBytes; }

  push(event: AgoraEvent): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) return waiter.resolve({ value: event, done: false });
    const part = fragment(event);
    if (!part) {
      this.items.push({ event, bytes: 0 });
      return;
    }
    if (!part.text) return;
    const bytes = Buffer.byteLength(part.text);
    const last = this.items.at(-1);
    if (this.queuedBytes + bytes > this.maxTransientBytes || this.items.length - this.head >= 4096) {
      this.skipped += bytes;
      return;
    }
    // Coalesce only adjacent fragments within one item, never across a control event.
    const previous = last && fragment(last.event);
    if (last && previous && previous.stream === part.stream && last.event.type === event.type &&
        last.event.hostSessionId === event.hostSessionId && 'turnId' in last.event && 'turnId' in event &&
        last.event.turnId === event.turnId && last.bytes + bytes <= 16384) {
      const text = previous.text + part.text;
      last.event = { ...event, [event.type === 'tool.progress' ? 'outputDelta' : 'delta']: text };
      last.bytes += bytes;
    } else {
      this.items.push({ event, bytes });
    }
    this.queuedBytes += bytes;
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  get isEnded(): boolean { return this.ended; }

  [Symbol.asyncIterator](): AsyncIterator<AgoraEvent> {
    return { next: async () => {
      const entry = this.items[this.head];
      if (entry) {
        this.items[this.head++] = undefined;
        if (this.head === this.items.length || (this.head >= 512 && this.head * 2 >= this.items.length)) {
          this.items.splice(0, this.head);
          this.head = 0;
        }
        this.queuedBytes -= entry.bytes;
        return { value: entry.event, done: false };
      }
      if (this.failure) throw this.failure;
      if (this.ended) return { value: undefined, done: true };
      return new Promise<IteratorResult<AgoraEvent>>((resolve, reject) => this.waiters.push({ resolve, reject }));
    } };
  }
}
