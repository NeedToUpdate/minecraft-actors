// A crop plot of one's own: wheat raised from grass seeds, harvested and baked into bread.
// The plot's cells are remembered in the actor's state, and only those cells are ever tilled,
// sown or harvested: nobody else's field is touched.
import type { ExecutionBackend, Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { isWorldGenerated } from '../gamedata.ts';
import { MINUTE, Params, approach, blocked, completed, fmt, held, nearbyBuild, slices, surfaceBlock, topOfColumn, travelTo } from './helpers.ts';
import { takeFromOwnChest } from './home.ts';
import { reach, shortfalls } from './supplies.ts';
import type { Supply } from './supplies.ts';

/** Each cell is the soil block; the crop stands one above it. */
export interface FarmInfo { cells: Vec[]; made_at: number; water?: Vec }

/** Water wets soil up to four blocks away, level with it or one above. */
export function watered(backend: ExecutionBackend, cell: Vec): boolean {
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = 0; dy <= 1; dy++) {
    if (backend.blockName({ x: cell.x + dx, y: cell.y + dy, z: cell.z + dz }) === 'water') return true;
  }
  return false;
}


interface FarmParams { at: { x: number; z: number } | null; rows: number; length: number }
const HELP = '{x?, z?, rows?: 3, length?: 5}. The first use lays out a plot on open grass near x/z (default: near home, else here), tills it and sows the seeds that grass gives. Later uses tend that same plot: harvest ripe wheat, re-sow, and bake bread. Wheat takes about an hour to ripen.';
const SOIL = /^(grass_block|dirt)$/;
const CLEARABLE = /^(short_grass|tall_grass|fern|large_fern|dandelion|poppy|leaf_litter|wildflowers|pink_petals|bush|snow)$/;
const AIR = /^(air|cave_air)$/;
const HOES = ['wooden_hoe', 'stone_hoe', 'iron_hoe', 'golden_hoe', 'diamond_hoe', 'netherite_hoe'];
const RIPE = 7;
/** Seeds worth collecting before the first sowing; the plot fills up from its own harvests after that. */
const FIRST_SEEDS = 6;
const SEARCH = 28;

/**
 * Rows of soil running along z, with an unplanted strip between rows (crops in separate rows grow
 * faster, and the strip is somewhere to walk). All cells level, open to the sky and away from builds.
 */
function layOut(backend: ExecutionBackend, anchor: Vec, rows: number, length: number, taken: { from: Vec; to: Vec }[]): Vec[] | null {
  // Three blocks clear of anyone else's plot, whether or not they have turned the soil yet.
  const clash = (x0: number, z0: number, x1: number, z1: number) => taken.some((t) =>
    x0 <= Math.max(t.from.x, t.to.x) + 3 && x1 >= Math.min(t.from.x, t.to.x) - 3 && z0 <= Math.max(t.from.z, t.to.z) + 3 && z1 >= Math.min(t.from.z, t.to.z) - 3);
  const origins: { x: number; z: number; d: number }[] = [];
  for (let dx = -SEARCH; dx <= SEARCH; dx += 2) for (let dz = -SEARCH; dz <= SEARCH; dz += 2) origins.push({ x: Math.floor(anchor.x) + dx, z: Math.floor(anchor.z) + dz, d: Math.hypot(dx, dz) });
  origins.sort((a, b) => a.d - b.d);
  const open = (x: number, y: number, z: number) => {
    const first = backend.blockName({ x, y: y + 1, z }) ?? '';
    if (!AIR.test(first) && !CLEARABLE.test(first)) return false;
    for (let dy = 2; dy <= 10; dy++) if (!AIR.test(backend.blockName({ x, y: y + dy, z }) ?? '')) return false;
    return true;
  };
  for (const o of origins) {
    if (clash(o.x, o.z, o.x + (rows - 1) * 2, o.z + length - 1)) continue;
    const first = surfaceBlock(backend, o.x, o.z, anchor.y);
    if (!first || !SOIL.test(first.name)) continue;
    const cells: Vec[] = [];
    let ok = true;
    for (let r = 0; r < rows && ok; r++) {
      for (let i = 0; i < length && ok; i++) {
        const cell = { x: o.x + r * 2, y: first.y, z: o.z + i };
        ok = SOIL.test(backend.blockName(cell) ?? '') && open(cell.x, cell.y, cell.z);
        cells.push(cell);
      }
    }
    if (!ok) continue;
    const last = cells[cells.length - 1]!;
    const probes = [cells[0]!, last, { x: cells[0]!.x, y: first.y, z: last.z }, { x: last.x, y: first.y, z: cells[0]!.z }, cells[Math.floor(cells.length / 2)]!];
    if (probes.every((c) => nearbyBuild(backend, c) === null)) return cells;
  }
  return null;
}

// ---- plant_trees

interface PlantParams { at: { x: number; z: number } | null; count: number }
const PLANT_HELP = '{count?: all carried, x?, z?}. Plants carried saplings near x/z (default: here), five blocks apart, on open ground away from buildings. Saplings come from leaves: gather {item: "oak_sapling", count: 2} beside standing trees. A tree takes about half an hour to grow.';
const SPACING = 5;

export const plantTrees: ActorRoutine<PlantParams> = {
  name: 'plant_trees',
  summary: 'Plant carried saplings on open ground so there is wood to cut later.',
  params: PLANT_HELP,
  parse(raw) {
    const p = new Params('plant_trees', PLANT_HELP, raw ?? {});
    return { at: p.has('x') && p.has('z') ? { x: p.number('x'), z: p.number('z') } : null, count: p.number('count', { min: 1, max: 32, fallback: 32 }) };
  },
  goal: () => 'planting saplings',
  until: () => 'the carried saplings are planted',
  deadlineMs: () => 10 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    // Dark oak and pale oak only grow from four saplings in a square: not handled here.
    const carried = () => Object.entries(backend.inventory()).filter(([name, n]) => /_sapling$/.test(name) && !/^(dark_oak|pale_oak)_/.test(name) && n > 0);
    if (!carried().length) await takeFromOwnChest(ctx, (name) => /_sapling$/.test(name) && !/^(dark_oak|pale_oak)_/.test(name), p.count);
    if (!carried().length) return blocked('no saplings are carried, and none are in your chest', 'Felling a tree with gather also collects the saplings its leaves drop. Find trees with explore {find: {blocks: ["#logs"]}}.', { inventory: backend.inventory() });
    const anchor = p.at ? { ...p.at, y: backend.position().y } : backend.position();
    if (Math.hypot(anchor.x - backend.position().x, anchor.z - backend.position().z) > 16) {
      const walk = await travelTo(backend, anchor.x, anchor.z, 6, ctx.signal, 5 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach x ${Math.round(anchor.x)}, z ${Math.round(anchor.z)}: ${walk.reason}`, 'Walk closer with go_to, then plant again.', { pos: walk.pos });
    }
    const here = backend.position();
    const spots: { x: number; z: number; d: number }[] = [];
    for (let dx = -20; dx <= 20; dx++) for (let dz = -20; dz <= 20; dz++) spots.push({ x: Math.floor(anchor.x) + dx, z: Math.floor(anchor.z) + dz, d: Math.hypot(dx, dz) });
    spots.sort((a, b) => a.d - b.d);
    const planted: { sapling: string; at: Vec }[] = [];
    // Room to grow: nothing woody already standing within the spacing.
    const crowded = (cell: Vec) => {
      if (planted.some((t) => Math.hypot(t.at.x - cell.x, t.at.z - cell.z) < SPACING)) return true;
      for (let dx = -SPACING + 1; dx < SPACING; dx++) for (let dz = -SPACING + 1; dz < SPACING; dz++) for (let dy = 1; dy <= 3; dy++) {
        if (/_sapling$|_log$|_leaves$/.test(backend.blockName({ x: cell.x + dx, y: cell.y + dy, z: cell.z + dz }) ?? '')) return true;
      }
      return false;
    };
    for (const spot of spots) {
      throwIfAborted(ctx.signal);
      const sapling = carried()[0]?.[0];
      if (!sapling || planted.length >= p.count) break;
      const ground = surfaceBlock(backend, spot.x, spot.z, here.y);
      if (!ground || !SOIL.test(ground.name)) continue;
      const cell = { x: spot.x, y: ground.y, z: spot.z };
      const above = { x: cell.x, y: cell.y + 1, z: cell.z };
      let open = true;
      for (let dy = 1; dy <= 10 && open; dy++) {
        const name = backend.blockName({ x: cell.x, y: cell.y + dy, z: cell.z }) ?? '';
        open = AIR.test(name) || (dy === 1 && CLEARABLE.test(name));
      }
      if (!open || crowded(cell) || nearbyBuild(backend, cell) !== null) continue;
      if (!(await backend.goto({ kind: 'reach', pos: cell }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) continue;
      if (CLEARABLE.test(backend.blockName(above) ?? '')) await backend.dig(above, ctx.signal);
      // Someone else may have planted this very spot a moment ago: only a sapling this actor put down counts.
      const put = await backend.place(sapling, above, ctx.signal);
      if (put.placed && !put.already) planted.push({ sapling, at: above });
    }
    const left = Object.fromEntries(carried());
    if (!planted.length) return blocked('found no open ground to plant on within 20 blocks', 'Give x and z on open grass away from buildings and other trees.', { pos: backend.position(), saplings_carried: left });
    return completed(`planted ${planted.length} sapling${planted.length === 1 ? '' : 's'}`, { planted, saplings_carried: left, next: 'Each grows into a tree in about half an hour of daylight. Cut it with gather; the stump is replanted when a sapling is carried.' });
  },
};

// ---- farm

export const farm: ActorRoutine<FarmParams> = {
  name: 'farm',
  summary: 'Grow food. Lays out your own wheat plot the first time; after that tends it: harvests ripe wheat, re-sows, bakes bread. Needs no animals.',
  params: HELP,
  parse(raw) {
    const p = new Params('farm', HELP, raw ?? {});
    return {
      at: p.has('x') && p.has('z') ? { x: p.number('x'), z: p.number('z') } : null,
      rows: p.number('rows', { min: 1, max: 6, fallback: 3 }),
      length: p.number('length', { min: 2, max: 10, fallback: 5 }),
    };
  },
  goal: () => 'tending the crop plot',
  until: () => 'every cell has been harvested, tilled and sown as far as seeds allow',
  deadlineMs: () => 25 * MINUTE,
  async run(ctx, p) {
    const { backend, state } = ctx.env;
    const count = (name: string) => held(backend, [name]);
    let plot = state.get<FarmInfo | null>('farm', null);
    const isNew = !plot;

    const anchor = plot?.cells[0] ?? (p.at ? { ...p.at, y: backend.position().y } : ctx.env.home() ?? backend.position());
    if (Math.hypot(anchor.x - backend.position().x, anchor.z - backend.position().z) > 24) {
      const walk = await travelTo(backend, anchor.x, anchor.z, 10, ctx.signal, 6 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach the plot area at x ${Math.round(anchor.x)}, z ${Math.round(anchor.z)}: ${walk.reason}`, 'Walk closer with go_to, then farm again.', { pos: walk.pos });
    }
    if (!plot) {
      const others = Object.entries(ctx.env.townPlots()).filter(([owner]) => owner !== ctx.env.config.name).map(([, plot]) => plot);
      const cells = layOut(backend, { ...anchor, y: backend.position().y }, p.rows, p.length, others);
      if (!cells) {
        return blocked(`no level, open, untouched soil for a ${p.rows} by ${p.length} plot within ${SEARCH} blocks of x ${Math.round(anchor.x)}, z ${Math.round(anchor.z)}`,
          'Give x and z on open grass away from buildings and trees, or ask for a smaller plot (rows, length).', { pos: backend.position() });
      }
      // Recorded before any soil is turned, so an interrupted first visit comes back to the same cells.
      plot = { cells, made_at: ctx.env.clock.now() };
      ctx.env.claimPlot(cells);
      ctx.env.log(`farm plot laid out: ${cells.length} cells from ${fmt(cells[0]!)} to ${fmt(cells[cells.length - 1]!)}`);
    }

    const cropAt = (cell: Vec) => backend.blockAt({ x: cell.x, y: cell.y + 1, z: cell.z });
    const unsown = () => plot!.cells.filter((c) => cropAt(c)?.name !== 'wheat').length;
    const notes: string[] = [];

    // A hoe, if any soil still needs turning.
    if (plot.cells.some((c) => SOIL.test(backend.blockName(c) ?? '')) && !HOES.some((h) => count(h) > 0)) {
      // Stone if some is carried: it spares the wood.
      const made = await ctx.child('prepare', { items: { [count('cobblestone') >= 2 ? 'stone_hoe' : 'wooden_hoe']: 1 } });
      if (made.status !== 'completed') notes.push(`no hoe: ${made.summary}`);
    }
    // Seeds from grass, for the first sowing or when the plot has run dry.
    const wanted = Math.min(unsown(), FIRST_SEEDS);
    if (count('wheat_seeds') < wanted && (isNew || unsown() === plot.cells.length)) {
      const got = await ctx.child('gather', { item: 'wheat_seeds', count: wanted, radius: 48 });
      if (got.status !== 'completed') notes.push(`seeds: ${got.summary}`);
    }

    const tally = { harvested: 0, tilled: 0, sown: 0, growing: 0, unplanted: 0, lost: 0, unreachable: 0 };
    for (const cell of plot.cells) {
      throwIfAborted(ctx.signal);
      const above = { x: cell.x, y: cell.y + 1, z: cell.z };
      const crop = cropAt(cell);
      if (crop?.name === 'wheat' && Number(crop.properties.age) < RIPE) { tally.growing += 1; continue; }
      const soil = backend.blockName(cell) ?? '';
      if (soil !== 'farmland' && !SOIL.test(soil)) { tally.lost += 1; continue; }
      const hoe = HOES.find((h) => count(h) > 0);
      const canSow = count('wheat_seeds') > 0 || crop?.name === 'wheat';
      if (crop?.name !== 'wheat' && (!canSow || (soil !== 'farmland' && !hoe))) { tally.unplanted += 1; continue; }
      const near = await backend.goto({ kind: 'reach', pos: cell }, { signal: ctx.signal, timeoutMs: 30_000 });
      if (!near.arrived) { tally.unreachable += 1; continue; }

      if (crop?.name === 'wheat') {
        if (!(await backend.dig(above, ctx.signal)).dug) { tally.unreachable += 1; continue; }
        tally.harvested += 1;
        await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 4000 });
      }
      if (backend.blockName(cell) !== 'farmland') {
        if (CLEARABLE.test(backend.blockName(above) ?? '')) await backend.dig(above, ctx.signal);
        const turned = AIR.test(backend.blockName(above) ?? '') && hoe ? await backend.useBlock(cell, ctx.signal, hoe) : null;
        if (turned?.name !== 'farmland') { tally.unplanted += 1; continue; }
        tally.tilled += 1;
      }
      if (count('wheat_seeds') > 0 && (await backend.place('wheat_seeds', above, ctx.signal)).placed) tally.sown += 1;
      else tally.unplanted += 1;
    }
    await backend.collectDrops({ radius: 8, signal: ctx.signal, timeoutMs: 5000 });

    // Bread from whatever wheat is carried.
    if (count('wheat') >= 3) {
      const baked = await ctx.child('prepare', { items: { bread: count('bread') + Math.floor(count('wheat') / 3) } });
      if (baked.status !== 'completed') notes.push(`bread not baked: ${baked.summary}`);
    }

    const growing = plot.cells.filter((c) => cropAt(c)?.name === 'wheat').length;
    const evidence = {
      plot: { from: plot.cells[0], to: plot.cells[plot.cells.length - 1], cells: plot.cells.length },
      ...tally, growing_now: growing, cells_within_reach_of_water: plot.cells.filter((c) => watered(backend, c)).length, carried: { wheat: count('wheat'), bread: count('bread'), wheat_seeds: count('wheat_seeds') },
      problems: notes.length ? notes : undefined,
      next: growing ? `Wheat ripens about an hour after sowing. Farm again later to harvest; spare seeds from each harvest fill the empty cells.${plot.cells.some((c) => !watered(backend, c)) ? ' The soil is dry: water_plot brings water, which makes wheat grow much faster and keeps the soil from turning back to dirt.' : ''}` : undefined,
    };
    if (!growing) {
      return blocked(`the plot at ${fmt(plot.cells[0]!)} has nothing growing${notes.length ? `: ${notes.join('; ')}` : ''}`,
        'It needs a hoe (wood for one) and wheat seeds (from breaking grass). Get those, then farm again.', evidence);
    }
    const parts = [tally.harvested ? `harvested ${tally.harvested} wheat` : '', tally.sown ? `sowed ${tally.sown}` : '', `${growing} of ${plot.cells.length} cells growing`, count('bread') ? `${count('bread')} bread carried` : ''];
    return completed(`farm tended: ${parts.filter(Boolean).join(', ')}`, evidence);
  },
};

// ---- water: a pool that refills itself, and a square of water in each plot

/** Water this close to a plot is near enough to fetch from; farther than that, a pool is dug beside the plot once. */
const NEAR_WATER = 40;
const POOL = 'water-pool';
const BUCKET_HELP = 'A bucket is three iron ingots. Iron ore is seldom in plain view: strip_mine {item: "raw_iron", count: 3} digs for it. Then run this again; it smelts the iron and makes the bucket.';

/** Bucket work shared by the pool and the plot: finding water that refills, filling, digging a hole and pouring into it. */
function waterWork(ctx: Ctx) {
  const { backend } = ctx.env;
  const count = (name: string) => held(backend, [name]);
  const still = (p: Vec) => { const b = backend.blockAt(p); return b?.name === 'water' && Number(b.properties.level ?? 0) === 0; };
  /** Still water with still water on two sides refills itself: a bucketful taken there harms nothing. */
  const refillable = () => backend.findBlocks(['water'], { radius: 96, max: 800, exposedOnly: false }).filter((p) =>
    still(p) && AIR.test(backend.blockName({ x: p.x, y: p.y + 1, z: p.z }) ?? '')
    && [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => still({ x: p.x + dx!, y: p.y, z: p.z + dz! })).length >= 2);
  /** Fills empty buckets until `want` full ones are carried. Returns what stopped it, or null. */
  const fill = async (want: number): Promise<string | null> => {
    if (count('water_bucket') >= want) return null;
    const sources = refillable();
    if (!sources.length) return 'no open still water seen within 96 blocks to fill a bucket';
    for (const source of sources.filter((_, i) => i % Math.max(1, Math.floor(sources.length / 5)) === 0).slice(0, 5)) {
      throwIfAborted(ctx.signal);
      if (!(await travelTo(backend, source.x, source.z, 3, ctx.signal, 4 * MINUTE)).arrived) continue;
      for (let tries = 0; tries < 4 && count('water_bucket') < want && count('bucket') > 0; tries++) {
        await backend.useItem('bucket', { x: source.x + 0.5, y: source.y + 0.9, z: source.z + 0.5 }, ctx.signal);
        await ctx.env.clock.sleep(700, ctx.signal); // the water closes over again
      }
      if (count('water_bucket') >= Math.min(want, count('water_bucket') + count('bucket'))) return null;
    }
    return count('water_bucket') ? null : 'reached water but the bucket did not fill';
  };
  const hole = async (cell: Vec): Promise<boolean> => {
    if (backend.blockName(cell) === 'water' || AIR.test(backend.blockName(cell) ?? '')) return true;
    await backend.goto({ kind: 'reach', pos: cell }, { signal: ctx.signal, timeoutMs: 30_000 });
    const above = { x: cell.x, y: cell.y + 1, z: cell.z };
    if (!AIR.test(backend.blockName(above) ?? '')) await backend.dig(above, ctx.signal);
    return (await backend.dig(cell, ctx.signal)).dug;
  };
  /**
   * Pours from a square right beside the hole, in a straight line with it and with nothing growing
   * on it: a crop or a tuft of grass in the line of sight catches the pour, and the water then lands
   * on top of the ground and runs everywhere.
   */
  const pour = async (into: Vec): Promise<boolean> => {
    const sides = [[0, 1], [0, -1], [1, 0], [-1, 0]].map(([dx, dz]) => ({ x: into.x + dx!, y: into.y + 1, z: into.z + dz! }))
      .filter((c) => AIR.test(backend.blockName(c) ?? '') && AIR.test(backend.blockName({ ...c, y: c.y + 1 }) ?? '') && !/^(air|cave_air|water)$/.test(backend.blockName({ ...c, y: c.y - 1 }) ?? 'air'));
    for (const stand of sides) {
      if (!(await backend.goto({ kind: 'near', pos: { x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 }, range: 0.35 }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) continue;
      await backend.useItem('water_bucket', { x: into.x + 0.5, y: into.y + 0.02, z: into.z + 0.5 }, ctx.signal);
      await ctx.env.clock.sleep(800, ctx.signal);
      break;
    }
    return still(into);
  };
  /** Water spilt on top of the ground is scooped back up: left there it washes crops out. */
  const scoopSpills = async (around: Vec, keep: Vec[]): Promise<number> => {
    let scooped = 0;
    for (let dy = 1; dy <= 3; dy++) for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) {
      const spill = { x: around.x + dx, y: around.y + dy, z: around.z + dz };
      if (!still(spill) || !count('bucket') || keep.some((k) => k.x === spill.x && k.y === spill.y && k.z === spill.z)) continue;
      throwIfAborted(ctx.signal);
      await backend.goto({ kind: 'near', pos: spill, range: 3 }, { signal: ctx.signal, timeoutMs: 30_000 });
      const before = count('water_bucket');
      await backend.useItem('bucket', { x: spill.x + 0.5, y: spill.y + 0.5, z: spill.z + 0.5 }, ctx.signal);
      await ctx.env.clock.sleep(600, ctx.signal);
      if (count('water_bucket') > before && !still(spill)) scooped += 1;
    }
    if (scooped) await ctx.env.clock.sleep(7000, ctx.signal); // what had run off drains away
    return scooped;
  };
  /** A bucket, made if none is carried. Returns the outcome that stopped it, or null. */
  const bucket = async () => {
    if (count('water_bucket') || count('bucket')) return null;
    const made = await ctx.child('prepare', { items: { bucket: 1 } });
    return made.status === 'completed' ? null : blocked(`no bucket: ${made.summary}`, BUCKET_HELP, { ...made.evidence, carried: { raw_iron: count('raw_iron'), iron_ingot: count('iron_ingot'), bucket: 0 } });
  };
  return { count, still, refillable, fill, hole, pour, scoopSpills, bucket };
}

// ---- water_pool

interface PoolParams { at: { x: number; z: number } | null }
const POOL_HELP = '{x?, z?} (default: where you stand). Needs a bucket (made if none is carried) and open water within 96 blocks to fill it from; two buckets save a second walk.';

export const waterPool: ActorRoutine<PoolParams> = {
  name: 'water_pool',
  summary: 'Make a two-by-two pool of water that refills itself for ever: dig the four squares, pour a bucketful into two opposite corners, and the other two fill on their own. One pool near the town lets everyone fill buckets there for their plots.',
  params: POOL_HELP,
  parse(raw) {
    const p = new Params('water_pool', POOL_HELP, raw ?? {});
    return { at: p.has('x') && p.has('z') ? { x: p.number('x'), z: p.number('z') } : null };
  },
  goal: () => 'making a two-by-two pool of water',
  until: () => 'all four squares of the pool hold still water',
  deadlineMs: () => 40 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const w = waterWork(ctx);
    const anchor = p.at ? { ...p.at, y: backend.position().y } : backend.position();
    if (Math.hypot(anchor.x - backend.position().x, anchor.z - backend.position().z) > 12) {
      const walk = await travelTo(backend, anchor.x, anchor.z, 4, ctx.signal, 6 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach x ${Math.round(anchor.x)}, z ${Math.round(anchor.z)}: ${walk.reason}`, 'Walk closer with go_to, then try again.', { pos: walk.pos });
    }
    // A pool already begun here is carried on with rather than dug again.
    let origin = (ctx.progress.origin as Vec | undefined) ?? ctx.env.townBuildings().find((b) => b.design === POOL && Math.hypot(b.origin.x - anchor.x, b.origin.z - anchor.z) <= 32)?.origin ?? null;
    if (!origin) {
      const plots = Object.values(ctx.env.townPlots());
      const inPlot = (x: number, z: number) => plots.some((t) => x >= Math.min(t.from.x, t.to.x) - 1 && x <= Math.max(t.from.x, t.to.x) + 1 && z >= Math.min(t.from.z, t.to.z) - 1 && z <= Math.max(t.from.z, t.to.z) + 1);
      const top = (x: number, z: number) => surfaceBlock(backend, x, z, anchor.y);
      // Any level patch will do: the four squares and a ring of soil round them, clear of every plot and building.
      search: for (let reach = 2; reach <= 24; reach++) for (let i = 0; i < 16; i++) {
        const x = Math.floor(anchor.x + Math.cos((i * Math.PI) / 8) * reach);
        const z = Math.floor(anchor.z + Math.sin((i * Math.PI) / 8) * reach);
        const here = top(x, z);
        if (!here || !SOIL.test(here.name)) continue;
        let ok = true;
        for (let dx = -1; dx <= 2 && ok; dx++) for (let dz = -1; dz <= 2 && ok; dz++) {
          const ground = top(x + dx, z + dz);
          ok = ground !== null && ground.y === here.y && SOIL.test(ground.name) && !inPlot(x + dx, z + dz);
        }
        if (ok && nearbyBuild(backend, { x, y: here.y, z }) === null) { origin = { x, y: here.y, z }; break search; }
      }
      if (!origin) return blocked('no level open ground within 24 blocks to dig a pool on', 'Give x and z on a level patch of grass away from buildings and plots.', { pos: backend.position() });
      ctx.save({ origin });
    }
    const corners = [origin, { x: origin.x + 1, y: origin.y, z: origin.z + 1 }, { x: origin.x + 1, y: origin.y, z: origin.z }, { x: origin.x, y: origin.y, z: origin.z + 1 }];
    const full = () => corners.filter(w.still).length;
    const report = () => ({ pool: { from: origin, to: corners[1] }, squares_holding_still_water: full(), buckets: w.count('bucket'), water_buckets: w.count('water_bucket') });
    if (full() === 4) { ctx.env.recordBuilding(POOL, origin); return completed(`the pool at ${fmt(origin)} is full and refills itself`, report()); }

    const noBucket = await w.bucket();
    if (noBucket) return noBucket;
    for (const cell of corners) if (!(await w.hole(cell))) return blocked(`could not dig the pool square at ${fmt(cell)}`, 'Run water_pool again from beside it.', report());
    await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 3000 });
    await w.scoopSpills(origin, corners);
    for (const corner of corners.slice(0, 2)) {
      throwIfAborted(ctx.signal);
      if (w.still(corner)) continue;
      // Both corners' worth in one trip when two buckets are carried.
      const problem = await w.fill(Math.min(2 - corners.slice(0, 2).filter(w.still).length, w.count('bucket') + w.count('water_bucket')));
      if (problem) return blocked(`the pool at ${fmt(origin)} is dug but not filled: ${problem}`, 'Walk towards a pond, river or the sea (explore turns at water, so it finds it), then run water_pool again with this x and z.', { ...report(), pos: backend.position() });
      if (!(await travelTo(backend, corner.x, corner.z, 4, ctx.signal, 6 * MINUTE)).arrived || !(await w.pour(corner))) {
        return blocked(`could not pour water into the pool corner at ${fmt(corner)}`, 'Run water_pool again: it carries on from the pool as it stands.', report());
      }
      ctx.env.log(`water poured into the pool corner at ${fmt(corner)}`);
    }
    await ctx.env.clock.sleep(3000, ctx.signal); // the two empty squares fill from their neighbours
    if (full() < 4) return blocked(`the pool at ${fmt(origin)} holds still water in ${full()} of 4 squares`, 'Run water_pool again to top it up.', report());
    ctx.env.recordBuilding(POOL, origin);
    ctx.env.log(`pool finished at ${fmt(origin)}`);
    return completed(`a two-by-two pool of water stands at ${fmt(origin)} and refills itself: anyone can fill a bucket there`, report());
  },
};

// ---- water_plot

const WATER_HELP = '{}. Needs a crop plot (farm makes one). Uses a carried bucket or makes one: three iron ingots, smelted from raw iron in a furnace.';

/** The plot's own water: one square in the walking strip between two rows, as near the middle as the rows allow. */
function waterSquare(cells: Vec[]): Vec {
  const xs = [...new Set(cells.map((c) => c.x))].sort((a, b) => a - b);
  const zs = cells.map((c) => c.z).sort((a, b) => a - b);
  const middle = (xs[0]! + xs[xs.length - 1]!) / 2;
  const strips = xs.length > 1 ? xs.slice(0, -1).map((x) => x + 1) : [xs[0]! + 1];
  const x = strips.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0]!;
  return { x, y: cells[0]!.y, z: zs[Math.floor(zs.length / 2)]! };
}

export const waterPlot: ActorRoutine<Record<string, never>> = {
  name: 'water_plot',
  summary: 'Give your wheat plot water: a bucketful poured into a one-square hole in the middle of the plot, which keeps the soil within four blocks moist (wheat grows much faster and the soil stops drying back to dirt). With no lake, pond or pool near, it first makes a two-by-two pool beside the plot (see water_pool).',
  params: WATER_HELP,
  parse: () => ({}),
  goal: () => 'bringing water to the crop plot',
  until: () => 'still water stands in the plot',
  deadlineMs: () => 45 * MINUTE,
  async run(ctx) {
    const { backend, state } = ctx.env;
    const w = waterWork(ctx);
    const plot = state.get<FarmInfo | null>('farm', null);
    if (!plot) return blocked('you have no crop plot yet', 'Run farm first: it lays the plot out. Then give it water.');
    const square = plot.water ?? waterSquare(plot.cells);
    const toPlot = async () => travelTo(backend, square.x, square.z, 4, ctx.signal, 6 * MINUTE);
    if (Math.hypot(square.x - backend.position().x, square.z - backend.position().z) > 24) {
      const walk = await toPlot();
      if (!walk.arrived) return blocked(`could not reach the plot at ${fmt(square)}: ${walk.reason}`, 'Walk closer with go_to, then try again.', { pos: walk.pos });
    }
    const report = () => ({ water_at: square, holds: backend.blockName(square), still_water: w.still(square), plot_cells: plot.cells.length, cells_within_reach_of_water: plot.cells.filter((c) => watered(backend, c)).length });
    if (w.still(square)) return completed(`water already stands in the plot at ${fmt(square)}`, report());

    const noBucket = await w.bucket();
    if (noBucket) return noBucket;
    const spills = await w.scoopSpills(square, [square]);
    if (spills) ctx.env.log(`scooped up ${spills} spilt water block${spills === 1 ? '' : 's'} from on top of the plot`);

    // With no lake, pond or pool near the plot, a pool is made beside it first, once.
    let poolNote: string | undefined;
    if (!w.count('water_bucket') && !w.refillable().some((p) => Math.hypot(p.x - square.x, p.z - square.z) <= NEAR_WATER)) {
      const pool = await ctx.child('water_pool', { x: square.x, z: square.z });
      if (pool.status !== 'completed') return { ...pool, summary: `no water near the plot, and the pool is not ready: ${pool.summary}` };
      poolNote = pool.summary;
    }
    const problem = await w.fill(1);
    if (problem) return blocked(problem, 'Walk towards a pond, river or the sea, then run water_plot again.', { ...report(), bucket: w.count('bucket'), pos: backend.position() });
    const walk = await toPlot();
    if (!walk.arrived) return blocked(`carrying water, but could not get back to the plot at ${fmt(square)}: ${walk.reason}`, 'Walk there with go_to, then run water_plot again.', { ...report(), water_bucket: w.count('water_bucket') });
    if (!(await w.hole(square))) return blocked(`could not dig the water hole at ${fmt(square)}`, 'Stand beside that spot and run water_plot again.', { ...report(), water_bucket: w.count('water_bucket') });
    if (!(await w.pour(square))) return blocked(`poured, but the hole at ${fmt(square)} holds ${backend.blockName(square)}, not still water`, 'Run water_plot again: it scoops up what was spilt and pours once more.', { ...report(), water_bucket: w.count('water_bucket'), bucket: w.count('bucket') });
    state.set('farm', { ...plot, water: square });
    ctx.env.log(`water poured into the plot at ${fmt(square)}`);
    const r = report();
    return completed(`water now stands in the plot at ${fmt(square)}; ${r.cells_within_reach_of_water} of ${plot.cells.length} cells are within reach of it`, { ...r, bucket: w.count('bucket'), ...(poolNote ? { pool: poolNote } : {}), next: 'Soil that had dried to dirt needs tilling and sowing again: run farm.' });
  },
};

// ---- plant_flowers

const FLOWER = /_tulip$|^(dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|pink_petals|wildflowers)$/;
const FLOWER_HELP = '{count?: all carried, x?, z?}. Sets carried flowers on grass around x/z (default: here), two blocks apart. Flowers are picked with gather {item: "poppy", count: 6} where they grow wild.';

export const plantFlowers: ActorRoutine<PlantParams> = {
  name: 'plant_flowers',
  summary: 'Plant carried flowers on the grass around a spot: beside a path, round the well, in front of a house. They stay where they are put.',
  params: FLOWER_HELP,
  parse(raw) {
    const p = new Params('plant_flowers', FLOWER_HELP, raw ?? {});
    return { at: p.has('x') && p.has('z') ? { x: p.number('x'), z: p.number('z') } : null, count: p.number('count', { min: 1, max: 64, fallback: 64 }) };
  },
  goal: () => 'planting flowers',
  until: () => 'the carried flowers are planted',
  deadlineMs: () => 10 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const carried = () => Object.entries(backend.inventory()).filter(([name, n]) => FLOWER.test(name) && n > 0);
    if (!carried().length) await takeFromOwnChest(ctx, (name) => FLOWER.test(name), p.count);
    if (!carried().length) return blocked('no flowers are carried, and none are in your chest', 'Pick some where they grow wild: gather {item: "dandelion", count: 6} or {item: "poppy", count: 6}.', { inventory: backend.inventory() });
    const anchor = p.at ? { ...p.at, y: backend.position().y } : backend.position();
    if (Math.hypot(anchor.x - backend.position().x, anchor.z - backend.position().z) > 12) {
      const walk = await travelTo(backend, anchor.x, anchor.z, 4, ctx.signal, 5 * MINUTE);
      if (!walk.arrived) return blocked(`could not reach x ${Math.round(anchor.x)}, z ${Math.round(anchor.z)}: ${walk.reason}`, 'Walk closer with go_to, then plant again.', { pos: walk.pos });
    }
    const plots = Object.values(ctx.env.townPlots());
    const inPlot = (x: number, z: number) => plots.some((t) => x >= Math.min(t.from.x, t.to.x) - 1 && x <= Math.max(t.from.x, t.to.x) + 1 && z >= Math.min(t.from.z, t.to.z) - 1 && z <= Math.max(t.from.z, t.to.z) + 1);
    const planted: { flower: string; at: Vec }[] = [];
    for (const ring of [2, 4, 6, 8]) {
      const steps = Math.max(6, Math.round(Math.PI * ring));
      for (let i = 0; i < steps; i++) {
        throwIfAborted(ctx.signal);
        const flower = carried()[planted.length % Math.max(1, carried().length)]?.[0];
        if (!flower || planted.length >= p.count) break;
        const x = Math.floor(anchor.x + Math.cos((i / steps) * 2 * Math.PI) * ring);
        const z = Math.floor(anchor.z + Math.sin((i / steps) * 2 * Math.PI) * ring);
        const ground = surfaceBlock(backend, x, z, anchor.y);
        if (!ground || ground.name !== 'grass_block' || inPlot(x, z)) continue;
        const spot = { x, y: ground.y + 1, z };
        if (!/^(air|cave_air|short_grass)$/.test(backend.blockName(spot) ?? '')) continue;
        if (!(await backend.goto({ kind: 'reach', pos: { x, y: ground.y, z } }, { signal: ctx.signal, timeoutMs: 20_000 })).arrived) continue;
        if (backend.blockName(spot) === 'short_grass') await backend.dig(spot, ctx.signal);
        const put = await backend.place(flower, spot, ctx.signal);
        if (put.placed && !put.already) planted.push({ flower, at: spot });
      }
    }
    const left = Object.fromEntries(carried());
    if (!planted.length) return blocked('found no open grass to plant on within 8 blocks', 'Give x and z on grass, away from paths, plots and buildings.', { pos: backend.position(), flowers_carried: left });
    return completed(`planted ${planted.length} flower${planted.length === 1 ? '' : 's'}`, { planted: planted.slice(0, 12), flowers_carried: left });
  },
};

// ---- road

interface RoadParams { from: { x: number; z: number } | null; to: { x: number; z: number }; surface: string; width: number; level: boolean; relay: boolean; join: boolean }
const ROAD_HELP = '{join: true} lays a road from the heart of the town to each home and main work that has none. {relay: true} lays every road the town has on record again, each on a level line. Or {to: {x, z}, from?: {x, z} (default: where you stand), surface?: "dirt_path" (default: a shovel pressed into grass, needs no materials) | "cobblestone" | "gravel" | "stone_bricks" | any block you can obtain, width?: 2, level?: true}. Lays the road between the two points and levels it as it goes: bumps up to three blocks are cut down and dips up to three blocks filled in (with carried dirt or stone), so the road runs flat where it can and never rises or falls more than one block at a step. level: false just follows the ground. It only replaces natural soil: buildings, plots and water are left alone and the road resumes beyond them.';
const ROAD_GROUND = /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|sand|gravel|dirt_path)$/;
/** Ground a road may be cut through or built up on, and what a dip is filled with. */
const ROAD_GRADEABLE = /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|sand|gravel|stone|andesite|diorite|granite|dirt_path)$/;
const ROAD_FILL = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'tuff'];
/** What a road is laid to. */
const JOINED = new Set(['workshop', 'storehouse', 'animal-pen', 'rail-station', 'water-pool', 'watch-cairn']);
const MAX_GRADE = 3; // how far the road's line may leave the lie of the land, and the highest bank that is filled
const MAX_CUT = 6;   // a cutting through a rise may go this deep: digging costs nothing
const SHOVELS = ['wooden_shovel', 'stone_shovel', 'copper_shovel', 'iron_shovel', 'golden_shovel', 'diamond_shovel', 'netherite_shovel'];

/**
 * The height a road runs at, square by square. It aims for the straight line between its two ends,
 * which changes height as few times as the ends allow. Where the ground stands more than `reach`
 * above or below that line the road gives way to it, and the result never steps more than one block
 * from one square to the next. Slopes are made by cutting down, which costs nothing, so a hill in
 * the way gets a cutting rather than a ramp of carried earth.
 */
export function roadGrade(heights: number[], reach: number): number[] {
  if (!heights.length) return [];
  const middle = (ns: number[]) => [...ns].sort((x, y) => x - y)[Math.floor(ns.length / 2)]!;
  // The lie of the land: one bump or one hole in a square does not count.
  const lie = heights.map((_, i) => middle(heights.slice(Math.max(0, i - 1), i + 2)));
  const first = middle(heights.slice(0, 5));
  const last = middle(heights.slice(-5));
  const grade = lie.map((ground, i) => Math.min(ground + reach, Math.max(ground - reach, Math.round(first + ((last - first) * i) / Math.max(1, lie.length - 1)))));
  for (let i = 1; i < grade.length; i++) grade[i] = Math.min(grade[i]!, grade[i - 1]! + 1);
  for (let i = grade.length - 2; i >= 0; i--) grade[i] = Math.min(grade[i]!, grade[i + 1]! + 1);
  return grade;
}

export function roadRoutine(game: GameData): ActorRoutine<RoadParams> {
  return {
    name: 'road',
    summary: 'Lay a level road or footpath between two points: trodden earth by default, or a surface of blocks. It cuts small bumps and fills small dips so the way runs flat where the ground allows. Use it to join the houses, the well, the workshop and the station.',
    params: ROAD_HELP,
    parse(raw) {
      const p = new Params('road', ROAD_HELP, raw);
      const point = (key: string) => { const v = (raw as any)?.[key]; return v && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.z)) ? { x: Math.floor(Number(v.x)), z: Math.floor(Number(v.z)) } : null; };
      const relay = p.has('relay') && (raw as any).relay === true;
      const join = p.has('join') && (raw as any).join === true;
      const to = point('to') ?? (relay || join ? { x: 0, z: 0 } : null);
      if (!to) throw p.error('"to" must be {x, z}; or pass join: true to lay roads from the heart of the town to its homes and works, or relay: true to lay every road again');
      const surface = p.string('surface', 'dirt_path');
      if (surface !== 'dirt_path' && (!game.isBlock(surface) || !game.isItem(surface))) throw p.error(`"${surface}" is not a block that can be laid`);
      return { from: point('from'), to, surface, width: p.number('width', { min: 1, max: 3, fallback: 2 }), level: !p.has('level') || (raw as any).level !== false, relay, join };
    },
    goal: (p) => (p.join ? 'joining the town\'s homes and works to its heart by road' : p.relay ? 'laying every road of the town again, level' : `laying a ${p.surface === 'dirt_path' ? 'footpath' : `${p.surface} road`} to ${p.to.x}, ${p.to.z}`),
    until: () => 'every square of soil along the line carries the road surface',
    deadlineMs: () => 40 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      if (p.join) {
        // A road from the heart of the town to every home and main work that has none yet, the nearest first.
        const heart = ctx.env.townView().heart;
        if (!heart) return blocked('there is no town to lay roads in yet', 'Homes and buildings come first.', {});
        const hasDoor = (design: string) => { try { return ctx.env.schematics.load(design).targets.some((t) => t.block.endsWith('_door')); } catch { return false; } };
        const roads = ctx.env.townBuildings().filter((b) => b.design === 'road' && b.to);
        const served = (x: number, z: number) => roads.some((r) => Math.hypot(r.to!.x - x, r.to!.z - z) <= 8 || Math.hypot(r.origin.x - x, r.origin.z - z) <= 8);
        const ends = [
          ...Object.entries(ctx.env.townHomes()).map(([owner, h]) => ({ what: `${owner}'s home`, x: (h.origin ?? h).x, z: (h.origin ?? h).z })),
          ...ctx.env.townBuildings().filter((b) => JOINED.has(b.design) || hasDoor(b.design)).map((b) => ({ what: b.design, x: b.origin.x, z: b.origin.z })),
        ].filter((e) => Math.hypot(e.x - heart.x, e.z - heart.z) > 10 && !served(e.x, e.z))
          .sort((a, b) => Math.hypot(a.x - heart.x, a.z - heart.z) - Math.hypot(b.x - heart.x, b.z - heart.z));
        // Every road there is: the land along it is gone over, once in a while.
        const passed: string[] = [];
        if (!ends.length) for (const r of roads) {
          throwIfAborted(ctx.signal);
          const key = `smoothed:${r.origin.x},${r.origin.z}:${r.to!.x},${r.to!.z}`;
          if (ctx.env.clock.now() - ctx.env.state.get<number>(key, 0) < 60 * MINUTE) continue;
          await travelTo(backend, (r.origin.x + r.to!.x) / 2, (r.origin.z + r.to!.z) / 2, 12, ctx.signal, 4 * MINUTE);
          const smooth = await ctx.child('smooth_land', { from: { x: r.origin.x, z: r.origin.z }, to: r.to! });
          if (smooth.status === 'completed') ctx.env.state.set(key, ctx.env.clock.now());
          passed.push(smooth.summary);
        }
        if (!ends.length) return completed('every home and work of the town already has a road to it', { roads: roads.length, land_gone_over: passed });
        const done: unknown[] = [];
        for (const end of ends.slice(0, 3)) {
          const out = await ctx.child('road', { from: { x: heart.x, z: heart.z }, to: { x: end.x - 2, z: end.z - 2 } });
          done.push({ to: end.what, at: { x: end.x, z: end.z }, result: out.status, summary: out.summary });
        }
        const fine = done.filter((d: any) => d.result === 'completed').length;
        if (!fine) return blocked(`none of the ${done.length} roads could be laid`, 'Carry a shovel, then try again.', { roads: done, still_without_a_road: ends.length });
        return completed(`${fine} roads laid from the heart of the town`, { roads: done, still_without_a_road: ends.length - fine });
      }
      if (p.relay) {
        // Every road the town has on record, one after another, each brought to its level line.
        const roads = ctx.env.townBuildings().filter((b) => b.design === 'road' && b.to);
        if (!roads.length) return blocked('the town has no road on record to lay again', 'Lay one first with road {to: {x, z}}.', {});
        const done: unknown[] = [];
        for (const road of roads) {
          const out = await ctx.child('road', { from: { x: road.origin.x, z: road.origin.z }, to: road.to, surface: road.surface ?? 'dirt_path', width: road.width ?? 2 });
          const lev = (out.evidence as any)?.levelled;
          done.push({ from: { x: road.origin.x, z: road.origin.z }, to: road.to, result: out.status, summary: out.summary, ...(lev ? { blocks_cut: lev.blocks_cut, blocks_filled: lev.blocks_filled, rises_and_falls: lev.rises_and_falls_along_the_road } : {}) });
        }
        const fine = done.filter((d: any) => d.result === 'completed').length;
        if (!fine) return blocked(`none of the ${roads.length} roads could be laid again`, 'Carry a shovel (and earth for the dips), then try again.', { roads: done });
        return completed(`${fine} of ${roads.length} roads laid again on a level line`, { roads: done });
      }
      const from = p.from ?? { x: Math.floor(backend.position().x), z: Math.floor(backend.position().z) };
      const length = Math.round(Math.hypot(p.to.x - from.x, p.to.z - from.z));
      if (length > 160) return blocked(`the road would be ${length} blocks long`, 'Lay it in stretches of at most 160 blocks.', { from, to: p.to });
      // The squares of the road: a line between the points, widened to one side.
      const along = Math.abs(p.to.x - from.x) >= Math.abs(p.to.z - from.z);
      const squares: { x: number; z: number; i: number }[] = [];
      for (let i = 0; i <= length; i++) {
        const x = Math.round(from.x + ((p.to.x - from.x) * i) / Math.max(1, length));
        const z = Math.round(from.z + ((p.to.z - from.z) * i) / Math.max(1, length));
        for (let w = 0; w < p.width; w++) {
          const sq = along ? { x, z: z + w, i } : { x: x + w, z, i };
          if (!squares.some((q) => q.x === sq.x && q.z === sq.z)) squares.push(sq);
        }
      }
      const plots = Object.values(ctx.env.townPlots());
      const inPlot = (x: number, z: number) => plots.some((t) => x >= Math.min(t.from.x, t.to.x) && x <= Math.max(t.from.x, t.to.x) && z >= Math.min(t.from.z, t.to.z) && z <= Math.max(t.from.z, t.to.z));
      // The line is looked at from where it can be seen: just after joining, the land is not there yet.
      for (let wait = 0; wait < 15 && [from, p.to].some((e) => topOfColumn(backend, e.x, e.z) === null); wait++) {
        if (wait === 4) await travelTo(backend, (from.x + p.to.x) / 2, (from.z + p.to.z) / 2, 12, ctx.signal, 3 * MINUTE);
        await ctx.env.clock.sleep(1500, ctx.signal);
      }
      // The road's line: see roadGrade.
      const near = backend.position().y;
      const heights: number[] = [];
      for (let i = 0; i <= length; i++) {
        const x = Math.round(from.x + ((p.to.x - from.x) * i) / Math.max(1, length));
        const z = Math.round(from.z + ((p.to.z - from.z) * i) / Math.max(1, length));
        heights.push(surfaceBlock(backend, x, z, heights[i - 1] ?? near)?.y ?? heights[i - 1] ?? Math.floor(near) - 1);
      }
      const grade = roadGrade(heights, MAX_GRADE);
      const work = { cut: 0, filled: 0 };
      /** Brings one square to the road's height: digs what stands above it, fills what lies below. Stops at anything built. */
      const levelTo = async (sq: { x: number; z: number }, groundY: number, want: number): Promise<void> => {
        const at = (y: number) => ({ x: sq.x, y, z: sq.z });
        if (groundY > want) {
          for (let y = groundY + 1; y > want; y--) {
            const name = backend.blockName(at(y)) ?? '';
            if (AIR.test(name)) continue;
            if (!isWorldGenerated(name) || /^(water|lava)$/.test(name) || !(await backend.dig(at(y), ctx.signal)).dug) return;
            if (y <= groundY) work.cut += 1;
          }
          await backend.collectDrops({ radius: 3, signal: ctx.signal, timeoutMs: 1500 });
        } else {
          const plant = backend.blockName(at(groundY + 1)) ?? '';
          if (!AIR.test(plant) && (!CLEARABLE.test(plant) || !(await backend.dig(at(groundY + 1), ctx.signal)).dug)) return;
          for (let y = groundY + 1; y <= want; y++) {
            // Earth on top where a footpath is to be pressed into it; anything solid underneath.
            const fill = (y === want && p.surface === 'dirt_path' ? ['dirt', ...ROAD_FILL] : ROAD_FILL).find((name) => held(backend, [name]) > 0);
            if (!fill || !(await backend.place(fill, at(y), ctx.signal)).placed) return;
            work.filled += 1;
          }
        }
      };
      if (p.surface === 'dirt_path') {
        if (!SHOVELS.some((name) => held(backend, [name]) > 0)) {
          const made = await ctx.child('prepare', { items: { [held(backend, ['cobblestone']) > 0 ? 'stone_shovel' : 'wooden_shovel']: 1 } });
          if (made.status !== 'completed') return blocked(`no shovel: ${made.summary}`, 'A shovel is one plank or cobblestone and two sticks. Or give a block as the surface.', { ...made.evidence });
        }
      } else {
        const todo = squares.filter((q) => { const g = surfaceBlock(backend, q.x, q.z, backend.position().y); return g && ROAD_GROUND.test(g.name) && g.name !== p.surface; }).length;
        const got = await ctx.child('prepare', { items: { [p.surface]: Math.min(todo, 128) } });
        if (got.status !== 'completed' && held(backend, [p.surface]) === 0) return blocked(`no ${p.surface} for the road: ${got.summary}`, 'Gather or craft it first, or lay a footpath (surface: "dirt_path").', { ...got.evidence });
      }
      const done = Number(ctx.progress.done ?? 0);
      const tally = { laid: 0, already: 0, left_alone: 0, unreachable: 0 };
      // What the road runs on: paving blocks, one a square. A footpath needs only the shovel.
      const paving: Supply[] = p.surface === 'dirt_path' ? [] : [{ what: p.surface, left: () => held(backend, [p.surface]), perBlock: 1 }];
      const lacking = shortfalls(paving, squares.length);
      for (const [index, sq] of squares.entries()) {
        throwIfAborted(ctx.signal);
        if (index < done) continue;
        const want = grade[sq.i]!;
        let ground = surfaceBlock(backend, sq.x, sq.z, want);
        if (!ground) { await travelTo(backend, sq.x, sq.z, 8, ctx.signal, MINUTE); ground = surfaceBlock(backend, sq.x, sq.z, want); }
        if (!ground) { tally.unreachable += 1; continue; }
        if (p.level && ground.y !== want && ground.y - want <= MAX_CUT && want - ground.y <= MAX_GRADE && ROAD_GRADEABLE.test(ground.name) && !inPlot(sq.x, sq.z)) {
          if ((await backend.goto({ kind: 'reach', pos: { x: sq.x, y: Math.min(ground.y, want), z: sq.z } }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) {
            await levelTo(sq, ground.y, want);
            ground = surfaceBlock(backend, sq.x, sq.z, want) ?? ground;
          }
        }
        const cell = { x: sq.x, y: ground.y, z: sq.z };
        const above = { ...cell, y: cell.y + 1 };
        if (ground.name === p.surface) { tally.already += 1; continue; }
        if (!ROAD_GROUND.test(ground.name) || inPlot(sq.x, sq.z)) { tally.left_alone += 1; continue; }
        if (!(await backend.goto({ kind: 'reach', pos: cell }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) { tally.unreachable += 1; continue; }
        if (!AIR.test(backend.blockName(above) ?? '')) {
          if (!CLEARABLE.test(backend.blockName(above) ?? '') || !(await backend.dig(above, ctx.signal)).dug) { tally.left_alone += 1; continue; }
        }
        if (p.surface === 'dirt_path') {
          const shovel = SHOVELS.find((name) => held(backend, [name]) > 0);
          if (!shovel) break;
          if (ground.name !== 'grass_block' && ground.name !== 'dirt' && ground.name !== 'coarse_dirt' && ground.name !== 'podzol' && ground.name !== 'rooted_dirt') { tally.left_alone += 1; continue; }
          const turned = await backend.useBlock(cell, ctx.signal, shovel);
          if (turned?.name === 'dirt_path') tally.laid += 1; else tally.unreachable += 1;
        } else {
          if (reach(paving).blocks < 1) break;
          if (!(await backend.dig(cell, ctx.signal)).dug) { tally.unreachable += 1; continue; }
          const put = await backend.place(p.surface, cell, ctx.signal);
          if (put.placed) tally.laid += 1; else tally.unreachable += 1;
        }
        if (index % 8 === 0) ctx.save({ done: index });
      }
      const steps = grade.slice(1).filter((y, i) => y !== grade[i]).length;
      const evidence = { from, to: p.to, surface: p.surface, squares: squares.length, ...tally, ...(p.level ? { levelled: { blocks_cut: work.cut, blocks_filled: work.filled, rises_and_falls_along_the_road: steps, height_from: grade[0], height_to: grade[grade.length - 1] } } : {}), ...(lacking.length ? { short_of_at_the_start: lacking } : {}) };
      if (!tally.laid && !tally.already) return blocked('none of the road could be laid', 'Check that the line crosses open ground, and that you carry a shovel or the surface blocks.', evidence);
      // A road with a quarter of it out of reach is not a road yet: it is not recorded, and is taken up again.
      if (tally.unreachable > squares.length / 4) return blocked(`${tally.laid + tally.already} of ${squares.length} squares laid; ${tally.unreachable} could not be reached`, 'Run road again: what is laid is kept and the rest is tried anew.', evidence);
      ctx.env.recordBuilding('road', { x: from.x, y: grade[0]!, z: from.z }, { to: p.to, surface: p.surface, width: p.width });
      const short = squares.length - tally.laid - tally.already;
      // The road is done when the land beside it is: holes filled, edges sloped.
      const smooth = await ctx.child('smooth_land', { from: { x: from.x, z: from.z }, to: p.to });
      if (smooth.status === 'completed') ctx.env.state.set(`smoothed:${from.x},${from.z}:${p.to.x},${p.to.z}`, ctx.env.clock.now());
      return completed(`road laid from ${from.x}, ${from.z} to ${p.to.x}, ${p.to.z}: ${tally.laid} squares laid${tally.already ? `, ${tally.already} already there` : ''}${short ? `, ${short} left as they were (buildings, plots, water or out of reach)` : ''}`, evidence);
    },
  };
}

// ---- harvest_fields

/** The crops of a field: the growth stage at which each is ripe, what is sown to grow it again, and what it gives. */
const CROPS: Record<string, { ripe: number; sow: string; gives: string }> = {
  wheat: { ripe: 7, sow: 'wheat_seeds', gives: 'wheat' },
  carrots: { ripe: 7, sow: 'carrot', gives: 'carrot' },
  potatoes: { ripe: 7, sow: 'potato', gives: 'potato' },
  beetroots: { ripe: 3, sow: 'beetroot_seeds', gives: 'beetroot' },
};
const HARVEST_HELP = '{radius?: 40}. Works the fields within radius of where you stand.';

export const harvestFields: ActorRoutine<{ radius: number }> = {
  name: 'harvest_fields',
  summary: 'Gather food from the fields in sight: takes every ripe crop within reach (wheat, carrots, potatoes, beetroot), sows each square again, and bakes bread from the wheat. A village\'s fields are there to be used; another actor\'s own plot is left to its owner. Unripe crops are left to grow.',
  params: HARVEST_HELP,
  parse(raw) {
    const p = new Params('harvest_fields', HARVEST_HELP, raw ?? {});
    return { radius: p.number('radius', { min: 8, max: 64, fallback: 40 }) };
  },
  goal: () => 'harvesting ripe crops from the fields',
  until: () => 'every ripe crop within reach is taken and its square sown again',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const mine = ctx.env.config.name;
    const others = Object.entries(ctx.env.townPlots()).filter(([owner]) => owner !== mine).map(([, plot]) => plot);
    const theirs = (pos: Vec) => others.some((t) => pos.x >= Math.min(t.from.x, t.to.x) && pos.x <= Math.max(t.from.x, t.to.x) && pos.z >= Math.min(t.from.z, t.to.z) && pos.z <= Math.max(t.from.z, t.to.z));
    const look = () => backend.findBlocks(Object.keys(CROPS), { radius: p.radius, max: 300, exposedOnly: false }).filter((pos) => !theirs(pos));
    let crops = look();
    // With no field in sight the town's are the ones to go to: a village keeps its fields by its houses.
    const heart = ctx.env.townView().heart;
    if (!crops.length && heart && Math.hypot(heart.x - backend.position().x, heart.z - backend.position().z) > 24) {
      const walk = await travelTo(backend, heart.x, heart.z, 12, ctx.signal, 8 * MINUTE);
      if (walk.arrived) crops = look();
    }
    const ripe = crops.filter((pos) => { const b = backend.blockAt(pos); return b !== null && CROPS[b.name] !== undefined && Number(b.properties.age) >= CROPS[b.name]!.ripe; });
    const count = (name: string) => held(backend, [name]);
    const carried = () => Object.fromEntries(['wheat', 'bread', 'carrot', 'potato', 'beetroot'].map((n) => [n, count(n)]).filter(([, n]) => Number(n) > 0));
    const haySeen = backend.findBlocks(['hay_block'], { radius: p.radius, max: 4, exposedOnly: true }).length;
    if (!ripe.length && !haySeen) return blocked(`no ripe crop within ${p.radius} blocks (${crops.length} still growing)`, crops.length ? 'They ripen in time: come back in a while. Meanwhile get_food {} looks in the pantry, and a hunt works outside the town.' : 'No field is in sight here. Go to where the fields are, or lay out a plot of your own with farm {}.', { growing: crops.length, carried: carried() });
    const taken: Record<string, number> = {};
    let resown = 0;
    let unreachable = 0;
    const turn = slices();
    for (const pos of ripe.slice(0, 80)) {
      throwIfAborted(ctx.signal);
      if (turn.due()) await turn.rest();
      const crop = backend.blockName(pos) ?? '';
      const kind = CROPS[crop];
      if (!kind) continue; // someone else got there first
      if (!(await approach(backend, pos, ctx.signal, 20_000))) { unreachable += 1; continue; }
      if (!(await backend.dig(pos, ctx.signal)).dug) { unreachable += 1; continue; }
      taken[kind.gives] = (taken[kind.gives] ?? 0) + 1;
      await backend.collectDrops({ radius: 3, signal: ctx.signal, timeoutMs: 2500 });
      // The square is sown again with what the crop itself gave: a field worked is a field kept.
      if (count(kind.sow) > 0 && (await backend.place(kind.sow, pos, ctx.signal)).placed) resown += 1;
    }
    await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 4000 });
    const notes: string[] = [];
    if (count('wheat') >= 3) {
      const baked = await ctx.child('prepare', { items: { bread: count('bread') + Math.floor(count('wheat') / 3) } });
      if (baked.status !== 'completed') notes.push(`bread not baked: ${baked.summary}`);
    }
    // A village stacks hay in the open: one bale is nine wheat, three loaves. Taken only by an actor that has almost nothing to eat.
    const food = () => ['bread', 'carrot', 'potato', 'beetroot', 'cooked_beef', 'baked_potato'].reduce((n, name) => n + count(name), 0) + Math.floor(count('wheat') / 3);
    for (const bale of backend.findBlocks(['hay_block'], { radius: p.radius, max: 12, exposedOnly: true })) {
      if (food() >= 6 || (taken.hay ?? 0) >= 2) break;
      if ((backend.blockAt({ x: bale.x, y: bale.y + 1, z: bale.z })?.sky_light ?? 0) < 14) continue; // under a roof: part of a building
      if (!(await approach(backend, bale, ctx.signal, 20_000)) || !(await backend.dig(bale, ctx.signal)).dug) continue;
      await backend.collectDrops({ radius: 3, signal: ctx.signal, timeoutMs: 2500 });
      taken.hay = (taken.hay ?? 0) + 1;
    }
    if (count('hay_block') > 0 || count('wheat') >= 3) {
      const loaves = count('bread') + Math.floor((count('wheat') + count('hay_block') * 9) / 3);
      const baked = await ctx.child('prepare', { items: { bread: loaves } });
      if (baked.status !== 'completed') notes.push(`bread not baked: ${baked.summary}`);
    }
    const total = Object.values(taken).reduce((a, b) => a + b, 0);
    const evidence = { harvested: taken, squares_sown_again: resown, could_not_reach: unreachable, still_growing: crops.length - ripe.length, carried: carried(), ...(notes.length ? { notes } : {}) };
    if (!total) return blocked(`found ${ripe.length} ripe crops but could reach none`, 'Walk into the field (go_to) and try again from there.', evidence);
    return completed(`harvested ${Object.entries(taken).map(([name, n]) => `${n} ${name}`).join(', ')}; ${resown} squares sown again`, { ...evidence, next: 'Carrots, potatoes and bread are eaten as they are. Put what you can spare in the shared chest once the town has one.' });
  },
};
