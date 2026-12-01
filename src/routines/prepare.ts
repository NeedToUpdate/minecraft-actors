// Prepare inventory: reach a target set of held items, obtaining only the deficits.
// Resolves prerequisites recursively (ingredients, crafting table, the tool a block needs)
// by running gather and craft as child tasks.
import type { Outcome } from '../core/tasks.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import type { GameData, RecipeOption } from '../gamedata.ts';
import { MINUTE, Params, blocked, completed, findNatural, findNaturalPatient, fuelCovers, held } from './helpers.ts';
import { takeFromOwnChest, takeFromTownChest } from './home.ts';
import { gearStock } from './gear.ts';

interface PrepareParams { items: Record<string, number> }
const HELP = '{items: {"wooden_pickaxe": 1, "torch": 8}}. Counts are totals to hold; items already carried are not obtained again.';
const MAX_DEPTH = 6;
const SEARCH_RADIUS = 48;

export function prepareRoutine(game: GameData): ActorRoutine<PrepareParams> {
  return {
    name: 'prepare',
    summary: 'Obtain a target inventory: gathers base resources and crafts through prerequisites (tools, crafting table).',
    params: HELP,
    parse(raw) {
      const p = new Params('prepare', HELP, raw);
      const items = p.counts('items');
      const unknown = Object.keys(items).filter((i) => !game.isItem(i));
      if (unknown.length) throw p.error(`unknown item(s) for Minecraft ${game.version}: ${unknown.join(', ')}`);
      return { items };
    },
    goal: (p) => `preparing inventory: ${Object.entries(p.items).map(([n, c]) => `${c} ${n}`).join(', ')}`,
    until: () => 'every target count is held',
    deadlineMs: () => 30 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      await findNaturalPatient(backend, game.expand('#logs'), SEARCH_RADIUS, 1);
      const deficits = () => Object.fromEntries(
        Object.entries(p.items).map(([n, c]) => [n, c - held(backend, [n])] as const).filter(([, short]) => short > 0),
      );
      // Obtaining one target can consume another (planks into sticks), so repeat until all hold at once.
      for (let pass = 0; pass < 4 && Object.keys(deficits()).length; pass++) {
        for (const [item, count] of Object.entries(p.items)) {
          const problem = await ensure(ctx, game, item, count, []);
          if (problem) return { ...problem, evidence: { ...problem.evidence, still_missing: deficits() } };
        }
      }
      const missing = deficits();
      if (!Object.keys(missing).length) return completed('every target count is held', { inventory: pickCounts(backend.inventory(), Object.keys(p.items)) });
      return blocked('targets kept consuming each other', 'Prepare the items one at a time.', { still_missing: missing });
    },
  };
}

const pickCounts = (inv: Record<string, number>, names: string[]) => Object.fromEntries(names.map((n) => [n, inv[n] ?? 0]));

/** Makes the inventory hold `count` of `item`. Returns null on success, or the outcome that stopped it. */
async function ensure(ctx: Ctx, game: GameData, item: string, count: number, path: string[], looked = false): Promise<Outcome | null> {
  const { backend } = ctx.env;
  const have = (name: string) => held(backend, [name]);
  if (have(item) >= count) return null;
  if (path.includes(item) || path.length >= MAX_DEPTH) {
    return blocked(`no workable way found to obtain ${item}`, 'Obtain it another way (trade, loot, a different recipe) and retry.', { item, via: path });
  }
  const via = [...path, item];
  // Something already put away at home is the cheapest source of all.
  await takeFromOwnChest(ctx, (name) => name === item, count - have(item));
  if (have(item) < count) await takeFromTownChest(ctx, (name) => name === item, count - have(item));
  if (have(item) >= count) return null;

  const source = game.naturalSource(item);
  if (source) {
    const request = { blocks: source, items: [item], count, radius: SEARCH_RADIUS };
    let outcome = await ctx.child('gather', request);
    if (outcome.status !== 'completed' && outcome.evidence?.reason === 'missing_tool') {
      const tools = game.cheapestFirst(outcome.evidence.needs_tool as string[]);
      const known = await woodInReach(ctx, game);
      const tool = tools.find((t) => game.recipes(t).some((o) => feasible(ctx, game, o, 0, known))) ?? tools[0]!;
      const problem = await ensure(ctx, game, tool, 1, via);
      if (problem) return problem;
      outcome = await ctx.child('gather', request);
    }
    return outcome.status === 'completed' ? null : outcome;
  }

  // Furnace products: obtain the raw input, a furnace and fuel, then smelt.
  const raw = game.smeltInputs(item);
  if (raw.length) {
    const input = raw.find((name) => have(name) > 0) ?? raw.find((name) => { const src = game.naturalSource(name); return src !== null && findNatural(backend, src, SEARCH_RADIUS, 1).length > 0; }) ?? raw[0]!;
    const need = count - have(item);
    const steps: [string, number][] = [[input, have(input) + Math.max(0, need - have(input))]];
    if (!tableAvailableFor(ctx, 'furnace')) steps.push(['furnace', 1]);
    for (const [name, n] of steps) {
      const problem = await ensure(ctx, game, name, n, via);
      if (problem) return problem;
    }
    // Enough fuel for all of it, not just some: logs make up whatever the pack falls short by.
    const unfuelled = need - fuelCovers(backend.inventory(), input);
    if (unfuelled > 0) {
      const logs = game.expand('#logs');
      const outcome = await ctx.child('gather', { blocks: logs, items: logs, count: held(backend, logs) + Math.ceil(unfuelled / 1.5) + (logs.includes(input) ? need : 0), radius: SEARCH_RADIUS });
      if (outcome.status !== 'completed') return outcome;
    }
    const outcome = await ctx.child('smelt', { item, count });
    return outcome.status === 'completed' ? null : outcome;
  }

  const options = game.recipes(item);
  if (!options.length) {
    return blocked(`${item} cannot be gathered, crafted or smelted by the current routines`, 'Trading, mob drops and loot are not supported yet; obtain it another way.', { item, held: have(item), target: count });
  }
  // Prefer a recipe whose ingredients are already carried, then one obtainable nearby.
  const carried = (o: RecipeOption) => Object.entries(o.ingredients).every(([name, n]) => have(name) >= n);
  // No recipe can be made from what is carried: before settling on one, see whether a chest (one's own,
  // or the town's shared ones) holds an ingredient of any of them: coal for torches, iron for a bucket.
  if (!options.find(carried)) {
    const names = new Set(options.flatMap((o) => Object.keys(o.ingredients)));
    const times = Math.ceil((count - have(item)) / options[0]!.makes);
    for (const name of names) {
      const perCraft = Math.max(...options.map((o) => o.ingredients[name] ?? 0));
      if (have(name) >= perCraft * times) continue;
      await takeFromOwnChest(ctx, (n) => n === name, perCraft * times - have(name));
      if (have(name) < perCraft * times) await takeFromTownChest(ctx, (n) => n === name, perCraft * times - have(name));
    }
  }
  const known = await woodInReach(ctx, game);
  const likely = options.find(carried) ?? options.find((o) => feasible(ctx, game, o, 0, known));
  if (!likely && options.length > 1) {
    // Nearly everything made by hand starts from wood, and the town keeps its own trees: before giving
    // up, go once to where trees stand and look again from there.
    if (!looked && !ctx.progress.looked_for_wood) {
      ctx.save({ looked_for_wood: true });
      const seen = await ctx.child('explore', { find: { blocks: game.expand('#logs') }, max_blocks: 200 });
      if (seen.status === 'completed') return ensure(ctx, game, item, count, path, true);
    }
    const anyOf = [...new Set(options.map((o) => Object.keys(o.ingredients).join(' + ')))];
    return blocked(`${item} can be made from several materials, but none of them is carried or seen within ${SEARCH_RADIUS} blocks`,
      'Fetch one from further away (explore with find: {blocks: ["#logs"]} for wood), then try again. Ask another character only for what is rare.',
      { item, held: have(item), target: count, made_from_any_of: anyOf.slice(0, 8), more_options: Math.max(0, anyOf.length - 8) || undefined });
  }
  const option = likely ?? options[0]!;

  // Ingredients can consume each other, so re-check them all before crafting.
  for (let pass = 0; pass < 4; pass++) {
    const times = Math.ceil((count - have(item)) / option.makes);
    if (times <= 0) return null;
    let changed = false;
    for (const [ingredient, perCraft] of Object.entries(option.ingredients)) {
      if (have(ingredient) >= perCraft * times) continue;
      changed = true;
      const problem = await ensure(ctx, game, ingredient, perCraft * times, via);
      if (problem) return problem;
    }
    if (option.needsTable && !tableAvailable(ctx)) {
      changed = true;
      const problem = await ensure(ctx, game, 'crafting_table', 1, via);
      if (problem) return problem;
    }
    if (changed) continue;
    const outcome = await ctx.child('craft', { item, count });
    return outcome.status === 'completed' ? null : outcome;
  }
  return blocked(`ingredients for ${item} kept being consumed by their own prerequisites`, 'Prepare the ingredients separately, then craft.', { item, recipe: option.ingredients });
}

/**
 * Which kinds of log are carried or stand within reach, found with one patient look. Wood is where
 * nearly every recipe starts, and weighing each kind of wood with a quick look of its own gave "none
 * seen" with a tree in plain view.
 */
async function woodInReach(ctx: Ctx, game: GameData): Promise<Map<string, boolean>> {
  const { backend } = ctx.env;
  const logs = game.expand('#logs');
  const seen = new Set((await findNaturalPatient(backend, logs, SEARCH_RADIUS, 6)).map((pos) => backend.blockName(pos) ?? ''));
  return new Map(logs.map((log) => [log, held(backend, [log]) > 0 || seen.has(log)] as [string, boolean]));
}

function tableAvailableFor(ctx: Ctx, station: string): boolean {
  const { backend } = ctx.env;
  return held(backend, [station]) > 0 || backend.findBlocks([station], { radius: 64, max: 1, exposedOnly: false }).length > 0;
}

const tableAvailable = (ctx: Ctx) => tableAvailableFor(ctx, 'crafting_table');

/** What is carried or remembered in the chests, worked out once and kept for a few seconds: a recipe question asks it for every ingredient of every option. */
const stockKept = new WeakMap<object, { at: number; stock: Record<string, number> }>();
function putBy(ctx: Ctx): Record<string, number> {
  const kept = stockKept.get(ctx.env);
  if (kept && Date.now() - kept.at < 3000) return kept.stock;
  const stock = gearStock(ctx.env);
  stockKept.set(ctx.env, { at: Date.now(), stock });
  return stock;
}

/** Whether a recipe looks obtainable from what is held or observed nearby. Used to pick a wood type, for example. */
function feasible(ctx: Ctx, game: GameData, option: RecipeOption, depth: number, known: Map<string, boolean> = new Map()): boolean {
  const { backend } = ctx.env;
  return Object.entries(option.ingredients).every(([ingredient, n]) => {
    if (held(backend, [ingredient]) >= n) return true;
    const before = known.get(ingredient);
    if (before !== undefined) return before;
    known.set(ingredient, false); // while it is being worked out, a recipe that loops back to it does not count
    const answer = obtainable(ingredient);
    known.set(ingredient, answer);
    return answer;
  });

  function obtainable(ingredient: string): boolean {
    if ((putBy(ctx)[ingredient] ?? 0) > 0) return true; // carried, or remembered in one's own chest or the town's
    const source = game.naturalSource(ingredient);
    if (source) return findNatural(backend, source, SEARCH_RADIUS, 1).length > 0;
    // Furnace products count when the raw input is carried: charcoal from logs makes torches where no coal shows.
    const raw = game.smeltInputs(ingredient);
    if (raw.length) return raw.some((name) => held(backend, [name]) > 0);
    return depth < 3 && game.recipes(ingredient).some((o) => feasible(ctx, game, o, depth + 1, known));
  }
}
