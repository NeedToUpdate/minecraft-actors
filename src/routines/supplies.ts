// What limits a trip: something carried that is used up as the job goes on. A miner runs on
// pickaxe wear, a cave explorer on torches, a road builder on paving. One reckoning serves them
// all: each job names its supplies and asks how much farther they reach.

export interface Supply {
  what: string;                  // "pickaxe wear", "torches", "cobblestone"
  left: () => number;            // units still to hand: carried, or makeable from what is carried
  perBlock: number;              // units one more block of progress uses
  /** Units to keep back for getting home from this far out. Leave out for things used only on the way in. */
  reserve?: (blocksFromEntrance: number) => number;
}

export interface Reckoning { blocks: number; limited_by: string; left: number }

/** How many more blocks of progress the scarcest supply allows from here, after its reserve for the way back. */
export function reach(supplies: Supply[], blocksFromEntrance = 0): Reckoning {
  let scarcest: Reckoning = { blocks: Infinity, limited_by: 'nothing', left: 0 };
  for (const s of supplies) {
    const spare = s.left() - (s.reserve?.(blocksFromEntrance) ?? 0);
    const blocks = s.perBlock > 0 ? Math.max(0, Math.floor(spare / s.perBlock)) : Infinity;
    if (blocks < scarcest.blocks) scarcest = { blocks, limited_by: s.what, left: s.left() };
  }
  return scarcest;
}

/** What a trip of the planned length would run short of, reckoned before setting out. */
export function shortfalls(supplies: Supply[], plannedBlocks: number, farthest = plannedBlocks): { what: string; have: number; need: number }[] {
  return supplies
    .map((s) => ({ what: s.what, have: s.left(), need: Math.ceil(plannedBlocks * s.perBlock + (s.reserve?.(farthest) ?? 0)) }))
    .filter((x) => x.have < x.need);
}
