// Work on the town as a whole: where it lies, and a wall round it. The town is whatever the shared
// registers say has been claimed or built: homes, buildings and plots.
import type { Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorEnv, ActorRoutine } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { claimsGround, isWorldGenerated } from '../gamedata.ts';
import { MINUTE, Params, approach, blocked, completed, findSites, fmt, held, slices, surfaceBlock, travelTo, treeKind, topOfColumn } from './helpers.ts';
import { reach, shortfalls } from './supplies.ts';
import type { Supply } from './supplies.ts';

export interface Bounds { minX: number; maxX: number; minZ: number; maxZ: number; y: number }

/** Small pieces that adorn a town without marking how far it reaches. */
const ORNAMENTS = new Set(['lamp-post', 'flower-bed', 'stone-bench', 'garden-gate', 'watch-cairn']);

/** How far from the middle of its homes, works and plots a thing may stand and still be part of the town. */
const TOWN_REACH = 96;

/** The rectangle that holds every home, building and plot of the town, widened by a margin. Null when nothing stands yet. */
export function townBounds(env: Pick<ActorEnv, 'townHomes' | 'townBuildings' | 'townPlots'>, margin: number): Bounds | null {
  const points: Vec[] = [];
  for (const home of Object.values(env.townHomes())) points.push(home.origin ?? home, { x: (home.origin ?? home).x + 8, y: home.y, z: (home.origin ?? home).z + 8 });
  for (const b of env.townBuildings()) if (b.design !== 'road' && b.design !== WALL && !ORNAMENTS.has(b.design)) points.push(b.origin, { x: b.origin.x + 8, y: b.origin.y, z: b.origin.z + 6 });
  for (const plot of Object.values(env.townPlots())) points.push(plot.from, plot.to);
  if (!points.length) return null;
  // The town is what lies together: a plot or a pen dug far out on its own does not stretch the town to reach it.
  const mid = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
  const centre = { x: mid(points.map((p) => p.x)), z: mid(points.map((p) => p.z)) };
  const together = points.filter((p) => Math.hypot(p.x - centre.x, p.z - centre.z) <= TOWN_REACH);
  points.length = 0;
  points.push(...together);
  const xs = points.map((p) => p.x);
  const zs = points.map((p) => p.z);
  const ys = points.map((p) => p.y).sort((a, b) => a - b);
  return { minX: Math.min(...xs) - margin, maxX: Math.max(...xs) + margin, minZ: Math.min(...zs) - margin, maxZ: Math.max(...zs) + margin, y: ys[Math.floor(ys.length / 2)]! };
}

// ---- town_wall

const WALL = 'town-wall';
interface WallParams { material: string; margin: number }
const WALL_HELP = '{material?: "cobblestone_wall" (any wall or fence you can make), margin?: 8 (blocks beyond the outermost house or plot)}. Run it again to carry on where it stopped: it lays as much as the material you carry allows.';
const GATE_HALF = 1; // a gap three wide in the middle of each side

export function townWallRoutine(game: GameData): ActorRoutine<WallParams> {
  return {
    name: 'town_wall',
    summary: 'Build a wall round the whole town, following the ground, with a gap for a gate in the middle of each side. Monsters cannot climb or jump a wall or fence, so with the lamps it makes the town a safe place at night.',
    params: WALL_HELP,
    parse(raw) {
      const p = new Params('town_wall', WALL_HELP, raw ?? {});
      const material = p.string('material', 'cobblestone_wall');
      if (!/(_wall|_fence)$/.test(material) || !game.isBlock(material)) throw p.error(`"${material}" is not a wall or fence block`);
      return { material, margin: p.number('margin', { min: 3, max: 24, fallback: 8 }) };
    },
    goal: (p) => `building the town wall in ${p.material}`,
    until: () => 'every open square of the town\'s edge carries a wall, but for the gates',
    deadlineMs: () => 60 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const b = townBounds(ctx.env, p.margin);
      if (!b) return blocked('there is no town to wall in yet', 'Homes and buildings come first; the wall goes round them.');
      const midX = Math.round((b.minX + b.maxX) / 2);
      const midZ = Math.round((b.minZ + b.maxZ) / 2);
      const edge: { x: number; z: number }[] = [];
      for (let x = b.minX; x <= b.maxX; x++) if (Math.abs(x - midX) > GATE_HALF) edge.push({ x, z: b.minZ }, { x, z: b.maxZ });
      for (let z = b.minZ + 1; z < b.maxZ; z++) if (Math.abs(z - midZ) > GATE_HALF) edge.push({ x: b.minX, z }, { x: b.maxX, z });
      // Walk the edge in order round the rectangle, so the builder is not sent back and forth across the town.
      const angle = (q: { x: number; z: number }) => Math.atan2(q.z - midZ, q.x - midX);
      edge.sort((u, v) => angle(u) - angle(v));

      const state = (q: { x: number; z: number }) => {
        // The wall follows the land as it is, hill and hollow: the top of each column, not ground looked for near one height.
        const topY = topOfColumn(backend, q.x, q.z);
        const ground = topY === null ? null : { name: backend.blockName({ x: q.x, y: topY, z: q.z }) ?? '', y: topY };
        if (!ground) return { kind: 'unseen' as const };
        // Where the edge crosses a ravine or a place someone fell to their death, the wall leaves a gap: a
        // builder sent to the bottom of a ravine to set one piece of wall does not come back.
        if (backend.hazards().some((h) => Math.hypot(h.x - q.x, h.z - q.z) <= 14)) return { kind: 'skip' as const };
        const beside = [[4, 0], [-4, 0], [0, 4], [0, -4]].map(([dx, dz]) => topOfColumn(backend, q.x + dx!, q.z + dz!)).filter((y): y is number => y !== null);
        if (beside.some((y) => y - ground.y >= 8)) return { kind: 'skip' as const };
        const top = { x: q.x, y: ground.y + 1, z: q.z };
        if (ground.name === p.material || backend.blockName(top) === p.material) return { kind: 'done' as const };
        if (/^(water|lava)$/.test(ground.name) || /_leaves$|_log$/.test(ground.name)) return { kind: 'skip' as const };
        // Nor on the shore: where the edge runs into a river the wall stops two squares short, and its builder stays out of the water.
        const wet = (x: number, z: number) => { const y = topOfColumn(backend, x, z); return y !== null && /^(water|lava)$/.test(backend.blockName({ x, y, z }) ?? ''); };
        if ([[2, 0], [-2, 0], [0, 2], [0, -2]].some(([dx, dz]) => wet(q.x + dx!, q.z + dz!))) return { kind: 'skip' as const };
        if (!/^(air|cave_air|short_grass|tall_grass|fern|dandelion|poppy)$/.test(backend.blockName(top) ?? '')) return { kind: 'skip' as const };
        return { kind: 'open' as const, top, ground: { x: q.x, y: ground.y, z: q.z } };
      };
      if (Math.hypot(midX - backend.position().x, midZ - backend.position().z) > 96) {
        const walk = await travelTo(backend, midX, midZ, 8, ctx.signal, 6 * MINUTE);
        if (!walk.arrived) return blocked(`could not reach the town at ${midX}, ${midZ}: ${walk.reason}`, 'Walk there with go_to, then start the wall again.', { pos: walk.pos });
      }
      // A square too far off to see is still to do: it is walked up to and looked at when its turn comes.
      // Counted a slice at a time: the edge is hundreds of squares, each a look down several columns, and done
      // in one go it held the thread for up to twenty-eight seconds.
      const open = async () => {
        const turn = slices();
        let n = 0;
        for (const q of edge) {
          if (turn.due()) await turn.rest();
          const k = state(q).kind;
          if (k === 'open' || k === 'unseen') n += 1;
        }
        return n;
      };
      const stone: Supply = { what: p.material, left: () => held(backend, [p.material]), perBlock: 1 };
      const todo = await open();
      const lacking = shortfalls([stone], todo);
      const tally = { laid: 0, unreachable: 0 };
      // Two builders on one wall each start with the stretch nearest to them.
      const me = backend.position();
      const nearest = edge.reduce((best, q, i) => (Math.hypot(q.x - me.x, q.z - me.z) < Math.hypot(edge[best]!.x - me.x, edge[best]!.z - me.z) ? i : best), 0);
      const round = [...edge.slice(nearest), ...edge.slice(0, nearest)];
      // A long wall takes more stone than one pack holds: when it runs out, more is made and the round carries on.
      for (let load = 0; load < 8; load++) {
        const left = await open();
        if (!left) break;
        if (stone.left() < Math.min(left, 32)) await ctx.child('prepare', { items: { [p.material]: Math.min(left, 128) } });
        if (stone.left() < 1) break;
        const before = tally.laid;
      const turn = slices();
      for (const q of round) {
        throwIfAborted(ctx.signal);
        if (turn.due()) await turn.rest();
        if (reach([stone]).blocks < 1) break;
        let s = state(q);
        if (s.kind === 'unseen') { await travelTo(backend, q.x, q.z, 24, ctx.signal, 2 * MINUTE); s = state(q); }
        if (s.kind !== 'open') continue;
        if (!(await backend.goto({ kind: 'reach', pos: s.ground }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) { tally.unreachable += 1; continue; }
        if (backend.blockName(s.top) !== 'air' && backend.blockName(s.top) !== 'cave_air') await backend.dig(s.top, ctx.signal);
        const put = await backend.place(p.material, s.top, ctx.signal);
        if (put.placed && !put.already) tally.laid += 1; else tally.unreachable += 1;
      }
        if (tally.laid === before) break;
      }
      const left = await open();
      const evidence = {
        town: { from: { x: b.minX, z: b.minZ }, to: { x: b.maxX, z: b.maxZ } }, gates: [{ x: midX, z: b.minZ }, { x: midX, z: b.maxZ }, { x: b.minX, z: midZ }, { x: b.maxX, z: midZ }],
        edge_squares: edge.length, ...tally, still_open: left, [`${p.material}_left`]: stone.left(), ...(lacking.length ? { short_of_at_the_start: lacking } : {}),
      };
      if (!left) {
        ctx.env.recordBuilding(WALL, { x: b.minX, y: b.y, z: b.minZ });
        return completed(`the town wall is complete: ${edge.length} squares round the town, with a gate in each side`, evidence);
      }
      if (!tally.laid) return blocked(`none of the wall could be laid; ${left} squares are still open`, `Carry ${p.material} (six cobblestone make six) and run town_wall again.`, evidence);
      return blocked(`laid ${tally.laid} squares of wall; ${left} are still open`, `Run town_wall again with more ${p.material}: it carries on from where this stopped.`, evidence);
    },
  };
}

// ---- tidy

/** What actors leave lying about: the loose blocks they climb and bridge with. */
const STONE_LITTER = new Set(['cobblestone', 'cobbled_deepslate', 'netherrack']);
const EARTH_LITTER = new Set(['dirt', 'coarse_dirt']);
const SOIL = /^(grass_block|dirt|coarse_dirt|podzol|dirt_path|sand|farmland)$/;
const NOTHING = /^(air|cave_air|short_grass|tall_grass|fern|large_fern|dead_bush|bush|snow|leaf_litter|wildflowers|pink_petals|dandelion|poppy|.+_tulip|vine)$/;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** A clump of loose stone this big is somebody's wall, not litter. */
const CLUMP_AT_MOST = 40;
/** Pits deeper than this are shafts and cellars: left alone. */
const PIT_AT_MOST = 2;
const TIDY_AT_MOST = 150;

type StrayKind = 'sticking_up' | 'set_in_the_ground' | 'pit';
/** fill is how many blocks of earth a pit takes. */
interface Stray { pos: Vec; block: string; kind: StrayKind; fill?: number }
interface Box { minX: number; maxX: number; minZ: number; maxZ: number }

/** Ground that belongs to something: every home and recorded work with a little room round it, and every plot. */
export function keptGround(env: ActorEnv): Box[] {
  const sizeOf = (design: string | undefined) => {
    try { return design ? env.schematics.load(design).file.size : null; } catch { return null; }
  };
  const box = (origin: Vec, size: { x: number; z: number } | null, room: number): Box =>
    ({ minX: origin.x - room, maxX: origin.x + (size?.x ?? 9) - 1 + room, minZ: origin.z - room, maxZ: origin.z + (size?.z ?? 9) - 1 + room });
  const kept: Box[] = [];
  for (const home of Object.values(env.townHomes())) kept.push(box(home.origin ?? home, sizeOf(home.schematic), 2));
  for (const b of env.townBuildings()) if (b.design !== 'road' && b.design !== WALL) kept.push(box(b.origin, sizeOf(b.design) ?? (b.design === 'water-pool' ? { x: 2, z: 2 } : null), 2));
  for (const s of env.sites()) kept.push(box(s.origin, s.size, 2));
  for (const plot of Object.values(env.townPlots())) kept.push({ minX: Math.min(plot.from.x, plot.to.x) - 1, maxX: Math.max(plot.from.x, plot.to.x) + 1, minZ: Math.min(plot.from.z, plot.to.z) - 1, maxZ: Math.max(plot.from.z, plot.to.z) + 1 });
  return kept;
}

/** True when a square lies on or right beside a recorded road. */
function onRoad(env: ActorEnv, x: number, z: number): boolean {
  return env.townBuildings().some((b) => {
    if (b.design !== 'road' || !b.to) return false;
    const [ax, az, bx, bz] = [b.origin.x, b.origin.z, b.to.x, b.to.z];
    const len2 = (bx - ax) ** 2 + (bz - az) ** 2;
    const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / len2)) : 0;
    return Math.hypot(x - (ax + t * (bx - ax)), z - (az + t * (bz - az))) <= (b.width ?? 2) + 1;
  });
}

/**
 * What spoils the look of the town within view. Three kinds:
 * - loose stone (cobblestone, cobbled deepslate, netherrack) in small clumps: every block of a clump
 *   that stands in the open is taken away, and one set flush into soil is swapped for earth;
 * - earth standing up out of the ground: a bump with three sides in the air, or a pillar;
 * - small pits, three sides of which are higher: filled with earth.
 * Nothing on kept ground, nothing touching anything made, no clump big enough to be a wall.
 */
async function strays(env: ActorEnv, town: Bounds, radius: number): Promise<Stray[]> {
  const { backend } = env;
  const turn = slices();
  const me = backend.position();
  const name = (x: number, y: number, z: number) => backend.blockName({ x, y, z });
  const tops = new Map<string, { name: string; y: number } | null>();
  const top = (x: number, z: number) => {
    const key = `${x},${z}`;
    if (!tops.has(key)) {
      const found = surfaceBlock(backend, x, z, town.y + 8);
      const open = found && (backend.blockAt({ x, y: found.y + 1, z })?.sky_light ?? 0) >= 14;
      tops.set(key, open ? found : null);
    }
    return tops.get(key)!;
  };
  const keptBoxes = keptGround(env);
  const kept = (x: number, z: number) => keptBoxes.some((k) => x >= k.minX && x <= k.maxX && z >= k.minZ && z <= k.maxZ);
  const made = (n: string | null) => n !== null && !NOTHING.test(n) && !STONE_LITTER.has(n) && n !== 'dirt_path' && n !== 'farmland' && !n.endsWith('_leaves') && !n.endsWith('_log') && !isWorldGenerated(n);
  const touchesMade = (x: number, y: number, z: number) => {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -1; dz <= 1; dz++) if (made(name(x + dx, y + dy, z + dz))) return true;
    return false;
  };
  const found: Stray[] = [];
  const inClump = new Set<string>();
  for (let x = Math.max(town.minX, Math.floor(me.x) - radius); x <= Math.min(town.maxX, Math.floor(me.x) + radius); x++) {
    for (let z = Math.max(town.minZ, Math.floor(me.z) - radius); z <= Math.min(town.maxZ, Math.floor(me.z) + radius); z++) {
      if (turn.due()) await turn.rest();
      const t = top(x, z);
      if (!t || kept(x, z)) continue;
      const sides = SIDES.map(([dx, dz]) => top(x + dx, z + dz));
      if (sides.some((side) => !side)) continue;

      if (STONE_LITTER.has(t.name)) {
        if (inClump.has(`${x},${t.y},${z}`)) continue;
        // The whole clump this block belongs to, joined face, edge or corner.
        const clump: Vec[] = [];
        const queue: Vec[] = [{ x, y: t.y, z }];
        inClump.add(`${x},${t.y},${z}`);
        let spare = true; // false once it proves to be part of something kept or made
        while (queue.length && clump.length <= CLUMP_AT_MOST) {
          const at = queue.pop()!;
          clump.push(at);
          if (kept(at.x, at.z) || touchesMade(at.x, at.y, at.z)) spare = false;
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
            const next = { x: at.x + dx, y: at.y + dy, z: at.z + dz };
            const key = `${next.x},${next.y},${next.z}`;
            if (inClump.has(key) || !STONE_LITTER.has(name(next.x, next.y, next.z) ?? '')) continue;
            inClump.add(key);
            queue.push(next);
          }
        }
        if (!spare || clump.length > CLUMP_AT_MOST) continue;
        for (const at of clump.sort((a, b) => b.y - a.y)) {
          const open = (n: string | null) => n !== null && NOTHING.test(n);
          const standsOpen = SIDES.some(([dx, dz]) => open(name(at.x + dx, at.y, at.z + dz))) || open(name(at.x, at.y - 1, at.z));
          if (standsOpen) found.push({ pos: at, block: name(at.x, at.y, at.z)!, kind: 'sticking_up' });
          else if (open(name(at.x, at.y + 1, at.z)) && !onRoad(env, at.x, at.z)) found.push({ pos: at, block: name(at.x, at.y, at.z)!, kind: 'set_in_the_ground' });
        }
        continue;
      }

      const lower = sides.filter((side) => side!.y < t.y).length;
      const farLower = sides.filter((side) => side!.y <= t.y - 2).length;
      if ((EARTH_LITTER.has(t.name) && lower >= 3) || ((EARTH_LITTER.has(t.name) || t.name === 'grass_block') && farLower === 4)) {
        if (!touchesMade(x, t.y, z)) found.push({ pos: { x, y: t.y, z }, block: t.name, kind: 'sticking_up' });
        continue;
      }

      // A pit: at least three sides higher. It is filled to the lowest of those three.
      const rims = sides.map((side) => side!.y).sort((a, b) => b - a);
      const depth = rims[2]! - t.y;
      if (depth >= 1 && depth <= PIT_AT_MOST && (SOIL.test(t.name) || isWorldGenerated(t.name)) && !/^(water|lava)$/.test(t.name) && !onRoad(env, x, z)) {
        const wet = [[0, 0], ...SIDES].some(([dx, dz]) => { for (let dy = 0; dy <= depth + 1; dy++) if (/^(water|lava)$/.test(name(x + dx, t.y + dy, z + dz) ?? '')) return true; return false; });
        let clear = true;
        for (let dy = 1; dy <= depth + 2; dy++) if (!NOTHING.test(name(x, t.y + dy, z) ?? 'x')) clear = false;
        if (!wet && clear && !touchesMade(x, t.y + 1, z)) found.push({ pos: { x, y: t.y, z }, block: t.name, kind: 'pit', fill: depth });
      }
    }
  }
  // Bare trunks: what is left of a tree whose leaves are long gone, or a few logs left hanging. The town's living trees stay.
  for (const pos of backend.findBlocks(env.game.expand('#logs'), { radius, max: 300, exposedOnly: true })) {
    if (turn.due()) await turn.rest();
    if (pos.x < town.minX || pos.x > town.maxX || pos.z < town.minZ || pos.z > town.maxZ || kept(pos.x, pos.z)) continue;
    const log = name(pos.x, pos.y, pos.z);
    if (log && treeKind(backend, pos, log) === 'bare_trunk') found.push({ pos, block: log, kind: 'sticking_up' });
  }
  const order: StrayKind[] = ['sticking_up', 'set_in_the_ground', 'pit'];
  const far = (st: Stray) => Math.hypot(st.pos.x - me.x, st.pos.z - me.z);
  return found.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || far(a) - far(b) || b.pos.y - a.pos.y);
}

interface TidyParams { report: boolean; radius: number }
const TIDY_HELP = '{report?: false, radius?: 32}. Works on the part of the town within radius of where you stand. report: true only lists what it would do.';

export const tidy: ActorRoutine<TidyParams> = {
  name: 'tidy',
  summary: 'Clear up the town: take away the loose cobblestone, deepslate and earth that actors left standing about (clumps, bumps, climbing pillars) and the bare trunks of trees long felled, swap stone set into the soil for earth, and fill the small pits with the earth collected. Leaves homes, works, plots, roads, big walls and anything touching something made well alone.',
  params: TIDY_HELP,
  parse(raw) {
    const p = new Params('tidy', TIDY_HELP, raw ?? {});
    return { report: p.has('report') && (raw as any).report === true, radius: p.number('radius', { min: 8, max: 64, fallback: 32 }) };
  },
  goal: (p) => (p.report ? 'looking for loose blocks and pits about the town' : 'clearing loose blocks and filling pits in the town'),
  until: () => 'nothing within reach is left to clear in this part of the town',
  deadlineMs: () => 30 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const town = townBounds(ctx.env, 8);
    if (!town) return blocked('there is no town to tidy yet', 'Homes and buildings come first.');
    const me = backend.position();
    // From outside the town, or from a mine or cave under it, the actor comes up to the heart first.
    if (me.x < town.minX || me.x > town.maxX || me.z < town.minZ || me.z > town.maxZ || (backend.blockAt({ x: Math.floor(me.x), y: Math.floor(me.y) + 1, z: Math.floor(me.z) })?.sky_light ?? 15) < 14) {
      const heart = ctx.env.townView().heart!;
      const walk = await travelTo(backend, heart.x, heart.z, 12, ctx.signal, 8 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach the town: ${walk.reason}`, 'Walk there with go_to, then tidy again.', { pos: walk.pos });
    }
    const count = (items: Stray[], kind: StrayKind) => items.filter((st) => st.kind === kind).reduce<Record<string, number>>((n, st) => ({ ...n, [st.block]: (n[st.block] ?? 0) + 1 }), {});
    const first = await strays(ctx.env, town, p.radius);
    const area = { round: backend.position(), radius: p.radius };
    if (p.report) {
      return completed(first.length ? `${first.length} things to clear in this part of the town` : 'this part of the town is tidy', {
        ...area, sticking_up: count(first, 'sticking_up'), set_in_the_ground: count(first, 'set_in_the_ground'), pits: first.filter((st) => st.kind === 'pit').length,
        nearest: first.slice(0, 12).map((st) => ({ at: st.pos, block: st.block, kind: st.kind })),
      });
    }
    if (!first.length) return completed('this part of the town is tidy: nothing to clear', { ...area, removed: {}, pits_filled: 0 });
    const removed: Record<string, number> = {};
    const left = { out_of_reach: 0, would_not_dig: 0, needs_a_pickaxe: 0, no_earth: 0 };
    const given = new Set<string>(); // tried and failed: not tried again in this job
    let swapped = 0;
    let filled = 0;
    let handled = 0;
    // Clearing one end of a line or a trench makes the next block an end, so the list is drawn up afresh after each pass.
    for (let pass = 0; pass < 6 && handled < TIDY_AT_MOST; pass++) {
      const list = (pass === 0 ? first : await strays(ctx.env, town, p.radius)).filter((st) => !given.has(fmt(st.pos)));
      if (!list.length) break;
      let progress = 0;
      for (const stray of list) {
        throwIfAborted(ctx.signal);
        if (handled >= TIDY_AT_MOST) break;
        const fail = (why: keyof typeof left) => { left[why] += 1; given.add(fmt(stray.pos)); };
        const earth = () => held(backend, ['dirt']);
        if (stray.kind !== 'sticking_up' && earth() < (stray.fill ?? 1)) { fail('no_earth'); continue; }
        const target = stray.kind === 'pit' ? { ...stray.pos, y: stray.pos.y + 1 } : stray.pos;
        if (!(await approach(backend, target, ctx.signal, 12_000))) { fail('out_of_reach'); continue; }
        if (stray.kind === 'pit') {
          let put = 0;
          for (let dy = 1; dy <= stray.fill!; dy++) if ((await backend.place('dirt', { ...stray.pos, y: stray.pos.y + dy }, ctx.signal)).placed) put += 1;
          if (!put) { fail('out_of_reach'); continue; }
          filled += 1;
        } else {
          const dug = await backend.dig(stray.pos, ctx.signal);
          if (!dug.dug) { fail(dug.reason === 'missing_tool' ? 'needs_a_pickaxe' : 'would_not_dig'); continue; }
          removed[dug.block] = (removed[dug.block] ?? 0) + 1;
          if (stray.kind === 'set_in_the_ground' && (await backend.place('dirt', stray.pos, ctx.signal)).placed) swapped += 1;
        }
        progress += 1;
        if (++handled % 8 === 0) {
          await backend.collectDrops({ radius: 6, signal: ctx.signal, timeoutMs: 4000 });
          ctx.save({ handled });
        }
      }
      await backend.collectDrops({ radius: 6, signal: ctx.signal, timeoutMs: 4000 });
      if (!progress) break;
    }
    const cleared = Object.values(removed).reduce((a, b) => a + b, 0);
    const after = await strays(ctx.env, town, p.radius);
    const evidence = { ...area, removed, swapped_for_earth: swapped, pits_filled: filled, found_at_the_start: first.length, still_there: { sticking_up: count(after, 'sticking_up'), set_in_the_ground: count(after, 'set_in_the_ground'), pits: after.filter((st) => st.kind === 'pit').length }, could_not: left, carrying: { dirt: held(backend, ['dirt']), cobblestone: held(backend, ['cobblestone']), cobbled_deepslate: held(backend, ['cobbled_deepslate']) } };
    if (!cleared && !filled) return blocked(`found ${first.length} things to clear but could do none`, left.needs_a_pickaxe ? 'Loose stone needs a pickaxe: gear_up {} gets you one, then tidy again.' : left.no_earth ? 'Carry some dirt for the pits and for stone set into the ground, then tidy again.' : 'They are out of reach from the ground. Say where they are so someone can deal with them.', evidence);
    return completed(`cleared ${cleared} loose blocks and filled ${filled} pits; ${after.length} things still to do in this part of the town`, { ...evidence, next: after.length ? 'Run tidy again here (it works in passes), or from another part of the town. The stone collected is good for building: put spare in the shared chest.' : 'Move to another part of the town and tidy there.' });
  },
};

// ---- town_build

interface TownBuildParams { from: string[] | null ; design: string | null }
const TOWN_BUILD_HELP = '{from?: ["lamp-post", "flower-bed", ...], design?: "a-design-of-your-own" (build exactly this design, whether or not the town\'s list has it)}. Builds the first thing on the town\'s list of what it still lacks (status lists it), choosing level ground near the heart of the town. from narrows the choice to the designs you name.';

export const townBuild: ActorRoutine<TownBuildParams> = {
  name: 'town_build',
  summary: 'Build the next thing the town lacks: picks it from the town\'s list, finds level free ground near the heart of the town and builds it there from its design, obtaining the materials.',
  params: TOWN_BUILD_HELP,
  parse(raw) {
    const p = new Params('town_build', TOWN_BUILD_HELP, raw ?? {});
    return { from: p.names('from', 'from') ?? null, design: p.has('design') ? p.string('design') : null };
  },
  goal: (p) => `building what the town lacks${p.from ? ` (${p.from.join(', ')})` : ''}`,
  until: () => 'the chosen design stands complete',
  deadlineMs: () => 260 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const view = ctx.env.townView();
    if (!view.heart) return blocked('there is no town yet', 'Claim or build a home first: the first one starts the town.');
    // "lamp-post (2 of 6)" names the design lamp-post.
    const lacking = p.design ? [p.design] : view.missing.map((m) => m.split(' ')[0]!);
    const design = lacking.find((name) => {
      if (p.from && !p.from.includes(name)) return false;
      try { ctx.env.schematics.load(name); return true; } catch { return false; } // roads, walls and pools have jobs of their own
    });
    if (!design) return blocked(p.from ? `the town lacks none of ${p.from.join(', ')}` : 'nothing on the town\'s list is left to build from a design', `Still lacking: ${view.missing.join(', ') || 'nothing'}. Roads, the wall and the pool have their own jobs (road, town_wall, water_pool); or design something new with save_schematic.`, { missing: view.missing });
    const size = ctx.env.schematics.load(design).file.size;
    // A design begun before is carried on where it stands.
    const begun = p.design ? ctx.env.siteOf(p.design) : null;
    if (begun) {
      const on = await ctx.child('build', { schematic: design, ...begun });
      return { ...on, summary: `${design} at ${fmt(begun)}: ${on.summary}`, evidence: { ...(on.evidence ?? {}), design, at: begun } };
    }
    const walk = await travelTo(backend, view.heart.x, view.heart.z, 24, ctx.signal, 8 * MINUTE);
    if (!walk.arrived) return blocked(`could not reach the heart of the town: ${walk.reason}`, 'Walk there with go_to, then try again.', { pos: walk.pos });
    // A small piece (a lamp, a bench, a bed of flowers) belongs in among the houses, beside a street.
    if (size.x <= 3 && size.z <= 3) {
      const spot = await spotInTown(ctx.env, design, size, view.heart);
      if (!spot) return blocked(`no free spot for a ${design} within ${SPOT_WITHIN} blocks of the heart of the town`, 'Pick a spot yourself and build {schematic, x, y, z}.', { design, size });
      ctx.save({ design, at: spot });
      const made = await ctx.child('build', { schematic: design, x: spot.x, y: spot.y, z: spot.z });
      return { ...made, summary: `${design} at ${fmt(spot)}: ${made.summary}`, evidence: { ...(made.evidence ?? {}), design, at: spot } };
    }
    const kept = keptGround(ctx.env);
    const clear = (x0: number, z0: number) => !kept.some((k) => x0 <= k.maxX && x0 + size.x - 1 >= k.minX && z0 <= k.maxZ && z0 + size.z - 1 >= k.minZ) && !onRoad(ctx.env, x0 + Math.floor(size.x / 2), z0 + Math.floor(size.z / 2));
    const site = (await findSites(backend, backend.position(), size.x, size.z, 64, 1)).filter((st) => clear(st.origin.x, st.origin.z))
      .sort((a, b) => Math.hypot(a.origin.x - view.heart!.x, a.origin.z - view.heart!.z) - Math.hypot(b.origin.x - view.heart!.x, b.origin.z - view.heart!.z))[0];
    if (!site) return blocked(`no level free ground for a ${design} (${size.x} by ${size.z}) within 64 blocks of the heart of the town`, 'Pick a spot yourself with find_site from the edge of town, then build {schematic, x, y, z}.', { design, size });
    ctx.save({ design, at: site.origin });
    if (p.design) ctx.env.reserveSite(design, site.origin, size);
    const out = await ctx.child('build', { schematic: design, x: site.origin.x, y: site.origin.y, z: site.origin.z });
    return { ...out, summary: `${design} at ${fmt(site.origin)}: ${out.summary}`, evidence: { ...(out.evidence ?? {}), design, at: site.origin } };
  },
};

const SPOT_WITHIN = 44;
const SPOT_APART = 7; // two of the same small piece are not set closer than this
const TURF = /^(grass_block|dirt|coarse_dirt|podzol)$/;

/**
 * A place for a small piece inside the town: level turf open to the sky, clear of kept ground, of
 * roads and of anything that is someone's, not crowding another of its kind, and beside a street
 * when one is near. Looked for in rings outward from the heart, so the middle of the town fills first.
 */
async function spotInTown(env: ActorEnv, design: string, size: { x: number; z: number }, heart: { x: number; z: number }): Promise<Vec | null> {
  const { backend } = env;
  const turn = slices();
  const near = backend.position().y;
  const kept = keptGround(env);
  const same = env.townBuildings().filter((b) => b.design === design).map((b) => b.origin);
  const good: { at: Vec; street: boolean }[] = [];
  for (let r = 5; r <= SPOT_WITHIN && good.length < 12; r += 3) {
    for (let k = 0; k < Math.max(8, Math.floor(r * 1.5)); k++) {
      if (turn.due()) await turn.rest();
      const angle = (k / Math.max(8, Math.floor(r * 1.5))) * Math.PI * 2;
      const x0 = Math.floor(heart.x + Math.cos(angle) * r);
      const z0 = Math.floor(heart.z + Math.sin(angle) * r);
      if (same.some((o) => Math.hypot(o.x - x0, o.z - z0) < SPOT_APART) || good.some((g) => Math.hypot(g.at.x - x0, g.at.z - z0) < SPOT_APART)) continue;
      if (kept.some((b) => x0 + size.x - 1 >= b.minX && x0 <= b.maxX && z0 + size.z - 1 >= b.minZ && z0 <= b.maxZ)) continue;
      const first = surfaceBlock(backend, x0, z0, near);
      if (!first || !TURF.test(first.name)) continue;
      let ok = true;
      let street = false;
      for (let dx = -1; dx <= size.x && ok; dx++) for (let dz = -1; dz <= size.z && ok; dz++) {
        const inside = dx >= 0 && dx < size.x && dz >= 0 && dz < size.z;
        const top = surfaceBlock(backend, x0 + dx, z0 + dz, first.y + 2);
        if (!top) { ok = false; break; }
        if (top.name === 'dirt_path') { street = true; if (inside) ok = false; continue; }
        if (inside && (top.y !== first.y || !TURF.test(top.name) || (backend.blockAt({ x: x0 + dx, y: top.y + 1, z: z0 + dz })?.sky_light ?? 0) < 14)) ok = false;
        // Nothing that is someone's right beside it: not against a wall, not in a doorway, not in a field.
        for (let dy = 0; dy <= 2 && ok; dy++) { const n = backend.blockName({ x: x0 + dx, y: first.y + dy, z: z0 + dz }) ?? ''; if (n === 'farmland' || claimsGround(n)) ok = false; }
      }
      if (ok) good.push({ at: { x: x0, y: first.y + 1, z: z0 }, street });
    }
  }
  return (good.find((g) => g.street) ?? good[0])?.at ?? null;
}

// ---- settle

/** The house designs, plainest first. Each actor takes one nobody in the town has built yet where it can. */
const HOUSES = ['lodge', 'cherry-lodge', 'oak-tiny-hut', 'spruce-tiny-hut', 'birch-tiny-hut', 'acacia-tiny-hut', 'cherry-tiny-hut', 'tiny-hut'];

interface FurnishParams { schematic: string; origin: Vec }
/** A torch indoors is counted on for this many steps: walls and corners eat the rest of its reach. */
const ROOM_LIGHT = 7;

/** A house is not finished until it has a crafting table and light on every square of floor: monsters appear in the dark of it (the owner's rule). */
export const furnish: ActorRoutine<FurnishParams> = {
  name: 'furnish',
  summary: 'Make a finished house fit to live in: sets a crafting table inside if it has none, and torches so that no square of its floor is dark enough for monsters. Runs by itself on the houses you have built.',
  params: '{schematic: "lodge", x, y, z} (the design and its lowest north-west corner)',
  parse(raw) {
    const p = new Params('furnish', '{schematic, x, y, z}', raw);
    return { schematic: p.string('schematic'), origin: p.pos() };
  },
  goal: (p) => `lighting and furnishing the ${p.schematic} at ${fmt(p.origin)}`,
  until: () => 'a crafting table stands inside and every square of floor is lit',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const { file, targets } = ctx.env.schematics.load(p.schematic);
    const at = (v: Vec): Vec => ({ x: p.origin.x + v.x, y: p.origin.y + v.y, z: p.origin.z + v.z });
    const key = (v: Vec) => `${v.x},${v.y},${v.z}`;
    const walk = await backend.goto({ kind: 'near', pos: { x: p.origin.x + Math.floor(file.size.x / 2), y: p.origin.y, z: p.origin.z + file.size.z }, range: 6 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
    if (!walk.arrived) return blocked(`could not reach the ${p.schematic} at ${fmt(p.origin)}: ${walk.detail ?? walk.reason}`, 'Try again from nearer.', { pos: walk.pos });
    const set = new Map(targets.filter((t) => t.block !== 'air').map((t) => [key(t.offset), t.block]));
    const PASS = /torch$|lantern$|_carpet$|^air$/;
    // Floor indoors: something of the house to stand on, room to stand, and something of the house overhead.
    const floor: Vec[] = [];
    for (let x = 0; x < file.size.x; x++) for (let z = 0; z < file.size.z; z++) for (let y = 0; y < file.size.y; y++) {
      const here = set.get(key({ x, y, z }));
      const under = set.get(key({ x, y: y - 1, z }));
      let roofed = false;
      for (let up = y + 1; up < file.size.y; up++) { const b = set.get(key({ x, y: up, z })); if (b && !PASS.test(b)) { roofed = true; break; } }
      const ground = y === 0 || (under !== undefined && !PASS.test(under) && !/_door$|_fence$|_wall$|_pane$/.test(under));
      if ((!here || PASS.test(here)) && ground && roofed && !set.get(key({ x, y: y + 1, z }))?.match(/_planks$|_log$|stone|glass$/)) floor.push(at({ x, y, z }));
    }
    const doors = targets.filter((t) => t.block.endsWith('_door')).map((t) => at(t.offset));
    const byDoor = (v: Vec) => doors.some((d) => Math.abs(d.x - v.x) + Math.abs(d.z - v.z) <= 1 && Math.abs(d.y - v.y) <= 1);
    const airy = (v: Vec) => /^(air|cave_air)$/.test(backend.blockName(v) ?? '');
    const walled = (v: Vec) => [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => !airy({ x: v.x + dx!, y: v.y, z: v.z + dz! })).length;
    const steps = (a: Vec, b: Vec) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
    const inside = (v: Vec) => v.x >= p.origin.x - 1 && v.x <= p.origin.x + file.size.x && v.z >= p.origin.z - 1 && v.z <= p.origin.z + file.size.z && v.y >= p.origin.y - 1 && v.y <= p.origin.y + file.size.y;
    const standing = (names: string[]) => backend.findBlocks(names, { radius: 32, max: 400, exposedOnly: false }).filter(inside);
    // Torches first planned against what is there, the squares with a wall beside them preferred.
    const lights = standing(['torch', 'wall_torch', 'lantern']);
    const planned: Vec[] = [];
    const spots = floor.filter((v) => airy(v) && !byDoor(v)).sort((a, b) => walled(b) - walled(a));
    for (const v of floor) {
      if ([...lights, ...planned].some((l) => steps(l, v) <= ROOM_LIGHT)) continue;
      const spot = spots.find((c) => steps(c, v) <= 3 && !planned.some((q) => key(q) === key(c)));
      if (spot) planned.push(spot);
    }
    const needsTable = standing(['crafting_table']).length === 0;
    if (!planned.length && !needsTable) return completed('already lit, with a crafting table', { floor_squares: floor.length, lights: lights.length });
    if (planned.length && held(backend, ['torch']) < planned.length) await ctx.child('prepare', { items: { torch: planned.length } });
    if (needsTable && held(backend, ['crafting_table']) < 1) await ctx.child('prepare', { items: { crafting_table: 1 } });
    let torches = 0;
    let table = false;
    for (const spot of planned) {
      throwIfAborted(ctx.signal);
      if (!held(backend, ['torch'])) break;
      if ((await backend.goto({ kind: 'near', pos: spot, range: 2 }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived && (await backend.place('torch', spot, ctx.signal)).placed) torches += 1;
    }
    if (needsTable && held(backend, ['crafting_table'])) {
      for (const spot of spots.filter((v) => airy(v)).slice(0, 4)) {
        if ((await backend.goto({ kind: 'near', pos: spot, range: 2 }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived && (await backend.place('crafting_table', spot, ctx.signal)).placed) { table = true; break; }
      }
    }
    const evidence = { floor_squares: floor.length, torches_set: torches, torches_wanted: planned.length, crafting_table: needsTable ? (table ? 'set' : 'still lacking') : 'already there' };
    if (torches < planned.length || (needsTable && !table)) return blocked(`${p.schematic}: ${torches} of ${planned.length} torches set${needsTable ? `, crafting table ${table ? 'set' : 'still lacking'}` : ''}`, 'Carry torches (coal or charcoal and sticks) and a crafting table, then furnish again.', evidence);
    return completed(`${p.schematic} lit and furnished: ${torches} torches${table ? ' and a crafting table' : ''}`, evidence);
  },
};

/** Fills in what this actor dug out of the land and left open to the sky. */
export const coverHoles: ActorRoutine<Record<string, never>> = {
  name: 'cover_holes',
  summary: 'Fill in the holes you yourself dug in the surface near here, with earth you carry (or stone below and earth on top). It runs by itself when you are back on the surface beside one.',
  params: '{}',
  parse: () => ({}),
  goal: () => 'covering up my own holes in the ground',
  until: () => 'no hole of mine near here is open to the sky',
  deadlineMs: () => 8 * MINUTE,
  async run(ctx) {
    const { backend } = ctx.env;
    const AIRY = /^(air|cave_air|short_grass|snow)$/;
    const solid = (p: Vec) => !AIRY.test(backend.blockName(p) ?? 'air') && !/^(water|lava|torch|wall_torch)$/.test(backend.blockName(p) ?? '');
    const sides = (p: Vec) => [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => solid({ x: p.x + dx!, y: p.y, z: p.z + dz! })).length;
    const tally = { filled: 0, out_of_reach: 0 };
    const settled: Vec[] = [];
    const me = backend.position();
    const near = ctx.env.myHoles().filter((p) => Math.hypot(p.x - me.x, p.z - me.z) <= 32).sort((a, b) => a.y - b.y);
    let short = false;
    for (const p of near) {
      throwIfAborted(ctx.signal);
      if (!AIRY.test(backend.blockName(p) ?? '')) { settled.push(p); continue; } // filled or built on since
      // A hole has ground on most sides; a bank dug level with what is beside it is not one.
      if (sides(p) < 2 || !solid({ x: p.x, y: p.y - 1, z: p.z })) { if (sides(p) < 2) settled.push(p); continue; }
      const inv = backend.inventory();
      const top = !solid({ x: p.x, y: p.y + 1, z: p.z });
      const fill = (top ? ['dirt', 'coarse_dirt', 'cobblestone', 'stone', 'andesite', 'diorite', 'granite'] : ['cobblestone', 'andesite', 'diorite', 'granite', 'dirt', 'cobbled_deepslate']).find((n) => (inv[n] ?? 0) > 0);
      if (!fill) { short = true; break; }
      if (!(await backend.goto({ kind: 'reach', pos: p }, { signal: ctx.signal, timeoutMs: 20_000 })).arrived) { tally.out_of_reach += 1; continue; }
      const at = backend.position();
      if (Math.floor(at.x) === p.x && Math.floor(at.z) === p.z) await backend.goto({ kind: 'near', pos: { x: p.x + 2, y: Math.ceil(at.y), z: p.z }, range: 1 }, { signal: ctx.signal, timeoutMs: 10_000 });
      if ((await backend.place(fill, p, ctx.signal)).placed) { tally.filled += 1; settled.push(p); } else tally.out_of_reach += 1;
    }
    ctx.env.forgetHoles(settled);
    const evidence = { ...tally, looked_at: near.length, still_on_the_list: ctx.env.myHoles().length };
    if (short) return blocked(`filled ${tally.filled}; no earth or stone is carried for the rest`, 'Carry some dirt or cobblestone: the job runs again by itself when you pass.', evidence);
    return completed(`covered up ${tally.filled} blocks of my own digging`, evidence);
  },
};

export const settle: ActorRoutine<{ design: string | null }> = {
  name: 'settle',
  summary: 'Make a home in the town if you have none: picks a house design the town does not have yet, finds free level ground as near the heart of the town as there is, builds the house there and makes it yours, chest and all.',
  params: '{design?: "a-house-of-your-own" (build this design as your home, a new and better one if you already have a home)}',
  parse: (raw) => ({ design: typeof (raw as { design?: unknown } | null)?.design === 'string' ? String((raw as { design: string }).design) : null }),
  goal: (p) => (p.design ? `building my own house (${p.design}) in the town` : 'building a home in the town'),
  until: () => 'the house stands and is recorded as your home',
  deadlineMs: () => 280 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const home = ctx.env.home();
    if (home && !p.design) return completed(`you already have a home at ${fmt(home)}`, { home });
    const heart = ctx.env.townView().heart;
    if (!heart) return blocked('there is no town to settle in yet', 'Agree a place with the others, then build with claim_home {schematic, x, y, z}.');
    const designs = (p.design ? [p.design] : HOUSES).filter((name) => { try { ctx.env.schematics.load(name); return true; } catch { return false; } });
    if (!designs.length) return blocked('no house design is available', 'Author one with save_schematic.');
    const standing = new Set([...ctx.env.townBuildings().map((b) => b.design), ...Object.values(ctx.env.townHomes()).map((h) => h.schematic ?? '')]);
    // A design carried on from an interrupted job comes first; then one the town lacks; then one by the actor's own name, so neighbours differ.
    const mark = [...ctx.env.config.name].reduce((n, ch) => n + ch.charCodeAt(0), 0);
    const design = (ctx.progress.design as string | undefined) ?? p.design ?? designs.find((name) => !standing.has(name)) ?? designs[mark % designs.length]!;
    let at = (ctx.progress.at as Vec | undefined) ?? ctx.env.siteOf(design) ?? undefined;
    if (!at) {
      const walk = await travelTo(backend, heart.x, heart.z, 24, ctx.signal, 8 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach the heart of the town: ${walk.reason}`, 'Walk there with go_to, then settle again.', { pos: walk.pos });
      const size = ctx.env.schematics.load(design).file.size;
      const kept = keptGround(ctx.env);
      const free = (x0: number, z0: number) => !kept.some((k) => x0 <= k.maxX && x0 + size.x - 1 >= k.minX && z0 <= k.maxZ && z0 + size.z - 1 >= k.minZ) && !onRoad(ctx.env, x0 + Math.floor(size.x / 2), z0 + Math.floor(size.z / 2));
      const site = (await findSites(backend, backend.position(), size.x, size.z, 64, 1)).filter((st) => free(st.origin.x, st.origin.z))
        .sort((a, b) => Math.hypot(a.origin.x - heart.x, a.origin.z - heart.z) - Math.hypot(b.origin.x - heart.x, b.origin.z - heart.z))[0];
      if (!site) return blocked(`no free level ground for a ${design} (${size.x} by ${size.z}) within 64 blocks of the heart of the town`, 'Find a spot with find_site from the edge of town, then claim_home {schematic, x, y, z}.', { design });
      at = site.origin;
      ctx.save({ design, at });
      ctx.env.reserveSite(design, at, size);
    }
    const out = await ctx.child('claim_home', { schematic: design, x: at.x, y: at.y, z: at.z, ...(home ? { move: true } : {}) });
    return { ...out, summary: `${design} at ${fmt(at)}: ${out.summary}`, evidence: { ...(out.evidence ?? {}), design, at } };
  },
};
