// Shared pieces for routines: parameter validation and small world helpers.
import type { ExecutionBackend, Vec } from '../backend/types.ts';
import { ToolError } from '../core/errors.ts';
import type { Outcome } from '../core/tasks.ts';
import { claimsGround, isWorldGenerated } from '../gamedata.ts';

export const MINUTE = 60_000;

/** Shuts every open wooden door within reach, so nothing follows the actor indoors. Returns how many were closed. */
export async function closeDoorsNearby(backend: ExecutionBackend, doorNames: string[], signal: AbortSignal): Promise<number> {
  let closed = 0;
  for (const door of backend.findBlocks(doorNames, { radius: 4, max: 8, exposedOnly: false })) {
    const info = backend.blockAt(door);
    const me = backend.position();
    // Never shut a door on the actor itself.
    if (Math.floor(me.x) === door.x && Math.floor(me.z) === door.z) continue;
    if (info?.properties.open === true && info.properties.half === 'lower') {
      const after = await backend.useBlock(door, signal);
      if (after?.properties.open !== true) closed += 1;
    }
  }
  return closed;
}

/** Parameter reader that reports every problem as a ToolError naming the routine's parameters. */
export class Params {
  private raw: Record<string, unknown>;
  private routine: string;
  private help: string;
  private operation: string;

  constructor(routine: string, help: string, raw: unknown, operation = 'start_task') {
    this.routine = routine;
    this.help = help;
    this.operation = operation;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw this.error('parameters must be a JSON object');
    this.raw = { ...(raw as Record<string, unknown>) };
    // Models sometimes send a list or object as JSON text: read it as what it was meant to be.
    for (const [key, value] of Object.entries(this.raw)) {
      if (typeof value === 'string' && /^s*[[{]/.test(value)) {
        try { this.raw[key] = JSON.parse(value); } catch { /* leave it as text */ }
      }
    }
  }

  error(message: string): ToolError {
    return new ToolError(this.operation, `${this.routine}: ${message}`, `Parameters: ${this.help}`, { received: this.raw ?? null });
  }

  has(key: string): boolean {
    return this.raw[key] !== undefined && this.raw[key] !== null;
  }

  number(key: string, opts: { min?: number; max?: number; fallback?: number } = {}, given?: number): number {
    const v = given ?? this.raw[key];
    if (v === undefined || v === null) {
      if (opts.fallback !== undefined) return opts.fallback;
      throw this.error(`"${key}" is required`);
    }
    // Models often send numbers as text ("5000"): accept that.
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return this.number(key, { ...opts, fallback: undefined }, Number(v));
    if (typeof v !== 'number' || !Number.isFinite(v)) throw this.error(`"${key}" must be a number`);
    if (opts.min !== undefined && v < opts.min) throw this.error(`"${key}" must be at least ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) throw this.error(`"${key}" must be at most ${opts.max}`);
    return v;
  }

  string(key: string, fallback?: string): string {
    const v = this.raw[key];
    if (v === undefined || v === null) {
      if (fallback !== undefined) return fallback;
      throw this.error(`"${key}" is required`);
    }
    if (typeof v !== 'string' || !v) throw this.error(`"${key}" must be a non-empty string`);
    return v;
  }

  /** Accepts "name" or ["name", ...] under either key. */
  names(single: string, plural: string): string[] | null {
    const v = this.raw[plural] ?? this.raw[single];
    if (v === undefined || v === null) return null;
    const list = Array.isArray(v) ? v : [v];
    if (!list.length || list.some((n) => typeof n !== 'string' || !n)) throw this.error(`"${plural}" must be a name or a list of names`);
    return list as string[];
  }

  pos(key?: string): Vec {
    const src = key ? this.raw[key] : this.raw;
    if (src === null || typeof src !== 'object') throw this.error(`"${key}" must be {x, y, z}`);
    const o = src as Record<string, unknown>;
    for (const axis of ['x', 'y', 'z']) {
      if (typeof o[axis] !== 'number' || !Number.isFinite(o[axis])) throw this.error(`${key ? `"${key}"` : 'position'} needs numeric x, y and z`);
    }
    return { x: o.x as number, y: o.y as number, z: o.z as number };
  }

  counts(key: string): Record<string, number> {
    const v = this.raw[key];
    if (v === null || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length) throw this.error(`"${key}" must be an object like {"oak_log": 8}`);
    for (const [name, n] of Object.entries(v)) {
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw this.error(`"${key}.${name}" must be a positive whole number`);
    }
    return v as Record<string, number>;
  }
}

const LEG_LENGTH = 40;

/**
 * Walks to a far x/z in legs. One long search often times out; short legs keep each search small
 * and re-plan as terrain comes into view. A leg that fails is retried around the obstacle.
 */
/** How wide a berth a walk gives a place where someone fell to their death. */
const FALL_SITE_BERTH = 14;

/** How far the ground may fall between two looks four blocks apart before it is a cliff and not a slope. */
const SHEER = 14;

/**
 * Whether the straight line from here to a point crosses a sheer drop: the lip of a ravine or a cliff.
 * A waypoint set beyond one sends the route planner down the face of it ledge by ledge, which is how
 * actor after actor died in the same ravine on the way to the woods. Ground not yet in view counts as sound.
 */
export function sheerDropTowards(backend: ExecutionBackend, from: Vec, x: number, z: number): boolean {
  const far = Math.hypot(x - from.x, z - from.z);
  // Where an actor has fallen to its death before, the line is not walked at all: the lip of a ravine is
  // not always where a look from a distance puts it. (Someone already standing by such a place may walk away from it.)
  for (const spot of backend.hazards()) {
    if (Math.hypot(spot.x - from.x, spot.z - from.z) <= FALL_SITE_BERTH) continue;
    const along = Math.max(0, Math.min(1, ((spot.x - from.x) * (x - from.x) + (spot.z - from.z) * (z - from.z)) / (far * far || 1)));
    if (Math.hypot(from.x + (x - from.x) * along - spot.x, from.z + (z - from.z) * along - spot.z) <= FALL_SITE_BERTH) return true;
  }
  let last: number | null = Math.floor(from.y) - 1;
  for (let d = 4; d <= far; d += 4) {
    const top = topOfColumn(backend, Math.floor(from.x + ((x - from.x) * d) / far), Math.floor(from.z + ((z - from.z) * d) / far));
    if (top === null) return false;
    if (last !== null && last - top >= SHEER) return true;
    last = top;
  }
  return false;
}

export async function travelTo(backend: ExecutionBackend, x: number, z: number, range: number, signal: AbortSignal, timeoutMs: number): Promise<{ arrived: boolean; pos: Vec; reason?: string; detail?: string }> {
  const deadline = Date.now() + timeoutMs;
  let failures = 0;
  let detail: string | undefined;
  for (;;) {
    const me = backend.position();
    const left = Math.hypot(x - me.x, z - me.z);
    // Close by, aim for the destination's surface when the actor is far beneath it (a cave under the place).
    const top = left <= LEG_LENGTH ? topOfColumn(backend, Math.floor(x), Math.floor(z)) : null;
    // Beneath means under the ground there, in the dark: someone standing in daylight beside a pillar or a tree
    // that tops the column has arrived. (A pillar on the mine's entrance once grew a block with every arrival.)
    const beneath = top !== null && me.y < top - 8 && (backend.blockAt({ x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) })?.sky_light ?? 15) < 8;
    if (left <= range && !beneath) return { arrived: true, pos: me };
    if (Date.now() >= deadline) return { arrived: false, pos: me, reason: 'timeout', detail };
    if (failures >= 6) return { arrived: false, pos: me, reason: 'no_path', detail };
    const step = Math.min(LEG_LENGTH, left);
    // After a failed leg, aim to one side and then the other to get around whatever blocked it.
    const swing = failures === 0 ? 0 : (failures % 2 ? 1 : -1) * 0.6 * Math.ceil(failures / 2);
    const heading = Math.atan2(z - me.z, x - me.x) + swing;
    const final = step === left && failures === 0;
    // A leg that would cross the lip of a ravine or a cliff is not walked: the next one swings to the side of it.
    if (sheerDropTowards(backend, me, final ? x : me.x + Math.cos(heading) * step, final ? z : me.z + Math.sin(heading) * step)) {
      failures += 1;
      detail = 'a sheer drop lies on the straight line there (a ravine or a cliff): no way round it was found';
      continue;
    }
    const leg = await backend.goto(
      final && beneath
        ? { kind: 'near', pos: { x, y: top! + 1, z }, range: Math.max(range, 3) }
        : { kind: 'xz', x: final ? x : me.x + Math.cos(heading) * step, z: final ? z : me.z + Math.sin(heading) * step, range: final ? range : 4 },
      { signal, timeoutMs: Math.min(60_000, Math.max(deadline - Date.now(), 5000)) },
    );
    const moved = Math.hypot(leg.pos.x - me.x, leg.pos.z - me.z);
    // The backend's word is final for the last leg: its idea of "within range" can differ by a fraction of a block.
    if (final && leg.arrived) return { arrived: true, pos: leg.pos };
    if (leg.arrived || moved > step / 2) failures = 0;
    else { failures += 1; detail = leg.detail ?? leg.reason; }
  }
}

/** Walks to within arm's reach of a block that is to be opened or used. True when the actor ends up close enough to click it. */
export async function approach(backend: ExecutionBackend, pos: Vec, signal: AbortSignal, timeoutMs = MINUTE): Promise<boolean> {
  const close = () => { const me = backend.position(); return Math.hypot(pos.x + 0.5 - me.x, pos.y - me.y, pos.z + 0.5 - me.z) <= 3.5; };
  if ((await backend.goto({ kind: 'reach', pos }, { signal, timeoutMs })).arrived || close()) return true;
  await backend.goto({ kind: 'near', pos, range: 2 }, { signal, timeoutMs });
  return close();
}

/** Furnace fuels and how many items one of each smelts. */
export const FUELS: [RegExp, number][] = [[/^(coal|charcoal)$/, 8], [/_log$|_wood$/, 1.5], [/_planks$/, 1.5], [/^stick$/, 0.5]];
/** How many items the fuel in a pack smelts, leaving aside the thing being smelted. */
export const fuelCovers = (inv: Record<string, number>, input: string): number =>
  Object.entries(inv).reduce((sum, [name, n]) => sum + (name === input ? 0 : Math.floor(n * (FUELS.find(([re]) => re.test(name))?.[1] ?? 0))), 0);
export const fmt = (v: Vec) => `${Math.round(v.x)},${Math.round(v.y)},${Math.round(v.z)}`;
export const distance = (a: Vec, b: Vec) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const held = (backend: ExecutionBackend, items: string[]) => {
  const inv = backend.inventory();
  return items.reduce((sum, name) => sum + (inv[name] ?? 0), 0);
};

export const completed = (summary: string, evidence?: Record<string, unknown>): Outcome => ({ status: 'completed', summary, evidence });
export const blocked = (summary: string, recovery: string, evidence?: Record<string, unknown>): Outcome => ({ status: 'blocked', summary, recovery, evidence });

/** Places a block item on free ground next to the actor. Returns where it landed, or null. */
export async function placeNearby(backend: ExecutionBackend, item: string, signal: AbortSignal): Promise<Vec | null> {
  const me = backend.position();
  const base = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
  const spots: Vec[] = [];
  for (const dy of [0, -1, 1]) {
    for (let r = 1; r <= 3; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) === r) spots.push({ x: base.x + dx, y: base.y + dy, z: base.z + dz });
        }
      }
    }
  }
  const empty = (name: string | undefined) => name === 'air' || name === 'cave_air' || name === 'short_grass' || name === 'tall_grass' || name === 'fern' || name === 'snow';
  // Not in a doorway or on the squares before one: a table left there once shut four actors into the house they woke in.
  const byDoor = (spot: Vec) => {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) {
      if (/_door$|_fence_gate$|_bed$/.test(backend.blockName({ x: spot.x + dx, y: spot.y + dy, z: spot.z + dz }) ?? '')) return true;
    }
    return false;
  };
  for (const spot of spots) {
    if (!empty(backend.blockAt(spot)?.name) || byDoor(spot)) continue;
    const below = backend.blockAt({ x: spot.x, y: spot.y - 1, z: spot.z });
    if (!below || empty(below.name) || below.name === 'water' || below.name === 'lava') continue;
    const result = await backend.place(item, spot, signal);
    if (result.placed) return spot;
    if (result.reason === 'no_item') return null;
  }
  // No free spot (a shaft or a tunnel): cut a niche into natural rock or soil beside the actor.
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const niche = { x: base.x + dx, y: base.y, z: base.z + dz };
    const name = backend.blockName(niche) ?? '';
    if (empty(name) || !isWorldGenerated(name) || /^(water|lava|bedrock)$/.test(name) || nearbyBuild(backend, niche) !== null) continue;
    if (!(await backend.dig(niche, signal)).dug) continue;
    if ((await backend.place(item, niche, signal)).placed) return niche;
  }
  return null;
}

// ---- looking at the world without holding the thread
//
// A worker has one thread. The connection's keep-alives, the local reflexes and the control API all
// run on it, so nothing may hold it for long: a look at the world that walked every log of every house
// in a village once froze each actor for a minute, and the server dropped them all. Every such look is
// therefore bounded by time as well as by count. A quick look (findNatural) stops when its slice is
// spent and says it is incomplete; a patient one (findNaturalPatient, and the sliced scans in town.ts)
// hands the thread back between slices with breathe(). What has been learned is remembered, so each
// slice starts where the last one stopped.

/** How long one look may hold the thread. */
const SCAN_SLICE_MS = 25;
const TREE_MEMORY_MS = 5 * 60_000;
const ANSWER_MEMORY_MS = 4000;
const RAW_MEMORY_MS = 10_000;
const PATIENT_ROUNDS = 120; // three seconds of looking, spread over as many turns of the event loop

/** Hands the thread back to the connection and the reflexes, then carries on. */
export const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Names what holds the thread. The watchdog can only say that the thread was held and what job was
 * running; a piece of work wrapped in timed() says so itself when it takes longer than a slice should.
 * The worker sets the sink once; there is one worker to a process.
 */
export const slowWork = { log: (_line: string): void => undefined, overMs: 150 };
export function timed<T>(what: string, work: () => T): T {
  const began = performance.now();
  try { return work(); } finally {
    const took = performance.now() - began;
    if (took >= slowWork.overMs) slowWork.log(`slow work: ${what} held the thread for ${Math.round(took)} ms`);
  }
}

/** A stopwatch for work done in slices: due() says when the slice is spent, rest() hands the thread back and starts the next. */
export function slices(ms = SCAN_SLICE_MS): { due: () => boolean; rest: () => Promise<void> } {
  let end = performance.now() + ms;
  return { due: () => performance.now() >= end, rest: async () => { await breathe(); end = performance.now() + ms; } };
}

interface Scan {
  trees: Map<string, { kind: 'tree' | 'bare_trunk' | null; at: number }>;
  answers: Map<string, { found: Vec[]; at: number }>;
  /** What the world search itself returned, kept a little while: it is the costly part and is not repeated while a look is carried on. */
  raw: Map<string, { found: Vec[]; at: number }>;
  incomplete: boolean;
  until: number;
  /** True from the first look of a turn of the event loop until that turn ends: all its looks share one slice. */
  inTurn: boolean;
  begin: () => void;
  outOfTime: () => boolean;
}
const scansByBackend = new WeakMap<ExecutionBackend, Scan>();
function scanOf(backend: ExecutionBackend): Scan {
  let scan = scansByBackend.get(backend);
  if (!scan) {
    const made: Scan = {
      trees: new Map(), answers: new Map(), raw: new Map(), incomplete: false, until: Infinity, inTurn: false,
      begin: () => {
        made.incomplete = false;
        if (made.inTurn) return; // a planner asking question after question without a pause gets one slice for the lot
        made.inTurn = true;
        made.until = performance.now() + SCAN_SLICE_MS;
        setImmediate(() => { made.inTurn = false; });
      },
      outOfTime: () => performance.now() >= made.until,
    };
    scan = made;
    scansByBackend.set(backend, scan);
  }
  return scan;
}

/** The backend's block search, remembered for a few seconds per question. One search round a village costs 150 to 470 ms. */
function search(backend: ExecutionBackend, names: string[], opts: { radius: number; max: number; exposedOnly: boolean }): Vec[] {
  const scan = scanOf(backend);
  const key = `${names.join(',')}|${opts.radius}|${opts.max}|${opts.exposedOnly}`;
  const kept = scan.raw.get(key);
  if (kept && Date.now() - kept.at < RAW_MEMORY_MS) return kept.found;
  const found = backend.findBlocks(names, opts);
  // Chunks in range were still being read: what came back is what is known so far. It is not kept, and the
  // look counts as unfinished, so a patient asker comes back for the rest.
  if (backend.lastSearchPartial()) { scan.incomplete = true; return found; }
  // The look that follows gets its own slice of time, whatever the search itself took.
  scan.until = Math.max(scan.until, performance.now() + SCAN_SLICE_MS);
  if (scan.raw.size > 100) scan.raw.clear();
  scan.raw.set(key, { found, at: Date.now() });
  return found;
}

const SOIL = /^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mud|moss_block|mycelium)$/;

/**
 * A log counts as part of a tree if the logs it is joined to (trunk, bends and branches) include
 * one rooted over soil and the whole thing carries leaves. Building timber has neither. A trunk
 * whose lower logs were already cut (air down to the soil) still counts as rooted. A bare trunk,
 * its leaves long gone, counts too when nothing made touches any of its logs: a house post always
 * has planks, glass or a door against it.
 */
export function treeKind(backend: ExecutionBackend, pos: Vec, name: string): 'tree' | 'bare_trunk' | null {
  const key = (p: Vec) => `${p.x},${p.y},${p.z}`;
  const scan = scanOf(backend);
  const known = scan.trees.get(key(pos));
  if (known && Date.now() - known.at < TREE_MEMORY_MS) return known.kind;
  const seen = new Set([key(pos)]);
  const queue: Vec[] = [pos];
  let rooted = false;
  let leafy = false;
  let alone = true;
  while (queue.length && seen.size <= 96 && !(rooted && leafy)) {
    const at = queue.pop()!;
    // A half-felled trunk has gaps in it: look down past air, foliage and what is left of the same
    // trunk for the soil it stood on, and up past the same for its crown.
    const through = (n: string) => /^(air|cave_air)$/.test(n) || n === name || n.endsWith('_leaves');
    if (!rooted) {
      let gap = 1;
      while (gap < 12 && through(backend.blockName({ x: at.x, y: at.y - gap, z: at.z }) ?? '')) gap++;
      rooted = SOIL.test(backend.blockName({ x: at.x, y: at.y - gap, z: at.z }) ?? '');
    }
    for (let up = 1; !leafy && up < 12; up++) {
      const above = backend.blockName({ x: at.x, y: at.y + up, z: at.z }) ?? '';
      if (above.endsWith('_leaves')) leafy = true;
      else if (!through(above)) break;
    }
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dy && !dz) continue;
      const next = { x: at.x + dx, y: at.y + dy, z: at.z + dz };
      const block = backend.blockName(next) ?? '';
      if (block.endsWith('_leaves')) leafy = true;
      else if (block === name && !seen.has(key(next))) { seen.add(key(next)); queue.push(next); }
      else if (block !== name && block && claimsGround(block)) alone = false;
    }
  }
  const kind = !rooted ? null : leafy ? 'tree' : alone && seen.size <= 16 ? 'bare_trunk' : null;
  // Every log of the group shares the answer: the frame of a house is looked at once, not once per log.
  const at = Date.now();
  if (scan.trees.size > 20_000) scan.trees.clear();
  for (const k of seen) scan.trees.set(k, { kind, at });
  return kind;
}

/**
 * Every log in view sorted by what the actors take it for: a living tree that may be felled, one the town
 * keeps, a bare trunk, or timber (part of something built). For an operator asking why nobody brings wood.
 */
export function treeCensus(backend: ExecutionBackend, radius: number): { logs_in_view: number; free_trees: number; kept_by_the_town: number; bare_trunks: number; timber_or_unrooted: number; nearest_free: Vec | null; kept_within: number; heart: { x: number; z: number } | null } {
  const names = ['oak_log', 'birch_log', 'spruce_log', 'acacia_log', 'dark_oak_log', 'jungle_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'];
  const found = backend.findBlocks(names, { radius, max: 1500, exposedOnly: false });
  const out = { logs_in_view: found.length, free_trees: 0, kept_by_the_town: 0, bare_trunks: 0, timber_or_unrooted: 0, nearest_free: null as Vec | null, kept_within: TREES_KEPT_WITHIN, heart: backend.townHeart() };
  for (const pos of found) {
    const kind = treeKind(backend, pos, backend.blockName(pos) ?? '');
    if (kind === 'tree') { if (treesKeptAt(backend, pos)) out.kept_by_the_town += 1; else { out.free_trees += 1; out.nearest_free ??= pos; } }
    else if (kind === 'bare_trunk') out.bare_trunks += 1;
    else out.timber_or_unrooted += 1;
  }
  return out;
}

/** True inside the town, where the route planner treads lightly and living trees are left standing. */
export const inTown = (backend: ExecutionBackend, pos: Vec): boolean => {
  const town = backend.lightArea();
  return town !== null && pos.x >= town.minX && pos.x <= town.maxX && pos.z >= town.minZ && pos.z <= town.maxZ;
};
/**
 * Wood for the taking: a living tree outside the town. The town's own trees stay, and a bare trunk is
 * never gathered: away from the town a lone log is as likely a post of someone's pen or lamp as the
 * stump of a tree (actors once spent minutes trying to cut one inside a village's cow pen, opening
 * its gates). Bare trunks inside the town are cleared by tidy, which knows the ground it works on.
 */
function isTreeLog(backend: ExecutionBackend, pos: Vec, name: string): boolean {
  return treeKind(backend, pos, name) === 'tree' && !treesKeptAt(backend, pos);
}

/** The town's own trees are the ones that stand beside its homes, buildings and plots: within this many blocks of one. */
const TREES_KEPT_WITHIN = 12;
/**
 * Whether a tree standing here is one the town keeps. It was every tree within 48 blocks of the town's
 * heart, which at the village was every tree for a long walk around: the actors stood among hundreds of
 * trees with no wood, and died on the way to woods 150 blocks off. The trees that make the town what it
 * is are the ones beside what stands in it; the rest are wood, felled whole and replanted by gather.
 */
export const treesKeptAt = (backend: ExecutionBackend, pos: Vec): boolean => {
  const near = (p: { x: number; z: number }) => Math.hypot(pos.x - p.x, pos.z - p.z) <= TREES_KEPT_WITHIN;
  const heart = backend.townHeart();
  return (heart !== null && near(heart)) || backend.townWorks().some(near);
};

const PROTECT_RADIUS = 4;

/**
 * The first block within a few blocks of pos that marks the place as someone's (see claimsGround),
 * or null. Nothing near one is ever harvested, even if the block itself looks natural (a farm wall
 * of deepslate, a house post of oak log). Torches, loose cobblestone and work blocks do not count:
 * a miner's own leavings must not fence off the ore beside them. The town itself is protected as a
 * known place, by its bounds (inTown), whatever stands in it.
 */
export function nearbyBuild(backend: ExecutionBackend, pos: Vec): string | null {
  for (let dx = -PROTECT_RADIUS; dx <= PROTECT_RADIUS; dx++) {
    for (let dy = -PROTECT_RADIUS; dy <= PROTECT_RADIUS; dy++) {
      for (let dz = -PROTECT_RADIUS; dz <= PROTECT_RADIUS; dz++) {
        const name = backend.blockName({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz });
        if (name && claimsGround(name)) return name;
      }
    }
  }
  return null;
}

/** Terrain everyone knows lies under the surface. Digging for it is not secret knowledge, unlike ore. */
/** What the surface of a town is made of. Loose cobblestone lying about is not ground: tidy takes that. */
const TOWN_GROUND = new Set(['stone', 'dirt', 'grass_block', 'coarse_dirt', 'podzol', 'sand', 'gravel', 'andesite', 'diorite', 'granite', 'dirt_path']);
/** True when the actor stands in the town and wants something the town keeps: its ground, or its trees. */
export const wantsTownGround = (backend: ExecutionBackend, blocks: string[]): boolean =>
  inTown(backend, backend.position()) && blocks.some((b) => TOWN_GROUND.has(b) || b.endsWith('_log'));
const COMMON_TERRAIN = new Set(['stone', 'deepslate', 'dirt', 'grass_block', 'sand', 'gravel', 'andesite', 'diorite', 'granite', 'netherrack']);

/**
 * Observed blocks that are fair to harvest: in range, exposed, and with nothing built within a
 * few blocks. Common terrain may also be buried; ores and everything else must be visible.
 * includeBuilt drops the protection; routines allow it only for actors permitted to damage builds.
 */
export function findNatural(backend: ExecutionBackend, blocks: string[], radius: number, max: number, includeBuilt = false): Vec[] {
  const scan = scanOf(backend);
  // The same question asked again within a few seconds (a planner weighing recipes asks it dozens of
  // times) gets the same answer, less whatever has been dug since.
  const question = `${[...blocks].sort().join(',')}|${radius}|${max}|${includeBuilt}`;
  const answered = scan.answers.get(question);
  if (answered && Date.now() - answered.at < ANSWER_MEMORY_MS) return answered.found.filter((pos) => blocks.includes(backend.blockName(pos) ?? ''));
  scan.begin();
  const found = timed(`looking for ${blocks[0]}${blocks.length > 1 ? ` and ${blocks.length - 1} more` : ''} within ${radius}`, () => lookForNatural(backend, blocks, radius, max, includeBuilt));
  if (!scan.incomplete) {
    if (scan.answers.size > 200) scan.answers.clear();
    scan.answers.set(question, { found, at: Date.now() });
  }
  return found;
}

/**
 * findNatural for a job that needs the real answer: where one look ran out of time it hands the
 * thread back (so the connection and the reflexes keep running) and looks again, each look picking
 * up where the last one stopped, until something is found or everything in range has been seen.
 */
export async function findNaturalPatient(backend: ExecutionBackend, blocks: string[], radius: number, max: number, includeBuilt = false): Promise<Vec[]> {
  for (let round = 0; ; round++) {
    const found = findNatural(backend, blocks, radius, max, includeBuilt);
    if (found.length || !scanOf(backend).incomplete || round >= PATIENT_ROUNDS) return found;
    await breathe();
  }
}

/** A thing this far below the top of its column is down a cave or a hole, not on a hillside. */
const CAVE_DEPTH = 8;

function lookForNatural(backend: ExecutionBackend, blocks: string[], radius: number, max: number, includeBuilt: boolean): Vec[] {
  if (scanOf(backend).outOfTime()) { scanOf(backend).incomplete = true; return []; }
  if (includeBuilt) return backend.findBlocks(blocks, { radius, max, exposedOnly: true });
  // The ground of the town is not a quarry: earth and stone are dug beyond its edge or underground, never out of its streets.
  const town = backend.lightArea();
  const townGround = (pos: Vec) => town !== null && pos.x >= town.minX && pos.x <= town.maxX && pos.z >= town.minZ && pos.z <= town.maxZ
    && TOWN_GROUND.has(backend.blockName(pos) ?? '') && (backend.blockAt(pos)?.sky_light ?? 15) > 0;
  // A log that has passed for a tree is a tree wherever it stands: one growing beside a house is cut without harm to the house.
  const isLog = (pos: Vec) => (backend.blockName(pos) ?? '').endsWith('_log');
  const scan = scanOf(backend);
  // Someone on the surface does not go down a cave for what shows in its walls: caves are where actors die,
  // and the same stone and coal lie in the town's mine behind sealed walls. Someone already below ground
  // (a miner in a tunnel) takes what is in front of it.
  const me = backend.position();
  const myTop = topOfColumn(backend, Math.floor(me.x), Math.floor(me.z));
  const above = myTop === null || me.y >= myTop - CAVE_DEPTH;
  const inCave = (pos: Vec) => { const top = topOfColumn(backend, pos.x, pos.z); return top !== null && pos.y < top - CAVE_DEPTH; };
  // And it leaves no hole: from above ground a piece of the land is taken only where its side is open (a bank,
  // a cliff, a bump), so the walk to it and its going both leave ground one can step across.
  const sideOpen = (pos: Vec) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => OPEN.test(backend.blockName({ x: pos.x + dx!, y: pos.y, z: pos.z + dz! }) ?? ''));
  const digsIn = (pos: Vec) => above && COMMON_TERRAIN.has(backend.blockName(pos) ?? '') && !sideOpen(pos);
  const untouched = (found: Vec[]) => {
    const kept: Vec[] = [];
    for (const pos of found) {
      if (kept.length >= max) break;
      if (scan.outOfTime()) { scan.incomplete = true; break; }
      if (!townGround(pos) && (isLog(pos) || nearbyBuild(backend, pos) === null) && !(above && inCave(pos)) && !digsIn(pos)) kept.push(pos);
    }
    return kept;
  };
  const visible = untouched(findExposedNatural(backend, blocks, radius, max * 2));
  if (visible.length) return visible;
  // Near a village the nearest logs are all house timber and crowd out real trees farther off:
  // look for foliage instead, and take the trunks under it.
  const logs = blocks.filter((b) => b.endsWith('_log'));
  const trees = logs.length ? untouched(treesByFoliage(backend, logs, radius, max * 2)) : [];
  if (trees.length) return trees;
  const common = blocks.filter((b) => COMMON_TERRAIN.has(b));
  // In a town the nearest stone and soil lie under the buildings and are off limits: look past them.
  return common.length ? untouched(search(backend, common, { radius: Math.min(radius, 24), max: Math.max(max * 2, 400), exposedOnly: false }).filter((pos) => common.includes(backend.blockName(pos) ?? ''))) : [];
}

function findExposedNatural(backend: ExecutionBackend, blocks: string[], radius: number, max: number): Vec[] {
  const scan = scanOf(backend);
  const found: Vec[] = [];
  for (const pos of search(backend, blocks, { radius, max: max * 4, exposedOnly: true })) {
    if (found.length >= max) break;
    if (scan.outOfTime()) { scan.incomplete = true; break; }
    const name = backend.blockName(pos) ?? '';
    if (!blocks.includes(name)) continue; // dug since the search
    if (!name.endsWith('_log') || isTreeLog(backend, pos, name)) found.push(pos);
  }
  return found;
}

function treesByFoliage(backend: ExecutionBackend, logs: string[], radius: number, max: number): Vec[] {
  const leaves = search(backend, logs.map((l) => l.replace(/_log$/, '_leaves')), { radius, max: 600, exposedOnly: false });
  const found: Vec[] = [];
  const columns = new Set<string>();
  // Neighbouring leaves belong to the same tree: sampling every twelfth reaches more trees for the same work.
  const scan = scanOf(backend);
  for (let i = 0; i < leaves.length && found.length < max; i += 12) {
    if (scan.outOfTime()) { scan.incomplete = true; break; }
    const leaf = leaves[i]!;
    for (let dx = -2; dx <= 2 && found.length < max; dx++) for (let dz = -2; dz <= 2; dz++) {
      const key = `${leaf.x + dx},${leaf.z + dz}`;
      if (columns.has(key)) continue;
      columns.add(key);
      // The lowest log of the column: that is where a trunk is cut from the ground.
      let lowest: Vec | null = null;
      for (let dy = 1; dy >= -9; dy--) {
        const pos = { x: leaf.x + dx, y: leaf.y + dy, z: leaf.z + dz };
        if (logs.includes(backend.blockName(pos) ?? '')) lowest = pos;
      }
      if (scan.outOfTime()) { scan.incomplete = true; break; }
      if (lowest && isTreeLog(backend, lowest, backend.blockName(lowest)!)) found.push(lowest);
    }
  }
  return found;
}

const OPEN = /^(air|cave_air|short_grass|tall_grass|fern|large_fern|dead_bush|bush|snow|leaf_litter|wildflowers|pink_petals|dandelion|poppy|.+_tulip|vine)$/;

/** The first block that is not open air in the column at x/z, searching around the given height. Null if not loaded. */
export function surfaceBlock(backend: ExecutionBackend, x: number, z: number, nearY: number): { name: string; y: number } | null {
  for (let y = Math.floor(nearY) + 16; y >= Math.floor(nearY) - 24; y--) {
    const name = backend.blockName({ x, y, z });
    if (!name) return null;
    if (!OPEN.test(name) && !name.endsWith('_leaves') && !name.endsWith('_log')) return { name, y };
  }
  return null;
}

/** Height of the highest block in the column at x/z that is not open air or foliage. Null if not loaded. */
export function topOfColumn(backend: ExecutionBackend, x: number, z: number): number | null {
  return backend.columnTop(x, z, openOverGround);
}

const openOverGround = (name: string): boolean => OPEN.test(name) || name.endsWith('_leaves') || name.endsWith('_log');

/** True when the column at x/z is open water (or lava). Unloaded columns count as unknown, not wet. */
export function isWet(backend: ExecutionBackend, x: number, z: number, nearY: number): boolean {
  const top = surfaceBlock(backend, x, z, nearY);
  return top !== null && /^(water|lava|kelp|kelp_plant|seagrass|tall_seagrass|bubble_column|ice)$/.test(top.name);
}

export interface Site { origin: Vec; distance: number; ground: string; level_columns: string }
/** Dry, untouched, nearly level ground big enough for a build, searched round a point: flatter first, then nearer. */
export async function findSites(backend: ExecutionBackend, me: Vec, width: number, depth: number, radius: number, maxStep: number): Promise<Site[]> {
  const turn = slices();
        const GROUND = /^(grass_block|dirt|coarse_dirt|podzol|sand|stone|gravel|snow_block|mycelium)$/;
        const sites: Site[] = [];
        for (let dx = -radius; dx <= radius && sites.length < 60; dx += 4) {
          for (let dz = -radius; dz <= radius; dz += 4) {
            if (turn.due()) await turn.rest();
            const x0 = Math.floor(me.x) + dx;
            const z0 = Math.floor(me.z) + dz;
            const first = surfaceBlock(backend, x0, z0, me.y);
            if (!first || !GROUND.test(first.name)) continue;
            let ok = true;
            const heights = new Map<number, number>();
            // Every other column must be dry, free of trees and within max_step of the first.
            for (let x = x0 - 1; x <= x0 + width && ok; x += 2) {
              for (let z = z0 - 1; z <= z0 + depth && ok; z += 2) {
                const top = surfaceBlock(backend, x, z, first.y + 4);
                if (top) heights.set(top.y, (heights.get(top.y) ?? 0) + 1);
                ok = top !== null && Math.abs(top.y - first.y) <= maxStep && GROUND.test(top.name) && !isWet(backend, x, z, first.y)
                  && !/_log$|_leaves$/.test(backend.blockName({ x, y: first.y + 1, z }) ?? '') && !/_log$|_leaves$/.test(backend.blockName({ x, y: first.y + 2, z }) ?? '');
              }
            }
            if (!ok) continue;
            // Back from the water's edge: a site on the shore has drowned for neighbours.
            const shore = [[-6, -6], [width + 6, -6], [-6, depth + 6], [width + 6, depth + 6], [-6, depth / 2], [width + 6, depth / 2], [width / 2, -6], [width / 2, depth + 6]]
              .some(([sx, sz]) => isWet(backend, x0 + Math.floor(sx!), z0 + Math.floor(sz!), first.y));
            if (shore) continue;
            const corners = [[0, 0], [width, 0], [0, depth], [width, depth], [width / 2, depth / 2]] as const;
            if (corners.some(([cx, cz]) => nearbyBuild(backend, { x: x0 + Math.floor(cx), y: first.y + 1, z: z0 + Math.floor(cz) }) !== null)) continue;
            // Build on the most common ground height; higher bumps are cleared by the builder.
            const [level, share] = [...heights].sort((a, b) => b[1] - a[1])[0]!;
            const total = [...heights.values()].reduce((a, b) => a + b, 0);
            sites.push({ origin: { x: x0, y: level + 1, z: z0 }, distance: Math.round(Math.hypot(x0 + width / 2 - me.x, z0 + depth / 2 - me.z)), ground: first.name, level_columns: `${Math.round((share / total) * 100)}%` });
          }
        }
        // Flatter first, then nearer.
        sites.sort((a, b) => parseInt(b.level_columns) - parseInt(a.level_columns) || a.distance - b.distance);
  return sites;
}
