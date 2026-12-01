// Time and randomness are injected so mock scenarios can control both.

export interface Clock {
  now(): number;
  /** Resolves after ms; rejects with the signal's reason if aborted first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

/** Production randomness (persuasion draws). */
export const systemRng: Rng = {
  next: () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
};

/** Deterministic randomness for tests and mock scenarios. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return {
    next: () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    },
  };
}

/**
 * Simulated time for mock scenarios and tests. Nothing happens until run() advances it,
 * so a scenario plays out the same way every time and finishes in milliseconds.
 */
export class VirtualClock implements Clock {
  private t: number;
  private seq = 0;
  private timers: { at: number; seq: number; fire: () => void }[] = [];

  constructor(start = 1_700_000_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = { at: this.t + ms, seq: this.seq++, fire: () => { signal?.removeEventListener('abort', onAbort); resolve(); } };
      const onAbort = () => { this.timers = this.timers.filter((x) => x !== timer); reject(signal!.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.timers.push(timer);
    });
  }

  /** Schedules fn at a point in simulated time, for scripted world changes. */
  after(ms: number, fn: () => void): void {
    void this.sleep(ms).then(fn);
  }

  /** Advances simulated time until done() holds, nothing is scheduled, or limitMs passes. Returns whether done() held. */
  async run(done: () => boolean, limitMs = 3_600_000): Promise<boolean> {
    const end = this.t + limitMs;
    for (;;) {
      await new Promise((r) => setImmediate(r)); // let work triggered by the last timer settle
      if (done()) return true;
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > end) return false;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fire();
    }
  }
}
