// Smoothing the land along a road: holes filled (or capped, when too deep), and the verges sloped to meet it.
import type { ActorRoutine } from '../env.ts';
import type { Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import { claimsGround } from '../gamedata.ts';
import { MINUTE, Params, approach, blocked, completed, held, slices, topOfColumn } from './helpers.ts';
import { keptGround } from './town.ts';

const VERGE = 8;        // how far to each side holes are looked for
const SLOPE = 3;        // how far to each side the ground is sloped to the road
const DEEPEST = 8;      // deeper than this a hole is capped, not filled
const POOL = 60;        // a hollow of more squares than this is the lie of the land, not a hole
const AT_MOST = 260;    // blocks set or dug in one go
const LAND = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|clay|stone|andesite|diorite|granite|sand|red_sand|gravel|sandstone|cobblestone|cobbled_deepslate|deepslate|tuff|calcite|snow_block|moss_block)$/;
const FILL = ['cobblestone', 'andesite', 'diorite', 'granite', 'cobbled_deepslate', 'tuff', 'gravel', 'dirt'];
const EARTH = ['dirt', 'coarse_dirt'];

/**
 * How high water would stand in each column if it rained for ever: where that is above the ground, the
 * ground is a hole, and that height is its lip. Columns at the edge of what is known let the water out.
 */
export function lips(tops: Map<string, number>): Map<string, number> {
  const level = new Map<string, number>();
  const buckets = new Map<number, string[]>();
  const push = (key: string, h: number) => { const b = buckets.get(h); if (b) b.push(key); else buckets.set(h, [key]); };
  const beside = (key: string) => { const [x, z] = key.split(',').map(Number) as [number, number]; return [`${x + 1},${z}`, `${x - 1},${z}`, `${x},${z + 1}`, `${x},${z - 1}`]; };
  for (const [key, top] of tops) if (beside(key).some((k) => !tops.has(k))) { level.set(key, top); push(key, top); }
  while (buckets.size) {
    const h = Math.min(...buckets.keys());
    const list = buckets.get(h)!;
    buckets.delete(h);
    for (let key = list.pop(); key !== undefined; key = list.pop()) {
      for (const next of beside(key)) {
        if (!tops.has(next) || level.has(next)) continue;
        const l = Math.max(h, tops.get(next)!);
        level.set(next, l);
        if (l === h) list.push(next); else push(next, l);
      }
    }
  }
  return level;
}

export const smoothLand: ActorRoutine<{ from: { x: number; z: number }; to: { x: number; z: number } }> = {
  name: 'smooth_land',
  summary: 'Smooth the land along a line (a road): fills the holes within eight blocks of it, caps the ones too deep to fill, and slopes the ground beside it. Runs by itself after a road is laid.',
  params: '{from: {x, z}, to: {x, z}}',
  parse(raw) {
    const p = new Params('smooth_land', '{from: {x, z}, to: {x, z}}', raw);
    const point = (name: 'from' | 'to') => {
      const v = (raw as Record<string, { x?: unknown; z?: unknown }> | null)?.[name];
      if (typeof v?.x !== 'number' || typeof v?.z !== 'number') throw p.error(`"${name}" must be {x, z}`);
      return { x: Math.round(v.x), z: Math.round(v.z) };
    };
    return { from: point('from'), to: point('to') };
  },
  goal: (p) => `smoothing the land along the road from ${p.from.x}, ${p.from.z} to ${p.to.x}, ${p.to.z}`,
  until: () => 'no hole is left beside the road and its edges slope',
  deadlineMs: () => 30 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const key = (x: number, z: number) => `${x},${z}`;
    const len2 = (p.to.x - p.from.x) ** 2 + (p.to.z - p.from.z) ** 2 || 1;
    const along = (x: number, z: number) => Math.max(0, Math.min(1, ((x - p.from.x) * (p.to.x - p.from.x) + (z - p.from.z) * (p.to.z - p.from.z)) / len2));
    const off = (x: number, z: number) => { const t = along(x, z); return Math.hypot(p.from.x + (p.to.x - p.from.x) * t - x, p.from.z + (p.to.z - p.from.z) * t - z); };
    const kept = keptGround(ctx.env);
    const stairs = ctx.env.staircases();
    const leave = (x: number, z: number) => kept.some((k) => x >= k.minX - 1 && x <= k.maxX + 1 && z >= k.minZ - 1 && z <= k.maxZ + 1)
      || stairs.some((line) => line.some((s, i) => i < 4 && Math.hypot(s.x - x, s.z - z) <= 7));
    let set = Number(ctx.progress.set ?? 0);
    let cut = Number(ctx.progress.cut ?? 0);
    let capped = 0;
    let outOfReach = 0;
    let shortOf: string | null = null;
    // What is left over of one pass shows in the next.
    for (let pass = 0; pass < 3 && set + cut < AT_MOST && !shortOf; pass++) {
      const tops = new Map<string, number>();
      const roadAt: { x: number; z: number; y: number }[] = [];
      const turn = slices();
      const reach = VERGE + 3;
      for (let x = Math.min(p.from.x, p.to.x) - reach; x <= Math.max(p.from.x, p.to.x) + reach; x++) {
        if (turn.due()) await turn.rest();
        for (let z = Math.min(p.from.z, p.to.z) - reach; z <= Math.max(p.from.z, p.to.z) + reach; z++) {
          if (off(x, z) > reach) continue;
          const top = topOfColumn(backend, x, z);
          if (top === null) continue;
          tops.set(key(x, z), top);
          if (backend.blockName({ x, y: top, z }) === 'dirt_path') roadAt.push({ x, z, y: top });
        }
      }
      const natural = (x: number, z: number) => {
        const top = tops.get(key(x, z))!;
        if (!LAND.test(backend.blockName({ x, y: top, z }) ?? '') || leave(x, z)) return false;
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 2; dy++) {
          const n = backend.blockName({ x: x + dx, y: top + dy, z: z + dz }) ?? '';
          if (/^(water|lava|farmland)$/.test(n) || (claimsGround(n) && n !== 'dirt_path')) return false;
        }
        return true;
      };
      const want = new Map<string, { x: number; z: number; top: number; to: number }>();
      // Holes, a pool at a time: small ones are brought up to their lip.
      const level = lips(tops);
      const seen = new Set<string>();
      for (const [k, top] of tops) {
        if (turn.due()) await turn.rest();
        if (seen.has(k) || (level.get(k) ?? top) <= top) continue;
        const pool: string[] = [];
        const queue = [k];
        seen.add(k);
        while (queue.length) {
          const at = queue.pop()!;
          pool.push(at);
          const [x, z] = at.split(',').map(Number) as [number, number];
          for (const next of [key(x + 1, z), key(x - 1, z), key(x, z + 1), key(x, z - 1)]) {
            if (!seen.has(next) && tops.has(next) && (level.get(next) ?? -99) > tops.get(next)!) { seen.add(next); queue.push(next); }
          }
        }
        if (pool.length > POOL) continue;
        for (const at of pool) {
          const [x, z] = at.split(',').map(Number) as [number, number];
          if (off(x, z) <= VERGE && natural(x, z)) want.set(at, { x, z, top: tops.get(at)!, to: level.get(at)! });
        }
      }
      // The verge: beside the road the ground may rise or fall one block a step.
      for (const [k, top] of tops) {
        if (want.has(k)) continue;
        const [x, z] = k.split(',').map(Number) as [number, number];
        let nearest: { d: number; y: number } | null = null;
        for (const r of roadAt) { const d = Math.max(Math.abs(r.x - x), Math.abs(r.z - z)); if (d > 0 && d <= SLOPE && (!nearest || d < nearest.d)) nearest = { d, y: r.y }; }
        if (!nearest || backend.blockName({ x, y: top, z }) === 'dirt_path') continue;
        const to = Math.max(nearest.y - nearest.d, Math.min(nearest.y + nearest.d - 1, top));
        if (to !== top && Math.abs(to - top) <= 4 && natural(x, z)) want.set(k, { x, z, top, to });
      }
      const jobs = [...want.values()].sort((a, b) => along(a.x, a.z) - along(b.x, b.z) || a.top - b.top);
      if (!jobs.length) break;
      let progress = 0;
      for (const job of jobs) {
        throwIfAborted(ctx.signal);
        if (set + cut >= AT_MOST) break;
        if (job.to < job.top) {
          if (!(await approach(backend, { x: job.x, y: job.top, z: job.z }, ctx.signal, 12_000))) { outOfReach += 1; continue; }
          for (let y = job.top; y > job.to; y--) if ((await backend.dig({ x: job.x, y, z: job.z }, ctx.signal)).dug) { cut += 1; progress += 1; } else break;
          if (cut % 6 === 0) await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 2500 });
          continue;
        }
        // Earth on top, stone underneath; a shaft is closed at its lip.
        const deep = job.to - job.top > DEEPEST;
        const needs = deep ? 1 : job.to - job.top;
        if (!held(backend, EARTH) || held(backend, [...new Set([...FILL, ...EARTH])]) < needs) {
          if (!ctx.progress.fetched) { ctx.save({ fetched: true, set, cut }); await ctx.child('gather', { blocks: ['dirt', 'grass_block'], items: ['dirt'], count: 64, radius: 48 }); }
          if (!held(backend, FILL)) { shortOf = 'earth'; break; }
        }
        for (let y = deep ? job.to : job.top + 1; y <= job.to; y++) {
          const at: Vec = { x: job.x, y, z: job.z };
          const fill = (y === job.to ? [...EARTH, ...FILL] : FILL).find((n) => held(backend, [n]) > 0);
          if (!fill) { shortOf = 'earth'; break; }
          if (!(await approach(backend, at, ctx.signal, 12_000))) { outOfReach += 1; break; }
          const here = backend.position();
          if (Math.floor(here.x) === at.x && Math.floor(here.z) === at.z) await backend.goto({ kind: 'near', pos: { x: at.x + 2, y: job.to + 1, z: at.z }, range: 1.5 }, { signal: ctx.signal, timeoutMs: 6000 });
          const there = backend.blockName(at) ?? '';
          if (/^(short_grass|fern|snow|dandelion|poppy)$/.test(there)) await backend.dig(at, ctx.signal);
          if (!(await backend.place(fill, at, ctx.signal)).placed) { outOfReach += 1; break; }
          set += 1; progress += 1;
          if (deep) capped += 1;
        }
        if (shortOf) break;
        if ((set + cut) % 10 === 0) ctx.save({ set, cut });
      }
      await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 3000 });
      if (!progress) break;
    }
    const evidence = { blocks_filled: set, of_them_caps_over_shafts: capped, blocks_cut: cut, out_of_reach: outOfReach };
    if (shortOf) return blocked(`filled ${set} and cut ${cut}; no ${shortOf} left for the rest`, 'Gather dirt, then smooth_land again: it carries on.', evidence);
    return completed(set + cut ? `smoothed the land along the road: ${set} blocks filled, ${cut} cut${capped ? `, ${capped} capping deep holes` : ''}` : 'the land along the road is smooth', evidence);
  },
};
