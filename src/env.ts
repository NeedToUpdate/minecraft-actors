// What routines and controllers get to work with. The backend here is always the guarded one.
import type { ExecutionBackend, Vec } from './backend/types.ts';
import type { ActorConfig } from './config.ts';
import type { Clock, Rng } from './core/clock.ts';
import type { Routine, TaskContext } from './core/tasks.ts';
import type { GameData } from './gamedata.ts';
import type { SchematicStore } from './schematic.ts';

/** Where an actor lives. The chest inside is its personal storage. */
export interface TownBuilding { design: string; origin: Vec; by: string; to?: { x: number; z: number }; surface?: string; width?: number; /** A store everyone uses: its chests are shared. */ shared?: boolean; /** Things are taken from it and nothing is put in: a chest a person has left for the actors. */ take_only?: boolean; size?: { x: number; y: number; z: number } }

/** A mine the whole town works: where it goes in, where its stairs end, which way its gallery runs, and how many branch tunnels have been taken. */
export interface TownMine { entrance: Vec; bottom: Vec; heading: number; level: number; branches: number; by: string; /** False while its stairs are still being cut by the actor named in by. */ ready?: boolean; /** No longer worked: kept on the record only. */ retired?: boolean; at?: number; /** Points down the stairs, a few steps apart, for walking them a stretch at a time. */ steps?: Vec[]; /** The level of the mine whose stairs lead to this one's: a deeper level opens from the foot of a shallower. */ via?: number }

export interface HomeInfo extends Vec {
  dimension: string;
  origin?: Vec;        // the house design's lowest north-west corner
  schematic?: string;
  chest?: Vec;
}

export interface ActorEnv {
  config: ActorConfig;
  backend: ExecutionBackend;
  game: GameData;
  clock: Clock;
  rng: Rng;
  log: (line: string) => void;
  home: () => HomeInfo | null;
  setHome: (home: HomeInfo) => void;
  /** The town register: every actor's claimed home, by actor name. Public knowledge, like a nameplate on a door. */
  townHomes: () => Record<string, HomeInfo>;
  /** Every actor's crop plot, by actor name: the opposite corners of each. Public, like the town's homes. */
  townPlots: () => Record<string, { from: Vec; to: Vec }>;
  /** Everything finished from a design in the town, homes included: what it is, where, and who built it. */
  townBuildings: () => TownBuilding[];
  /** more carries what a design does not say: where a road ends, what it is surfaced with. */
  recordBuilding: (design: string, origin: Vec, more?: Partial<TownBuilding>) => void;
  /** What stands in the town, what it still lacks, and where its heart and main works are. */
  townView: () => { built: Record<string, number>; missing: string[]; heart: { x: number; z: number } | null };
  /** Where trees outside the town have been found: a place the town learns, shared by all. Most recent first. */
  woods: () => Vec[];
  /** Stands of trees where an actor has died: nobody is sent there for wood, and trees seen there are passed over. */
  shunnedWoods: () => Vec[];
  noteWoods: (at: Vec) => void;
  /** The town's shared mine at an ore level, once someone has cut its stairs. */
  /** A place a person has appointed for the town ("mine_entrance"): learned from what they said, shared by all. */
  appointed: (what: string) => Vec | null;
  appoint: (what: string, at: Vec, by: string) => void;
  /** True while this actor has been talked into a fight (a successful persuasion roll, the last quarter hour). Never true for the timid. */
  agreedToFight: () => boolean;
  /** Who has thrown in with the brawl going on, the one who called it included. */
  brawlers: () => string[];
  joinBrawl: (also: string | null) => void;
  leaveBrawl: () => void;
  /** How many of an item may be taken from a chest: no limit where the chest is the actor's own or everyone's, else by its owner's leave. */
  mayTakeFrom: (pos: Vec, item: string) => number;
  /** True while the job in hand is a promise to a person: set by the roll, never by the model. */
  keepingPromise: () => boolean;
  tookFrom: (pos: Vec, item: string, count: number) => void;
  /** Blocks this actor set to climb on while building and has not taken down. */
  scaffold: () => Vec[];
  forgetScaffold: (done: Vec[]) => void;
  /** Ground set aside for a design that is being built, by whom and where: shared by all. */
  sites: () => { design: string; by: string; origin: Vec; size: { x: number; z: number }; at: number }[];
  siteOf: (design: string) => Vec | null;
  reserveSite: (design: string, origin: Vec, size: { x: number; z: number }) => void;
  /** Holes this actor has left open to the sky and not yet covered. */
  myHoles: () => Vec[];
  forgetHoles: (done: Vec[]) => void;
  /** Every known way up from below, each listed from the top down. */
  staircases: () => Vec[][];
  townMine: (level: number) => TownMine | null;
  openTownMine: (mine: TownMine) => void;
  /** Takes the next branch tunnel of a shared mine: each branch is worked by one actor. */
  nextMineBranch: (level: number) => number;
  /** Records this actor's plot in its own state and in the shared register. */
  claimPlot: (cells: Vec[]) => void;
  /** The actor's own small persistent facts (its farm plot, for one). Private to the actor. */
  state: { get<T>(key: string, fallback: T): T; set(key: string, value: unknown): void };
  /** Set while the actor is sealed in a shelter: the threat controller leaves it alone unless it is hurt. */
  shelter: { active: boolean };
  schematics: SchematicStore;
}

export type ActorRoutine<P = any> = Routine<ActorEnv, P>;
export type Ctx = TaskContext<ActorEnv>;

/** Told of every outcome the backend observed, so progress is counted from what happened, not from what was said. */
export interface Witness {
  count(kind: 'placed' | 'planted' | 'mined' | 'crafted' | 'stored' | 'walked' | 'slept', what: string, n: number, spot?: string): void;
  sawContainer(pos: Vec, contents: Record<string, number>): void;
}

/** Items that grow where they are put: placing one is planting. */
const PLANTED = /_sapling$|_seeds$|_tulip$|^(carrot|potato|nether_wart|sugar_cane|bamboo|cactus|sweet_berries|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers)$/;

/**
 * Wraps a backend so runtime rules hold at the one point every action passes through.
 * The timid actor (aggression -10) can never hit a player, whoever asks. The same point reports
 * observed outcomes to the witness.
 */
export function guardBackend(backend: ExecutionBackend, config: ActorConfig, log: (line: string) => void, witness?: Witness): ExecutionBackend {
  const spot = (p: Vec) => `${p.x},${p.y},${p.z}`;
  const wrapped: Partial<ExecutionBackend> = {
    async attack(entityId) {
      const victim = backend.entity(entityId);
      if (victim?.kind === 'player' && config.aggression <= -10) {
        log(`refused attack on player ${victim.name}: aggression is -10`);
        return false;
      }
      return backend.attack(entityId);
    },
    async place(item, pos, signal) {
      const r = await backend.place(item, pos, signal);
      if (r.placed && !r.already) witness?.count(PLANTED.test(item) ? 'planted' : 'placed', item, 1, spot(pos));
      return r;
    },
    async dig(pos, signal) {
      const r = await backend.dig(pos, signal);
      if (r.dug) witness?.count('mined', r.block, 1);
      return r;
    },
    async craft(item, times, table, signal) {
      const r = await backend.craft(item, times, table, signal);
      if (r.crafted > 0) witness?.count('crafted', item, r.crafted);
      return r;
    },
    async goto(target, opts) {
      const from = backend.position();
      const r = await backend.goto(target, opts);
      witness?.count('walked', '', Math.round(Math.hypot(r.pos.x - from.x, r.pos.z - from.z)));
      return r;
    },
    async sleep(bed, signal) {
      const r = await backend.sleep(bed, signal);
      if (r.sleeping) witness?.count('slept', '', 1);
      return r;
    },
    async openContainer(pos, signal) {
      const session = await backend.openContainer(pos, signal);
      return {
        contents: () => session.contents(),
        free_slots: () => session.free_slots(),
        withdraw: (item, count) => session.withdraw(item, count),
        async deposit(item, count) {
          const moved = await session.deposit(item, count);
          witness?.count('stored', item, moved);
          return moved;
        },
        close() {
          try { witness?.sawContainer(pos, session.contents()); } catch { /* the window may already be gone */ }
          session.close();
        },
      };
    },
  };
  return new Proxy(backend, {
    get(target, prop, receiver) {
      if (Object.hasOwn(wrapped, prop)) return (wrapped as any)[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
