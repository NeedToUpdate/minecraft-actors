// A mine's recorded stairs, made one staircase. Several actors may have cut and recorded steps for the
// same mine; followed as one list they led a walker back and forth between two shafts, digging across.
import type { Vec } from './backend/types.ts';
import type { TownMine } from './env.ts';

/** The steps that join up from the bottom, and the mouth they lead to. */
export function oneStaircase(m: TownMine): TownMine {
  if (!m.steps?.length) return m;
  const up: Vec[] = [];
  let at = m.bottom;
  for (;;) {
    const next = m.steps
      .filter((p) => p.y > at.y && Math.hypot(p.x - at.x, p.z - at.z) <= (p.y - at.y) * 1.6 + 2)
      .sort((a, b) => (a.y - b.y) + Math.hypot(a.x - at.x, a.z - at.z) - Math.hypot(b.x - at.x, b.z - at.z))[0];
    if (!next) break;
    up.push(next);
    at = next;
  }
  if (!up.length) return m;
  const top = up.at(-1)!;
  const rise = Math.max(0, m.entrance.y - top.y);
  if (Math.hypot(m.entrance.x - top.x, m.entrance.z - top.z) <= rise * 1.6 + 4) return { ...m, steps: up.reverse() };
  // The mouth on record belongs to another shaft: this staircase comes out further along its own line.
  const below = up.at(-2) ?? m.bottom;
  const run = Math.max(1, Math.hypot(top.x - below.x, top.z - below.z));
  const entrance = { x: Math.round(top.x + ((top.x - below.x) / run) * rise), y: m.entrance.y, z: Math.round(top.z + ((top.z - below.z) / run) * rise) };
  return { ...m, entrance, steps: up.reverse() };
}
