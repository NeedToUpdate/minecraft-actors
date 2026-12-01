// Build: make the world match a schematic. Every structure, however small, goes through here.
// The world is compared with the design on every pass, so the job is safe to pause and resume,
// materials are counted from what is still missing, and completion means the blocks are there.
import type { Outcome } from '../core/tasks.ts';
import type { Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import { isWorldGenerated } from '../gamedata.ts';
import type { TargetBlock } from '../schematic.ts';
import { MINUTE, Params, blocked, completed, distance, fmt, travelTo } from './helpers.ts';

interface BuildParams { schematic: string; origin: Vec }
const HELP = '{schematic: "tiny-hut", x, y, z}. x/y/z is the design\'s lowest north-west corner. Gathers and crafts missing materials itself.';
/** How many set blocks a build may clear out of its way. */
const HANDFUL = 8;
/** What is never cleared for a build: it holds something, or serves someone. */
const KEPT = /chest$|barrel|shulker|furnace$|smoker|_bed$|_door$|_sign$|crafting_table|anvil|hopper|lectern|bookshelf|_head$|banner|rail$|spawner|bell$|beacon|farmland|^wheat$|carrots|potatoes/;
/** Litter that may lie on a free site: taken away like the grass. */
const LITTER = /^(torch|wall_torch|cobblestone|cobbled_deepslate)$/;
const CLEARABLE = /^(air|cave_air|short_grass|tall_grass|fern|large_fern|dead_bush|bush|snow|leaf_litter|wildflowers|pink_petals|dandelion|poppy|.+_tulip|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|lily_of_the_valley|firefly_bush)$/;

interface Placement extends TargetBlock { pos: Vec }

const FACING: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };
/**
 * Blocks whose facing is set by where the placer stands, and which this routine orients and
 * verifies. A door faces the way the placer looks, so the builder stands on the opposite side.
 */
const ORIENTED = /_door$/;
const oriented = (t: TargetBlock) => ORIENTED.test(t.block) && FACING[t.state.facing ?? ''] !== undefined;

export const build: ActorRoutine<BuildParams> = {
  name: 'build',
  summary: 'Build a schematic block by block at a position: clears the site, obtains missing materials, places every block and verifies the result against the design.',
  params: HELP,
  parse(raw) {
    const p = new Params('build', HELP, raw);
    return { schematic: p.string('schematic'), origin: p.pos() };
  },
  goal: (p) => `building "${p.schematic}" at ${fmt(p.origin)}`,
  until: () => 'every block of the design is in place',
  deadlineMs: () => 240 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    // High work needs something to stand on: loose blocks are set while building, and taken down again after.
    backend.setScaffolding(true);
    try {
      return await raise(ctx, p);
    } finally {
      backend.setScaffolding(false);
      if (!ctx.signal.aborted) await strike(ctx, 64);
    }
  },
};

/**
 * Takes down what this actor set to climb on, from the top, but for what has become part of a building. The list is
 * kept until each block is seen to be gone, so it outlives interruptions, deaths and restarts.
 */
async function strike(ctx: Ctx, within: number): Promise<{ removed: number; left: number }> {
  const { backend } = ctx.env;
  // Blocks that belong to a design standing or going up are not scaffolding, whatever they were set as.
  const part = new Set<string>();
  for (const b of [...ctx.env.sites(), ...ctx.env.townBuildings()]) {
    try {
      for (const t of ctx.env.schematics.load(b.design).targets) if (t.block !== 'air') part.add(`${b.origin.x + t.offset.x},${b.origin.y + t.offset.y},${b.origin.z + t.offset.z}|${t.block}`);
    } catch { /* no design on file */ }
  }
  let removed = 0;
  const until = Date.now() + 8 * MINUTE;
  const me = backend.position();
  for (const pos of ctx.env.scaffold().filter((s) => distance(s, me) <= within).sort((a, b) => b.y - a.y)) {
    throwIfAborted(ctx.signal);
    if (Date.now() > until) break;
    const name = backend.blockName(pos);
    if (!name) continue; // not in view: it stays on the list
    if (!/^(dirt|gravel|sand|netherrack|cobblestone|cobbled_deepslate)$/.test(name) || part.has(`${pos.x},${pos.y},${pos.z}|${name}`)) { ctx.env.forgetScaffold([pos]); continue; }
    const walk = await backend.goto({ kind: 'reach', pos }, { signal: ctx.signal, timeoutMs: 20_000 });
    if (!walk.arrived && distance(backend.position(), pos) > 4.5) continue;
    if ((await backend.dig(pos, ctx.signal)).dug) { removed += 1; ctx.env.forgetScaffold([pos]); }
  }
  if (removed) await backend.collectDrops({ radius: 6, signal: ctx.signal, timeoutMs: 5000 });
  return { removed, left: ctx.env.scaffold().length };
}

export const takeDown: ActorRoutine<Record<string, never>> = {
  name: 'take_down',
  summary: 'Take down the blocks you set to climb on while building or felling. It is put on your task list by itself as soon as you set the first one, and stays there until they are all gone.',
  params: '{}',
  parse: () => ({}),
  goal: () => 'taking down the blocks I set to climb on',
  until: () => 'none of them is left',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx) {
    const first = ctx.env.scaffold()[0];
    if (!first) return completed('nothing of mine is left standing', { left: 0 });
    if (distance(ctx.env.backend.position(), first) > 24) await travelTo(ctx.env.backend, first.x, first.z, 8, ctx.signal, 6 * MINUTE);
    const r = await strike(ctx, 64);
    if (!r.left) return completed(`took down ${r.removed} blocks: nothing of mine is left standing`, r);
    return blocked(`took down ${r.removed} blocks; ${r.left} are still standing`, 'It is tried again by itself.', r);
  },
};

const SCAFFOLDING = ['dirt', 'cobblestone'];
async function raise(ctx: Ctx, p: BuildParams): Promise<Outcome> {
    const { backend } = ctx.env;
    const design = ctx.env.schematics.load(p.schematic);
    const all: Placement[] = design.targets.map((t) => ({ ...t, pos: { x: p.origin.x + t.offset.x, y: p.origin.y + t.offset.y, z: p.origin.z + t.offset.z } }));
    const solid = all.filter((t) => t.block !== 'air');
    const stuck = new Map<string, string>();
    let placed = Number(ctx.progress.placed ?? 0);
    let cleared = Number(ctx.progress.cleared ?? 0);

    const worldAt = (t: Placement) => backend.blockName(t.pos) ?? 'unloaded';
    const facingOk = (t: Placement) => !oriented(t) || String(backend.blockAt(t.pos)?.properties.facing) === t.state.facing;
    const done = (t: Placement) => (t.block === 'air' ? CLEARABLE.test(worldAt(t)) : worldAt(t) === t.block && facingOk(t));
    const progress = () => ({ blocks_in_place: solid.filter(done).length, blocks_total: solid.length, placed_this_job: placed, cleared_this_job: cleared });

    // Go to the site before judging anything: from far away its blocks are not loaded, and an
    // unloaded block must never be mistaken for a missing one.
    const centre = { x: p.origin.x + design.file.size.x / 2, y: p.origin.y, z: p.origin.z + design.file.size.z / 2 };
    const atSite = async () => {
      if (distance(backend.position(), centre) <= 16 && !all.some((t) => worldAt(t) === 'unloaded')) return true;
      const walk = await travelTo(backend, centre.x, centre.z, 6, ctx.signal, 9 * MINUTE);
      return walk.arrived && !all.some((t) => worldAt(t) === 'unloaded');
    };

    for (;;) {
      throwIfAborted(ctx.signal);
      if (!(await atSite())) {
        return blocked(`could not get to the building site at ${fmt(p.origin)}`, 'Walk there with go_to, then start the build again.', { pos: backend.position(), site: p.origin });
      }
      const todo = all.filter((t) => !done(t));
      if (!todo.length) {
        ctx.env.recordBuilding(p.schematic, p.origin);
        return completed(`"${p.schematic}" is complete at ${fmt(p.origin)}: all ${solid.length} blocks verified in place`, {
          ...progress(), note: 'Block types are verified everywhere, and facing is verified for doors. Facing of stairs and similar blocks is not yet set or checked.',
        });
      }

      // A block of the right kind facing the wrong way is taken out and placed again.
      const turned = todo.find((t) => t.block !== 'air' && worldAt(t) === t.block && !facingOk(t) && !(t.block.endsWith('_door') && t.state.half === 'upper'));
      if (turned) {
        if (!(await clearBlock(ctx, turned.pos))) return blocked(`could not remove the wrongly facing ${turned.block} at ${fmt(turned.pos)}`, 'Remove it by hand and start the build again.', progress());
        continue;
      }

      // Anything in the way must be natural terrain; someone else's blocks are never removed.
      const inTheWay = todo.filter((t) => { const w = worldAt(t); return !CLEARABLE.test(w) && !LITTER.test(w) && w !== 'unloaded' && !isWorldGenerated(w) && w !== t.block; });
      // A handful of set blocks may be cleared for a build (the owner's rule, 2026-12-01): never what holds or serves
      // something, and never out of a building that is finished or someone's home.
      const homes = Object.entries(ctx.env.townHomes()).filter(([owner]) => owner !== ctx.env.config.name).map(([, h]) => ({ origin: h.origin ?? h, design: h.schematic ?? '' }));
      const finished = [...homes, ...ctx.env.townBuildings().filter((b) => b.design !== 'road').map((b) => ({ origin: b.origin, design: b.design }))];
      const theirs = (v: Vec) => finished.some((b) => {
        let size = { x: 1, y: 1, z: 1 };
        try { size = ctx.env.schematics.load(b.design).file.size; } catch { /* no design on file: its one block */ }
        return v.x >= b.origin.x && v.x < b.origin.x + size.x && v.y >= b.origin.y && v.y < b.origin.y + size.y && v.z >= b.origin.z && v.z < b.origin.z + size.z;
      });
      const clearedSet = Number(ctx.progress.cleared_set ?? 0);
      const foreign = inTheWay.find((t) => KEPT.test(worldAt(t)) || theirs(t.pos)) ?? (inTheWay.length + clearedSet > HANDFUL ? inTheWay[0] : undefined);
      if (!foreign && inTheWay.length) {
        const next = [...inTheWay].sort((a, b) => b.pos.y - a.pos.y)[0]!;
        const was = worldAt(next);
        if (!(await clearBlock(ctx, next.pos))) return blocked(`could not clear ${was} at ${fmt(next.pos)}`, 'Clear it by hand or choose another origin.', progress());
        ctx.env.log(`cleared ${was} at ${fmt(next.pos)} for ${p.schematic}`);
        ctx.save({ cleared_set: clearedSet + 1 });
        continue;
      }
      if (foreign) {
        return blocked(`the site is occupied: ${worldAt(foreign)} at ${fmt(foreign.pos)} is not part of the design`, 'Choose another origin (find_site suggests clear ground), or remove the block by hand.', { ...progress(), blocking: { block: worldAt(foreign), pos: foreign.pos } });
      }

      // Materials are counted from what is still missing, never from the whole design.
      const needs: Record<string, number> = {};
      for (const t of todo) {
        if (t.block === 'air' || (t.block.endsWith('_door') && t.state.half === 'upper')) continue;
        needs[t.block] = (needs[t.block] ?? 0) + 1;
      }
      const inv = backend.inventory();
      const short = Object.fromEntries(Object.entries(needs).filter(([item, n]) => (inv[item] ?? 0) < n));
      if (Object.keys(short).length) {
        const outcome = await ctx.child('prepare', { items: short });
        if (outcome.status !== 'completed') {
          const now = backend.inventory();
          return blocked(`materials are missing and could not be obtained: ${outcome.summary}`, outcome.recovery ?? 'Obtain the materials and start the build again; it continues from what is already placed.', {
            ...progress(), still_missing: Object.fromEntries(Object.entries(needs).map(([item, n]) => [item, n - (now[item] ?? 0)] as const).filter(([, n]) => n > 0)),
          });
        }
        continue;
      }

      // Something to climb on, for what is out of reach from the ground.
      if (design.file.size.y >= 4 && SCAFFOLDING.reduce((n, name) => n + Math.max(0, (backend.inventory()[name] ?? 0) - (needs[name] ?? 0)), 0) < 12 && !ctx.progress.fetched_scaffold) {
        ctx.save({ fetched_scaffold: true });
        await ctx.child('prepare', { items: { cobblestone: (needs.cobblestone ?? 0) + 24 } });
        continue;
      }

      // Natural blocks standing where the design needs something else, top first.
      const obstruction = todo.filter((t) => !CLEARABLE.test(worldAt(t))).sort((a, b) => b.pos.y - a.pos.y)[0];
      if (obstruction) {
        const r = await clearBlock(ctx, obstruction.pos);
        if (!r) return blocked(`could not clear ${worldAt(obstruction)} at ${fmt(obstruction.pos)}`, 'Clear it by hand or choose another origin.', progress());
        cleared += 1;
        ctx.save({ cleared });
        continue;
      }

      // Lowest layer first, nearest block first; skip blocks that failed until something else changes.
      const me = backend.position();
      const order = todo.filter((t) => t.block !== 'air' && !stuck.has(fmt(t.pos)) && !(t.block.endsWith('_door') && t.state.half === 'upper'))
        .sort((a, b) => a.pos.y - b.pos.y || distance(a.pos, me) - distance(b.pos, me));
      if (!order.length) {
        const reasons = [...stuck].slice(0, 8).map(([at, why]) => `${at}: ${why}`);
        return blocked(`${stuck.size} blocks could not be placed`, 'Blocks need something to attach to and a spot to stand within reach. Check these positions, then start the build again.', { ...progress(), unplaced: reasons });
      }
      let progressed = false;
      for (const target of order.slice(0, 12)) {
        throwIfAborted(ctx.signal);
        const failure = await placeOne(ctx, target, p.origin, design.file.size);
        if (!failure) {
          placed += 1;
          stuck.clear();
          progressed = true;
          ctx.save({ placed });
          break;
        }
        stuck.set(fmt(target.pos), failure);
      }
      if (!progressed) continue;
    }
}

async function clearBlock(ctx: Ctx, pos: Vec): Promise<boolean> {
  const { backend } = ctx.env;
  const walk = await backend.goto({ kind: 'near', pos, range: 3 }, { signal: ctx.signal, timeoutMs: MINUTE });
  if (!walk.arrived && distance(backend.position(), pos) > 4.5) return false;
  const result = await backend.dig(pos, ctx.signal);
  if (result.dug) await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 4000 });
  return result.dug;
}

/** Places one block. Returns null on success, or a short reason. */
async function placeOne(ctx: Ctx, target: Placement, origin: Vec, size: { x: number; y: number; z: number }): Promise<string | null> {
  const { backend } = ctx.env;
  if (oriented(target)) {
    // Stand one cell back from the block, on the side its facing points away from, and place from there.
    const [fx, fz] = FACING[target.state.facing!]!;
    const stand = { x: target.pos.x - fx + 0.5, y: target.pos.y, z: target.pos.z - fz + 0.5 };
    const walk = await backend.goto({ kind: 'near', pos: stand, range: 0.35 }, { signal: ctx.signal, timeoutMs: 40_000 });
    if (!walk.arrived) return `cannot stand at ${fmt(stand)} to place it facing ${target.state.facing} (${walk.reason})`;
    const result = await backend.place(target.block, target.pos, ctx.signal);
    if (!result.placed) return `${result.reason ?? 'failed'}${result.detail ? ` (${result.detail})` : ''}`;
    const facing = String(backend.blockAt(target.pos)?.properties.facing);
    return facing === target.state.facing ? null : `placed, but it faces ${facing} instead of ${target.state.facing}`;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const me = backend.position();
    if (distance(me, target.pos) > 4) {
      const walk = await backend.goto({ kind: 'near', pos: target.pos, range: 3 }, { signal: ctx.signal, timeoutMs: 40_000 });
      if (!walk.arrived && distance(backend.position(), target.pos) > 4.5) return `cannot get within reach (${walk.reason})`;
    }
    const result = await backend.place(target.block, target.pos, ctx.signal);
    if (result.placed) return null;
    if (result.reason === 'occupied' && result.detail) {
      // The actor is standing where the block goes: step to the nearest cell outside the footprint.
      const exits = [
        { x: origin.x - 2, y: me.y, z: me.z }, { x: origin.x + size.x + 1, y: me.y, z: me.z },
        { x: me.x, y: me.y, z: origin.z - 2 }, { x: me.x, y: me.y, z: origin.z + size.z + 1 },
      ].sort((a, b) => distance(a, me) - distance(b, me));
      await backend.goto({ kind: 'near', pos: exits[0]!, range: 1 }, { signal: ctx.signal, timeoutMs: 20_000 });
      continue;
    }
    if (result.reason === 'out_of_reach') {
      await backend.goto({ kind: 'near', pos: target.pos, range: 2 }, { signal: ctx.signal, timeoutMs: 20_000 });
      continue;
    }
    return result.reason === 'no_support' ? 'nothing to attach it to yet' : `${result.reason ?? 'failed'}${result.detail ? ` (${result.detail})` : ''}`;
  }
  return 'could not find a place to stand';
}
