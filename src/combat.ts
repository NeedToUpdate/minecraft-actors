// Melee engagement shared by the hunt routine and the threat controller.
import type { ExecutionBackend } from './backend/types.ts';
import type { Clock } from './core/clock.ts';
import { throwIfAborted } from './core/errors.ts';

const SWING_INTERVAL_MS = 650;   // sword cooldown; faster swings do little damage
const MELEE_RANGE = 3;

/**
 * What an actor does when a player hits it. The timid (-10) never hit a player and the meek get away; everyone
 * else hits back while it has the health for it. Pure, so that the rule can be tested.
 */
export function answerToBlow(aggression: number, health: number, fleeAtHealth: number): 'flee' | 'fight' {
  return aggression <= MEEK || health <= fleeAtHealth ? 'flee' : 'fight';
}
const MEEK = -7;

export type EngageResult = 'gone' | 'timeout' | 'unreachable' | 'disengaged';

/**
 * Chases one entity and attacks it until it is gone (dead, despawned or out of view).
 * Bounded by timeoutMs; gives up as unreachable after repeated failed approaches. keepGoing is
 * asked before every approach and swing, so a fight that turns bad is broken off at once.
 */
export async function engage(
  backend: ExecutionBackend, clock: Clock, entityId: number, signal: AbortSignal, timeoutMs: number,
  keepGoing: () => boolean = () => true,
): Promise<EngageResult> {
  const end = clock.now() + timeoutMs;
  let failedApproaches = 0;
  for (;;) {
    throwIfAborted(signal);
    const target = backend.entity(entityId);
    if (!target) return 'gone';
    if (clock.now() >= end) return 'timeout';
    if (!keepGoing()) return 'disengaged';
    if (target.distance > MELEE_RANGE) {
      const move = await backend.goto({ kind: 'entity', id: entityId, range: 2 }, { signal, timeoutMs: 4000 });
      if (move.arrived || move.reason === 'timeout') failedApproaches = 0;
      else if (++failedApproaches >= 3) return 'unreachable';
      continue;
    }
    // A refused swing means the target is not something that can be fought: stop rather than loop.
    if (!(await backend.attack(entityId)) && backend.entity(entityId)?.kind === 'item') return 'gone';
    await clock.sleep(SWING_INTERVAL_MS, signal);
  }
}
