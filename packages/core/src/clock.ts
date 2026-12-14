export interface Clock {
  now(): number;
}

export const SystemClock: Clock = {
  now: () => Date.now(),
};

/** Deterministic controllable clock for unit and state-machine verification. */
export class ManualClock implements Clock {
  private currentMs: number;

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): number {
    if (deltaMs < 0) throw new Error(`Cannot advance clock backwards by ${deltaMs}ms`);
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(ms: number): void {
    this.currentMs = ms;
  }
}
