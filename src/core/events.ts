// Durable, deduplicated event log. The harness consumes it; tools can long-poll it.
import type { Clock } from './clock.ts';
import type { Store } from './store.ts';

export interface ActorEvent {
  id: number;
  ts: number;
  type: string;
  data: Record<string, unknown>;
}

type Row = { id: number; ts: number; type: string; data: string };
const toEvent = (r: Row): ActorEvent => ({ id: r.id, ts: r.ts, type: r.type, data: JSON.parse(r.data) });

export class EventLog {
  private waiters = new Set<() => void>();
  private listeners = new Set<(e: ActorEvent) => void>();
  private store: Store;
  private clock: Clock;

  constructor(store: Store, clock: Clock) {
    this.store = store;
    this.clock = clock;
  }

  /** Appends an event. Returns null when dedupeKey was already recorded. */
  emit(type: string, data: Record<string, unknown>, dedupeKey?: string): ActorEvent | null {
    const ts = this.clock.now();
    const res = this.store.db
      .prepare('INSERT OR IGNORE INTO events (ts, type, dedupe_key, data) VALUES (?, ?, ?, ?)')
      .run(ts, type, dedupeKey ?? null, JSON.stringify(data));
    if (res.changes === 0) return null;
    const event: ActorEvent = { id: Number(res.lastInsertRowid), ts, type, data };
    for (const fn of this.listeners) fn(event);
    for (const wake of [...this.waiters]) wake();
    return event;
  }

  on(fn: (e: ActorEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  since(afterId: number, limit = 50): ActorEvent[] {
    const rows = this.store.db.prepare('SELECT id, ts, type, data FROM events WHERE id > ? ORDER BY id LIMIT ?').all(afterId, limit);
    return (rows as Row[]).map(toEvent);
  }

  lastId(): number {
    const row = this.store.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get() as { id: number };
    return row.id;
  }

  /** Resolves with events newer than afterId, waiting up to timeoutMs for the first one. */
  async wait(afterId: number, timeoutMs: number, match?: (e: ActorEvent) => boolean): Promise<ActorEvent[]> {
    const pick = () => { const all = this.since(afterId); return match ? all.filter(match) : all; };
    let found = pick();
    if (found.length || timeoutMs <= 0) return found;
    await new Promise<void>((resolve) => {
      const check = () => {
        found = pick();
        if (found.length) done();
      };
      const done = () => { clearTimeout(timer); this.waiters.delete(check); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(check);
    });
    return found;
  }
}
