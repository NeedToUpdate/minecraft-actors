// Shelter: survive the night with no gear. First choice is to walk into a building and shut the
// door. Failing that, dig a three-deep hole in untouched ground and seal it overhead.
// Either way mobs cannot reach the actor, and it waits there for day.
import { isDark } from '../backend/types.ts';
import type { ExecutionBackend, Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import { MINUTE, Params, blocked, closeDoorsNearby, completed, fmt, isWet, nearbyBuild, slices, surfaceBlock, travelTo } from './helpers.ts';

interface ShelterParams { maxMinutes: number; indoors: boolean }
const HELP = '{max_minutes?: 12, indoors?: true}. Goes into the nearest building and shuts the door, or digs in if there is none (indoors: false always digs). Waits until day or max_minutes.';
const DEPTH = 3;
/** How far an actor will walk to spend the night in its own home. */
const HOME_WALK = 220;
/** Ground that can be dug by hand, so a shelter never depends on carrying a tool. */
// Gravel and sand are left out: their walls fall in, and pathfinding will not dig back out through them.
const SOFT_GROUND = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|mycelium|clay|snow_block)$/;
const DANGER_BELOW = /^(air|cave_air|water|lava)$/;

export const shelter: ActorRoutine<ShelterParams> = {
  name: 'shelter',
  summary: 'Get out of reach for the night: go into a nearby building and shut the door, or dig into untouched ground and seal the hole. Waits until day.',
  params: HELP,
  parse(raw) {
    const p = new Params('shelter', HELP, raw ?? {});
    return { maxMinutes: p.number('max_minutes', { min: 1, max: 30, fallback: 12 }), indoors: !p.has('indoors') || (raw as any).indoors !== false };
  },
  goal: () => 'sheltering until day',
  until: (p) => `it is day, or ${p.maxMinutes} minutes have passed`,
  deadlineMs: (p) => (p.maxMinutes + 3) * MINUTE,
  async run(ctx, p) {
    const { backend, clock } = ctx.env;
    const dark = () => isDark(backend.observe(1).time_of_day);
    if (!dark() && !ctx.progress.shaft) return completed('it is daytime; no shelter needed', { time_of_day: backend.observe(1).time_of_day });

    if (p.indoors && !ctx.progress.shaft) {
      const home = ctx.env.home();
      const from = backend.position();
      const homeDistance = home ? Math.hypot(home.x - from.x, home.z - from.z) : Infinity;
      if (home && homeDistance > 10 && homeDistance <= HOME_WALK) await travelTo(backend, home.x, home.z, 3, ctx.signal, 4 * MINUTE);
      const room = await goIndoors(ctx);
      if (room) {
        ctx.env.log(`sheltered indoors at ${fmt(room.spot)}, door at ${fmt(room.door)} ${room.closed ? 'closed' : 'COULD NOT BE CLOSED'}`);
        const flag = ctx.env.shelter;
        const began = clock.now();
        flag.active = room.closed;
        try {
          while (dark() && clock.now() - began < p.maxMinutes * MINUTE) await clock.sleep(5000, ctx.signal);
        } finally {
          flag.active = false;
        }
        const o = backend.observe(1);
        return completed(!dark() ? 'sheltered indoors until day' : `sheltered indoors for ${p.maxMinutes} minutes`, {
          indoors_at: room.spot, door: room.door, door_closed: room.closed, waited_seconds: Math.round((clock.now() - began) / 1000), is_day: o.is_day, health: o.health,
        });
      }
    }

    // A resumed shelter reuses its shaft; a new one is dug where the actor stands.
    let shaft = ctx.progress.shaft as (Vec & { depth: number }) | undefined;
    if (!shaft) {
      // Walk to the nearest spot of soft, dry, untouched ground: never dig beside anything built.
      const start = backend.position();
      let spot: Vec | null = null;
      const turn = slices();
      search: for (const reach of [0, 6, 12, 18, 24, 32, 48, 64, 80, 96]) {
        for (let i = 0; i < (reach ? 12 : 1); i++) {
          if (turn.due()) await turn.rest();
          const x = Math.floor(start.x + Math.cos((i * Math.PI) / 6) * reach);
          const z = Math.floor(start.z + Math.sin((i * Math.PI) / 6) * reach);
          const ground = surfaceBlock(backend, x, z, start.y);
          if (!ground) continue;
          const column = [0, 1, 2].map((d) => backend.blockAt({ x, y: ground.y - d, z })?.name ?? '');
          const floor = backend.blockAt({ x, y: ground.y - DEPTH, z })?.name ?? 'air';
          if (!column.every((name) => SOFT_GROUND.test(name)) || DANGER_BELOW.test(floor)) continue;
          const stand = { x, y: ground.y + 1, z };
          // Water nearby means drowned at night, and the walk there may cross it.
          const shore = [[8, 0], [-8, 0], [0, 8], [0, -8], [6, 6], [-6, 6], [6, -6], [-6, -6]].some(([dx, dz]) => isWet(backend, x + dx!, z + dz!, ground.y));
          if (!shore && nearbyBuild(backend, stand) === null) { spot = stand; break search; }
        }
      }
      if (!spot) return blocked('no untouched soft ground away from water within 96 blocks to dig a shelter in', 'Walk away from buildings, farms and water, then shelter again.', { pos: start });
      const walk = await backend.goto({ kind: 'near', pos: spot, range: 0.6 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE });
      const me = backend.position();
      const top: Vec = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) };
      const built = nearbyBuild(backend, top);
      if (!walk.arrived || built) {
        return blocked(built ? `will not dig here: a placed block (${built}) is within a few blocks` : `could not reach the shelter spot at ${fmt(spot)}`, 'Walk away from buildings and farms, then shelter again.', { pos: me });
      }
      // How the land lay before: it is put back as it was in the morning.
      const land: Vec[] = [];
      for (let dy = -DEPTH - 1; dy <= 0; dy++) for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) {
        const at = { x: top.x + dx, y: top.y + dy, z: top.z + dz };
        if (SOFT_GROUND.test(backend.blockName(at) ?? '') || /^(stone|andesite|diorite|granite|dirt|grass_block)$/.test(backend.blockName(at) ?? '')) land.push(at);
      }
      ctx.save({ land });
      let depth = 0;
      for (; depth < DEPTH; depth++) {
        throwIfAborted(ctx.signal);
        const here = { x: top.x, y: top.y - 1 - depth, z: top.z };
        const under = backend.blockAt({ ...here, y: here.y - 1 })?.name ?? 'air';
        // Stop above a cave, water or lava rather than falling into it.
        if (!SOFT_GROUND.test(backend.blockAt(here)?.name ?? '') || DANGER_BELOW.test(under)) break;
        const dug = await backend.dig(here, ctx.signal);
        if (!dug.dug) break;
        await clock.sleep(700, ctx.signal); // fall into the space just opened
      }
      if (depth < DEPTH) {
        return blocked(`could not dig a full shelter at ${fmt(top)}: stopped ${depth} deep`, 'Move a few blocks onto plain dirt, sand or stone and try again.', { depth_reached: depth, pos: backend.position() });
      }
      await backend.collectDrops({ radius: 2, signal: ctx.signal, timeoutMs: 3000 });
      shaft = { ...top, depth };
      ctx.save({ shaft });
    }

    // Seal at ground level, two above the feet, with any carried block. The dug dirt can take a
    // moment to reach the inventory, so sealing is retried while waiting.
    const seal: Vec = { x: shaft.x, y: shaft.y - 1, z: shaft.z };
    const PLUGS = ['dirt', 'cobblestone', 'sand', 'gravel', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite'];
    const trySeal = async (): Promise<boolean> => {
      if (backend.blockAt(seal)?.name !== 'air') return true;
      await backend.collectDrops({ radius: 2, signal: ctx.signal, timeoutMs: 1500 });
      const inv = backend.inventory();
      const plug = PLUGS.find((name) => (inv[name] ?? 0) > 0);
      return plug ? (await backend.place(plug, seal, ctx.signal)).placed : false;
    };

    const flag = ctx.env.shelter;
    const started = clock.now();
    let sealed = false;
    try {
      while (dark() && clock.now() - started < p.maxMinutes * MINUTE) {
        if (!sealed) {
          sealed = await trySeal();
          flag.active = sealed;
          if (sealed) ctx.env.log(`sheltered at ${fmt(shaft)}, sealed in`);
        }
        await clock.sleep(sealed ? 5000 : 1000, ctx.signal);
      }
    } finally {
      flag.active = false;
    }

    // Climb out: open the seal, then let pathfinding dig steps back to the surface.
    if (backend.blockAt(seal)?.name !== 'air') await backend.dig(seal, ctx.signal);
    const out = await backend.goto({ kind: 'near', pos: { x: shaft.x + 2, y: shaft.y, z: shaft.z }, range: 2 }, { signal: ctx.signal, timeoutMs: MINUTE });
    // The ground goes back: what was earth and is now a hole is filled, deepest first, with the earth that came out.
    let filled = 0;
    let open = 0;
    if (out.arrived) {
      await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 6000 });
      for (const cell of (ctx.progress.land as Vec[] | undefined) ?? []) {
        throwIfAborted(ctx.signal);
        if (!/^(air|cave_air)$/.test(backend.blockName(cell) ?? '')) continue;
        const inv = backend.inventory();
        const plug = PLUGS.find((name) => (inv[name] ?? 0) > 0);
        const me = backend.position();
        if (Math.floor(me.x) === cell.x && Math.floor(me.z) === cell.z) await backend.goto({ kind: 'near', pos: { x: shaft.x + 3, y: shaft.y, z: shaft.z }, range: 1 }, { signal: ctx.signal, timeoutMs: 10_000 });
        if (plug && (await backend.place(plug, cell, ctx.signal)).placed) filled += 1; else open += 1;
      }
      if (filled) ctx.env.log(`put back ${filled} blocks of ground over the night's shelter${open ? `; ${open} still open` : ''}`);
    }
    const o = backend.observe(1);
    const evidence = { sealed, ground_put_back: filled, still_open: open, waited_seconds: Math.round((clock.now() - started) / 1000), is_day: o.is_day, health: o.health, pos: o.pos };
    if (!out.arrived) return blocked('the night passed but the actor could not climb out of the shelter', 'Use go_to to a nearby surface position.', evidence);
    return completed(!dark() ? 'sheltered until day and climbed out' : `sheltered for ${p.maxMinutes} minutes and climbed out`, evidence);
  },
};

const FACING: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
export const PASSABLE = /^(air|cave_air|.+_carpet|short_grass|torch|wall_torch)$/;

/** A roof is any solid block within five blocks overhead that is not foliage. */
export function roofed(backend: ExecutionBackend, p: Vec): boolean {
  for (let dy = 2; dy <= 6; dy++) {
    const name = backend.blockName({ x: p.x, y: p.y + dy, z: p.z });
    if (name && !PASSABLE.test(name) && !name.endsWith('_leaves') && !name.endsWith('_log') && name !== 'water') return true;
  }
  return false;
}

/**
 * Walks through the nearest hand-openable door into the roofed side and shuts doors behind.
 * Opening a door harms nothing, so this is allowed in any building.
 */
async function goIndoors(ctx: Ctx): Promise<{ spot: Vec; door: Vec; closed: boolean } | null> {
  const { backend, game } = ctx.env;
  const doorNames = game.blocksMatching(/_door$/).filter((name) => !/iron|copper/.test(name));
  const doors = backend.findBlocks(doorNames, { radius: 48, max: 60, exposedOnly: false });
  let tries = 0;
  const turn = slices();
  for (const door of doors) {
    if (turn.due()) await turn.rest();
    const info = backend.blockAt(door);
    if (!info || info.properties.half !== 'lower') continue;
    const step = FACING[String(info.properties.facing)];
    if (!step) continue;
    // How far the roof runs on each side of the door. A porch or an overhanging eave covers one
    // block outside; a room is covered for two or more. The deeper side is indoors.
    const cover = [1, -1].map((sign) => {
      let depth = 0;
      for (let k = 1; k <= 4; k++) {
        const cell = { x: door.x + step[0] * sign * k, y: door.y, z: door.z + step[1] * sign * k };
        if (!PASSABLE.test(backend.blockName(cell) ?? '') || !roofed(backend, cell)) break;
        depth = k;
      }
      return { depth, first: { x: door.x + step[0] * sign, y: door.y, z: door.z + step[1] * sign } };
    });
    const bothOpen = cover.every((c) => PASSABLE.test(backend.blockName(c.first) ?? ''));
    if (!bothOpen || cover[0]!.depth === cover[1]!.depth) continue;
    if (++tries > 6) break;
    const spot = (cover[0]!.depth > cover[1]!.depth ? cover[0]! : cover[1]!).first;
    const walk = await backend.goto({ kind: 'near', pos: { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, range: 0.7 }, { signal: ctx.signal, timeoutMs: MINUTE });
    if (!walk.arrived) continue;
    // Shut every door within reach, then confirm the one that was used.
    await closeDoorsNearby(backend, doorNames, ctx.signal);
    const closed = backend.blockAt(door)?.properties.open !== true;
    return { spot, door, closed };
  }
  return null;
}
