// Other people's chests: anyone may look, nobody takes without leave (the owner's rule, 2026-12-01).
import type { Vec } from './backend/types.ts';

/** What is worth asking for: not to be had by digging and crafting about the town. */
export const RARE = /diamond|emerald|netherite|ancient_debris|^gold_|^raw_gold|golden_|redstone|repeater|comparator|observer|piston|quartz|lapis|amethyst|ender_|blaze_|ghast|glowstone|sea_lantern|prismarine|shulker|elytra|totem|nether_star|name_tag|saddle|enchanted|music_disc|_head$|banner|_wool$|_dye$|glass|lantern$|bell$|obsidian|honey|candle|coral|sponge|beacon|echo_shard|heart_of_the_sea|trident|bookshelf|^book$|rail$|copper_bulb/;

/** A yes or a no to having asked, or neither. A word of both is neither. */
export function answerToAsk(text: string): 'yes' | 'no' | null {
  const no = /\b(no|nope|nah|not|don'?t|never|hands off|refuse|can(?:no|')?t|keep (?:your|out)|leave (?:it|them))\b/i.test(text);
  const yes = /\b(yes|yeah|yep|yup|sure|ok|okay|of course|go ahead|help yourself|be my guest|all yours|you (?:may|can)|take (?:it|them|some|one|two|all|what|as)|granted|fine|agreed|permission)\b/i.test(text);
  return yes === no ? null : yes ? 'yes' : 'no';
}

export interface Leave { owner: string; item: string; count: number; pos: Vec; at: number }

/** How many of an item may be taken from a chest by the leave given. */
export function mayTake(leaves: Leave[], pos: Vec, item: string): number {
  return leaves.filter((l) => l.item === item && l.pos.x === pos.x && l.pos.y === pos.y && l.pos.z === pos.z).reduce((n, l) => n + l.count, 0);
}
