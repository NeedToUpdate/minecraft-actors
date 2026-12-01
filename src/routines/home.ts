// A home of one's own: claiming a house, and using the storage chest inside it.
// The home and its chest are remembered in the actor's own state; nothing here touches anyone
// else's chest, and a chest that has gone missing is reported, never silently replaced.
import { ironClad } from '../gear.ts';
import type { Vec } from '../backend/types.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { MINUTE, Params, blocked, completed, fmt, held, placeNearby } from './helpers.ts';

// ---- claim_home

interface ClaimParams { schematic: string; origin: Vec; move: boolean }
const CLAIM_HELP = '{schematic: "oak-tiny-hut", x, y, z}. Builds the design at that origin (or finishes it if it is already standing) and records it as your home, with the chest inside as your storage. If you already have a home, add move: true to build a new one elsewhere and live there instead (empty the old chest first; the old house stays standing).';

export const claimHome: ActorRoutine<ClaimParams> = {
  name: 'claim_home',
  summary: 'Build a house from a design and make it your home. Its chest becomes your personal storage. One home per character.',
  params: CLAIM_HELP,
  parse(raw) {
    const p = new Params('claim_home', CLAIM_HELP, raw);
    return { schematic: p.string('schematic'), origin: p.pos(), move: p.has('move') && (raw as any).move === true };
  },
  goal: (p) => `making a home: "${p.schematic}" at ${fmt(p.origin)}`,
  until: () => 'the house is complete and recorded as home',
  deadlineMs: () => 270 * MINUTE,
  async run(ctx, p) {
    const existing = ctx.env.home();
    const sameSpot = existing && existing.origin && fmt(existing.origin) === fmt(p.origin);
    if (existing && !sameSpot && !p.move) {
      return blocked(`you already have a home at ${fmt(existing)}`, 'A character keeps one home. To move into a new house of another design, call claim_home again with move: true (fetch what is in your old chest first).', { home: existing });
    }
    // A house someone else has claimed is theirs.
    const taken = Object.entries(ctx.env.townHomes()).find(([owner, h]) => owner !== ctx.env.config.name && h.origin
      && Math.abs(h.origin.x - p.origin.x) < 8 && Math.abs(h.origin.z - p.origin.z) < 8);
    if (taken) return blocked(`that spot is ${taken[0]}'s home`, 'Pick other ground with find_site and claim a home there.', { owner: taken[0], their_home: taken[1].origin });
    const design = ctx.env.schematics.load(p.schematic);
    const at = (offset: Vec): Vec => ({ x: p.origin.x + offset.x, y: p.origin.y + offset.y, z: p.origin.z + offset.z });
    const door = design.targets.find((t) => t.block.endsWith('_door') && t.state.half !== 'upper');
    const chest = design.targets.find((t) => t.block === 'chest' || t.block === 'barrel');

    const built = await ctx.child('build', { schematic: p.schematic, ...p.origin });
    if (built.status !== 'completed') return { ...built, summary: `the house is not finished: ${built.summary}` };

    // Home is the spot just outside the door (doors in these designs open to the south).
    const doorPos = door ? at(door.offset) : at({ x: Math.floor(design.file.size.x / 2), y: 0, z: design.file.size.z });
    const home = { x: doorPos.x, y: doorPos.y, z: doorPos.z + (door ? 1 : 0), dimension: ctx.env.backend.observe(1).dimension, origin: p.origin, schematic: p.schematic, chest: chest ? at(chest.offset) : undefined };
    ctx.env.setHome(home);
    return completed(`home claimed: "${p.schematic}" at ${fmt(p.origin)}${home.chest ? `, storage chest at ${fmt(home.chest)}` : ' (this design has no chest, so there is no storage)'}`, { home });
  },
};

// ---- stash and fetch

function storage(ctx: Ctx): { chest: Vec } | { problem: ReturnType<typeof blocked> } {
  const home = ctx.env.home();
  if (!home) return { problem: blocked('you have no home yet', 'Claim a home first (claim_home); its chest becomes your storage.') };
  if (!home.chest) return { problem: blocked('your home has no storage chest', 'Claim a home from a design that includes a chest.', { home }) };
  return { chest: home.chest };
}

interface StashParams { items: Record<string, number> | 'spare' }
const STASH_HELP = '{items: {"cobblestone": 32}} or {} to put away everything that is not a tool, weapon, armour or food.';
const KEEP = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$|^(shield|bow|crossbow|torch|crafting_table)$/;

export function stashRoutine(game: GameData): ActorRoutine<StashParams> {
  return {
    name: 'stash',
    summary: 'Walk home and put items into your own storage chest. Never uses anyone else\'s chest.',
    params: STASH_HELP,
    parse(raw) {
      const p = new Params('stash', STASH_HELP, raw ?? {});
      return { items: p.has('items') ? p.counts('items') : 'spare' };
    },
    goal: (p) => (p.items === 'spare' ? 'putting spare items in the storage chest at home' : `putting ${Object.entries(p.items).map(([n, c]) => `${c} ${n}`).join(', ')} in the storage chest at home`),
    until: () => 'the items are in the chest',
    deadlineMs: () => 15 * MINUTE,
    async run(ctx, p) {
      const s = storage(ctx);
      if ('problem' in s) return s.problem;
      const inv = ctx.env.backend.inventory();
      const deposit = p.items === 'spare' ? Object.fromEntries(Object.entries(inv).filter(([name]) => !KEEP.test(name) && !game.isFood(name))) : p.items;
      if (!Object.keys(deposit).length) return completed('nothing to put away', { inventory: inv });
      const moved = await ctx.child('transfer', { pos: s.chest, deposit });
      return moved.status === 'completed' ? completed(`put away at home: ${Object.entries(deposit).map(([n, c]) => `${c} ${n}`).join(', ')}`, moved.evidence) : moved;
    },
  };
}

const FETCH_HELP = '{items: {"oak_planks": 16}}, or {} to look inside and take nothing.';

export const fetchRoutine: ActorRoutine<{ items: Record<string, number> }> = {
  name: 'fetch',
  summary: 'Walk home and take items out of your own storage chest, or just look at what it holds.',
  params: FETCH_HELP,
  parse(raw) {
    const p = new Params('fetch', FETCH_HELP, raw ?? {});
    return { items: p.has('items') ? p.counts('items') : {} };
  },
  goal: (p) => (Object.keys(p.items).length ? `fetching ${Object.entries(p.items).map(([n, c]) => `${c} ${n}`).join(', ')} from the storage chest at home` : 'looking into the storage chest at home'),
  until: (p) => (Object.keys(p.items).length ? 'the items are carried' : 'the chest has been looked into'),
  deadlineMs: () => 15 * MINUTE,
  async run(ctx, p) {
    const s = storage(ctx);
    if ('problem' in s) return s.problem;
    if (Object.keys(p.items).length) return ctx.child('transfer', { pos: s.chest, withdraw: p.items });
    const { backend } = ctx.env;
    const walk = await backend.goto({ kind: 'reach', pos: s.chest }, { signal: ctx.signal, timeoutMs: 3 * MINUTE });
    if (!walk.arrived) return blocked(`could not reach your chest at ${fmt(s.chest)}: ${walk.reason}`, 'Walk home with go_to {home: true}, then look again.', { pos: walk.pos });
    try {
      const session = await backend.openContainer(s.chest, ctx.signal);
      const contents = session.contents();
      session.close();
      const list = Object.entries(contents).map(([n, c]) => `${c} ${n}`).join(', ');
      return completed(list ? `your chest holds: ${list}` : 'your chest is empty', { chest: s.chest, contents });
    } catch (err) {
      return blocked(`could not open your chest at ${fmt(s.chest)} (block there: ${backend.blockName(s.chest) ?? 'unloaded'})`, 'The chest may be gone or blocked from above; look at it and clear whatever sits on top.', { detail: (err as Error).message });
    }
  },
};

/** How far an actor walks to its own chest for something a job needs. */
const CHEST_WALK = 96;
/** How far an actor walks to the town's shared store: it is the one place tools and their makings are kept. */
const STORE_WALK = 200;

/**
 * Takes up to count of the wanted items out of the actor's own chest when it is near enough and
 * holds some. Anything put away earlier is the cheapest source, so jobs look here before they
 * gather or craft. Returns how many arrived in the inventory.
 */
export async function takeFromOwnChest(ctx: Ctx, wanted: (name: string) => boolean, count: number): Promise<number> {
  const { backend, state } = ctx.env;
  const chest = ctx.env.home()?.chest;
  const me = backend.position();
  if (!chest || count <= 0 || Math.hypot(chest.x - me.x, chest.z - me.z) > CHEST_WALK) return 0;
  const seen = () => state.get<{ contents: Record<string, number> } | null>('own_chest', null);
  // Never looked inside since this was recorded: look once.
  if (ctx.progress.chest_out_of_reach) return 0;
  if (!seen() && (await ctx.child('fetch', {})).status !== 'completed') { ctx.save({ chest_out_of_reach: true }); return 0; }
  const take: Record<string, number> = {};
  let left = count;
  for (const [name, n] of Object.entries(seen()?.contents ?? {})) {
    if (left <= 0 || !wanted(name) || n <= 0) continue;
    take[name] = Math.min(n, left);
    left -= take[name]!;
  }
  if (!Object.keys(take).length) return 0;
  const carried = () => held(backend, Object.keys(take));
  const before = carried();
  await ctx.child('fetch', { items: take });
  return carried() - before;
}

/** Buildings whose chests belong to everyone. */
export const SHARED = new Set(['workshop', 'storehouse']);
/** A building whose chests are everyone's: the stock designs above, and any storage station an actor designed for the town. */
export const isShared = (b: { design: string; shared?: boolean }): boolean => SHARED.has(b.design) || b.shared === true;
/** The chests standing inside a shared building, as far as that part of the world is in view. */
export function chestsIn(blockName: (pos: Vec) => string | null, origin: Vec, size?: { x: number; y: number; z: number }): Vec[] {
  const found: Vec[] = [];
  const reach = size ? { x: size.x - 1, y: size.y - 1, z: size.z - 1 } : { x: 9, y: 3, z: 6 };
  for (let dx = 0; dx <= reach.x; dx++) for (let dy = 0; dy <= reach.y; dy++) for (let dz = 0; dz <= reach.z; dz++) {
    const pos = { x: origin.x + dx, y: origin.y + dy, z: origin.z + dz };
    if (blockName(pos) === 'chest') found.push(pos);
  }
  return found;
}
const LOOK_AGAIN_MS = 5 * MINUTE;

/**
 * Takes up to count of the wanted items from the town's shared chests (the workshop's, the
 * storehouse's) when one is near and holds some. What is inside is remembered for a few minutes, so
 * asking about item after item costs one walk, not many. Returns how many arrived in the inventory.
 */
export async function takeFromTownChest(ctx: Ctx, wanted: (name: string) => boolean, count: number): Promise<number> {
  const { backend, state, clock } = ctx.env;
  if (count <= 0) return 0;
  if (clock.now() < state.get<number>('hands_off_store_until', 0)) return 0; // collecting for a chest: see collect_for
  const me = backend.position();
  let got = 0;
  for (const building of ctx.env.townBuildings()) {
    if (!isShared(building) || Math.hypot(building.origin.x - me.x, building.origin.z - me.z) > STORE_WALK) continue;
    // The store's chests are remembered from when they were last in view; a store never yet seen is walked to
    // once in a job, so that what the town has put by is used even from the far side of the town.
    const listKey = `town_chests:${fmt(building.origin)}`;
    let chests = chestsIn((pos) => backend.blockName(pos), building.origin, building.size);
    if (chests.length) state.set(listKey, chests);
    else chests = state.get<Vec[]>(listKey, []);
    if (!chests.length) {
      if (ctx.progress[listKey]) continue;
      ctx.save({ [listKey]: true });
      await backend.goto({ kind: 'near', pos: building.origin, range: 8 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
      chests = chestsIn((pos) => backend.blockName(pos), building.origin, building.size);
      if (!chests.length) continue;
      state.set(listKey, chests);
    }
    for (const chest of chests) {
      if (got >= count) continue;
      const key = `town_chest:${fmt(chest)}`;
      let seen = state.get<{ contents: Record<string, number>; at: number } | null>(key, null);
      if (!seen || clock.now() - seen.at > LOOK_AGAIN_MS) {
        if (ctx.progress[key]) continue; // could not be opened earlier in this job
        try {
          if ((await backend.goto({ kind: 'near', pos: chest, range: 3 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE })).arrived) {
            const session = await backend.openContainer(chest, ctx.signal);
            seen = { contents: session.contents(), at: clock.now() };
            session.close();
            state.set(key, seen);
          }
        } catch { /* blocked or gone: treated as empty below */ }
        if (!seen || clock.now() - seen.at > LOOK_AGAIN_MS) { ctx.save({ [key]: true }); continue; }
      }
      const take: Record<string, number> = {};
      let left = count - got;
      for (const [name, n] of Object.entries(seen.contents)) {
        if (left <= 0 || !wanted(name) || n <= 0) continue;
        take[name] = Math.min(n, left);
        left -= take[name]!;
      }
      if (!Object.keys(take).length) continue;
      const before = held(backend, Object.keys(take));
      await ctx.child('transfer', { pos: chest, withdraw: take });
      got += held(backend, Object.keys(take)) - before;
      state.set(key, null); // its contents have changed: look again next time
    }
  }
  return got;
}

// ---- get_food: the town's pantry

export function getFoodRoutine(game: GameData): ActorRoutine<{ count: number }> {
  return {
    name: 'get_food',
    summary: 'Take something to eat from the town\'s shared chests (the workshop\'s, the storehouse\'s): bread, cooked meat, whatever was put by. Whoever grows or hunts more than they need puts it there with transfer.',
    params: '{count?: 3}',
    parse(raw) {
      return { count: new Params('get_food', '{count?: 3}', raw ?? {}).number('count', { min: 1, max: 16, fallback: 3 }) };
    },
    goal: () => 'fetching food from the town\'s shared chest',
    until: () => 'food is carried, or the shared chests hold none',
    deadlineMs: () => 10 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const edible = (name: string) => game.isFood(name) && name !== 'rotten_flesh' && name !== 'spider_eye';
      const got = await takeFromTownChest(ctx, edible, p.count);
      const carried = Object.fromEntries(Object.entries(backend.inventory()).filter(([name]) => edible(name)));
      if (got > 0) return completed(`took ${got} item${got === 1 ? '' : 's'} of food from the town\'s shared chest`, { food_carried: carried });
      return blocked('the town\'s shared chests hold no food, or none is near', 'Grow wheat and bake bread (farm), hunt, or ask a neighbour. Put what you can spare in the workshop chest for the next hungry soul.', { food_carried: carried, pos: backend.position() });
    },
  };
}

// ---- drop_off

/** What stays in the pack when it is emptied because it is full. Not listed: goes into the chest. */
const POCKET: [RegExp, number][] = [
  [/^(bread|cooked_.+|baked_potato|apple|golden_apple|carrot|pumpkin_pie)$/, 16], [/^torch$/, 16], [/^(dirt|cobblestone)$/, 32],
  [/_log$/, 12], [/_planks$/, 24], [/^stick$/, 8], [/^(coal|charcoal)$/, 12], [/^crafting_table$/, 1], [/^furnace$/, 1], [/_bed$/, 1], [/^(iron_ingot|raw_iron|diamond|gold_ingot)$/, 64], [/^wheat_seeds$/, 16],
];

/**
 * A full pack stops everything: crafts fail, drops stay on the ground. So it is emptied into a chest at home
 * (the actor's own, then the shared ones), and when those are full the actor makes and sets one more.
 */
export const dropOff: ActorRoutine<{ keep: string[] }> = {
  name: 'drop_off',
  summary: 'Go home and empty a full pack into a chest: your own, or the shared ones. If they are all full, a new chest is made and set beside them. Keeps your best tools, what you wear, some food, torches and building stuff. Runs by itself when your pack is full.',
  params: '{keep?: ["glass", ...] (kinds not to put away, such as materials for a build in hand)}',
  parse(raw) {
    return { keep: new Params('drop_off', '{keep?}', raw ?? {}).names('keep', 'keep') ?? [] };
  },
  goal: () => 'going home to empty a full pack',
  until: () => 'the pack has room again',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx, p) {
    const { backend, state, clock } = ctx.env;
    const TIERS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'];
    const tier = (name: string) => TIERS.indexOf(name.split('_')[0]!);
    const spare = (): Record<string, number> => {
      const inv = backend.inventory();
      const out: Record<string, number> = {};
      for (const [name, n] of Object.entries(inv)) {
        if (p.keep.includes(name)) continue;
        const kind = /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/.exec(name)?.[1];
        // Of each kind of tool and armour the best stays.
        const best = kind ? Object.keys(inv).filter((o) => o.endsWith(`_${kind}`)).sort((a, b) => tier(b) - tier(a))[0] === name : false;
        const stays = kind ? (best ? 1 : 0) : /^(shield|bow|crossbow|arrow|water_bucket|bucket|shears|flint_and_steel)$/.test(name) ? n : POCKET.find(([re]) => re.test(name))?.[1] ?? 0;
        if (n > stays) out[name] = n - stays;
      }
      return out;
    };
    const before = Object.values(spare()).reduce((a, b) => a + b, 0);
    if (!before) return completed('nothing in the pack to put away', { free_slots: backend.observe(1).free_slots });
    const me = backend.position();
    const home = ctx.env.home();
    const stores = ctx.env.townBuildings().filter((b) => isShared(b) && b.take_only !== true)
      .sort((a, b) => Math.hypot(a.origin.x - me.x, a.origin.z - me.z) - Math.hypot(b.origin.x - me.x, b.origin.z - me.z));
    const full: Vec[] = [];
    const put = async (chest: Vec): Promise<boolean> => {
      const out = await ctx.child('transfer', { pos: chest, deposit: spare() });
      const now = (out.evidence ?? {}) as { container_now?: Record<string, number>; container_free_slots?: number };
      if (now.container_now) state.set(`town_chest:${fmt(chest)}`, { contents: now.container_now, free_slots: now.container_free_slots ?? null, at: clock.now() });
      if (now.container_free_slots === 0) full.push(chest);
      return !Object.keys(spare()).length || backend.observe(1).free_slots >= 12;
    };
    const done = () => completed(`put away ${before - Object.values(spare()).reduce((a, b) => a + b, 0)} items; ${backend.observe(1).free_slots} slots free`, { free_slots: backend.observe(1).free_slots, chests_found_full: full });
    if (home?.chest && await put(home.chest)) return done();
    for (const store of stores) {
      const walk = await backend.goto({ kind: 'near', pos: store.origin, range: 6 }, { signal: ctx.signal, timeoutMs: 5 * MINUTE });
      if (!walk.arrived) continue;
      for (const chest of chestsIn((pos) => backend.blockName(pos), store.origin, store.size)) if (await put(chest)) return done();
    }
    // Every chest is full, or there is none: one more, at home (the actor's house, else the town's store, else its heart).
    const heart = ctx.env.townView().heart;
    const spot = home ?? stores[0]?.origin ?? (heart ? { x: heart.x, y: backend.position().y, z: heart.z } : null);
    if (!spot) return blocked('there is no home, store or town to set a chest in', 'Set your home first, or claim one.', { still_spare: spare() });
    await backend.goto(heart && !home && !stores.length ? { kind: 'xz', x: heart.x, z: heart.z, range: 5 } : { kind: 'near', pos: spot, range: 4 }, { signal: ctx.signal, timeoutMs: 5 * MINUTE });
    if (!held(backend, ['chest'])) await ctx.child('prepare', { items: { chest: 1 } });
    if (!held(backend, ['chest'])) return blocked(`every chest is full${full.length ? ` (${full.map(fmt).join(', ')})` : ''} and no new one could be made`, 'A chest is eight planks: gather two logs, then drop_off again.', { still_spare: spare(), chests_found_full: full });
    await backend.goto({ kind: 'near', pos: spot, range: 5 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE });
    const chest = await placeNearby(backend, 'chest', ctx.signal);
    if (!chest) return blocked('no free spot here for another chest', 'Try again from open ground beside the house or the store.', { still_spare: spare() });
    ctx.env.recordBuilding('storage-chest', chest, { shared: true, size: { x: 1, y: 1, z: 1 } });
    ctx.env.log(`every chest was full: set a new one at ${fmt(chest)}`);
    await put(chest);
    return done();
  },
};

// ---- deliver

/** What an actor keeps on it when it empties its pack into the shared chest. Anything not listed is kept whole. */
const KEEP_ON_HAND: Record<string, number> = { cobblestone: 32, cobbled_deepslate: 0, coal: 12, charcoal: 4, raw_copper: 0, copper_ingot: 0, raw_gold: 0, gold_ingot: 0, redstone: 0, lapis_lazuli: 0, diorite: 0, andesite: 0, granite: 0, tuff: 0, gravel: 0, flint: 0, dirt: 16 };

export const deliver: ActorRoutine<{ forTown: boolean }> = {
  name: 'deliver',
  summary: 'Put your spare stores in the town\'s shared chest (the storehouse\'s or the workshop\'s) for everyone to use: wood, stone, coal, copper, gold, redstone, and second-best tools, beyond what you need on you. Keeps your best tools, food, iron and diamonds. Anyone making tools takes sticks, planks and stone from that chest.',
  params: '{for_town?: false (true: put by all your iron and diamonds and all but a little coal, as a miner supplying the town does)}',
  parse: (raw) => ({ forTown: (raw as { for_town?: unknown } | null)?.for_town === true }),
  goal: () => 'putting spare stores in the shared chest',
  until: () => 'the spare items are in the shared chest',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    // Of each kind of tool the best is kept; the others are worth more to a neighbour who has none.
    const tiers = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'];
    const duplicates = (): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const kind of ['sword', 'pickaxe', 'axe', 'shovel', 'hoe']) {
        const owned = Object.keys(backend.inventory()).filter((name) => name.endsWith(`_${kind}`)).sort((a, b) => tiers.indexOf(b.split('_')[0]!) - tiers.indexOf(a.split('_')[0]!));
        owned.forEach((name, i) => { const n = backend.inventory()[name]! - (i === 0 ? 1 : 0); if (n > 0) out[name] = n; });
      }
      return out;
    };
    const clad = ironClad(backend.gear());
    // A miner supplying the town puts by all its iron and all but a little coal: its own armour comes out of the store like everyone's.
    const forTown = (name: string): number | undefined => (!p.forTown ? undefined : name === 'iron_ingot' || name === 'raw_iron' || name === 'diamond' ? 0 : name === 'coal' ? 6 : undefined);
    const keep = (name: string): number | undefined => forTown(name) ?? KEEP_ON_HAND[name] ?? (name.endsWith('_log') ? 3 : name.endsWith('_planks') ? 4 : name === 'stick' ? 6 : clad && (name === 'iron_ingot' || name === 'raw_iron') ? 3 : undefined);
    const spare = () => ({ ...duplicates(), ...Object.fromEntries(Object.entries(backend.inventory()).map(([name, n]) => [name, keep(name) === undefined ? 0 : n - keep(name)!] as const).filter(([, n]) => n > 0)) });
    if (!Object.keys(spare()).length) return completed('nothing spare to deliver', { carried: backend.inventory() });
    const me = backend.position();
    const stores = ctx.env.townBuildings().filter((b) => isShared(b) && b.take_only !== true).sort((a, b) => Math.hypot(a.origin.x - me.x, a.origin.z - me.z) - Math.hypot(b.origin.x - me.x, b.origin.z - me.z));
    if (!stores.length) return blocked('the town has no storehouse or workshop to deliver to yet', 'Build one with town_build {from: ["storehouse", "workshop"]}.', { spare: spare() });
    for (const store of stores) {
      const walk = await backend.goto({ kind: 'near', pos: store.origin, range: 6 }, { signal: ctx.signal, timeoutMs: 8 * MINUTE });
      if (!walk.arrived) continue;
      for (const chest of chestsIn((pos) => backend.blockName(pos), store.origin, store.size)) {
        const out = await ctx.child('transfer', { pos: chest, deposit: spare() });
        // What the chest now holds, and how much room is left, is remembered: the miner's shift and the town's growth both go by it.
        const now = (out.evidence ?? {}) as { container_now?: Record<string, number>; container_free_slots?: number };
        if (now.container_now) ctx.env.state.set(`town_chest:${fmt(chest)}`, { contents: now.container_now, free_slots: now.container_free_slots ?? null, at: ctx.env.clock.now() });
        if (!Object.keys(spare()).length) return completed(`spare stores put in the ${store.design}'s chest at ${fmt(chest)}`, { chest, moved: (out.evidence as any)?.moved });
      }
    }
    return blocked('could not put everything in a shared chest', 'The chests may be full or out of reach: build a storehouse, or empty one.', { still_spare: spare() });
  },
};
