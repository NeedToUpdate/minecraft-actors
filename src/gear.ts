// An actor's kit: the sword, tools and armour it carries, how good each is, what the basics are and
// the next step up. Plain data and arithmetic, shared by the backend (what to draw and wear), the
// threat reflex (how much nerve the kit gives), the gear_up job and the summary given every turn.

export type ArmourSlot = 'head' | 'torso' | 'legs' | 'feet';
export type ToolKind = 'pickaxe' | 'axe' | 'shovel';
export type GearSlot = 'weapon' | ToolKind | ArmourSlot;
export const ARMOUR_SLOTS: ArmourSlot[] = ['head', 'torso', 'legs', 'feet'];
export const TOOL_KINDS: ToolKind[] = ['pickaxe', 'axe', 'shovel'];

/** The best weapon and the best tool of each kind carried, and what is worn in each armour slot. */
export interface Gear {
  weapon: string | null; pickaxe: string | null; axe: string | null; shovel: string | null;
  head: string | null; torso: string | null; legs: string | null; feet: string | null;
}
export const NO_GEAR: Gear = { weapon: null, pickaxe: null, axe: null, shovel: null, head: null, torso: null, legs: null, feet: null };

// ---- what things are worth

/** Tool and weapon materials from worst to best. */
const TIERS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'];
/** Swords beat axes of the same material; anything else is not a weapon (0). */
export const weaponRank = (name: string | null): number => {
  const m = /^(\w+?)_(sword|axe)$/.exec(name ?? '');
  if (!m || !TIERS.includes(m[1]!)) return 0;
  return (TIERS.indexOf(m[1]!) + 1) * 2 + (m[2] === 'sword' ? 1 : 0);
};
/** How good a tool of the given kind is: 0 when the item is not one. */
export const toolRank = (name: string | null, kind: ToolKind): number => {
  const m = /^(\w+?)_(pickaxe|axe|shovel)$/.exec(name ?? '');
  return m && m[2] === kind && TIERS.includes(m[1]!) ? TIERS.indexOf(m[1]!) + 1 : 0;
};

/** Armour points for [helmet, chestplate, leggings, boots], worst material first. Twenty points is a full bar. */
const ARMOUR: Record<string, [number, number, number, number]> = {
  leather: [1, 3, 2, 1],
  copper: [2, 4, 3, 1],
  golden: [2, 5, 3, 1],
  chainmail: [2, 5, 4, 1],
  iron: [2, 6, 5, 2],
  diamond: [3, 8, 6, 3],
  netherite: [3, 8, 6, 3],
};
const ARMOUR_ORDER = Object.keys(ARMOUR);
const PIECES: Record<string, { slot: ArmourSlot; index: number; cost: number }> = {
  helmet: { slot: 'head', index: 0, cost: 5 },
  chestplate: { slot: 'torso', index: 1, cost: 8 },
  leggings: { slot: 'legs', index: 2, cost: 7 },
  boots: { slot: 'feet', index: 3, cost: 4 },
};
const PIECE_OF: Record<ArmourSlot, string> = { head: 'helmet', torso: 'chestplate', legs: 'leggings', feet: 'boots' };
/** Material for each hand-held thing; sticks for the handle come on top and any actor can make them. */
const HELD_COST: Record<'weapon' | ToolKind, number> = { weapon: 2, pickaxe: 3, axe: 3, shovel: 1 };

/** What an armour piece is: its slot, how its material ranks, and the points it gives. Null for anything else. */
export function armourPiece(name: string | null): { slot: ArmourSlot; rank: number; points: number } | null {
  const m = /^(\w+?)_(helmet|chestplate|leggings|boots)$/.exec(name ?? '');
  if (!m || !ARMOUR[m[1]!]) return null;
  const piece = PIECES[m[2]!]!;
  return { slot: piece.slot, rank: ARMOUR_ORDER.indexOf(m[1]!) + 1, points: ARMOUR[m[1]!]![piece.index]! };
}

export const armourPoints = (gear: Gear): number => ARMOUR_SLOTS.reduce((sum, slot) => sum + (armourPiece(gear[slot])?.points ?? 0), 0);

/** The carried pieces worth putting on: for each slot, the best one that beats what is worn there. */
export function betterToWear(carried: string[], gear: Gear): Partial<Record<ArmourSlot, string>> {
  const wear: Partial<Record<ArmourSlot, string>> = {};
  for (const name of carried) {
    const piece = armourPiece(name);
    if (!piece) continue;
    const beats = Math.max(armourPiece(gear[piece.slot])?.rank ?? 0, armourPiece(wear[piece.slot] ?? null)?.rank ?? 0);
    if (piece.rank > beats) wear[piece.slot] = name;
  }
  return wear;
}

/** The best weapon and tools among what is carried. Armour is read from what is worn, by the backend. */
export function bestHeld(carried: string[]): Pick<Gear, 'weapon' | ToolKind> {
  const best = (rank: (name: string) => number) => carried.filter((n) => rank(n) > 0).sort((a, b) => rank(b) - rank(a))[0] ?? null;
  return { weapon: best(weaponRank), pickaxe: best((n) => toolRank(n, 'pickaxe')), axe: best((n) => toolRank(n, 'axe')), shovel: best((n) => toolRank(n, 'shovel')) };
}

// ---- the basics

export const TORCHES_TO_CARRY = 8;
/** What every actor should have on it before it sets about anything: a sword, the three tools, some torches, something to eat. */
export function missingBasics(gear: Gear, torches: number, food: number): string[] {
  return [
    ...(gear.weapon ? [] : ['a sword']),
    ...TOOL_KINDS.filter((kind) => !gear[kind]).map((kind) => (kind === 'axe' ? 'an axe' : `a ${kind}`)),
    ...(torches >= TORCHES_TO_CARRY ? [] : [`torches (${torches} of ${TORCHES_TO_CARRY})`]),
    ...(food > 0 ? [] : ['food']),
  ];
}

// ---- nerve

/**
 * How much fight the kit allows. Bare, an actor runs at half health and never takes on two at once;
 * armour lets it stand longer, and armour with a real sword lets it face a pair.
 */
export function nerve(gear: Gear): { fleeAtHealth: number; outnumberedAt: number } {
  const points = armourPoints(gear);
  const armed = weaponRank(gear.weapon) >= weaponRank('stone_sword');
  return { fleeAtHealth: points >= 15 ? 6 : points >= 7 ? 8 : 10, outnumberedAt: armed && points >= 10 ? 3 : 2 };
}

// ---- the ladder

/** A material kit is made from at a crafting table, and everything in a pack or chest that counts as it. */
interface Material { tier: string; of: string; counts: (stock: Record<string, number>) => number }
const sum = (stock: Record<string, number>, match: (name: string) => boolean, each = 1) => Object.entries(stock).reduce((n, [name, c]) => n + (match(name) ? c * each : 0), 0);
const ingot = (tier: string, item: string, raw: string): Material => ({ tier, of: item, counts: (s) => (s[item] ?? 0) + (s[raw] ?? 0) }); // raw ore smelts one for one
const WOOD: Material = { tier: 'wooden', of: 'planks', counts: (s) => sum(s, (n) => n.endsWith('_planks')) + sum(s, (n) => /_(log|stem)$/.test(n), 4) };
const STONE: Material = { tier: 'stone', of: 'cobblestone', counts: (s) => sum(s, (n) => n === 'cobblestone' || n === 'cobbled_deepslate' || n === 'blackstone') };
const COPPER = ingot('copper', 'copper_ingot', 'raw_copper');
const IRON = ingot('iron', 'iron_ingot', 'raw_iron');
const DIAMOND: Material = { tier: 'diamond', of: 'diamond', counts: (s) => s.diamond ?? 0 };
const LEATHER: Material = { tier: 'leather', of: 'leather', counts: (s) => s.leather ?? 0 };
/** Worst first. Netherite and enchantments come after diamond and are not made at a crafting table. */
const HELD_LADDER = [WOOD, STONE, COPPER, IRON, DIAMOND];
const ARMOUR_LADDER = [LEATHER, COPPER, IRON, DIAMOND];
const isHeld = (slot: GearSlot): slot is 'weapon' | ToolKind => slot === 'weapon' || (TOOL_KINDS as string[]).includes(slot);
const itemFor = (slot: GearSlot, m: Material) => (slot === 'weapon' ? `${m.tier}_sword` : isHeld(slot) ? `${m.tier}_${slot}` : `${m.tier}_${PIECE_OF[slot]}`);
const rankIn = (slot: GearSlot, name: string | null) => (slot === 'weapon' ? weaponRank(name) : isHeld(slot) ? toolRank(name, slot) : armourPiece(name)?.rank ?? 0);
const costOf = (slot: GearSlot) => (isHeld(slot) ? HELD_COST[slot] : PIECES[PIECE_OF[slot]]!.cost);

export interface Step { slot: GearSlot; item: string; needs: number; of: string; have: number }
export interface GearPlan {
  /** What the stock allows right now, in the order it should be made. */
  make: Step[];
  /** For each slot, the next step up once those are made, and how much of its material is to hand. */
  next: Step[];
  /** True when sword and armour are all diamond or better: what remains is netherite and enchanting. */
  top: boolean;
}

/**
 * Works out what to make from a stock of materials (a pack, plus whatever chests are known to hold).
 * The basics come first: a sword and any tool that is missing altogether, made of stone where there
 * is stone (it does the job and spares the metal). Armour follows, the piece that protects most
 * first, and what metal is left goes on a better sword and better tools. Materials spent on
 * one thing are not counted again for the next.
 */
export function plan(gear: Gear, stock: Record<string, number>): GearPlan {
  const left = new Map<Material, number>([...HELD_LADDER, ...ARMOUR_LADDER].map((m) => [m, m.counts(stock)]));
  const now = new Map<GearSlot, number>(([...TOOL_KINDS, 'weapon', ...ARMOUR_SLOTS] as GearSlot[]).map((slot) => [slot, rankIn(slot, gear[slot])]));
  const make: Step[] = [];
  const planned = new Set<GearSlot>();
  const take = (slot: GearSlot, material: Material | undefined) => {
    if (!material) return;
    make.push({ slot, item: itemFor(slot, material), needs: costOf(slot), of: material.of, have: left.get(material)! });
    left.set(material, left.get(material)! - costOf(slot));
    now.set(slot, rankIn(slot, itemFor(slot, material)));
    planned.add(slot);
  };
  const affordable = (slot: GearSlot, ladder: Material[]) => ladder.filter((m) => rankIn(slot, itemFor(slot, m)) > now.get(slot)! && left.get(m)! >= costOf(slot));
  // A sword and any tool that is missing altogether: stone if there is stone, else whatever there is, cheapest first.
  for (const kind of ['weapon', ...TOOL_KINDS] as ('weapon' | ToolKind)[]) {
    if (now.get(kind)! > 0) continue;
    const options = affordable(kind, HELD_LADDER);
    take(kind, options.find((m) => m === STONE) ?? options[0]);
  }
  // Armour, the piece that protects most first.
  for (const slot of ['torso', 'legs', 'head', 'feet'] as ArmourSlot[]) take(slot, affordable(slot, ARMOUR_LADDER).pop());
  // What is left goes on a better sword and better tools, but not on a second one of a kind in the same go.
  // Iron is kept for the armour until every piece of it is iron: three ingots spent on a sword and a shovel
  // are three the next piece of armour has to wait for.
  const clad = ARMOUR_SLOTS.every((slot) => now.get(slot)! >= rankIn(slot, itemFor(slot, IRON)));
  for (const kind of ['weapon', ...TOOL_KINDS] as ('weapon' | ToolKind)[]) if (!planned.has(kind)) take(kind, affordable(kind, HELD_LADDER).filter((m) => clad || m !== IRON).pop());

  const next: Step[] = [];
  for (const slot of ['weapon', ...TOOL_KINDS, 'torso', 'legs', 'head', 'feet'] as GearSlot[]) {
    const above = (isHeld(slot) ? HELD_LADDER : ARMOUR_LADDER).find((m) => rankIn(slot, itemFor(slot, m)) > now.get(slot)!);
    if (above) next.push({ slot, item: itemFor(slot, above), needs: costOf(slot), of: above.of, have: left.get(above)! });
  }
  const top = (['weapon', ...ARMOUR_SLOTS] as GearSlot[]).every((slot) => now.get(slot)! >= rankIn(slot, itemFor(slot, DIAMOND)));
  return { make, next, top };
}

/** Iron ingots it takes to bring the sword and every armour piece that is below iron up to iron. */
export function ironNeeded(gear: Gear): number {
  return (['weapon', ...ARMOUR_SLOTS] as GearSlot[]).reduce((n, slot) => n + (rankIn(slot, gear[slot]) < rankIn(slot, itemFor(slot, IRON)) ? costOf(slot) : 0), 0);
}
/** True when every armour slot holds iron or better. */
export const ironClad = (gear: Gear): boolean => ARMOUR_SLOTS.every((slot) => rankIn(slot, gear[slot]) >= rankIn(slot, itemFor(slot, IRON)));

/** One line for a person or a model: "stone sword, stone pickaxe, no axe, wooden shovel; armour 5 of 20 (leather chestplate)". */
export function describe(gear: Gear): string {
  const plain = (name: string) => name.replace(/_/g, ' ');
  const worn = ARMOUR_SLOTS.map((slot) => gear[slot]).filter(Boolean).map((name) => plain(name!));
  const held = [gear.weapon ? plain(gear.weapon) : 'no sword', ...TOOL_KINDS.map((kind) => (gear[kind] ? plain(gear[kind]!) : `no ${kind}`))];
  return `${held.join(', ')}; armour ${armourPoints(gear)} of 20${worn.length ? ` (${worn.join(', ')})` : ' (none worn)'}`;
}
