// Version-specific game knowledge that is independent of the execution backend:
// recipes and which natural blocks yield an item. Used to plan inventory preparation.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const minecraftData = require('minecraft-data') as (version: string) => any;

export interface RecipeOption {
  ingredients: Record<string, number>;
  makes: number;
  needsTable: boolean;
}

/** Foods the actor never eats on its own: they poison, teleport or have random effects. */
export const UNSAFE_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew']);

/** What a furnace turns into what. Crafting recipes come from game data; smelting is listed here. */
const SMELTING: Record<string, string[]> = {
  iron_ingot: ['raw_iron'], copper_ingot: ['raw_copper'], gold_ingot: ['raw_gold'],
  stone: ['cobblestone'], smooth_stone: ['stone'], deepslate: ['cobbled_deepslate'], glass: ['sand', 'red_sand'], brick: ['clay_ball'],
  charcoal: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log', 'mangrove_log', 'pale_oak_log'],
  cooked_beef: ['beef'], cooked_porkchop: ['porkchop'], cooked_chicken: ['chicken'], cooked_mutton: ['mutton'], cooked_rabbit: ['rabbit'],
  cooked_cod: ['cod'], cooked_salmon: ['salmon'], baked_potato: ['potato'], dried_kelp: ['kelp'],
};

const TOOL_TIERS = ['wooden', 'stone', 'copper', 'iron', 'golden', 'diamond', 'netherite'];

/** Items obtained by digging naturally occurring blocks. Anything else is crafted or unsupported. */
const NATURAL_SOURCES: Record<string, string[]> = {
  cobblestone: ['stone'],
  wheat_seeds: ['short_grass', 'tall_grass', 'fern'],
  ...Object.fromEntries(['oak', 'birch', 'spruce', 'jungle', 'acacia', 'cherry'].map((wood) => [`${wood}_sapling`, [`${wood}_leaves`]])),
  cobbled_deepslate: ['deepslate'],
  dirt: ['dirt', 'grass_block'],
  sand: ['sand'],
  gravel: ['gravel'],
  clay_ball: ['clay'],
  coal: ['coal_ore', 'deepslate_coal_ore'],
  raw_iron: ['iron_ore', 'deepslate_iron_ore'],
  raw_copper: ['copper_ore', 'deepslate_copper_ore'],
  raw_gold: ['gold_ore', 'deepslate_gold_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  lapis_lazuli: ['lapis_ore', 'deepslate_lapis_ore'],
  emerald: ['emerald_ore', 'deepslate_emerald_ore'],
};
const SELF_DROPPING = /^(.*_log|andesite|diorite|granite|netherrack|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|red_tulip|orange_tulip|white_tulip|pink_tulip|lily_of_the_valley|sugar_cane|cactus|pumpkin|melon)$/;

export class GameData {
  readonly version: string;
  private data: any;

  constructor(version: string) {
    this.version = version;
    this.data = minecraftData(version);
    if (!this.data) throw new Error(`no minecraft-data for version ${version}; run "npm install" so the 26.3 overlay script runs`);
  }

  isItem(name: string): boolean {
    return this.data.itemsByName[name] !== undefined;
  }

  isBlock(name: string): boolean {
    return this.data.blocksByName[name] !== undefined;
  }

  isFood(name: string): boolean {
    return this.data.foodsByName[name] !== undefined && !UNSAFE_FOOD.has(name);
  }

  blocksMatching(pattern: RegExp): string[] {
    return this.data.blocksArray.map((b: any) => b.name as string).filter((name: string) => pattern.test(name));
  }

  /** Expands the "#logs" group; other names pass through. */
  expand(name: string): string[] {
    if (name === '#logs') {
      return this.data.blocksArray.map((b: any) => b.name as string).filter((n: string) => /_log$/.test(n) && !n.startsWith('stripped_'));
    }
    if (name === '#flowers') {
      return this.data.blocksArray.map((b: any) => b.name as string).filter((n: string) => /_tulip$|^(dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers)$/.test(n));
    }
    return [name];
  }

  /** Natural blocks to dig for this item, or null when it is not a gathered resource. */
  naturalSource(item: string): string[] | null {
    if (NATURAL_SOURCES[item]) return NATURAL_SOURCES[item]!;
    if (SELF_DROPPING.test(item) && this.isBlock(item) && !item.startsWith('stripped_')) return [item];
    return null;
  }

  recipes(item: string): RecipeOption[] {
    const def = this.data.itemsByName[item];
    const raw: any[] = def ? this.data.recipes[def.id] ?? [] : [];
    return raw.map((r) => {
      const cells: (number | null)[] = r.inShape ? r.inShape.flat() : r.ingredients;
      const ingredients: Record<string, number> = {};
      for (const id of cells) {
        if (id === null || id === undefined) continue;
        const name = this.data.items[typeof id === 'object' ? (id as any).id : id].name as string;
        ingredients[name] = (ingredients[name] ?? 0) + 1;
      }
      const needsTable = r.inShape ? r.inShape.length > 2 || r.inShape.some((row: unknown[]) => row.length > 2) : r.ingredients.length > 4;
      return { ingredients, makes: r.result.count as number, needsTable };
    });
  }

  /**
   * Whether a material can be got by digging, crafting and smelting here. scarce holds what nobody has been
   * able to find lately, and what is too rare to build with. Gives the raw thing that stands in the way, or null.
   */
  lacksFor(item: string, scarce: ReadonlySet<string>, depth = 0, path: string[] = []): string | null {
    if (scarce.has(item) || depth > 6 || path.includes(item)) return item;
    if (item === 'wheat') return null;
    const source = this.naturalSource(item);
    if (source) return source.every((s) => scarce.has(s)) ? item : null;
    const via = [...path, item];
    const smelt = this.smeltInputs(item);
    if (smelt.some((s) => this.lacksFor(s, scarce, depth + 1, via) === null)) return null;
    let why: string | null = smelt[0] ? this.lacksFor(smelt[0], scarce, depth + 1, via) : null;
    for (const r of this.recipes(item)) {
      const short = Object.keys(r.ingredients).map((i) => this.lacksFor(i, scarce, depth + 1, via)).find((x) => x !== null);
      if (short === undefined) return null;
      why ??= short;
    }
    return why ?? item;
  }

  /** Items that smelt into this one, or an empty list. */
  smeltInputs(output: string): string[] {
    return SMELTING[output] ?? [];
  }

  smeltOutputs(): string[] {
    return Object.keys(SMELTING);
  }

  /** Tools able to harvest a block, or null when bare hands work. */
  harvestTools(block: string): string[] | null {
    const tools = this.data.blocksByName[block]?.harvestTools;
    return tools ? Object.keys(tools).map((id) => this.data.items[Number(id)].name as string) : null;
  }

  /** What a block drops when dug without silk touch. */
  dropOf(block: string): string {
    const drops: any[] = this.data.blockLoot?.[block]?.drops ?? [];
    return (drops.find((d) => !d.silkTouch) ?? drops[0])?.item ?? block;
  }

  foodPoints(item: string): number {
    return this.data.foodsByName[item]?.foodPoints ?? 0;
  }

  /** Orders acceptable tools from cheapest tier to most expensive. */
  cheapestFirst(tools: string[]): string[] {
    const tier = (name: string) => { const i = TOOL_TIERS.indexOf(name.split('_')[0]!); return i < 0 ? TOOL_TIERS.length : i; };
    return [...tools].sort((a, b) => tier(a) - tier(b));
  }
}

/**
 * Blocks that occur in an untouched world. Anything else was placed by someone. The list errs
 * towards protection: an unknown block counts as built.
 */
const WORLD_GENERATED = new RegExp('^(' + [
  'air|cave_air|void_air|water|lava|bubble_column|bedrock|.+_sapling',
  'dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|mycelium|moss_block|moss_carpet|clay|gravel|sand|red_sand',
  'stone|deepslate|granite|diorite|andesite|tuff|calcite|dripstone_block|pointed_dripstone|sandstone|red_sandstone',
  'snow|snow_block|powder_snow|ice|packed_ice|blue_ice|obsidian|magma_block|smooth_basalt|basalt|blackstone',
  'netherrack|end_stone|soul_sand|soul_soil|terracotta|.+_terracotta|.+_ore|raw_.+_block|infested_.+',
  '.+_log|.+_leaves|mangrove_roots|muddy_mangrove_roots|bee_nest|vine|glow_lichen|hanging_roots|cobweb',
  'short_grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|leaf_litter|wildflowers|pink_petals',
  'dandelion|poppy|blue_orchid|allium|azure_bluet|.+_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony',
  'sugar_cane|cactus|bamboo|pumpkin|melon|sweet_berry_bush|azalea|flowering_azalea|spore_blossom|.*dripleaf.*',
  'brown_mushroom|red_mushroom|.+_mushroom_block|mushroom_stem|lily_pad|seagrass|tall_seagrass|kelp|kelp_plant|sea_pickle|.*coral.*',
  'amethyst_block|budding_amethyst|.*amethyst_bud|amethyst_cluster|sculk.*',
].join('|') + ')$');
const generatedCache = new Map<string, boolean>();

/** True for blocks that exist without anyone placing them. */
/**
 * What actors leave behind them wherever they work: lights, the loose blocks they climb and bridge with,
 * and the work blocks they set down. None of it makes the ground round it anybody's.
 */
const DEBRIS = /^(torch|wall_torch|cobblestone|cobbled_deepslate|netherrack|crafting_table|furnace|ladder|scaffolding)$/;

/**
 * True for a block that marks the place it stands in as someone's: planks, glass, a door, a bed, a
 * chest, rails, wool and so on. Natural blocks do not, and neither does debris. Two things protect a
 * place from being dug up: being a place the actors know and keep (the town, whose bounds they learn),
 * and standing beside a block like this anywhere else. A mine lit with torches is neither.
 */
export function claimsGround(name: string): boolean {
  return !DEBRIS.test(name) && !isWorldGenerated(name);
}

export function isWorldGenerated(name: string): boolean {
  let known = generatedCache.get(name);
  if (known === undefined) {
    known = WORLD_GENERATED.test(name);
    generatedCache.set(name, known);
  }
  return known;
}
