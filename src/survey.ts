// Survey: turn the placed blocks around the actor into a short list of structures, each with a
// kind, a likely origin (village, player-made, naturally generated) and where it is.
// This is what lets an actor know it is standing in a village with someone's farm next door and
// a mine underneath, instead of seeing only individual blocks.
import type { ExecutionBackend, Vec } from './backend/types.ts';
import { isWorldGenerated } from './gamedata.ts';

const CELL = 5;                 // placed blocks closer than about this belong to the same structure
const MAX_BLOCKS = 80_000;
const MAX_STRUCTURES = 14;
const SCATTER_BELOW = 4;        // clusters smaller than this are reported together as scattered blocks
const SUB_MIN = 6;              // fewer foreign blocks than this inside a village is not a separate entry
const COLUMN = 8;               // terrain height is sampled once per 8x8 column
const BURIED_MARGIN = 4;        // a block this far under the terrain surface counts as underground

export type Origin = 'player-made' | 'village' | 'generated' | 'unclear';

export interface Structure {
  kind: string;
  origin: Origin;
  confidence: 'high' | 'medium' | 'low';
  where: string;
  distance: number;             // horizontal blocks from the actor to the structure's edge; 0 when inside
  level: 'surface' | 'underground';
  bounds: { min: Vec; max: Vec };
  placed_blocks: number;
  main_blocks: Record<string, number>;
  evidence: string[];
}

export interface Survey {
  summary: string;
  radius: number;
  from: Vec;
  structures: Structure[];
  not_listed: number;           // further structures cut for length (the most distant, least notable)
  scattered_placed_blocks: Record<string, number>;
  entities: { villagers: number; iron_golems: number; players: string[]; decorations: Record<string, number> };
  truncated: boolean;           // true when the scan hit its block limit; far structures may be missing
}

// ---- block families

/** Never produced by overworld generation above deepslate level: strong evidence of a player. */
const PLAYER_ONLY = /^(piston|sticky_piston|observer|redstone_wire|repeater|comparator|hopper|dropper|dispenser|redstone_block|redstone_lamp|crafter|daylight_detector|target|note_block|lever|.+_concrete|.+_concrete_powder|glass|.+_stained_glass|tinted_glass|sea_lantern|beacon|.*shulker_box|ender_chest|enchanting_table|anvil|chipped_anvil|damaged_anvil|slime_block|honey_block|honeycomb_block|beehive|scaffolding|.*quartz.*|purpur.*|end_stone_bricks.*|iron_block|diamond_block|emerald_block|netherite_block|lapis_block|coal_block|respawn_anchor|jukebox|powered_rail|detector_rail|activator_rail|glowstone|.*candle|copper_bulb|.+_copper_bulb|chiseled_bookshelf|conduit|lodestone|.+_sign)$/;
const DEEPSLATE_WORK = /^(deepslate_tile.*|deepslate_brick.*|polished_deepslate.*|chiseled_deepslate|cracked_deepslate_.*)$/;
const REDSTONE = /^(piston|sticky_piston|observer|redstone_wire|repeater|comparator|hopper|dropper|dispenser|redstone_block|redstone_lamp|crafter|daylight_detector|target|note_block|lever)$/;
const CONTAINER = /^(chest|trapped_chest|barrel|.*shulker_box|ender_chest|hopper|dropper|dispenser)$/;
const JOB_SITE = /^(composter|smoker|blast_furnace|cartography_table|fletching_table|grindstone|lectern|smithing_table|stonecutter|loom|barrel|brewing_stand|cauldron)$/;
const BED = /_bed$/;
const FIELD_CROP = /^(wheat|carrots|potatoes|beetroots|nether_wart|cocoa|torchflower_crop|pitcher_crop|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem)$/;
/** Crops that also grow wild, so the block scan skips them; counted separately inside structures. */
const WILD_CROP = /^(sugar_cane|bamboo|cactus|kelp|kelp_plant|melon|pumpkin|sweet_berry_bush)$/;
const DWELLING = /^(.+_planks|.+_stairs|.+_slab|.+_door|.+_trapdoor|glass_pane|.+_fence|.+_fence_gate|cobblestone|mossy_cobblestone|torch|wall_torch|lantern|.+_wool|.+_carpet|bookshelf|crafting_table|furnace|chest|stripped_.+|smooth_sandstone.*|cut_sandstone.*|white_terracotta)$/;
const MINESHAFT_PART = /^(oak_fence|oak_planks|rail|torch|wall_torch|chain|cobblestone|spawner)$/;
const DECOR_ENTITY = /^(item_frame|glow_item_frame|armor_stand|painting|minecart|chest_minecart|hopper_minecart|furnace_minecart|tnt_minecart|.*boat|.*raft|leash_knot|happy_ghast|end_crystal)$/;
/**
 * Blocks a generated village can contain, apart from its wood (each village type builds with one
 * wood, handled per village). Anything else found inside a village was added by someone.
 */
const VILLAGE_VOCABULARY = /^(dirt_path|farmland|wheat|carrots|potatoes|beetroots|hay_block|bell|composter|smoker|blast_furnace|cartography_table|fletching_table|grindstone|lectern|smithing_table|stonecutter|loom|barrel|brewing_stand|cauldron|water_cauldron|.+_bed|torch|wall_torch|lantern|chest|crafting_table|furnace|bookshelf|cobblestone.*|mossy_cobblestone.*|stone_bricks.*|smooth_stone|smooth_stone_slab|glass_pane|.+_stained_glass_pane|.+_wool|.+_carpet|flower_pot|potted_.+|iron_bars|ladder|.*sandstone.*|.+_glazed_terracotta|white_terracotta|packed_ice|blue_ice|snow.*|bricks|brick_.+)$/;
const WOOD_BLOCK = /^(?:stripped_)?(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped|poplar)_(planks|stairs|slab|fence|fence_gate|door|trapdoor|pressure_plate|button|wood|log)$/;
const NOT_GROUND = /^(air|cave_air|void_air|.+_leaves|.+_log|short_grass|tall_grass|fern|large_fern|vine|snow|dead_bush|bush|sugar_cane|bamboo|cactus|leaf_litter)$/;

type Placed = { pos: Vec; name: string };
interface Cluster { blocks: Placed[]; min: Vec; max: Vec; palette: Map<string, number>; underground: boolean }

// ---- geometry

const COMPASS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'];
const compass = (dx: number, dz: number) => COMPASS[Math.round(((Math.atan2(dz, dx) * 180) / Math.PI + 360) / 45) % 8]!;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const mid = (s: { bounds: { min: Vec; max: Vec } }, axis: 'x' | 'z') => (s.bounds.min[axis] + s.bounds.max[axis]) / 2;

function describe(blocks: Placed[], underground: boolean): Cluster {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  const palette = new Map<string, number>();
  for (const { pos, name } of blocks) {
    for (const axis of ['x', 'y', 'z'] as const) { min[axis] = Math.min(min[axis], pos[axis]); max[axis] = Math.max(max[axis], pos[axis]); }
    palette.set(name, (palette.get(name) ?? 0) + 1);
  }
  return { blocks, min, max, palette, underground };
}

/** Groups blocks whose grid cells touch. */
function cluster(blocks: Placed[], underground: boolean, cell = CELL): Cluster[] {
  const cells = new Map<string, Placed[]>();
  for (const b of blocks) {
    const key = `${Math.floor(b.pos.x / cell)},${Math.floor(b.pos.y / cell)},${Math.floor(b.pos.z / cell)}`;
    const list = cells.get(key);
    if (list) list.push(b); else cells.set(key, [b]);
  }
  const seen = new Set<string>();
  const out: Cluster[] = [];
  for (const start of cells.keys()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const members: Placed[] = [];
    const queue = [start];
    while (queue.length) {
      const key = queue.pop()!;
      members.push(...cells.get(key)!);
      const [cx, cy, cz] = key.split(',').map(Number) as [number, number, number];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const next = `${cx + dx},${cy + dy},${cz + dz}`;
        if (!seen.has(next) && cells.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    out.push(describe(members, underground));
  }
  return out;
}

/**
 * Height of the natural ground, sampled per column and cached. Separating blocks above it from
 * blocks below it keeps a village and the mine beneath it from being read as one structure.
 */
function terrain(backend: ExecutionBackend, topY: number): (x: number, z: number) => number {
  const cache = new Map<string, number>();
  return (x, z) => {
    const cx = Math.floor(x / COLUMN);
    const cz = Math.floor(z / COLUMN);
    const key = `${cx},${cz}`;
    let height = cache.get(key);
    if (height === undefined) {
      height = -64;
      const at = { x: cx * COLUMN + COLUMN / 2, y: 0, z: cz * COLUMN + COLUMN / 2 };
      for (let y = topY; y > -64; y--) {
        const name = backend.blockName({ ...at, y });
        if (name && isWorldGenerated(name) && !NOT_GROUND.test(name)) { height = y; break; }
      }
      cache.set(key, height);
    }
    return height;
  };
}

const count = (c: Cluster, re: RegExp) => [...c.palette].reduce((sum, [name, n]) => sum + (re.test(name) ? n : 0), 0);
const named = (c: Cluster, re: RegExp) => [...c.palette].filter(([name]) => re.test(name)).sort((a, b) => b[1] - a[1]).map(([name, n]) => `${n} ${name}`);

function woodCounts(c: Cluster): Map<string, number> {
  const woods = new Map<string, number>();
  for (const [name, n] of c.palette) {
    const m = WOOD_BLOCK.exec(name);
    if (m) woods.set(m[1]!, (woods.get(m[1]!) ?? 0) + n);
  }
  return woods;
}

// ---- classification

function generatedSignature(c: Cluster): string | null {
  if (c.palette.has('spawner') && c.palette.has('mossy_cobblestone')) return 'monster dungeon';
  // Mineshaft supports are oak planks on oak fences, with rails and torches and little else.
  if (c.underground && c.palette.has('oak_fence') && (c.palette.has('oak_planks') || c.palette.has('rail'))
    && count(c, MINESHAFT_PART) >= c.blocks.length * 0.85 && !c.palette.has('powered_rail')) return 'abandoned mineshaft';
  if (c.palette.has('crying_obsidian')) return 'ruined portal';
  if (c.palette.has('end_portal_frame')) return 'stronghold';
  if (count(c, /^(tuff_bricks|chiseled_tuff.*|polished_tuff.*|.*copper_grate|trial_spawner|vault)$/) >= 12) return 'trial chamber';
  if (c.max.y < 0 && count(c, DEEPSLATE_WORK) >= 20 && count(c, /^(soul_lantern|soul_fire|.+_wool|.+_carpet|reinforced_deepslate)$/) > 0) return 'ancient city';
  if (count(c, /^(prismarine.*|dark_prismarine.*)$/) >= 30) return 'ocean monument';
  if (c.palette.has('chiseled_sandstone') && c.palette.has('cut_sandstone') && c.palette.has('tnt')) return 'desert pyramid';
  return null;
}

function villageScore(c: Cluster, villagersInside: number): number {
  return (c.palette.get('bell') ?? 0) * 10 + Math.min(c.palette.get('dirt_path') ?? 0, 20) / 2 + (c.palette.get('hay_block') ?? 0)
    + count(c, JOB_SITE) * 3 + count(c, BED) * 2 + villagersInside * 3;
}

interface Verdict { kind: string; origin: Origin; confidence: Structure['confidence']; evidence: string[] }

function classify(backend: ExecutionBackend, c: Cluster, villagersInside: number, wildCrops: Map<string, number>, foreignInVillage: string[] | null): Verdict {
  const evidence: string[] = [];
  const playerOnly = count(c, PLAYER_ONLY) + (c.max.y >= 0 ? count(c, DEEPSLATE_WORK) : 0);
  const redstone = count(c, REDSTONE);
  const containers = count(c, CONTAINER);
  const fields = (c.palette.get('farmland') ?? 0) + count(c, FIELD_CROP);
  const hives = (c.palette.get('beehive') ?? 0) + (c.palette.get('bee_nest') ?? 0);
  const standingTorches = c.palette.get('torch') ?? 0;

  // Signs with writing are the clearest trace of a person.
  const signs = c.blocks.filter((b) => b.name.endsWith('_sign')).slice(0, 12)
    .map((b) => backend.blockAt(b.pos)?.text).filter((t): t is string => Boolean(t)).slice(0, 3);
  for (const text of signs) evidence.push(`sign: "${text.slice(0, 60)}"`);

  const signature = generatedSignature(c);
  if (signature && redstone === 0 && !signs.length) {
    evidence.push(...named(c, /spawner|rail|crying_obsidian|end_portal_frame|trial_spawner|vault|prismarine|tnt/).slice(0, 3));
    // Mineshafts generate torches only on their walls; standing torches were put there by a visitor.
    if (signature === 'abandoned mineshaft' && standingTorches >= 3) evidence.push(`${standingTorches} standing torches: a player has explored and lit it`);
    return { kind: signature, origin: 'generated', confidence: 'medium', evidence };
  }

  if (foreignInVillage) evidence.push(`${c.underground ? 'runs through the mineshaft' : 'stands in or beside the village'} but is made of blocks its builders never use: ${foreignInVillage.slice(0, 5).join(', ')}`);
  if (redstone) evidence.push(`redstone parts: ${named(c, REDSTONE).slice(0, 4).join(', ')}`);
  if (containers >= 3) evidence.push(`${containers} containers (${named(c, CONTAINER).slice(0, 2).join(', ')})`);
  const otherPlayerBlocks = named(c, PLAYER_ONLY).filter((entry) => !REDSTONE.test(entry.split(' ')[1]!)).concat(c.max.y >= 0 ? named(c, DEEPSLATE_WORK) : []);
  if (otherPlayerBlocks.length && !foreignInVillage) evidence.push(`blocks only players place: ${otherPlayerBlocks.slice(0, 4).join(', ')}`);

  const village = !c.underground && villageScore(c, villagersInside) >= 8 && !foreignInVillage;
  if (village) {
    const bells = c.palette.get('bell') ?? 0;
    if (bells) evidence.push(`${bells} bell`);
    if (count(c, JOB_SITE)) evidence.push(`villager job sites: ${named(c, JOB_SITE).slice(0, 4).join(', ')}`);
    return { kind: 'village', origin: 'village', confidence: bells || villagersInside >= 2 ? 'high' : 'medium', evidence };
  }

  const crop = [...wildCrops].sort((a, b) => b[1] - a[1])[0];
  let kind: string;
  if (redstone >= 3 && crop && crop[1] >= 4) {
    kind = `automatic ${crop[0].replace('_', ' ')} farm`;
    evidence.push(`${crop[1]} ${crop[0]} growing inside it`);
  } else if (redstone >= 3 && fields >= 6) kind = 'automatic crop farm';
  else if ((c.palette.get('comparator') ?? 0) >= 4 && (c.palette.get('hopper') ?? 0) >= 8 && count(c, /^(chest|trapped_chest|barrel)$/) >= 6) kind = 'item sorter and storage';
  else if (redstone >= 3) kind = 'redstone machine';
  else if (hives >= 3) kind = 'bee farm';
  else if (containers >= 6) kind = 'storage area';
  else if (count(c, /^(rail|powered_rail|detector_rail|activator_rail)$/) >= 8) kind = 'railway';
  else if (fields >= 12) kind = 'crop field';
  else if (c.underground) kind = count(c, /^(torch|wall_torch|ladder)$/) * 2 >= c.blocks.length ? 'lit tunnel or mine' : 'underground build';
  else {
    // Name a building after what most of it is made of: its wood, or stone.
    const [wood, woodBlocks] = [...woodCounts(c)].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
    const stone = count(c, /^(cobblestone|mossy_cobblestone|stone_bricks|stone|andesite|diorite|granite|deepslate.*|bricks)$/);
    const material = stone > woodBlocks ? 'stone' : wood ? wood.replace('_', ' ') : '';
    kind = count(c, DWELLING) * 2 >= c.blocks.length ? `${material ? `${material} ` : ''}building` : 'built structure';
  }

  if (playerOnly >= 2 || signs.length || foreignInVillage) {
    const sure = playerOnly >= 5 || signs.length > 0 || (foreignInVillage?.length ?? 0) >= 2;
    return { kind, origin: 'player-made', confidence: sure ? 'high' : 'medium', evidence };
  }
  // Bare torches with nothing built around them: someone lit the ground to keep mobs away.
  if (!c.underground && count(c, /^(torch|wall_torch)$/) === c.blocks.length) {
    return { kind: 'torches lighting the ground', origin: 'player-made', confidence: 'low', evidence: ['only torches, with nothing built around them'] };
  }
  if (c.underground) {
    evidence.push('placed blocks underground, where nothing generates them here');
    return { kind, origin: 'player-made', confidence: 'medium', evidence };
  }
  return { kind, origin: 'unclear', confidence: 'low', evidence };
}

/** For a village: not village vocabulary, or built from a wood this village does not use. */
function foreignToVillage(c: Cluster): (name: string) => boolean {
  const woods = woodCounts(c);
  const top = Math.max(0, ...woods.values());
  const villageWoods = new Set([...woods].filter(([, n]) => n >= top * 0.3).map(([wood]) => wood));
  return (name) => {
    const wood = WOOD_BLOCK.exec(name);
    return wood ? !villageWoods.has(wood[1]!) : !VILLAGE_VOCABULARY.test(name);
  };
}

/**
 * Splits a generated structure (a village, a mineshaft) from anything foreign built into it.
 * Returns the remaining host and each foreign addition as its own cluster.
 */
function splitForeign(c: Cluster, isForeign: (name: string) => boolean): { host: Cluster | null; additions: { cluster: Cluster; foreign: string[] }[] } {
  const groups = cluster(c.blocks.filter((b) => isForeign(b.name)), c.underground).filter((g) => g.blocks.length >= SUB_MIN);
  if (!groups.length) return { host: c, additions: [] };

  // Each addition takes every block inside its own footprint, so its walls and floor come with it.
  const claimed = new Set<Placed>();
  const additions = groups.map((g) => {
    const within = c.blocks.filter((b) => !claimed.has(b) && b.name !== 'dirt_path'
      && b.pos.x >= g.min.x - 1 && b.pos.x <= g.max.x + 1 && b.pos.y >= g.min.y - 1 && b.pos.y <= g.max.y + 1 && b.pos.z >= g.min.z - 1 && b.pos.z <= g.max.z + 1);
    within.forEach((b) => claimed.add(b));
    return { cluster: describe(within, c.underground), foreign: [...g.palette].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${n} ${name}`) };
  });
  const rest = c.blocks.filter((b) => !claimed.has(b));
  return { host: rest.length ? describe(rest, c.underground) : null, additions };
}

// ---- the survey

export function survey(backend: ExecutionBackend, radius: number, paletteSize = 6): Survey {
  const me = backend.position();
  const placed = backend.scanBlocks((name) => !isWorldGenerated(name), { radius, max: MAX_BLOCKS });
  const wild = backend.scanBlocks((name) => WILD_CROP.test(name), { radius, max: 4000 });
  const entities = backend.entities(radius);
  const villagers = entities.filter((e) => e.name === 'villager');
  const inside = (p: Vec, c: { min: Vec; max: Vec }, pad: number) =>
    p.x >= c.min.x - pad && p.x <= c.max.x + pad && p.y >= c.min.y - pad && p.y <= c.max.y + pad && p.z >= c.min.z - pad && p.z <= c.max.z + pad;
  const villagersIn = (c: Cluster) => villagers.filter((v) => inside(v.pos, c, 4)).length;

  // Surface and underground are grouped separately.
  let topY = me.y;
  for (const b of placed) if (b.pos.y > topY) topY = b.pos.y;
  const groundAt = terrain(backend, Math.ceil(topY) + 24);
  // The coarse terrain height picks candidates; solid natural ground directly above confirms each.
  const roofed = (p: Vec) => {
    let solid = 0;
    for (let dy = 1; dy <= 6 && solid < 2; dy++) {
      const name = backend.blockName({ x: p.x, y: p.y + dy, z: p.z });
      if (name && isWorldGenerated(name) && !NOT_GROUND.test(name) && name !== 'water') solid++;
    }
    return solid >= 2;
  };
  const deep = (b: Placed) => b.pos.y < groundAt(b.pos.x, b.pos.z) - BURIED_MARGIN;
  const buried = new Set(placed.filter((b) => deep(b) && (b.pos.y < groundAt(b.pos.x, b.pos.z) - 12 || roofed(b.pos))));
  const clusters = [...cluster(placed.filter((b) => !buried.has(b)), false), ...cluster([...buried], true)];

  // Villages are split first, so a player's build standing among the houses is listed on its own.
  const scattered: Record<string, number> = {};
  const pieces: { c: Cluster; foreign: string[] | null }[] = [];
  for (const c of clusters) {
    if (c.blocks.length < SCATTER_BELOW) {
      for (const [name, n] of c.palette) scattered[name] = (scattered[name] ?? 0) + n;
    } else if (!c.underground && villageScore(c, villagersIn(c)) >= 8) {
      const split = splitForeign(c, foreignToVillage(c));
      if (split.host) pieces.push({ c: split.host, foreign: null });
      for (const a of split.additions) pieces.push({ c: a.cluster, foreign: a.foreign });
    } else if (c.underground && c.palette.has('oak_fence') && count(c, MINESHAFT_PART) >= c.blocks.length * 0.5) {
      // A mineshaft with something else built into it: list the mineshaft and the additions apart.
      const split = splitForeign(c, (name) => !MINESHAFT_PART.test(name));
      if (split.host) pieces.push({ c: split.host, foreign: null });
      for (const a of split.additions) pieces.push({ c: a.cluster, foreign: a.foreign });
    } else {
      pieces.push({ c, foreign: null });
    }
  }

  let structures: Structure[] = pieces.map(({ c, foreign }) => {
    const crops = new Map<string, number>();
    for (const w of wild) if (inside(w.pos, c, 2)) crops.set(w.name, (crops.get(w.name) ?? 0) + 1);
    const verdict = classify(backend, c, villagersIn(c), crops, foreign);
    return {
      ...verdict, ...locate(me, c.min, c.max), level: c.underground ? 'underground' as const : 'surface' as const,
      bounds: { min: c.min, max: c.max }, placed_blocks: c.blocks.length,
      main_blocks: Object.fromEntries([...c.palette].sort((a, b) => b[1] - a[1]).slice(0, paletteSize)),
    };
  });

  // Plain buildings standing among a village's houses are part of it.
  const villageCores = structures.filter((s) => s.origin === 'village');
  const nearVillage = (s: Structure) => villageCores.some((v) => Math.abs(mid(s, 'x') - mid(v, 'x')) < 72 && Math.abs(mid(s, 'z') - mid(v, 'z')) < 72);
  for (const s of structures) {
    if (s.origin === 'unclear' && s.level === 'surface' && /building|built structure/.test(s.kind) && nearVillage(s)) { s.origin = 'village'; s.kind = 'village'; }
  }
  // Many sections of one thing (a village's houses, a mineshaft's corridors) are reported once.
  structures = merge(structures, paletteSize, (s) => (s.origin === 'village' ? 'village' : s.origin === 'generated' ? s.kind : s.kind === 'lit tunnel or mine' ? s.kind : null));
  for (const s of structures) if (s.origin === 'village') s.evidence.unshift(`${villagers.length} villagers in view`);

  // Most useful first: where the actor stands, then what players made, then the rest by distance.
  const rank = (s: Structure) => (s.where.startsWith('here') ? 0 : s.origin === 'player-made' ? 1 : s.origin === 'village' ? 2 : s.origin === 'generated' ? 3 : 4);
  structures.sort((a, b) => rank(a) - rank(b) || a.distance - b.distance);
  const notListed = Math.max(0, structures.length - MAX_STRUCTURES);
  structures = structures.slice(0, MAX_STRUCTURES);

  const decorations: Record<string, number> = {};
  for (const e of entities) if (DECOR_ENTITY.test(e.name)) decorations[e.name] = (decorations[e.name] ?? 0) + 1;

  return {
    summary: summarise(structures, notListed, scattered, placed.length >= MAX_BLOCKS),
    radius,
    from: me,
    structures,
    not_listed: notListed,
    scattered_placed_blocks: scattered,
    entities: {
      villagers: villagers.length,
      iron_golems: entities.filter((e) => e.name === 'iron_golem').length,
      players: entities.filter((e) => e.kind === 'player').map((e) => e.name),
      decorations,
    },
    truncated: placed.length >= MAX_BLOCKS,
  };
}

function locate(me: Vec, min: Vec, max: Vec): { where: string; distance: number } {
  const nearest = { x: clamp(me.x, min.x, max.x), z: clamp(me.z, min.z, max.z) };
  const distance = Math.round(Math.hypot(nearest.x - me.x, nearest.z - me.z));
  const below = me.y - max.y;
  const above = min.y - me.y;
  const vertical = below > 3 ? `${Math.round(below)} blocks below you` : above > 3 ? `${Math.round(above)} blocks above you` : '';
  if (distance === 0 && !vertical) return { where: 'here: you are inside it', distance };
  if (distance === 0) return { where: `directly under or over you, ${vertical}`, distance };
  return { where: `${distance} blocks ${compass(nearest.x - me.x, nearest.z - me.z)}${vertical ? `, ${vertical}` : ''}`, distance };
}

/** Folds structures that share a key into one entry covering all of them. */
function merge(structures: Structure[], paletteSize: number, keyOf: (s: Structure) => string | null): Structure[] {
  const groups = new Map<string, Structure[]>();
  const out: Structure[] = [];
  for (const s of structures) {
    const key = keyOf(s);
    if (!key) { out.push(s); continue; }
    const list = groups.get(`${key}|${s.level}`);
    if (list) list.push(s); else groups.set(`${key}|${s.level}`, [s]);
  }
  for (const parts of groups.values()) {
    if (parts.length === 1) { out.push(parts[0]!); continue; }
    const min = { x: Math.min(...parts.map((s) => s.bounds.min.x)), y: Math.min(...parts.map((s) => s.bounds.min.y)), z: Math.min(...parts.map((s) => s.bounds.min.z)) };
    const max = { x: Math.max(...parts.map((s) => s.bounds.max.x)), y: Math.max(...parts.map((s) => s.bounds.max.y)), z: Math.max(...parts.map((s) => s.bounds.max.z)) };
    const closest = [...parts].sort((a, b) => a.distance - b.distance)[0]!;
    const here = parts.find((s) => s.where.startsWith('here'));
    const main: Record<string, number> = {};
    for (const s of parts) for (const [name, n] of Object.entries(s.main_blocks)) main[name] = (main[name] ?? 0) + n;
    out.push({
      ...closest,
      where: (here ?? closest).where,
      confidence: parts.some((s) => s.confidence === 'high') ? 'high' : closest.confidence,
      bounds: { min, max },
      placed_blocks: parts.reduce((sum, s) => sum + s.placed_blocks, 0),
      main_blocks: Object.fromEntries(Object.entries(main).sort((a, b) => b[1] - a[1]).slice(0, paletteSize)),
      evidence: [`${parts.length} separate sections; the nearest is ${closest.where}`, ...sumEvidence(parts.flatMap((s) => s.evidence))].slice(0, 7),
    });
  }
  return out;
}

/** Adds up evidence lines that differ only in their leading count ("78 rail", "50 rail" becomes "128 rail"). */
function sumEvidence(lines: string[]): string[] {
  const totals = new Map<string, number | null>();
  for (const line of lines) {
    const m = /^(\d+) (.+)$/.exec(line);
    if (m) totals.set(m[2]!, ((totals.get(m[2]!) as number | undefined) ?? 0) + Number(m[1]));
    else totals.set(line, null);
  }
  return [...totals].map(([text, n]) => (n === null ? text : `${n} ${text}`));
}

function summarise(structures: Structure[], notListed: number, scattered: Record<string, number>, truncated: boolean): string {
  if (!structures.length) {
    const loose = Object.values(scattered).reduce((a, b) => a + b, 0);
    return loose ? `Untouched terrain apart from ${loose} scattered placed blocks.` : 'Untouched terrain: nothing built within range.';
  }
  const here = structures.filter((s) => s.where.startsWith('here'));
  const parts: string[] = [here.length ? `You are inside: ${here.map((s) => s.kind).join('; ')}.` : 'You are not inside any structure.'];
  const group = (origin: Origin, label: string) => {
    const list = structures.filter((s) => s.origin === origin && !here.includes(s));
    const text = (s: Structure) => `${s.level === 'underground' && !/underground|tunnel|mine/.test(s.kind) ? 'underground ' : ''}${s.kind} (${s.where})`;
    if (list.length) parts.push(`${label}: ${list.slice(0, 6).map(text).join('; ')}${list.length > 6 ? `; and ${list.length - 6} more` : ''}.`);
  };
  group('player-made', 'Player-made');
  group('village', 'Villages');
  group('generated', 'Naturally generated');
  group('unclear', 'Other built structures');
  if (notListed) parts.push(`${notListed} more distant structures are not listed.`);
  if (truncated) parts.push('The area is densely built: the scan reached its limit, so far structures may be missing.');
  return parts.join(' ');
}
