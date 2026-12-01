// Movement, gathering, crafting and container transfer. Each routine is a whole local job:
// it loops, recovers from ordinary failures and re-reads the world, so it is safe to resume.
import { isStone } from './mine.ts';
import type { Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import { engage } from '../combat.ts';
import { DAMAGE_BUILDS_MIN_AGGRESSION, mayDamageBuilds } from '../config.ts';
import type { ActorEnv, ActorRoutine } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { townBounds } from './town.ts';
import { MINUTE, Params, blocked, completed, distance, findNatural, findNaturalPatient, fmt, held, isWet, nearbyBuild, approach, placeNearby, sheerDropTowards, travelTo, wantsTownGround } from './helpers.ts';

// ---- go_to

type GoToParams = { to: 'pos'; pos: Vec; range: number } | { to: 'xz'; x: number; z: number; range: number } | { to: 'player'; player: string; range: number } | { to: 'home'; range: number };
const GO_TO_HELP = '{x, y, z, range?} or {x, z, range?} (any height; use for travel) or {player: "Name", range?} or {home: true}. range is how close counts as arrived (default 1; 3 for a player or x/z travel).';

export const goTo: ActorRoutine<GoToParams> = {
  name: 'go_to',
  summary: 'Walk to a position, a visible player, or the remembered home. Digs and bridges when needed.',
  params: GO_TO_HELP,
  parse(raw) {
    const p = new Params('go_to', GO_TO_HELP, raw);
    if (p.has('home')) return { to: 'home', range: p.number('range', { min: 0, max: 32, fallback: 1 }) };
    if (p.has('player')) return { to: 'player', player: p.string('player'), range: p.number('range', { min: 1, max: 32, fallback: 3 }) };
    if (!p.has('y')) return { to: 'xz', x: p.number('x'), z: p.number('z'), range: p.number('range', { min: 0, max: 32, fallback: 3 }) };
    return { to: 'pos', pos: p.pos(), range: p.number('range', { min: 0, max: 32, fallback: 1 }) };
  },
  goal: (p) => (p.to === 'pos' ? `walking to ${fmt(p.pos)}` : p.to === 'xz' ? `walking to x ${Math.round(p.x)}, z ${Math.round(p.z)}` : p.to === 'player' ? `walking to player ${p.player}` : 'walking home'),
  until: (p) => `within ${p.range} blocks of the destination`,
  deadlineMs: () => 12 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    let dest: Vec;
    if (p.to === 'xz') {
      const result = await travelTo(backend, p.x, p.z, p.range, ctx.signal, 9 * MINUTE);
      if (result.arrived) return completed(`arrived at ${fmt(result.pos)}`, { pos: result.pos });
      return blocked(`could not reach x ${p.x}, z ${p.z}: ${result.reason}`, 'Try a nearer intermediate position, or a different destination.', {
        pos: result.pos, distance_left: Math.round(Math.hypot(result.pos.x - p.x, result.pos.z - p.z)), detail: result.detail,
      });
    }
    if (p.to === 'home') {
      const home = ctx.env.home();
      if (!home) return blocked('no home is remembered', 'Set a home position first (set_home), then retry.');
      dest = home;
    } else if (p.to === 'player') {
      const player = backend.findPlayer(p.player);
      if (!player) {
        return blocked(`player ${p.player} is not in view`, 'Ask the player for coordinates, or go to a known position first.', {
          players_in_view: backend.observe(64).nearby.players.map((e) => e.name),
        });
      }
      dest = player.pos;
    } else {
      dest = p.pos;
    }
    // Far destinations are approached in legs first; the last stretch is one exact walk.
    if (Math.hypot(dest.x - backend.position().x, dest.z - backend.position().z) > 48) await travelTo(backend, dest.x, dest.z, 24, ctx.signal, 7 * MINUTE);
    const result = await backend.goto({ kind: 'near', pos: dest, range: p.range }, { signal: ctx.signal, timeoutMs: 2 * MINUTE });
    const left = Math.round(distance(result.pos, dest) * 10) / 10;
    if (result.arrived) return completed(`arrived at ${fmt(result.pos)}`, { pos: result.pos });
    return blocked(`could not reach ${fmt(dest)}: ${result.reason}`, 'Try a nearer intermediate position, or a different destination.', {
      pos: result.pos, distance_left: left, detail: result.detail,
    });
  },
};

/** The refusal an actor gives when told to wreck builds it is not the kind of character to wreck. */
function refusesToDamage(env: ActorEnv, what: string) {
  if (mayDamageBuilds(env.config)) return null;
  const { name, aggression, may_damage_builds } = env.config;
  return blocked(
    `${name} will not ${what}: only a character whose personality allows it and whose aggression is at least ${DAMAGE_BUILDS_MIN_AGGRESSION} damages what others built`,
    'Start the task again without that option; it will then keep to untouched terrain and wild animals.',
    { aggression, personality_allows_damage: may_damage_builds },
  );
}

// ---- gather

interface GatherParams { blocks: string[]; items: string[]; count: number; radius: number; includeBuilt: boolean }
const GATHER_HELP = '{item: "cobblestone", count: 16} or {blocks: ["oak_log"], items: ["oak_log"], count: 8, radius?: 48}. "#logs" means any log. count is the total to hold, including what is already carried. include_built: true also takes blocks from buildings and farms; only characters allowed to damage builds accept it.';

export function gatherRoutine(game: GameData): ActorRoutine<GatherParams> {
  return {
    name: 'gather',
    summary: 'Dig observed natural blocks and pick up the drops until the inventory holds the target count.',
    params: GATHER_HELP,
    parse(raw) {
      const p = new Params('gather', GATHER_HELP, raw);
      const items = (p.names('item', 'items') ?? p.names('block', 'blocks'))?.flatMap((n) => game.expand(n));
      if (!items) throw p.error('give "item" (what to hold) or "blocks" (what to dig)');
      const given = p.names('block', 'blocks')?.flatMap((n) => game.expand(n));
      const blocks = given ?? items.flatMap((i) => game.naturalSource(i) ?? []);
      if (!blocks.length) throw p.error(`no natural block is known to drop ${items.join(', ')}; name the blocks to dig with "blocks", or craft it instead`);
      const unknown = [...blocks.filter((b) => !game.isBlock(b)), ...items.filter((i) => !game.isItem(i))];
      if (unknown.length) throw p.error(`unknown name(s) for Minecraft ${game.version}: ${unknown.join(', ')}`);
      return { blocks, items, count: p.number('count', { min: 1, max: 2304 }), radius: p.number('radius', { min: 4, max: 96, fallback: 48 }), includeBuilt: p.has('include_built') && (raw as any).include_built === true };
    },
    goal: (p) => `gathering ${label(p.items)} (target ${p.count} held)`,
    until: (p) => `inventory holds ${p.count} of ${label(p.items)}`,
    deadlineMs: () => 15 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      if (p.includeBuilt) {
        const refusal = refusesToDamage(ctx.env, 'take blocks from buildings or farms');
        if (refusal) return refusal;
      }
      // Plain stone comes out of the mine once there is one, never out of a fresh hole in the land.
      if (!p.includeBuilt && p.blocks.every(isStone) && backend.gear().pickaxe && held(backend, p.items) < p.count && [56, 44, 16, 0, -16, -56].some((level) => { const m = ctx.env.townMine(level); return m !== null && m.ready !== false && m.retired !== true; })) {
        return ctx.child('quarry', { items: p.items, count: p.count });
      }
      const skip = new Set<string>((ctx.progress.unreachable as string[] | undefined) ?? []);
      let dug = Number(ctx.progress.dug ?? 0);
      const dugAt = [...((ctx.progress.last_dug_at as string[] | undefined) ?? [])];
      let best = held(backend, p.items);
      let stale = 0; // blocks dug since the held count last rose
      // Grass, leaves and gravel only sometimes drop what is wanted: allow many empty digs for those.
      const patience = p.blocks.some((b) => /grass|fern|_leaves$|^gravel$/.test(b)) ? 80 : 4;
      // Where a trunk stood on soil, a sapling of the same wood goes back in once one is carried.
      const stumps: { pos: Vec; sapling: string }[] = [];
      const felled: { pos: Vec; sapling: string }[] = [];
      let planted = 0;
      const replant = async (walk: boolean) => {
        for (const stump of [...stumps]) {
          if (held(backend, [stump.sapling]) === 0) continue;
          if (!/^(air|cave_air)$/.test(backend.blockName(stump.pos) ?? '')) { stumps.splice(stumps.indexOf(stump), 1); continue; }
          if (distance(backend.position(), stump.pos) > 4) {
            if (!walk || !(await backend.goto({ kind: 'near', pos: stump.pos, range: 3 }, { signal: ctx.signal, timeoutMs: 20_000 })).arrived) continue;
          }
          const put = await backend.place(stump.sapling, stump.pos, ctx.signal);
          if (put.placed && !put.already) planted += 1;
          stumps.splice(stumps.indexOf(stump), 1);
        }
      };
      /**
       * A felled tree gives saplings back as its leaves fall, and leaves only fall once no log of the
       * tree is left. So the rest of the trunk comes down first, then the actor waits under the
       * leaves and picks up what drops: enough to replant every stump, and a couple to spare.
       */
      const awaitSaplings = async () => {
        const last = felled.at(-1)!;
        const kinds = [...new Set(felled.map((f) => f.sapling))];
        const leaves = kinds.map((k) => k.replace('_sapling', '_leaves'));
        await backend.goto({ kind: 'near', pos: last.pos, range: 2 }, { signal: ctx.signal, timeoutMs: 20_000 });
        for (const log of findNatural(backend, kinds.map((k) => k.replace('_sapling', '_log')), 6, 12)) {
          throwIfAborted(ctx.signal);
          await backend.goto({ kind: 'reach', pos: log }, { signal: ctx.signal, timeoutMs: 15_000 });
          let cut = await backend.dig(log, ctx.signal);
          if (!cut.dug && log.y - feetY() >= 3) { await climbTo(log); cut = await backend.dig(log, ctx.signal); }
          if (cut.dug) dug += 1;
        }
        await comeDown();
        await backend.goto({ kind: 'near', pos: last.pos, range: 2 }, { signal: ctx.signal, timeoutMs: 20_000 });
        const until = ctx.env.clock.now() + SAPLING_WAIT_MS;
        const wanted = () => stumps.length + SPARE_SAPLINGS;
        while (ctx.env.clock.now() < until && held(backend, kinds) < wanted() && backend.findBlocks(leaves, { radius: 7, max: 1, exposedOnly: false }).length) {
          await ctx.env.clock.sleep(4000, ctx.signal);
          await backend.collectDrops({ radius: 10, signal: ctx.signal, timeoutMs: 6000 });
        }
      };
      /**
       * A log above arm's reach is taken from a pillar: the actor carries some dirt, the walk towers
       * up on it beside the trunk, and the pillar is dug away again on the way down. Without this the
       * top of every tall tree stays behind and its leaves never fall.
       */
      let perch: number | null = null; // the height to come back down to, while up a pillar
      const feetY = () => Math.floor(backend.position().y + 0.01);
      const climbTo = async (target: Vec) => {
        const rise = target.y - feetY();
        if (held(backend, PILLAR) < rise) {
          for (const soil of findNatural(backend, ['dirt', 'grass_block'], 12, rise + 2)) {
            throwIfAborted(ctx.signal);
            if (held(backend, PILLAR) >= rise) break;
            if ((await backend.goto({ kind: 'reach', pos: soil }, { signal: ctx.signal, timeoutMs: 20_000 })).arrived) await backend.dig(soil, ctx.signal);
            await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 3000 });
          }
        }
        if (perch === null) perch = feetY();
        backend.setScaffolding(true);
        try { return await backend.goto({ kind: 'near', pos: target, range: 3 }, { signal: ctx.signal, timeoutMs: 45_000 }); } finally { backend.setScaffolding(false); }
      };
      const comeDown = async () => {
        if (perch === null) return;
        for (let i = 0; i < 16 && feetY() > perch; i++) {
          const me = backend.position();
          const under = { x: Math.floor(me.x), y: feetY() - 1, z: Math.floor(me.z) };
          if (!PILLAR.includes(backend.blockName(under) ?? '') || !(await backend.dig(under, ctx.signal)).dug) break;
          await ctx.env.clock.sleep(600, ctx.signal); // drop onto the block below
        }
        perch = null;
        await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 3000 });
      };
      const finish = async () => {
        await comeDown();
        if (!felled.length) return;
        await backend.collectDrops({ radius: 10, signal: ctx.signal, timeoutMs: 6000 });
        await awaitSaplings();
        await replant(true);
      };
      const have = () => held(backend, p.items);
      const saplings = () => Object.fromEntries(Object.entries(backend.inventory()).filter(([name]) => name.endsWith('_sapling')));
      const evidence = () => ({ held: have(), target: p.count, pos: backend.position(), blocks_dug: dug, ...(felled.length ? { trees_felled: felled.length, saplings_replanted: planted, saplings_carried: saplings() } : {}) });

      let wentLooking = false;
      while (have() < p.count) {
        throwIfAborted(ctx.signal);
        if (backend.observe(1).free_slots === 0) {
          await comeDown();
          return blocked('inventory is full', 'Deposit or drop items, then start the gather again.', evidence());
        }
        const target = (await findNaturalPatient(backend, p.blocks, p.radius, 32, p.includeBuilt)).find((b) => !skip.has(fmt(b)));
        if (!target && !wentLooking && p.blocks.length > 0 && p.blocks.every((b) => b.endsWith('_log'))) {
          // The town keeps its own trees, so the nearest wood may be a walk away: go and find it rather than give up.
          wentLooking = true;
          const seen = await ctx.child('explore', { find: { blocks: p.blocks }, max_blocks: 200 });
          if (seen.status === 'completed') continue;
        }
        if (!target) {
          await finish();
          // When the wood asked for is absent, say what wood does grow here: a design in that wood can be built instead.
          const others: Record<string, { seen: number; nearest: string }> = {};
          if (p.blocks.every((b) => b.endsWith('_log'))) {
            for (const pos of findNatural(backend, game.expand('#logs').filter((b) => !p.blocks.includes(b)), p.radius, 32)) {
              const name = backend.blockName(pos) ?? '';
              others[name] = { seen: (others[name]?.seen ?? 0) + 1, nearest: others[name]?.nearest ?? fmt(pos) };
            }
          }
          const names = Object.keys(others);
          return blocked(`no reachable natural ${label(p.blocks)} observed within ${p.radius} blocks`,
            names.length
              ? `Other wood grows here: ${names.join(', ')}. Gather that and use a design made of it (see schematics), or explore with find: {blocks: [...]} to look for ${label(p.blocks)} elsewhere.`
              : wantsTownGround(backend, p.blocks)
                ? 'The town keeps its ground and its living trees: earth, stone and wood are taken outside it. Walk out past the last houses (explore {find: {blocks: [...]}} goes and finds some) and gather there, or mine underground with strip_mine. tidy {} collects the loose cobblestone and bare trunks left about the town.'
                : 'Use explore with find: {blocks: [...]} to look for it elsewhere, or obtain the item another way. Blocks within a few blocks of anything built are never harvested.',
            { ...evidence(), unreachable_candidates: skip.size, other_wood_nearby: names.length ? others : undefined });
        }
        if (perch !== null && target.y - feetY() < 2) await comeDown();
        // A visible block is approached to within reach; a buried one by digging towards it.
        // Plants have no solid face to sight along, so those are simply walked up to.
        const plant = /grass$|fern$|_bush$|^(wheat|carrots|potatoes|beetroots|sugar_cane)$/.test(backend.blockName(target) ?? '');
        let move = plant ? await backend.goto({ kind: 'near', pos: target, range: 3 }, { signal: ctx.signal, timeoutMs: MINUTE }) : await backend.goto({ kind: 'reach', pos: target }, { signal: ctx.signal, timeoutMs: MINUTE });
        if (!move.arrived) move = await backend.goto({ kind: 'near', pos: target, range: 2 }, { signal: ctx.signal, timeoutMs: MINUTE });
        // A walk that stopped short may still have ended within arm's reach (a log overhead, say): the dig itself decides.
        let result = await backend.dig(target, ctx.signal);
        if (!result.dug && target.y - feetY() >= 3 && (backend.blockName(target) ?? '').endsWith('_log')) {
          move = await climbTo(target);
          result = await backend.dig(target, ctx.signal);
        }
        if (!result.dug && !move.arrived) {
          skip.add(fmt(target));
          ctx.save({ unreachable: [...skip] });
          continue;
        }
        if (!result.dug) {
          if (result.reason === 'missing_tool') {
            return blocked(`${result.block} needs a tool that is not carried`, `Obtain one of: ${result.needs_tool!.join(', ')}; then start the gather again.`, {
              ...evidence(), reason: 'missing_tool', block: result.block, needs_tool: result.needs_tool,
            });
          }
          skip.add(fmt(target));
          continue;
        }
        dug += 1;
        dugAt.push(fmt(target));
        const wood = /^(oak|birch|spruce|jungle|acacia|cherry)_log$/.exec(result.block ?? '')?.[1];
        // Every tree cut into is waited under for its saplings; only a trunk that stood on soil leaves a stump to replant.
        if (wood && !felled.some((f) => Math.hypot(f.pos.x - target.x, f.pos.z - target.z) < 4)) felled.push({ pos: target, sapling: `${wood}_sapling` });
        if (wood && /^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|moss_block)$/.test(backend.blockName({ x: target.x, y: target.y - 1, z: target.z }) ?? '')) stumps.push({ pos: target, sapling: `${wood}_sapling` });
        await backend.collectDrops({ radius: 8, signal: ctx.signal, timeoutMs: 10_000 });
        await replant(false);
        // With someone else digging alongside, drops go to whoever is nearer: that is not a failed dig.
        if (have() > best) { best = have(); stale = 0; } else if (!backend.observe(8).nearby.players.length) stale += 1;
        ctx.save({ dug, held: have(), last_dug_at: dugAt.slice(-12) });
        if (stale >= patience) {
          await finish();
          return blocked(`dug ${stale} blocks without the count of ${label(p.items)} rising`, 'The drops may be falling out of reach or the block may drop something else. Check the area, then retry.', evidence());
        }
      }
      await finish();
      return completed(`holding ${have()} of ${label(p.items)}`, evidence());
    },
  };
}

const PILLAR = ['dirt', 'gravel', 'sand', 'netherrack']; // what the walk may tower up on
const SAPLING_WAIT_MS = 100_000; // leaves take a minute or two to fall
const SPARE_SAPLINGS = 2;

const label = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join('/')}/…` : names.join('/'));

// ---- craft

interface CraftParams { item: string; count: number }
const CRAFT_HELP = '{item: "stick", count: 8}. count is the total to hold. Ingredients must already be carried; use prepare to obtain them too.';

export function craftRoutine(game: GameData): ActorRoutine<CraftParams> {
  return {
    name: 'craft',
    summary: 'Craft an item from carried ingredients, placing or finding a crafting table when the recipe needs one.',
    params: CRAFT_HELP,
    parse(raw) {
      const p = new Params('craft', CRAFT_HELP, raw);
      const item = p.string('item');
      if (!game.isItem(item)) throw p.error(`unknown item "${item}" for Minecraft ${game.version}`);
      if (!game.recipes(item).length) throw p.error(`"${item}" has no crafting recipe`);
      return { item, count: p.number('count', { min: 1, max: 2304 }) };
    },
    goal: (p) => `crafting ${p.item} (target ${p.count} held)`,
    until: (p) => `inventory holds ${p.count} ${p.item}`,
    deadlineMs: () => 5 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const have = () => held(backend, [p.item]);
      if (have() >= p.count) return completed(`already holding ${have()} ${p.item}`, { held: have() });

      const options = game.recipes(p.item);
      const times = Math.ceil((p.count - have()) / options[0]!.makes);
      let table: Vec | null = null;
      let ownTable = false;
      // The table is needed when the recipe that can be made from what is carried needs one. (A bed
      // also has a tableless recipe, re-dyeing another bed, which must not hide the ordinary one.)
      const carried = backend.inventory();
      const ready = options.find((o) => Object.entries(o.ingredients).every(([name, n]) => (carried[name] ?? 0) >= n));
      if (ready ? ready.needsTable : options.some((o) => o.needsTable)) {
        // A carried table is set down on the spot and taken along again afterwards; failing that, one within a walk is used.
        if (held(backend, ['crafting_table']) > 0) { table = await placeNearby(backend, 'crafting_table', ctx.signal); ownTable = table !== null; }
        // No table of one's own: try the tables within a walk, nearest first (one may be shut inside a house).
        const tried: string[] = [];
        if (!table) {
          for (const found of backend.findBlocks(['crafting_table'], { radius: 64, max: 4, exposedOnly: false })) {
            if (await approach(backend, found, ctx.signal)) { table = found; break; }
            tried.push(fmt(found));
          }
        }
        // Still none: four planks of one wood make a table in the hands, and a carried log makes the four planks.
        if (!table) {
          const pack = backend.inventory();
          const log = Object.keys(pack).find((name) => name.endsWith('_log') && pack[name]! > 0);
          if (log && !Object.entries(pack).some(([name, n]) => name.endsWith('_planks') && n >= 4)) await backend.craft(log.replace(/_log$/, '_planks'), 1, null, ctx.signal);
        }
        if (!table && (await backend.craft('crafting_table', 1, null, ctx.signal)).crafted > 0) {
          table = await placeNearby(backend, 'crafting_table', ctx.signal);
          ownTable = table !== null;
        }
        if (!table) {
          return blocked(`${p.item} needs a crafting table${tried.length ? `; the one${tried.length > 1 ? 's' : ''} at ${tried.join(' and ')} could not be reached` : ' and none is within 64 blocks'}, and you carry neither a table nor four planks of one wood to make one`,
            'Get four planks (one log makes four) and craft again: the table is made, set down beside you and taken along afterwards.', { held: have(), target: p.count, tables_out_of_reach: tried });
        }
        if (!(await approach(backend, table, ctx.signal))) {
          return blocked(`could not reach the crafting table at ${fmt(table)}`, 'Stand on open ground and craft again.', { table, pos: backend.position() });
        }
      }

      // One craft at a time, re-reading the inventory each round. A round that makes nothing is
      // retried once, because a craft can fail silently while the server is still syncing slots.
      const startCount = have();
      let result = await backend.craft(p.item, 1, table, ctx.signal);
      for (let rounds = 1, idle = result.crafted > 0 ? 0 : 1; have() < p.count && rounds < times + 4 && idle < 2; rounds++) {
        result = await backend.craft(p.item, 1, table, ctx.signal);
        idle = result.crafted > 0 ? 0 : idle + 1;
      }
      result = { ...result, crafted: have() - startCount };
      if (ownTable && table && (await backend.dig(table, ctx.signal)).dug) await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 4000 });
      if (have() >= p.count) return completed(`crafted ${result.crafted} ${p.item}; holding ${have()}`, { held: have(), crafted: result.crafted });
      const inv = backend.inventory();
      const missing = options.map((o) => Object.fromEntries(
        Object.entries(o.ingredients).map(([name, n]) => [name, n * times - (inv[name] ?? 0)] as const).filter(([, short]) => short > 0),
      )).sort((a, b) => Object.keys(a).length - Object.keys(b).length)[0];
      return blocked(`could not craft ${p.item}: ${result.reason ?? 'unknown'}${result.detail ? ` (${result.detail})` : ''}`, 'Obtain the missing ingredients (prepare does this), then retry.', {
        held: have(), target: p.count, crafted: result.crafted, missing_for_closest_recipe: missing,
      });
    },
  };
}

// ---- transfer (one container operation)

interface TransferParams { pos: Vec; deposit: Record<string, number>; withdraw: Record<string, number>; provide: boolean }
const TRANSFER_HELP = '{pos: {x, y, z}, deposit?: {"cobblestone": 32}, withdraw?: {"torch": 8}, provide?: false}. Counts are how many to move. The nearest container within four blocks of pos is used when none is just there. provide: true also gets what is to be put in, and makes and sets a chest if there is none.';

export const transfer: ActorRoutine<TransferParams> = {
  name: 'transfer',
  summary: 'Walk to a container and move items in or out, verified against the container contents.',
  params: TRANSFER_HELP,
  parse(raw) {
    const p = new Params('transfer', TRANSFER_HELP, raw);
    const deposit = p.has('deposit') ? p.counts('deposit') : {};
    const withdraw = p.has('withdraw') ? p.counts('withdraw') : {};
    if (!Object.keys(deposit).length && !Object.keys(withdraw).length) throw p.error('give "deposit" and/or "withdraw"');
    return { pos: p.pos('pos'), deposit, withdraw, provide: p.has('provide') && (raw as { provide?: unknown }).provide === true };
  },
  goal: (p) => `moving items at the container at ${fmt(p.pos)}`,
  until: () => 'every requested count is moved, verified in the container',
  deadlineMs: (p) => (p.provide ? 60 : 10) * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    // Steps already verified by an earlier run are never replayed.
    const done = (ctx.progress.moved as Record<string, number> | undefined) ?? {};
    // Coordinates given by word of mouth are often a block or two out (where someone stood, what they looked at):
    // with no container just there, the nearest one within four blocks is meant.
    // What is to be put in and is not carried is got first.
    if (p.provide) {
      const need = Object.fromEntries(Object.entries(p.deposit).map(([item, n]) => [item, n - (done[`deposit:${item}`] ?? 0)] as const).filter(([item, n]) => n > 0 && held(backend, [item]) < n));
      if (Object.keys(need).length) {
        const got = await ctx.child('prepare', { items: need });
        if (got.status !== 'completed') return blocked(`could not get what is to be put in: ${got.summary}`, got.recovery ?? 'Get it, then try again.', got.evidence ?? {});
      }
    }
    const CONTAINER = /chest$|barrel$|shulker_box$|furnace$|smoker$|hopper$|dispenser$|dropper$/;
    if (distance(backend.position(), p.pos) > 24) await travelTo(backend, p.pos.x, p.pos.z, 4, ctx.signal, 5 * MINUTE);
    if (!CONTAINER.test(backend.blockName(p.pos) ?? '')) {
      const near = backend.findBlocks(['chest', 'trapped_chest', 'barrel', 'furnace', 'hopper'], { radius: 40, max: 40, exposedOnly: false }).filter((c) => distance(c, p.pos) <= 4).sort((a, b) => distance(a, p.pos) - distance(b, p.pos))[0];
      if (near) { ctx.env.log(`no container at ${fmt(p.pos)}: using the one at ${fmt(near)}`); p.pos = near; }
      else if (p.provide && Object.keys(p.deposit).length && backend.blockName(p.pos) !== null) {
        // No chest anywhere about: one is made and set there.
        if (!held(backend, ['chest'])) { const made = await ctx.child('prepare', { items: { chest: 1 } }); if (made.status !== 'completed') return blocked(`there is no chest at ${fmt(p.pos)} and one could not be made: ${made.summary}`, 'A chest is eight planks.', made.evidence ?? {}); }
        await travelTo(backend, p.pos.x, p.pos.z, 3, ctx.signal, 5 * MINUTE);
        let set: Vec | null = (await approach(backend, p.pos, ctx.signal, MINUTE)) && (await backend.place('chest', p.pos, ctx.signal)).placed ? p.pos : null;
        set ??= await placeNearby(backend, 'chest', ctx.signal);
        if (!set) return blocked(`there is no chest at ${fmt(p.pos)} and no spot to set one`, 'Name open ground.', {});
        ctx.env.log(`no chest about ${fmt(p.pos)}: made one and set it at ${fmt(set)}`);
        p.pos = set;
      }
    }
    if (!(await approach(backend, p.pos, ctx.signal, 2 * MINUTE))) return blocked(`could not reach the container at ${fmt(p.pos)}`, 'Check the coordinates or move closer first.', { pos: backend.position() });
    const block = backend.blockAt(p.pos);
    let session;
    try {
      session = await backend.openContainer(p.pos, ctx.signal);
    } catch (err) {
      return blocked(`could not open a container at ${fmt(p.pos)} (block there: ${block?.name ?? 'unloaded'})`, 'The container may have moved; observe the area and use its current position.', { detail: (err as Error).message });
    }
    const shortfalls: Record<string, number> = {};
    // What is in somebody's chest is theirs: without leave nothing is taken. (A promise to a person carries theirs.)
    if (!(p.provide && ctx.env.keepingPromise())) {
      const over = Object.entries(p.withdraw).find(([item, n]) => n - (done[`withdraw:${item}`] ?? 0) > ctx.env.mayTakeFrom(p.pos, item));
      if (over) {
        session.close();
        return blocked(`the chest at ${fmt(p.pos)} is not yours and you have no leave to take ${over[1]} ${over[0]}`, 'Ask its owner with ask_to_take; nothing was taken.', { leave_for: ctx.env.mayTakeFrom(p.pos, over[0]) });
      }
    }
    try {
      for (const [direction, wanted] of [['deposit', p.deposit], ['withdraw', p.withdraw]] as const) {
        for (const [item, count] of Object.entries(wanted)) {
          const key = `${direction}:${item}`;
          const remaining = count - (done[key] ?? 0);
          if (remaining <= 0) continue;
          throwIfAborted(ctx.signal);
          const moved = await session[direction](item, remaining);
          done[key] = (done[key] ?? 0) + moved;
          ctx.save({ moved: done });
          if (direction === 'withdraw' && moved > 0) ctx.env.tookFrom(p.pos, item, moved);
          if (done[key]! < count) shortfalls[key] = count - done[key]!;
        }
      }
      const evidence = { moved: done, container_now: session.contents(), container_free_slots: session.free_slots(), inventory_now: backend.inventory() };
      if (!Object.keys(shortfalls).length) return completed(`moved every requested item at ${fmt(p.pos)}`, evidence);
      return blocked('some items could not be moved', 'Shortfalls mean the source ran out or the destination is full. Earlier moves are not rolled back.', { ...evidence, shortfalls });
    } finally {
      session.close();
    }
  },
};

// ---- hunt

interface HuntParams { count: number; animals: string[]; radius: number; includeOwned: boolean }
const TOWN_LIVESTOCK_MARGIN = 32; // blocks beyond the outermost homes, works and plots
const FOOD_ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom'];
const HUNT_HELP = '{count?: 4, animals?: ["cow", "pig", "sheep", "chicken", "rabbit"], radius?: 32}. count is the total number of food items to hold, counting food already carried. include_owned: true also hunts animals in pens and beside buildings; only characters allowed to damage builds accept it.';

export function huntRoutine(game: GameData): ActorRoutine<HuntParams> {
  return {
    name: 'hunt',
    summary: 'Kill nearby food animals and pick up the meat until the inventory holds the target amount of food.',
    params: HUNT_HELP,
    parse(raw) {
      const p = new Params('hunt', HUNT_HELP, raw);
      const animals = p.names('animal', 'animals') ?? FOOD_ANIMALS;
      const unknown = animals.filter((a) => !FOOD_ANIMALS.includes(a));
      if (unknown.length) throw p.error(`not a food animal: ${unknown.join(', ')}. Choose from ${FOOD_ANIMALS.join(', ')}`);
      return { count: p.number('count', { min: 1, max: 128, fallback: 4 }), animals, radius: p.number('radius', { min: 4, max: 64, fallback: 32 }), includeOwned: p.has('include_owned') && (raw as any).include_owned === true };
    },
    goal: (p) => `hunting for food (target ${p.count} food items held)`,
    until: (p) => `inventory holds ${p.count} food items`,
    deadlineMs: () => 10 * MINUTE,
    async run(ctx, p) {
      const { backend, clock } = ctx.env;
      if (p.includeOwned) {
        const refusal = refusesToDamage(ctx.env, 'hunt animals kept in pens or beside buildings');
        if (refusal) return refusal;
      }
      const food = () => Object.entries(backend.inventory()).reduce((sum, [name, n]) => sum + (game.isFood(name) ? n : 0), 0);
      const skip = new Set<number>();
      let kills = Number(ctx.progress.kills ?? 0);
      let best = food();
      let stale = 0; // kills since the food count last rose
      const evidence = () => ({ food_held: food(), target: p.count, kills, pos: backend.position() });

      while (food() < p.count) {
        throwIfAborted(ctx.signal);
        // Animals beside anything built (a pen, a barn, a village) belong to someone and are left alone.
        // Dropped raw meat is an item with the animal's name ("rabbit", "chicken"): only living animals are prey.
        // So are animals walking beside someone else: they are being led somewhere.
        const others = backend.entities(p.radius + 8).filter((e) => e.kind === 'player');
        const led = (at: Vec) => others.some((o) => Math.hypot(o.pos.x - at.x, o.pos.z - at.z) < 8);
        // And animals in or beside the town are its livestock: they go into the pen, and only cull_pen takes any.
        const town = townBounds(ctx.env, TOWN_LIVESTOCK_MARGIN);
        const livestock = (at: Vec) => town !== null && at.x >= town.minX && at.x <= town.maxX && at.z >= town.minZ && at.z <= town.maxZ;
        const candidates = backend.entities(p.radius).filter((e) => e.kind === 'passive' && p.animals.includes(e.name) && !skip.has(e.id));
        const prey = candidates.find((e) => p.includeOwned || (nearbyBuild(backend, e.pos) === null && !led(e.pos) && !livestock(e.pos)));
        if (!prey) {
          const spared = candidates.filter((e) => livestock(e.pos)).length;
          if (spared) return blocked(`no wild ${p.animals.join('/')} within ${p.radius} blocks: the ${spared} in sight ${spared === 1 ? 'is' : 'are'} in the town, where animals are livestock and are not hunted`, 'Lead them into the pen with lead_animals (carry wheat), breed them there, and take meat with cull_pen, which always leaves a pair. To hunt, go well outside the town.', { ...evidence(), town_animals_spared: spared });
          return blocked(`no wild ${p.animals.join('/')} seen within ${p.radius} blocks`, 'Move to open grassland and hunt again, or find food another way. Animals beside anything built, walking beside someone, or in the town are never hunted.', evidence());
        }
        const result = await engage(backend, clock, prey.id, ctx.signal, 25_000);
        if (result !== 'gone') {
          skip.add(prey.id);
          continue;
        }
        kills += 1;
        await backend.collectDrops({ radius: 8, signal: ctx.signal, timeoutMs: 10_000 });
        if (food() > best) { best = food(); stale = 0; } else stale += 1;
        ctx.save({ kills, food_held: food() });
        if (stale >= 3) return blocked(`${stale} animals gone without any food reaching the inventory`, 'They may have escaped rather than died, or the drops are out of reach.', evidence());
      }
      return completed(`holding ${food()} food items`, evidence());
    },
  };
}

// ---- explore

interface ExploreParams { heading: number; maxBlocks: number; animals: string[]; blocks: string[] }
const HEADINGS: Record<string, number> = { east: 0, south: 1, west: 2, north: 3 };
const HEADING_NAMES = ['east', 'south', 'west', 'north'];
const HEADING_VECTORS = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
const LEG = 32;
const SIGHT = 48;
const FAR_SIGHT = 96;   // trees and the like stand out from a long way off
const CLOSE_ENOUGH = 24; // a sighting farther than this is walked up to, so the next job starts within its own range
const EXPLORE_HELP = '{heading?: "north"|"south"|"east"|"west" (default: random), max_blocks?: 256, find?: {animals?: ["cow", ...], blocks?: ["#logs", ...]}}. With "find", stops as soon as a wild animal or natural block of those kinds is seen.';

export function exploreRoutine(game: GameData): ActorRoutine<ExploreParams> {
  return {
    name: 'explore',
    summary: 'Travel across the surface in legs, turning at water or dead ends. Optionally stops when it sees wild animals or natural blocks of given kinds.',
    params: EXPLORE_HELP,
    parse(raw) {
      const p = new Params('explore', EXPLORE_HELP, raw ?? {});
      const heading = p.has('heading') ? HEADINGS[p.string('heading')] : -1;
      if (heading === undefined) throw p.error('"heading" must be north, south, east or west');
      const find = new Params('explore', EXPLORE_HELP, p.has('find') ? (raw as any).find : {});
      const blocks = (find.names('block', 'blocks') ?? []).flatMap((n) => game.expand(n));
      const unknown = blocks.filter((n) => !game.isBlock(n));
      if (unknown.length) throw p.error(`unknown block name(s): ${unknown.join(', ')}`);
      return { heading, maxBlocks: p.number('max_blocks', { min: LEG, max: 2000, fallback: 256 }), animals: find.names('animal', 'animals') ?? [], blocks };
    },
    goal: (p) => (p.animals.length || p.blocks.length ? `exploring to find ${label([...p.animals, ...p.blocks])}` : 'exploring'),
    until: (p) => (p.animals.length || p.blocks.length ? `one is seen, or ${p.maxBlocks} blocks travelled` : `${p.maxBlocks} blocks travelled`),
    deadlineMs: () => 20 * MINUTE,
    async run(ctx, p) {
      const { backend, rng } = ctx.env;
      let heading = Number(ctx.progress.heading ?? (p.heading >= 0 ? p.heading : Math.floor(rng.next() * 4)));
      let travelled = Number(ctx.progress.travelled ?? 0);
      let turns = 0;
      const forWood = p.blocks.some((b) => b.endsWith('_log'));

      const sighting = async () => {
        const animal = p.animals.length ? backend.entities(SIGHT).find((e) => e.kind === 'passive' && p.animals.includes(e.name) && nearbyBuild(backend, e.pos) === null) : undefined;
        if (animal) return { found: animal.name, at: animal.pos };
        // Trees in a stand where someone has died are passed over: there are others.
        const shunned = forWood ? ctx.env.shunnedWoods() : [];
        const block = p.blocks.length ? (await findNaturalPatient(backend, p.blocks, FAR_SIGHT, shunned.length ? 24 : 1)).find((b) => !shunned.some((w) => Math.hypot(w.x - b.x, w.z - b.z) <= 64)) : undefined;
        return block ? { found: backend.blockAt(block)?.name, at: block } : null;
      };
      const seen = () => {
        const o = backend.observe(SIGHT);
        const tally = (list: { name: string }[]) => list.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.name]: (acc[e.name] ?? 0) + 1 }), {});
        return { pos: o.pos, travelled, heading: HEADING_NAMES[heading], animals_in_view: tally(o.nearby.passives), hostiles_in_view: tally(o.nearby.hostiles), players_in_view: o.nearby.players.map((e) => e.name) };
      };

      // Someone looking for trees who sees none goes first to where trees are known to stand, not off in a
      // direction picked by chance: the town's own trees are kept, and the woods can be a long walk away.
      if (forWood && !ctx.progress.tried_woods && !(await sighting())) {
        const me = backend.position();
        const known = ctx.env.woods().map((w) => ({ w, d: Math.hypot(w.x - me.x, w.z - me.z) })).filter((k) => k.d > CLOSE_ENOUGH).sort((a, b) => a.d - b.d)[0];
        if (known) {
          // The walk there is not the search: the search's allowance of blocks starts where the trees are.
          await travelTo(backend, known.w.x, known.w.z, 12, ctx.signal, 10 * MINUTE);
        }
        ctx.save({ tried_woods: true });
      }
      for (;;) {
        throwIfAborted(ctx.signal);
        const hit = await sighting();
        if (hit && forWood && hit.found?.endsWith('_log')) ctx.env.noteWoods(hit.at);
        if (hit) {
          const away = Math.round(Math.hypot(hit.at.x - backend.position().x, hit.at.z - backend.position().z));
          if (away <= CLOSE_ENOUGH) return completed(`found ${hit.found} at ${fmt(hit.at)} after ${travelled} blocks`, { ...hit, ...seen() });
          const walk = await travelTo(backend, hit.at.x, hit.at.z, 8, ctx.signal, 3 * MINUTE);
          travelled += Math.round(away - Math.hypot(hit.at.x - walk.pos.x, hit.at.z - walk.pos.z));
          ctx.save({ travelled, heading });
          const left = Math.round(Math.hypot(hit.at.x - walk.pos.x, hit.at.z - walk.pos.z));
          if (walk.arrived || left <= 48) return completed(`found ${hit.found} at ${fmt(hit.at)}, ${left} blocks from where you now stand`, { ...hit, blocks_away: left, ...seen() });
          return blocked(`saw ${hit.found} at ${fmt(hit.at)} but could not walk to it (${walk.detail ?? walk.reason}); it is still ${left} blocks away`, 'Try go_to with its x and z, or explore on from here.', { ...hit, blocks_away: left, ...seen() });
        }
        if (travelled >= p.maxBlocks) {
          const wanted = p.animals.length || p.blocks.length;
          return wanted
            ? blocked(`travelled ${travelled} blocks without seeing ${label([...p.animals, ...p.blocks])}`, 'Explore again with another heading, or look for something else.', seen())
            : completed(`explored ${travelled} blocks`, seen());
        }
        const from = backend.position();
        const [dx, dz] = HEADING_VECTORS[heading]!;
        // Never set out towards water: check the leg's end and its middle before walking.
        if ([LEG, LEG / 2].some((d) => isWet(backend, from.x + dx * d, from.z + dz * d, from.y)) || sheerDropTowards(backend, from, from.x + dx * LEG, from.z + dz * LEG)) {
          heading = (heading + 1) % 4;
          if (++turns >= 4) return blocked('water or a sheer drop lies in every direction from here', 'Go to a different starting point and explore again.', seen());
          continue;
        }
        const move = await backend.goto({ kind: 'xz', x: from.x + dx * LEG, z: from.z + dz * LEG, range: 4 }, { signal: ctx.signal, timeoutMs: 45_000 });
        const moved = Math.round(Math.hypot(move.pos.x - from.x, move.pos.z - from.z));
        travelled += moved;
        // Water or a dead end: turn right. Four turns in a row means there is nowhere to go.
        if (backend.observe(1).in_water || moved < LEG / 4) {
          heading = (heading + 1) % 4;
          if (++turns >= 4) return blocked('every direction is blocked by water or impassable terrain', 'Go to a different starting point and explore again.', seen());
        } else {
          turns = 0;
        }
        ctx.save({ travelled, heading });
      }
    },
  };
}
