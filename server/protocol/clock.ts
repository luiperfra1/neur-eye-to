export type TimerHandle = { cancel(): void };
export interface Clock {
  now(): Date;
  after(ms: number, fn: () => void): TimerHandle;
}
export const systemClock: Clock = {
  now: () => new Date(),
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(t) };
  },
};
/** Deterministic clock for tests: time only moves through `advance`. */
export class ManualClock implements Clock {
  private t = 0;
  private queue: Array<{ at: number; fn: () => void; live: boolean }> = [];
  constructor(private start = new Date('2025-01-06T10:00:00Z')) {}
  now() {
    return new Date(this.start.getTime() + this.t);
  }
  after(ms: number, fn: () => void): TimerHandle {
    const item = { at: this.t + ms, fn, live: true };
    this.queue.push(item);
    return { cancel: () => (item.live = false) };
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.queue.filter((q) => q.live && q.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
  get pending() {
    return this.queue.filter((q) => q.live).length;
  }
}
