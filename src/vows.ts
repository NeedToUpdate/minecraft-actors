// A vow: what an actor was persuaded to do by a person. It is kept to the end (the owner's rule, 2026-12-01).
export interface VowStep { routine: string; params: Record<string, unknown> }
export interface Vow {
  id: number; from: string; said: string; at: number;
  /** What to design and raise, when the promise is to build something. */
  make: string | null;
  design: string | null;
  steps: VowStep[];
  step: number;
  task: string | null;
  tries: number;
  nextAt: number;
}

/** Jobs over in a moment, that mean little when done again and again: tried a few times and then let be. */
const PASSING = new Set(['fight', 'brawl', 'scuffle', 'give', 'say', 'follow', 'pick_up']);

/** What becomes of a vow whose job has ended. A job done moves it on; one that failed is done again, later each time. */
export function afterJob(vow: Vow, state: string, now: number, evidence: Record<string, unknown> | undefined): Vow | 'kept' | 'let_be' {
  const step = vow.steps[vow.step]!;
  if (state === 'completed') return vow.step + 1 >= vow.steps.length ? 'kept' : { ...vow, step: vow.step + 1, task: null, tries: 0, nextAt: now };
  if (PASSING.has(step.routine) && vow.tries >= 3) return 'let_be';
  // What has been delivered stays delivered, whatever happens to the one who carries it.
  const steps = vow.steps.map((s, i) => (i === vow.step && typeof evidence?.delivered === 'number' ? { ...s, params: { ...s.params, done: evidence.delivered } } : s));
  return { ...vow, steps, task: null, nextAt: now + Math.min(vow.tries, 10) * 60_000 };
}
