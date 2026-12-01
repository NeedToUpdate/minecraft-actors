import type { Gear } from '../gear.ts';
// The execution backend boundary: world access and physical actions for one actor.
// Routines, controllers and tools use only this interface, so the backend (Mineflayer, a
// Baritone bridge, or the mock world) can change without touching them.
//
// Every action reports what was observed afterwards, never just that it was attempted.

export interface Vec {
  x: number;
  y: number;
  z: number;
}

export interface EntityInfo {
  id: number;
  kind: 'player' | 'hostile' | 'passive' | 'item' | 'other';
  name: string;          // player username, mob type, or dropped item name
  pos: Vec;
  distance: number;
  held?: string;         // visible held item (players)
  count?: number;        // dropped item stack size
}

/** From dusk until dawn monsters spawn and beds work. Slightly wider than the game's own night. */
export const isDark = (timeOfDay: number) => timeOfDay >= 12_000 && timeOfDay < 23_500;

export interface Observation {
  observed_at: number;
  dimension: string;
  pos: Vec;
  health: number;
  food: number;
  in_water: boolean;
  air: number;           // 20 = full breath; falls while the head is underwater
  held: string | null;
  inventory: Record<string, number>;
  free_slots: number;
  time_of_day: number;   // 0..24000
  is_day: boolean;
  difficulty?: string;   // peaceful, easy, normal or hard, when the server has said
  nearby: { players: EntityInfo[]; hostiles: EntityInfo[]; passives: EntityInfo[]; items: EntityInfo[] };
}

export interface BlockInfo {
  name: string;
  properties: Record<string, string | number | boolean>;
  text?: string;           // what a sign says, when the block is a sign with writing
  sky_light?: number;      // 0..15; 0 means no daylight reaches here (underground, or inside solid rock)
}

export type MoveTarget =
  | { kind: 'near'; pos: Vec; range: number }
  | { kind: 'xz'; x: number; z: number; range: number }  // any height: for travel when the ground level is unknown
  | { kind: 'reach'; pos: Vec }                       // close enough to dig, place at, or open the block
  | { kind: 'entity'; id: number; range: number };

export interface MoveResult {
  arrived: boolean;
  pos: Vec;
  reason?: 'no_path' | 'timeout' | 'target_gone' | 'error';
  detail?: string;
}

export interface DigResult {
  dug: boolean;
  block: string;
  reason?: 'out_of_reach' | 'missing_tool' | 'unbreakable' | 'error';
  needs_tool?: string[];   // acceptable tools when reason is missing_tool
  detail?: string;
}

export interface PlaceResult {
  placed: boolean;
  already?: boolean;       // the block was there before this call: nothing was placed by it
  now: string;             // block observed at the position afterwards
  reason?: 'no_item' | 'no_support' | 'occupied' | 'out_of_reach' | 'error';
  detail?: string;
}

export interface CraftResult {
  crafted: number;         // observed increase in held count
  reason?: 'missing_ingredients' | 'needs_table' | 'no_recipe' | 'error';
  detail?: string;
}

export interface ContainerSession {
  contents(): Record<string, number>;
  free_slots(): number;
  /** Each returns the count actually moved, measured from the container contents. */
  deposit(item: string, count: number): Promise<number>;
  withdraw(item: string, count: number): Promise<number>;
  close(): void;
}

export interface ChatMessage {
  sender: string;
  text: string;
  whisper: boolean;
}

export interface BackendEvents {
  chat: (m: ChatMessage) => void;
  death: () => void;
  spawn: () => void;
  hurt: (health: number) => void;
  /** Another player's hit landed on this actor: the server named them as the cause of the damage. */
  attacked: (by: string) => void;
  /** This actor picked up an item it saw another player throw. */
  gift: (g: { from: string; item: string; count: number }) => void;
  /** Something this actor was hitting died. */
  kill: (k: { name: string; player: boolean }) => void;
  disconnect: (reason: string) => void;
  /** The air left has changed (it falls under water). */
  breath: (air: number) => void;
  /** This actor set a block to climb on while building. */
  scaffolded: (pos: Vec) => void;
  /** This actor dug a block of the land. */
  dug_land: (pos: Vec) => void;
  /** The food level has changed. */
  food: (food: number) => void;
  /** A hostile creature has appeared or moved within a few blocks. At most a few times a second. */
  hostile: () => void;
}

export interface ExecutionBackend {
  readonly kind: string;                 // 'mineflayer' | 'mock' | ...
  readonly connected: boolean;
  readonly username: string;

  connect(): Promise<void>;
  disconnect(reason: string): void;
  on<K extends keyof BackendEvents>(event: K, fn: BackendEvents[K]): void;

  observe(radius?: number): Observation;
  position(): Vec;
  inventory(): Record<string, number>;
  /** How many more uses the carried tools whose name matches have left between them, by their wear. */
  usesLeft(match: RegExp): number;
  blockAt(pos: Vec): BlockInfo | null;   // null when the chunk is not loaded
  /** Just the block's name: cheap enough to call many thousands of times in a scan. */
  blockName(pos: Vec): string | null;
  /** Blocks the actor could plausibly know about: loaded, in radius, and (if exposedOnly) touching a non-solid block. */
  findBlocks(names: string[], opts: { radius: number; max: number; exposedOnly: boolean }): Vec[];
  /** Every loaded block within radius whose name passes the test, nearest first, up to max. For surveying surroundings. */
  scanBlocks(match: (name: string) => boolean, opts: { radius: number; max: number }): { pos: Vec; name: string }[];
  findPlayer(username: string): EntityInfo | null;
  /** The server's stable id for a player currently listed, or null. Names can change; this does not. */
  playerId(username: string): string | null;
  /** Everything alive or dropped within radius, nearest first. */
  entities(radius: number): EntityInfo[];
  /** One entity by id, or null once it is dead, despawned or out of view. */
  entity(id: number): EntityInfo | null;

  goto(target: MoveTarget, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MoveResult>;
  stopMovement(): void;
  /** Sprints straight away from a point for a moment, with no route planning: the first step out of a creeper's blast or a mob's reach. */
  runAway(from: Vec, ms: number, signal: AbortSignal): Promise<void>;
  /** While on, routes underground cost no more than routes in daylight: a miner's way lies down its own stairs. */
  cavesAreFine(on: boolean): void;
  /** Cuts a few rising steps through the land towards daylight, whatever the route planner thinks. Returns how many. */
  climbOut(signal: AbortSignal): Promise<number>;
  /** Swims straight up for a moment: what an actor short of breath does before anything else. */
  surface(ms: number, signal: AbortSignal): Promise<void>;
  dig(pos: Vec, signal: AbortSignal): Promise<DigResult>;
  collectDrops(opts: { radius: number; signal: AbortSignal; timeoutMs: number }): Promise<void>;
  place(item: string, pos: Vec, signal: AbortSignal): Promise<PlaceResult>;
  craft(item: string, times: number, table: Vec | null, signal: AbortSignal): Promise<CraftResult>;
  openContainer(pos: Vec, signal: AbortSignal): Promise<ContainerSession>;
  /**
   * Right-clicks a block: opens or closes a door, gate or trapdoor, presses a button. With an item
   * named, that item is held for the click (a hoe tills soil). Returns the block's state afterwards.
   */
  useBlock(pos: Vec, signal: AbortSignal, withItem?: string): Promise<BlockInfo | null>;
  /** Uses a carried item while looking at a point: a bucket aimed at water fills, a full one aimed at a block pours. Returns the inventory afterwards. */
  useItem(item: string, at: Vec, signal: AbortSignal): Promise<Record<string, number>>;
  /** The best weapon carried and what is worn in each armour slot. */
  gear(): Gear;
  /** Puts on every carried armour piece that beats what is worn in its slot. Returns the pieces put on. */
  wearBest(signal: AbortSignal): Promise<string[]>;
  /** Takes a carried item in the hand (animals follow their food), or empties the hand with null. True when it is held. */
  hold(item: string | null): Promise<boolean>;
  /** Uses a carried item on an animal or other entity: feeding it. True when the click went out with the item in hand. */
  useOnEntity(entityId: number, item: string): Promise<boolean>;
  /** Inside this area the route planner digs through the ground or sets a block to climb or bridge only as a last resort. Null lifts it. */
  treadLightlyIn(area: { minX: number; maxX: number; minZ: number; maxZ: number } | null, heart?: { x: number; z: number } | null, works?: { x: number; z: number }[]): void;
  /** Where the town's homes, buildings and plots stand, as last told with treadLightlyIn. */
  townWorks(): { x: number; z: number }[];
  /** Places where actors have fallen to their deaths: long walks keep clear of them. */
  avoid(spots: { x: number; z: number }[]): void;
  hazards(): { x: number; z: number }[];
  /** Known ways between the surface and below (stairs and the like), each from the top down: a walk uses them before it digs. */
  useStairs(lines: Vec[][]): void;
  /** The heart of the town, as last told with treadLightlyIn. */
  townHeart(): { x: number; z: number } | null;
  /** The area set with treadLightlyIn, if any. */
  lightArea(): { minX: number; maxX: number; minZ: number; maxZ: number } | null;
  /** While on, doors and gates the actor opens are left open behind it, for whatever is following. */
  keepWaysOpen(on: boolean): void;
  /** The newest game message (not player chat) from the last withinMs that matches, or null. Confirms what a click did. */
  heard(pattern: RegExp, withinMs: number): string | null;
  eat(signal: AbortSignal): Promise<{ ate: string | null; food: number }>;
  /** Throws items on the ground towards a point (to hand them to someone). Returns how many left the inventory. */
  toss(item: string, count: number, toward: Vec | null, signal: AbortSignal): Promise<number>;
  /** Gets into a bed. Resolves once asleep, or with the reason it could not (occupied, not night, monsters near). */
  sleep(bed: Vec, signal: AbortSignal): Promise<{ sleeping: boolean; reason?: string }>;
  /**
   * The height of the highest block in a column that is not open (as the caller defines open: air, grass,
   * foliage). Null where the column is not loaded. Remembered per column and forgotten when a block in the
   * column changes, so asking again is cheap; the first asking reads the column from the top down.
   */
  columnTop(x: number, z: number, open: (name: string) => boolean): number | null;
  /** True when the last findBlocks answer came while chunks in range were still being read: asking again a moment later may find more. */
  lastSearchPartial(): boolean;
  /** Writes on a standing sign within reach (up to four lines). True when the sign is seen to carry the words. */
  writeSign(pos: Vec, lines: string[], signal: AbortSignal): Promise<boolean>;
  /** While on, routes may set loose blocks to climb on: for building only. Each one is said (scaffolded) and is taken down afterwards. */
  setScaffolding(on: boolean): void;
  /** What an entity in view holds in its hand, if anything. */
  heldBy(entityId: number): string | null;
  /** Names of everyone on the server but this actor. */
  online(): string[];
  /** A few blows with the bare fist. Returns how many landed. */
  punch(entityId: number, blows: number, signal: AbortSignal): Promise<number>;
  isSleeping(): boolean;
  /** The body as the backend holds it, for finding out why an actor will not move: speed, footing, mount, effects, what the route follower is doing. */
  bodyState(): Record<string, unknown>;
  wake(): Promise<void>;
  /**
   * Runs a furnace: puts fuel and input in, waits for the output and takes it out.
   * Returns the observed change in held items (negative for what was used up).
   */
  /** With leave, the furnace is loaded and left burning: nothing is waited for, and what it makes is fetched later with collectFurnace. */
  smelt(furnace: Vec, input: string, fuel: string, count: number, fuelCount: number, signal: AbortSignal, leave?: boolean): Promise<{ made: number; reason?: string; left?: number }>;
  /** Takes whatever a furnace has finished. Returns how many items came out. */
  collectFurnace(furnace: Vec, signal: AbortSignal): Promise<number>;
  /** One swing with the best carried weapon. False when the target is gone or out of melee reach. */
  attack(entityId: number): Promise<boolean>;
  chat(text: string): void;
}
