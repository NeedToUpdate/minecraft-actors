// Macro (ordered steps), sleeping in a bed, and smelting.
import type { Vec } from '../backend/types.ts';
import { ToolError, throwIfAborted } from '../core/errors.ts';
import type { Outcome } from '../core/tasks.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { isDark } from '../backend/types.ts';
import { MINUTE, Params, blocked, closeDoorsNearby, completed, fmt, held, approach, placeNearby, surfaceBlock, travelTo, FUELS } from './helpers.ts';
import { PASSABLE, roofed } from './shelter.ts';
import { reach, shortfalls } from './supplies.ts';
import type { Supply } from './supplies.ts';
import { townBounds } from './town.ts';

// ---- macro

interface Step { routine: string; params: unknown }
const MACRO_HELP = '{steps: [{routine: "gather", params: {...}}, {routine: "craft", params: {...}}]}. Runs the steps in order and stops at the first one that does not complete.';

export const macro: ActorRoutine<{ steps: Step[] }> = {
  name: 'macro',
  summary: 'Run several routines in order as one job. Stops at the first step that fails; finished steps are never run again and are not undone.',
  params: MACRO_HELP,
  parse(raw) {
    const p = new Params('macro', MACRO_HELP, raw);
    const steps = (raw as { steps?: unknown }).steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > 20) throw p.error('"steps" must be a list of 1 to 20 steps');
    for (const [i, s] of steps.entries()) {
      if (!s || typeof s !== 'object' || typeof (s as Step).routine !== 'string') throw p.error(`step ${i + 1} needs a "routine" name`);
      if ((s as Step).routine === 'macro') throw p.error(`step ${i + 1}: a macro cannot contain a macro`);
    }
    return { steps: steps.map((s) => ({ routine: (s as Step).routine, params: (s as Step).params ?? {} })) };
  },
  goal: (p) => `running ${p.steps.length} steps: ${p.steps.map((s) => s.routine).join(', ')}`,
  until: () => 'every step has completed',
  deadlineMs: () => 60 * MINUTE,
  async run(ctx, p) {
    const results = [...((ctx.progress.results as { step: number; routine: string; status: string; summary: string }[] | undefined) ?? [])];
    for (let i = results.length; i < p.steps.length; i++) {
      throwIfAborted(ctx.signal);
      const step = p.steps[i]!;
      let outcome: Outcome;
      try {
        outcome = await ctx.child(step.routine, step.params);
      } catch (err) {
        if (!(err instanceof ToolError) && !(err instanceof Error && /unknown child routine/.test(err.message))) throw err;
        outcome = { status: 'failed', summary: (err as Error).message };
      }
      if (outcome.status !== 'completed') {
        return blocked(`step ${i + 1} of ${p.steps.length} (${step.routine}) did not complete: ${outcome.summary}`, 'Fix the cause and run the remaining steps. Completed steps were not undone.', {
          completed_steps: results, failed_step: { step: i + 1, routine: step.routine, status: outcome.status, evidence: outcome.evidence, recovery: outcome.recovery },
          steps_not_run: p.steps.slice(i + 1).map((s) => s.routine),
        });
      }
      results.push({ step: i + 1, routine: step.routine, status: outcome.status, summary: outcome.summary });
      ctx.save({ results });
    }
    return completed(`all ${p.steps.length} steps completed`, { steps: results });
  },
};

// ---- sleep

/**
 * Sets a carried bed down inside the actor's own home: on three free floor squares in a row under
 * the roof, so the actor stands on the first and the bed lies along the other two. Returns the
 * bed's position, or null when the home has no such room.
 */
async function setDownBed(ctx: Ctx, bed: string): Promise<Vec | null> {
  const { backend } = ctx.env;
  const home = ctx.env.home();
  if (!home) return null;
  if (Math.hypot(home.x - backend.position().x, home.z - backend.position().z) > 12 && !(await travelTo(backend, home.x, home.z, 3, ctx.signal, 5 * MINUTE)).arrived) return null;
  const base = home.origin ?? home;
  const name = (c: Vec) => backend.blockName(c) ?? '';
  const free = (c: Vec) => PASSABLE.test(name(c)) && PASSABLE.test(name({ ...c, y: c.y + 1 })) && !PASSABLE.test(name({ ...c, y: c.y - 1 })) && !/^(water|lava)$/.test(name({ ...c, y: c.y - 1 })) && roofed(backend, c);
  // The square just inside the door stays clear.
  const doorway = (c: Vec) => c.x === home.x && Math.abs(c.z - home.z) <= 2;
  let tries = 0;
  for (let x = base.x - 1; x <= base.x + 9; x++) for (let z = base.z - 1; z <= base.z + 9; z++) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const stand = { x, y: home.y, z };
    const foot = { x: x + dx, y: home.y, z: z + dz };
    const head = { x: x + 2 * dx, y: home.y, z: z + 2 * dz };
    if (![stand, foot, head].every(free) || doorway(foot) || doorway(head)) continue;
    if (++tries > 4) return null;
    if (!(await backend.goto({ kind: 'near', pos: { x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 }, range: 0.4 }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) continue;
    await backend.place(bed, foot, ctx.signal);
    if (name(foot) === bed) return foot;
  }
  return null;
}

/** How far an actor looks, and walks, for a bed: a village keeps its beds in houses spread along its streets. */
const BED_WITHIN = 64;

export function sleepRoutine(game: GameData): ActorRoutine<Record<string, never>> {
  return {
    name: 'sleep',
    summary: 'At night: sleep in a nearby free bed until morning. By day: claim a nearby bed as the place you come back to after dying (otherwise that is the far-off first village). A bed you carry is first set down inside your home.',
    params: '{}',
    parse: () => ({}),
    goal: () => 'sleeping in a bed until morning',
    until: () => 'it is day and the actor is awake',
    deadlineMs: () => 15 * MINUTE,
    async run(ctx) {
      const { backend, clock } = ctx.env;
      const doorNames = game.blocksMatching(/_door$/).filter((name) => !/iron|copper/.test(name));
      const beds = backend.findBlocks(game.blocksMatching(/_bed$/), { radius: BED_WITHIN, max: 24, exposedOnly: false });
      // A carried bed is set down inside the actor's own home first, and that bed is the one used.
      const carried = Object.keys(backend.inventory()).find((name) => name.endsWith('_bed'));
      if (carried) {
        const put = await setDownBed(ctx, carried);
        if (put) { beds.unshift(put); ctx.env.log(`set down ${carried} at ${fmt(put)}`); }
        else if (!beds.length) return blocked('you carry a bed but there is no room for it inside your home', 'It needs three free floor squares in a row under your own roof (and a home to begin with: claim_home).', { home: ctx.env.home(), pos: backend.position() });
      }
      if (!beds.length) return blocked(`no bed within ${BED_WITHIN} blocks`, 'Craft a bed (prepare {items: {"white_bed": 1}} needs 3 wool of one colour, from sheep, and 3 planks) and run sleep again at home: it sets the bed down indoors. Or go to a village.', { pos: backend.position() });
      // By day a bed cannot be slept in, but clicking one still makes it the place the actor respawns.
      if (!isDark(backend.observe(1).time_of_day)) {
        for (const bed of beds.slice(0, 6)) {
          throwIfAborted(ctx.signal);
          if (!(await backend.goto({ kind: 'reach', pos: bed }, { signal: ctx.signal, timeoutMs: MINUTE })).arrived) continue;
          await backend.useBlock(bed, ctx.signal);
          await clock.sleep(1200, ctx.signal);
          const said = backend.heard(/respawn point set/i, 5000);
          if (said) return completed(`respawn point set at the bed at ${fmt(bed)}: after a death you wake there`, { bed, game_said: said, note: 'This lasts while the bed stands and is not blocked. It is daytime, so no sleeping was done.' });
        }
        return blocked('clicked the nearby beds but the game did not confirm a respawn point', 'Try another bed, or sleep in one after dusk.', { beds_tried: beds.slice(0, 6).map(fmt), time_of_day: backend.observe(1).time_of_day });
      }
      const refusals: string[] = [];
      for (const bed of beds.slice(0, 8)) {
        throwIfAborted(ctx.signal);
        const walk = await backend.goto({ kind: 'reach', pos: bed }, { signal: ctx.signal, timeoutMs: MINUTE });
        if (!walk.arrived) { refusals.push(`${fmt(bed)}: could not reach it`); continue; }
        await closeDoorsNearby(backend, doorNames, ctx.signal);
        const result = await backend.sleep(bed, ctx.signal);
        if (!result.sleeping) { refusals.push(`${fmt(bed)}: ${result.reason}`); continue; }
        const started = clock.now();
        try {
          while (backend.isSleeping() && clock.now() - started < 12 * MINUTE) await clock.sleep(2000, ctx.signal);
        } finally {
          await backend.wake();
        }
        const o = backend.observe(1);
        return completed(o.is_day ? `slept in the bed at ${fmt(bed)} until morning` : `slept in the bed at ${fmt(bed)} but woke before morning`, { bed, is_day: o.is_day, slept_seconds: Math.round((clock.now() - started) / 1000), health: o.health });
      }
      return blocked('could not sleep in any nearby bed', 'Beds only work at night with no monsters near, and villagers occupy theirs. Shelter instead, or bring your own bed.', { tried: refusals.slice(0, 6) });
    },
  };
}

// ---- smelt

interface SmeltParams { item: string; count: number; leave: boolean }
const SMELT_HELP = '{item: "iron_ingot", count: 3, leave?: false}. item is what should come out of the furnace; count is the total to hold. The raw input and some fuel must be carried. With leave: true the furnace is loaded with up to count of the input and left burning while you get on with other work; what it makes is taken out the next time you smelt there or by supply_town.';

export function smeltRoutine(game: GameData): ActorRoutine<SmeltParams> {
  return {
    name: 'smelt',
    summary: 'Smelt or cook carried items in a furnace (placing a carried furnace if none is near) until the target count is held.',
    params: SMELT_HELP,
    parse(raw) {
      const p = new Params('smelt', SMELT_HELP, raw);
      const item = p.string('item');
      if (!game.smeltInputs(item).length) throw p.error(`"${item}" is not something the furnace produces here. Known outputs: ${game.smeltOutputs().join(', ')}`);
      return { item, count: p.number('count', { min: 1, max: 512 }), leave: p.has('leave') && (raw as { leave?: unknown }).leave === true };
    },
    goal: (p) => `smelting ${p.item} (target ${p.count} held)`,
    until: (p) => `inventory holds ${p.count} ${p.item}`,
    deadlineMs: () => 30 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const have = () => held(backend, [p.item]);
      while (p.leave || have() < p.count) {
        throwIfAborted(ctx.signal);
        const need = p.leave ? p.count : p.count - have();
        const inv = backend.inventory();
        const input = game.smeltInputs(p.item).find((name) => (inv[name] ?? 0) > 0);
        if (!input) return blocked(`nothing to smelt into ${p.item}`, `Obtain one of: ${game.smeltInputs(p.item).slice(0, 6).join(', ')}.`, { held: have(), target: p.count });
        const wanted = Math.min(need, inv[input]!, p.leave ? 64 : 16);
        // The fuel that covers the whole batch, or failing that the one that covers most of it: a short
        // supply smelts what it can rather than nothing.
        const fuels = FUELS.flatMap(([re, per]) => Object.keys(inv).filter((name) => re.test(name) && name !== input).map((name) => ({ name, per, covers: Math.floor((inv[name] ?? 0) * per) })))
          .sort((x, y) => y.covers - x.covers);
        const fuel = fuels.find((f) => f.covers >= wanted) ?? fuels[0];
        if (!fuel || fuel.covers < 1) {
          return blocked(`not enough fuel carried: ${wanted} ${input} take ${Math.ceil(wanted / 8)} coal or charcoal, or ${Math.ceil(wanted / 1.5)} logs or planks`, 'Carry coal, charcoal, logs or planks (gather {item: "oak_log"} gets logs), then smelt again.', { held: have(), target: p.count, still_to_smelt: need, fuel_carried: Object.fromEntries(fuels.map((f) => [f.name, inv[f.name]])) });
        }
        const batch = Math.min(wanted, fuel.covers);

        // A furnace that is alight is someone else's smelt in progress: two actors loading one furnace only
        // empty each other's work. The nearest one standing cold is used; with none, the actor sets down its
        // own (and makes one from eight cobblestone if it carries none).
        const cold = (pos: Vec) => backend.blockAt(pos)?.properties.lit !== true;
        let furnace: Vec | null = (ctx.progress.furnace as Vec | undefined) && backend.blockName(ctx.progress.furnace as Vec) === 'furnace' ? (ctx.progress.furnace as Vec)
          : backend.findBlocks(['furnace'], { radius: 48, max: 12, exposedOnly: false }).find(cold) ?? null;
        if (!furnace) {
          if (held(backend, ['furnace']) === 0 && held(backend, ['cobblestone']) >= 8) await ctx.child('prepare', { items: { furnace: 1 } });
          if (held(backend, ['furnace']) > 0) furnace = await placeNearby(backend, 'furnace', ctx.signal);
        }
        if (!furnace) return blocked('every furnace near is in use and you carry none', 'A furnace is eight cobblestone (prepare {items: {furnace: 1}}): carry one and smelt again; it is set down where you stand.', { held: have(), target: p.count });
        if (!(await approach(backend, furnace, ctx.signal, 2 * MINUTE))) return blocked(`could not reach the furnace at ${fmt(furnace)}`, 'Place a furnace closer and try again.', { furnace });

        const before = have();
        if (p.leave) {
          const loaded = await backend.smelt(furnace, input, fuel.name, batch, Math.ceil(batch / fuel.per), ctx.signal, true);
          if (loaded.reason) return blocked(`the furnace could not be loaded: ${loaded.reason}`, 'Check the furnace by hand; items may still be inside it.', { furnace, input, fuel: fuel.name });
          const left = ctx.env.state.get<Vec[]>('smelting_at', []).filter((f) => f.x !== furnace!.x || f.y !== furnace!.y || f.z !== furnace!.z);
          ctx.env.state.set('smelting_at', [...left, furnace].slice(-6));
          return completed(`left ${batch} ${input} smelting in the furnace at ${fmt(furnace)}; took out ${have() - before} ${p.item} that were ready`, { furnace, left_smelting: batch, taken_now: have() - before, fuel: fuel.name });
        }
        const result = await backend.smelt(furnace, input, fuel.name, batch, Math.ceil(batch / fuel.per), ctx.signal);
        ctx.save({ held: have(), furnace });
        if (have() <= before) {
          return blocked(`the furnace produced nothing${result.reason ? `: ${result.reason}` : ''}`, 'Check the furnace by hand; items may still be inside it.', { furnace, input, fuel: fuel.name, held: have(), target: p.count });
        }
      }
      return completed(`holding ${have()} ${p.item}`, { held: have() });
    },
  };
}

// ---- light_up

interface LightParams { count: number; town: boolean }
const LIGHT_HELP = '{count?: 6} sets torches round where you stand; {town: true} sweeps the whole town and sets one on every spot dark enough for monsters to appear, as far as your torches go. Torches are a stick and a piece of coal or charcoal (a log baked in a furnace); missing ones are made first when the materials are carried.';
/** A torch keeps monsters from appearing within about this many blocks of it (they need complete darkness). */
const TORCH_REACH = 11;
const TORCH_GROUND = /^(grass_block|dirt|coarse_dirt|podzol|stone|cobblestone|dirt_path|sand|gravel|andesite|diorite|granite|.+_planks|stone_bricks|mossy_cobblestone)$/;
const LIGHTS = /torch$|lantern$|^glowstone$|campfire$|^shroomlight$|^jack_o_lantern$/;

export function lightUpRoutine(game: GameData): ActorRoutine<LightParams> {
  return {
    name: 'light_up',
    summary: 'Set torches so that no ground is left dark enough for monsters to appear at night: round where you stand, or across the whole town (town: true). Whoever keeps the town safe runs the town sweep until it reports no dark spots.',
    params: LIGHT_HELP,
    parse(raw) {
      const p = new Params('light_up', LIGHT_HELP, raw ?? {});
      return { count: p.number('count', { min: 1, max: 48, fallback: 6 }), town: p.has('town') && (raw as any).town === true };
    },
    goal: (p) => (p.town ? 'lighting every dark spot in the town' : `setting ${p.count} torches around`),
    until: (p) => (p.town ? 'no ground in the town is left in the dark, or the torches run out' : `${p.count} torches are set, or no dark ground is left near by`),
    deadlineMs: () => 30 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const torches = () => held(backend, ['torch']);
      const here = backend.position();
      const town = p.town ? townBounds(ctx.env, 6) : null;
      if (p.town && !town) return blocked('there is no town to light yet', 'Homes and buildings come first.');
      const area = town ?? { minX: Math.floor(here.x) - 14, maxX: Math.floor(here.x) + 14, minZ: Math.floor(here.z) - 14, maxZ: Math.floor(here.z) + 14, y: here.y };
      const centre = { x: (area.minX + area.maxX) / 2, z: (area.minZ + area.maxZ) / 2 };
      if (Math.hypot(centre.x - here.x, centre.z - here.z) > 48) {
        const walk = await travelTo(backend, centre.x, centre.z, 8, ctx.signal, 6 * MINUTE);
        if (!walk.arrived) return blocked(`could not reach the town at ${Math.round(centre.x)}, ${Math.round(centre.z)}: ${walk.reason}`, 'Walk there with go_to, then try again.', { pos: walk.pos });
      }
      // Every light already standing, found once; a spot is dark when none of them is near enough.
      const lights: Vec[] = backend.findBlocks(game.blocksMatching(LIGHTS), { radius: 128, max: 4000, exposedOnly: false });
      const lit = (c: Vec) => lights.some((l) => Math.abs(l.x - c.x) + Math.abs(l.y - c.y) + Math.abs(l.z - c.z) <= TORCH_REACH);
      const dark = (): Vec[] => {
        const spots: Vec[] = [];
        const planned: Vec[] = [];
        for (let x = area.minX; x <= area.maxX; x += 4) for (let z = area.minZ; z <= area.maxZ; z += 4) {
          const ground = surfaceBlock(backend, x, z, area.y);
          if (!ground || !TORCH_GROUND.test(ground.name)) continue;
          const spot = { x, y: ground.y + 1, z };
          if (!/^(air|cave_air|short_grass)$/.test(backend.blockName(spot) ?? '') || lit(spot)) continue;
          if (planned.some((q) => Math.abs(q.x - spot.x) + Math.abs(q.y - spot.y) + Math.abs(q.z - spot.z) <= TORCH_REACH)) continue;
          planned.push(spot);
          spots.push(spot);
        }
        return spots.sort((u, v) => Math.hypot(u.x - backend.position().x, u.z - backend.position().z) - Math.hypot(v.x - backend.position().x, v.z - backend.position().z));
      };
      const wanted = p.town ? dark().length : Math.min(p.count, dark().length);
      if (!wanted) return completed(p.town ? 'the town has no dark spots: every part of it is within reach of a light' : 'the ground round here is already lit', { dark_spots: 0, lights_standing: lights.length });
      // The job runs on torches: make what the dark spots call for, as far as the materials carried allow.
      const light: Supply = { what: 'torches', left: torches, perBlock: 1 };
      let making: Outcome | null = null;
      // As many as the materials allow: a short supply still lights part of the town.
      for (const batch of [Math.min(wanted, 32), 16, 8, 4]) {
        if (torches() >= Math.min(wanted, batch)) break;
        making = await ctx.child('prepare', { items: { torch: batch } });
        if (making.status === 'completed') break;
      }
      if (!torches()) return blocked(`${wanted} dark spot${wanted === 1 ? '' : 's'} found, but no torches, and none could be made: ${making?.summary ?? 'nothing to make them from'}`, 'A torch is a stick and a piece of coal or charcoal. With logs and eight cobblestone, prepare {items: {"torch": 16}} bakes the charcoal itself; the workshop chest may hold coal.', { dark_spots: wanted, short_of: shortfalls([light], wanted), carried: backend.inventory() });
      const placed: Vec[] = [];
      let unreachable = 0;
      for (const spot of dark()) {
        throwIfAborted(ctx.signal);
        if (reach([light]).blocks < 1 || (!p.town && placed.length >= p.count)) break;
        if (lit(spot)) continue; // a torch set a moment ago covers it
        if (!(await backend.goto({ kind: 'reach', pos: { x: spot.x, y: spot.y - 1, z: spot.z } }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) { unreachable += 1; continue; }
        if (backend.blockName(spot) === 'short_grass') await backend.dig(spot, ctx.signal);
        const put = await backend.place('torch', spot, ctx.signal);
        if (put.placed && !put.already) { placed.push(spot); lights.push(spot); } else unreachable += 1;
      }
      const left = dark().length;
      const evidence = { torches_set: placed.length, set_at: placed.slice(0, 12), dark_spots_left: left, could_not_reach: unreachable, torches_left: torches(), ...(p.town ? { town: { from: { x: area.minX, z: area.minZ }, to: { x: area.maxX, z: area.maxZ } } } : {}) };
      if (!placed.length) return blocked(`${left} dark spot${left === 1 ? '' : 's'} left, and none could be reached`, 'They may be on roofs or behind walls; try from another side.', evidence);
      if (p.town && left) return blocked(`set ${placed.length} torches; ${left} dark spot${left === 1 ? ' is' : 's are'} still left in the town`, 'Make more torches and run light_up {town: true} again: it carries on with what is still dark.', evidence);
      return completed(p.town ? `the town is lit: ${placed.length} torches set and no dark spot left` : `set ${placed.length} torch${placed.length === 1 ? '' : 'es'}`, evidence);
    },
  };
}
