// Chat routing rules shared by every actor.

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when the text names the actor at name boundaries, ignoring case. "Bob" does not match "Bobby". */
export function isAddressedTo(name: string, text: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${escape(name)}(?![A-Za-z0-9_])`, 'i').test(text);
}

/** True when the text calls on all the actors at once: the whole words "everyone" or "bots", ignoring case. */
export function isGroupCall(text: string): boolean {
  return /(?<![A-Za-z0-9_])(everyone|bots)(?![A-Za-z0-9_])/i.test(text);
}

/** Operator chat controls: "!stop Bob", "!resume Bob", "!stop all". Returns the command if it targets this actor. */
export function operatorCommand(name: string, text: string): 'stop' | 'resume' | null {
  const m = /^!(stop|resume)\s+(\S+)\s*$/i.exec(text.trim());
  if (!m) return null;
  const target = m[2]!.toLowerCase();
  return target === 'all' || target === name.toLowerCase() ? (m[1]!.toLowerCase() as 'stop' | 'resume') : null;
}

// ---- what is never asked of a neighbour (the owner's rule, 2026-12-01): every actor gets its own common
// things. Only what is rare (diamonds, redstone parts, ghast tears and the like) is worth asking for.

const COMMON_THING = /(?<![a-z])(food|bread|wheat|meat|beef|pork|mutton|chicken|carrots?|potato(?:es)?|apples?|torch(?:es)?|wood|logs?|planks?|sticks?|pick(?:axe)?s?|axes?|shovels?|hoes?|swords?|tools?|cobble(?:stone)?|stone|dirt|coal|charcoal|seeds?|iron|ingots?|armou?r|saplings?|wool|beds?|chests?|furnaces?|crafting table|kit)(?![a-z])/i;
const RARE_THING = /(diamond|emerald|netherite|ancient debris|redstone|comparator|repeater|observer|piston|ghast|blaze|ender|nether star|enchant|elytra|totem|shulker|name tag|saddle|golden apple|obsidian|quartz)/i;
const ASKING = /\b(give|spare|lend|bring|share|send|hand|toss|throw|pass)\b[^.?!]*\b(me|us|some|a|an|any|your)\b|\b(can|could|will|would)\s+(you|anyone|anybody|someone|somebody)\b|\b(anyone|anybody|someone|somebody|who)\s+(has|have|got|spare|carr(?:y|ies))\b|\b(do|does)\s+(you|anyone|anybody)\s+have\b|\bi\s+(need|want|could use|am out of|have no|lack|carry no)\b|\bneeds?\s+(some|a|an|more)\b|\bout of\b|\bhungry\b|\bstarving\b/i;

/**
 * The common thing a line of chat asks for (or says the speaker lacks), or null. Asking for something rare
 * is not caught, nor is a line that asks for nothing.
 */
export function asksForCommonThing(text: string): string | null {
  if (!ASKING.test(text) || RARE_THING.test(text)) return null;
  return COMMON_THING.exec(text)?.[1]?.toLowerCase() ?? null;
}

const VIOLENT = /\b(fight|fighting|brawl|duel|battle|attack|kill+|murder|beat up|punch|free ?-?for ?-?all|war)\b/i;
const ORDER = /^(?:[a-z_]+[,:]?\s+)?(?:please\s+|now\s+|everyone[,:]?\s+)?(?:(?:can|could|will|would) you|go|come|follow|stop|start|build|make|bring|give|get|mine|dig|gather|plant|help|meet|leave|put|take|find|craft|tear|remove|clean)\b/i;

/** What a person's line asks of an actor, if it asks or dares it to do something: such a line is settled by a roll. */
export function asksToAct(text: string): 'fight' | 'act' | null {
  if (VIOLENT.test(text) && !/\b(did|who|why|when|was|were|don'?t|do not|no more|stop)\b/i.test(text)) return 'fight';
  return ORDER.test(text.trim()) ? 'act' : null;
}
