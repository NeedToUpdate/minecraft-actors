// Movement arbiter: exactly one owner may move the actor or change the world at a time.
// A higher priority owner preempts a lower one, which must save progress and let go first.
// Dialogue never takes the body.

export const PRIORITY = { threat: 80, hunger: 70, follow: 60, task: 40 } as const;

export interface BodyOwner {
  name: string;
  priority: number;
  /** Called when a higher priority owner wants the body. Must resolve after releasing it. */
  preempt?: (by: string) => Promise<void>;
}

export class Body {
  private owner: BodyOwner | null = null;
  private claim: BodyOwner | null = null;
  private releaseListeners = new Set<() => void>();

  holder(): string | null {
    return this.owner?.name ?? null;
  }

  /** Takes the body if it is free or held by a lower priority owner. Returns false otherwise. */
  async acquire(candidate: BodyOwner): Promise<boolean> {
    const rival = this.claim ?? this.owner;
    if (rival && rival.priority >= candidate.priority) return false;
    this.claim = candidate;
    try {
      if (this.owner) await this.owner.preempt?.(candidate.name);
      if (this.owner || this.claim !== candidate) return false;
      this.owner = candidate;
      return true;
    } finally {
      if (this.claim === candidate) this.claim = null;
    }
  }

  release(name: string): void {
    if (this.owner?.name !== name) return;
    this.owner = null;
    for (const fn of this.releaseListeners) fn();
  }

  onRelease(fn: () => void): void {
    this.releaseListeners.add(fn);
  }
}
