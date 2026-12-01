// gear_up: make the best sword and armour the pack and the chests allow, and put them on.
import type { ActorEnv, ActorRoutine } from '../env.ts';
import { TOOL_KINDS, TORCHES_TO_CARRY, armourPoints, describe, ironClad, ironNeeded, missingBasics, plan } from '../gear.ts';
import type { Step } from '../gear.ts';
import { MINUTE, blocked, completed, fmt, travelTo } from './helpers.ts';
import { chestsIn, isShared, takeFromOwnChest, takeFromTownChest } from './home.ts';
import type { GameData } from '../gamedata.ts';

/** What an actor can lay hands on: its pack, its own chest as last seen, and the shared chests in view as last seen. */
export function gearStock(env: Pick<ActorEnv, 'backend' | 'state' | 'townBuildings'>): Record<string, number> {
  const stock: Record<string, number> = { ...env.backend.inventory() };
  const add = (contents: Record<string, number> | undefined) => { for (const [name, n] of Object.entries(contents ?? {})) stock[name] = (stock[name] ?? 0) + n; };
  add(env.state.get<{ contents: Record<string, number> } | null>('own_chest', null)?.contents);
  for (const building of env.townBuildings()) {
    if (!isShared(building)) continue;
    for (const chest of chestsIn((pos) => env.backend.blockName(pos), building.origin, building.size)) add(env.state.get<{ contents: Record<string, number> } | null>(`town_chest:${fmt(chest)}`, null)?.contents);
  }
  return stock;
}

const say = (s: Step) => `${s.item.replace(/_/g, ' ')} (${s.needs} ${s.of.replace(/_/g, ' ')}, ${s.have} to hand)`;
const BEYOND = 'Past diamond come netherite (a smithing table, an upgrade template and a netherite ingot) and enchantments (an enchanting table): neither is a job yet.';

/** What of the basics an actor lacks right now. */
export function basicsMissing(env: Pick<ActorEnv, 'backend' | 'game'>): string[] {
  const inv = env.backend.inventory();
  const food = Object.entries(inv).reduce((n, [name, c]) => n + (env.game.isFood(name) ? c : 0), 0);
  return missingBasics(env.backend.gear(), inv.torch ?? 0, food);
}

export function gearUpRoutine(game: GameData): ActorRoutine<Record<string, never>> {
  return {
  name: 'gear_up',
  summary: 'Get your kit in order. First the basics every actor carries: a sword, a pickaxe, an axe, a shovel, eight torches and something to eat (stone tools where there is stone, wood otherwise; it goes and gets the wood or stone if none is to hand). Then the best the materials allow: sword and tools of copper, iron then diamond; armour of leather, copper, iron then diamond, put on as it is made. Looks in your chest and the shared chests first. Reports what you carry and wear, what is still missing, and what the next step up needs.',
  params: '{}',
  parse: () => ({}),
  goal: () => 'making and putting on better fighting kit',
  until: () => 'everything the materials to hand allow is made and worn',
  deadlineMs: () => 20 * MINUTE,
  async run(ctx) {
    const { backend } = ctx.env;
    // Kit is made at home: an actor that has woken far from the town walks back first, to where its
    // neighbours, the chests and the trees it knows are, rather than starting again in a strange place.
    const heart = ctx.env.townView().heart;
    // A pickaxe that the pack can make is made where the actor stands: far from home is often down a hole,
    // and the way out of a hole is cut with a pickaxe.
    const pack = backend.inventory();
    const stone = (pack.cobblestone ?? 0) + (pack.cobbled_deepslate ?? 0) + (pack.blackstone ?? 0);
    const handle = Object.entries(pack).some(([name, n]) => (name === 'stick' && n >= 2) || ((name.endsWith('_planks') || name.endsWith('_log')) && n >= 1));
    if (!backend.gear().pickaxe && stone >= 3 && handle) await ctx.child('prepare', { items: { stone_pickaxe: 1 } });
    if (heart && Math.hypot(heart.x - backend.position().x, heart.z - backend.position().z) > 72) {
      await travelTo(backend, heart.x, heart.z, 24, ctx.signal, 10 * MINUTE);
    }
    const before = backend.gear();
    const put = await backend.wearBest(ctx.signal); // anything better already in the pack
    // A look in the chests, so the plan counts what is put by. Nothing is taken here.
    await takeFromOwnChest(ctx, () => false, 1);
    await takeFromTownChest(ctx, () => false, 1);
    const made: string[] = [];
    const failed: { item: string; why: string }[] = [];
    for (const step of plan(backend.gear(), gearStock(ctx.env)).make) {
      const out = await ctx.child('prepare', { items: { [step.item]: 1 } });
      if (out.status === 'completed') made.push(step.item);
      else failed.push({ item: step.item, why: out.summary });
      put.push(...(await backend.wearBest(ctx.signal)));
    }
    // The basics are worth going out for when nothing is put by: stone if it can be had, else wood.
    const held = [['weapon', 'sword'], ...TOOL_KINDS.map((kind) => [kind, kind])] as [keyof ReturnType<typeof backend.gear>, string][];
    const makeBasics = async (): Promise<void> => {
      for (const [slot, thing] of held) {
        if (backend.gear()[slot]) continue;
        for (const item of [`stone_${thing}`, `wooden_${thing}`]) {
          const out = await ctx.child('prepare', { items: { [item]: 1 } });
          if (out.status === 'completed') { made.push(item); break; }
          failed.push({ item, why: out.summary });
        }
      }
    };
    // Every one of them has a wooden handle, and a crafting table is wood too: with something missing and
    // little wood in the pack, the actor first goes to where trees stand and brings back logs, rather than
    // trying each tool in turn and failing for want of a stick.
    const wood = () => Object.entries(backend.inventory()).reduce((n, [name, c]) => n + (/_log$/.test(name) ? c * 4 : /_planks$/.test(name) ? c : 0), 0);
    const toolsShort = () => held.filter(([slot]) => !backend.gear()[slot]).length;
    if (toolsShort() && wood() < 4 + toolsShort() * 2) {
      const logs = game.expand('#logs');
      const found = await ctx.child('explore', { find: { blocks: logs }, max_blocks: 256 });
      const cut = found.status === 'completed' ? await ctx.child('gather', { blocks: logs, items: logs, count: WOOD_TRIP_LOGS }) : found;
      if (cut.status !== 'completed') failed.push({ item: 'logs', why: cut.summary });
    }
    await makeBasics();
    // What the trip brought beyond the actor's own needs goes into the store: the next one to wake with
    // nothing then makes its kit in the town, and does not have to make the same walk bare-handed.
    const logsCarried = Object.entries(backend.inventory()).reduce((n, [name, c]) => n + (name.endsWith('_log') ? c : 0), 0);
    if (logsCarried >= 6) await ctx.child('deliver', {});
    if ((backend.inventory().torch ?? 0) < TORCHES_TO_CARRY) {
      const out = await ctx.child('prepare', { items: { torch: TORCHES_TO_CARRY } });
      if (out.status === 'completed') made.push('torches'); else failed.push({ item: 'torch', why: out.summary });
    }
    if (!Object.keys(backend.inventory()).some((name) => game.isFood(name))) {
      // The fields first (a village's are there to be used), then whatever has been put by.
      let out = await ctx.child('harvest_fields', {});
      if (out.status !== 'completed') out = await ctx.child('get_food', { count: 3 });
      if (out.status !== 'completed') failed.push({ item: 'food', why: out.summary });
    }
    const after = backend.gear();
    const ahead = plan(after, gearStock(ctx.env));
    const evidence = {
      weapon: after.weapon, tools: { pickaxe: after.pickaxe, axe: after.axe, shovel: after.shovel }, worn: { head: after.head, torso: after.torso, legs: after.legs, feet: after.feet },
      basics_still_missing: basicsMissing(ctx.env),
      armour_points: armourPoints(after), armour_points_before: armourPoints(before), weapon_before: before.weapon,
      made, put_on: put, could_not_make: failed,
      next_steps: ahead.next.map((s) => ({ make: s.item, needs: `${s.needs} ${s.of}`, to_hand: s.have })),
      ...(ahead.top ? { beyond: BEYOND } : {}),
    };
    const nextLine = ahead.next.length ? `Next steps up: ${ahead.next.map(say).join('; ')}.` : BEYOND;
    const lacking = basicsMissing(ctx.env);
    if (!made.length && !put.length) {
      return blocked(`nothing could be made: you have ${describe(after)}${lacking.length ? `, and still lack ${lacking.join(', ')}` : ''}`, `${lacking.length ? `For the basics you need wood (gather logs: explore {find: {blocks: ["#logs"]}} finds trees) and cobblestone (beyond the town's edge, or underground). ` : ''}${nextLine} Leather comes from cows; copper, iron and diamonds from mining (strip_mine).`, evidence);
    }
    return completed(`now ${describe(after)}${made.length ? `; made ${made.join(', ')}` : ''}${lacking.length ? `; still lacking ${lacking.join(', ')}` : ''}`, { ...evidence, next: nextLine });
  },
  };
}

/** Iron in the shared chests (ingots and ore) at which the town has plenty and its miners go down for diamonds. */
const IRON_PLENTY = 192;
const COAL_PLENTY = 64;

/** What this actor last saw in the town's shared chests, summed. Null when it has never looked. */
export function sharedStock(env: Pick<ActorEnv, 'backend' | 'state' | 'townBuildings'>): { stock: Record<string, number>; chests: number; fullest_free_slots: number | null } | null {
  const stock: Record<string, number> = {};
  let chests = 0;
  let tightest: number | null = null;
  for (const building of env.townBuildings()) {
    if (!isShared(building)) continue;
    const places = env.state.get<{ x: number; y: number; z: number }[]>(`town_chests:${fmt(building.origin)}`, []);
    const seenNow = chestsIn((pos) => env.backend.blockName(pos), building.origin, building.size);
    for (const chest of seenNow.length ? seenNow : places) {
      const seen = env.state.get<{ contents: Record<string, number>; free_slots?: number | null } | null>(`town_chest:${fmt(chest)}`, null);
      if (!seen) continue;
      chests += 1;
      for (const [name, n] of Object.entries(seen.contents)) stock[name] = (stock[name] ?? 0) + n;
      if (typeof seen.free_slots === 'number') tightest = tightest === null ? seen.free_slots : Math.min(tightest, seen.free_slots);
    }
  }
  return chests ? { stock, chests, fullest_free_slots: tightest } : null;
}

/**
 * The miner's shift (the owner's design, 2026-12-01): iron first and without a break. Each trip down the
 * town's mine ends with the ore loaded into a furnace and left burning, what earlier loads made taken
 * out, and all the iron and coal put in the shared chest for everyone. Only when the chest holds plenty
 * does the miner go down for diamonds, and it comes back to iron when the chest has none left.
 */
export const supplyTown: ActorRoutine<Record<string, never>> = {
  name: 'supply_town',
  summary: 'The miner\'s shift: trip after trip down the town\'s mine for iron (and the coal found on the way), each ending with the ore left smelting in a furnace and all iron and coal put in the shared chest for everyone. Goes for diamonds only while the shared chest holds plenty of iron, and back to iron when it holds none.',
  params: '{}',
  parse: () => ({}),
  goal: () => 'mining iron and coal for the town\'s store',
  until: () => 'the shift is over (six trips, or two that bring up nothing)',
  deadlineMs: () => 120 * MINUTE,
  async run(ctx) {
    const { backend } = ctx.env;
    const inv = () => backend.inventory();
    const iron = () => (inv().iron_ingot ?? 0) + (inv().raw_iron ?? 0);
    let mode = (ctx.progress.mode as 'iron' | 'diamond' | undefined) ?? 'iron';
    const trips: string[] = [];
    const banked = { iron: 0, coal: 0, diamond: 0 };
    let barren = 0;
    for (let trip = Number(ctx.progress.trip ?? 0); trip < 6; trip++) {
      // What earlier loads have made is taken out first.
      for (const furnace of ctx.env.state.get<{ x: number; y: number; z: number }[]>('smelting_at', [])) {
        if (Math.hypot(furnace.x - backend.position().x, furnace.z - backend.position().z) > 96) continue;
        if ((await backend.goto({ kind: 'near', pos: furnace, range: 3 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE })).arrived) await backend.collectFurnace(furnace, ctx.signal);
      }
      const store = sharedStock(ctx.env);
      const inStore = (store?.stock.iron_ingot ?? 0) + (store?.stock.raw_iron ?? 0);
      if (mode === 'iron' && store && inStore >= IRON_PLENTY && (store.stock.coal ?? 0) >= COAL_PLENTY) mode = 'diamond';
      if (mode === 'diamond' && store && inStore === 0) mode = 'iron';
      ctx.save({ mode, trip });
      const before = { iron: iron(), coal: inv().coal ?? 0, diamond: inv().diamond ?? 0 };
      const item = mode === 'iron' ? 'raw_iron' : 'diamond';
      const out = await ctx.child('strip_mine', { item, count: (inv()[item] ?? 0) + (mode === 'iron' ? 48 : 6), shared: true, length: 64 });
      trips.push(`${mode}: ${out.summary}`);
      const got = { iron: iron() - before.iron, coal: (inv().coal ?? 0) - before.coal, diamond: (inv().diamond ?? 0) - before.diamond };
      // The ore goes into a furnace and is left to burn; the miner does not stand and watch it.
      if ((inv().raw_iron ?? 0) > 0 && fuelFor(inv()) > 0) await ctx.child('smelt', { item: 'iron_ingot', count: inv().raw_iron, leave: true });
      const put = await ctx.child('deliver', { for_town: true });
      if (put.status === 'completed') { banked.iron += Math.max(0, got.iron); banked.coal += Math.max(0, got.coal); banked.diamond += Math.max(0, got.diamond); }
      barren = got.iron + got.coal + got.diamond <= 0 ? barren + 1 : 0;
      if (barren >= 2) break;
    }
    const store = sharedStock(ctx.env);
    const evidence = { mode, trips, brought_up: banked, store_now: store ? { iron: (store.stock.iron_ingot ?? 0) + (store.stock.raw_iron ?? 0), coal: store.stock.coal ?? 0, diamond: store.stock.diamond ?? 0, tightest_chest_free_slots: store.fullest_free_slots } : 'not looked at yet', furnaces_left_burning: ctx.env.state.get('smelting_at', []) };
    if (barren >= 2) return blocked(`two trips running brought up nothing (${trips.slice(-2).join(' | ')})`, 'Something is wrong down there: read the trips, and say so if the mine is blocked. Running supply_town again takes a fresh branch.', evidence);
    return completed(`shift done: ${banked.iron} iron, ${banked.coal} coal and ${banked.diamond} diamonds brought up for the store`, evidence);
  },
};

const fuelFor = (inv: Record<string, number>): number => (inv.coal ?? 0) + (inv.charcoal ?? 0) + Object.entries(inv).reduce((n, [name, c]) => n + (/_log$|_planks$/.test(name) ? c : 0), 0);

/** Logs brought back from a walk to the woods: the trees are far from the town, so a trip is made to count. */
const WOOD_TRIP_LOGS = 16;

// ---- armour_up

/**
 * Iron armour by one's own work: take what iron is put by, mine the rest in the town's mine, smelt it,
 * make the armour and wear it, and leave what is over in the shared chest for the others.
 */
export const armourUp: ActorRoutine<{ mine: boolean }> = {
  name: 'armour_up',
  summary: 'Get yourself into iron: takes iron from your chest and the shared chests, mines the rest in the town\'s mine (the shared one, with its stairs and branch tunnels), smelts it, makes an iron sword and a full set of iron armour and puts it on, then leaves spare ore, coal and stone in the shared chest. A whole shift of work; run it again to carry on where it stopped.',
  params: '{mine?: true (false: only use iron already carried or put by in the chests; never go down the mine for it)}',
  parse: (raw) => ({ mine: (raw as { mine?: unknown } | null)?.mine !== false }),
  goal: (p) => (p.mine ? 'mining and smelting iron for a sword and a full set of armour' : 'making iron armour from what the store holds'),
  until: () => 'every armour slot holds iron or better',
  deadlineMs: () => 90 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const iron = () => (backend.inventory().iron_ingot ?? 0) + (backend.inventory().raw_iron ?? 0);
    const need = () => ironNeeded(backend.gear());
    if (ironClad(backend.gear())) return completed(`already in iron or better: ${describe(backend.gear())}`, { armour_points: armourPoints(backend.gear()) });
    const isIron = (name: string) => name === 'iron_ingot' || name === 'raw_iron';
    if (iron() < need()) await takeFromOwnChest(ctx, isIron, need() - iron());
    if (iron() < need()) await takeFromTownChest(ctx, isIron, need() - iron());
    const trips: string[] = [];
    let smelted = 'nothing to smelt';
    let kit = { summary: 'not run' };
    let spare = { summary: 'nothing delivered' };
    let barren = 0;
    for (let trip = 0; trip < (p.mine ? 6 : 1) && !ironClad(backend.gear()); trip++) {
      const before = iron();
      // First whatever is already in the pack goes through the furnace and onto the body: an ingot worn is
      // an ingot that cannot be lost from a pack, and copper does for a start where iron is short. An actor
      // once carried thirteen ingots through a whole further trip and died with them.
      const wear = async () => {
        const raw = backend.inventory().raw_iron ?? 0;
        if (raw > 0) smelted = (await ctx.child('prepare', { items: { iron_ingot: (backend.inventory().iron_ingot ?? 0) + raw } })).summary;
        kit = await ctx.child('gear_up', {});
      };
      if (iron() >= 4 || (backend.inventory().raw_copper ?? 0) + (backend.inventory().copper_ingot ?? 0) >= 4) await wear();
      if (ironClad(backend.gear())) break;
      if (!p.mine) break;
      if (iron() < need()) {
        const out = await ctx.child('strip_mine', { item: 'raw_iron', count: (backend.inventory().raw_iron ?? 0) + Math.min(need() - iron(), 12), shared: true, length: 64 });
        trips.push(out.summary);
      }
      await wear();
      if (backend.observe(1).free_slots < 12) spare = await ctx.child('deliver', {});
      // Two trips running that bring nothing up mean something is wrong down there: stop and say so.
      barren = iron() <= before && (backend.inventory().raw_iron ?? 0) === 0 && iron() < need() ? barren + 1 : 0;
      if (barren >= 2) break;
    }
    const after = backend.gear();
    const evidence = { kit: describe(after), armour_points: armourPoints(after), iron_still_needed: ironNeeded(after), iron_carried: iron(), mine_trips: trips, smelting: smelted, gear_up: kit.summary, delivered: spare.summary };
    if (ironClad(after)) return completed(`in iron: ${describe(after)}`, evidence);
    return blocked(`not yet in iron: ${describe(after)}; ${ironNeeded(after)} more iron ingots needed, ${iron()} carried`, p.mine ? 'Run armour_up again: it carries on, and the town\'s mine keeps its stairs and takes a fresh branch each trip.' : 'The store holds too little iron yet: carry on with your own work and try again when the miners have banked more.', evidence);
  },
};
