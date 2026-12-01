// Mineflayer execution backend. Thin, verified wrappers over mineflayer + pathfinder.
// Minecraft 26.3 support comes from pinned upstream PR commits (see docs/backend-decision.md).
import { EventEmitter } from 'node:events';
import mineflayer from 'mineflayer';
import type { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import vec3pkg from 'vec3';
import type { Vec3 } from 'vec3';
import { throwIfAborted } from '../core/errors.ts';
import { bestHeld, betterToWear, weaponRank } from '../gear.ts';
import { BlockIndex } from './block-index.ts';
import type { Gear } from '../gear.ts';
import { UNSAFE_FOOD, isWorldGenerated, claimsGround } from '../gamedata.ts';
import type {
  BackendEvents, BlockInfo, ContainerSession, CraftResult, DigResult, EntityInfo, ExecutionBackend,
  MoveResult, MoveTarget, Observation, PlaceResult, Vec,
} from './types.ts';

const { pathfinder, Movements, goals } = pathfinderPkg;
const vec3 = vec3pkg as unknown as (x: number, y: number, z: number) => Vec3;

export interface MineflayerOptions {
  host: string;
  port: number;
  version: string;
  username: string;
  log: (line: string) => void;
}

const REACH = 4.5;
const MELEE_REACH = 3.5;
const PASSIVE_TYPES = new Set(['animal', 'passive', 'water_creature', 'ambient']);
/** Blocks the pathfinder may place to bridge or climb. Only throwaway ones: never building materials. */
// Loose fill only: never building materials. Gravel and sand let an actor tower out of a pit whose walls it may not dig.
const VIEW_CHUNKS = 4;
/** How long an actor may stand still on a walk, not digging, before the walk is given up as having no way. */
const WORLD_SEARCH_REACH = 32;
const DEEP_ONLY = /^(deepslate|tuff|cobbled_deepslate)$/;
const DEEP_BELOW = 16; // deepslate begins to appear below this height
const HOSTILE_NEAR = 20;
const SWEEP_REACH = 8;
const LAND = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|clay|stone|andesite|diorite|granite|sand|red_sand|gravel|sandstone|snow_block|moss_block|tuff|calcite)$/;
const STALL_MS = 10_000;
const PLANNING_MS = 40_000;
/** What a dug or placed block costs the route planner inside the town, in blocks walked. */
const TREAD_LIGHTLY_COST = 30;
const SCAFFOLD = ['dirt', 'gravel', 'sand', 'netherrack', 'cobbled_deepslate', 'cobblestone'];
/** Items that stand in the world as a block of another name. */
const PLANTED_AS: Record<string, string> = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots' };
/** Terrain the pathfinder may dig through. Everything else (anything built) is left alone. */
const NATURAL_TERRAIN = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|mycelium|moss_block|stone|deepslate|granite|diorite|andesite|tuff|calcite|dripstone_block|sand|red_sand|gravel|sandstone|red_sandstone|clay|snow|snow_block|ice|packed_ice|netherrack|basalt|blackstone|end_stone|soul_sand|soul_soil|terracotta|.+_terracotta|.+_leaves|.+_ore)$/;
/** Blocks that react to a click instead of letting something be placed against them. */
const USABLE = /_door$|_trapdoor$|_fence_gate$|chest$|barrel$|furnace$|smoker$|crafting_table$|_bed$|_button$|lever$|anvil$|hopper$|dispenser$|dropper$|shulker_box$|table$|stonecutter$|loom$|grindstone$|bell$|lectern$/;
const NEIGHBORS = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;

const round = (v: { x: number; y: number; z: number }): Vec => ({ x: Math.round(v.x * 10) / 10, y: Math.round(v.y * 10) / 10, z: Math.round(v.z * 10) / 10 });
const toVec3 = (v: Vec): Vec3 => vec3(v.x, v.y, v.z);
const tally = (items: { name: string; count: number }[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const i of items) out[i.name] = (out[i.name] ?? 0) + i.count;
  return out;
};

export class MineflayerBackend implements ExecutionBackend {
  readonly kind = 'mineflayer';
  readonly username: string;
  private opts: MineflayerOptions;
  private emitter = new EventEmitter();
  private bot: Bot | null = null;
  private index: BlockIndex | null = null;
  private indexChecked = false;
  private partialSearch = false;
  private scaffoldOk = false;
  private settingBlock = false;
  private sweeping = false;
  /** Dropped items not to go for: already tried, or thrown to somebody. */
  private leaveItems = new Set<number>();
  private mayDig = false;
  private stairs: Vec[][] = [];
  private works: { x: number; z: number }[] = [];
  private scaffoldIds: number[] = [];
  /** Column tops, by "x,z": filled when asked, emptied by the block and chunk events that could change them. */
  private tops = new Map<string, number | null>();
  private difficulty: string | undefined;
  private gameMessages: { at: number; text: string }[] = [];
  private lastHit = new Map<number, number>(); // entity id -> when this actor last swung at it
  private lastHealth = 20;
  private doorIds = new Set<number>();
  private gateIds = new Set<number>();
  private waysStayOpen = false;
  private lightly: { minX: number; maxX: number; minZ: number; maxZ: number } | null = null;
  private underground = false;
  private fallSites: { x: number; z: number }[] = [];
  private heart: { x: number; z: number } | null = null;
  private attempt: any = null; // the newest connection attempt, live or not

  constructor(opts: MineflayerOptions) {
    this.opts = opts;
    this.username = opts.username;
  }

  get connected(): boolean {
    return this.bot !== null && this.bot.entity !== undefined;
  }

  private get b(): Bot {
    if (!this.bot) throw new Error('backend is not connected');
    return this.bot;
  }

  on<K extends keyof BackendEvents>(event: K, fn: BackendEvents[K]): void {
    this.emitter.on(event, fn);
  }

  // ---- connection

  connect(): Promise<void> {
    const { host, port, version, username, log } = this.opts;
    // An attempt that failed half-way must not linger: it would collide with this one as a second login.
    if (this.attempt && this.attempt !== this.bot) { try { this.attempt.end('superseded by a new attempt'); } catch { /* already gone */ } }
    // Six chunks of view each: the library's default asks for twelve, and a dozen actors spread over the
    // map then keep thousands of chunks loaded, which a small server cannot carry.
    const bot = mineflayer.createBot({ host, port, version, username, auth: 'offline', viewDistance: VIEW_CHUNKS as any });
    this.attempt = bot;
    // Filled from this connection's chunk and block-change events from the first packet on.
    this.index?.stop();
    this.index = new BlockIndex(bot);
    this.indexChecked = false;
    this.tops.clear();
    bot.on('blockUpdate', (was: any, now: any) => { const at = now?.position ?? was?.position; if (at) this.tops.delete(`${at.x},${at.z}`); });
    bot.on('chunkColumnLoad', (at: Vec3) => { for (let dx = 0; dx < 16; dx++) for (let dz = 0; dz < 16; dz++) this.tops.delete(`${at.x + dx},${at.z + dz}`); });
    bot.on('chunkColumnUnload', (at: Vec3) => { for (let dx = 0; dx < 16; dx++) for (let dz = 0; dz < 16; dz++) this.tops.delete(`${at.x + dx},${at.z + dz}`); });
    bot.on('messagestr', (text: string, position: string) => {
      if (position === 'chat') return;
      this.gameMessages.push({ at: Date.now(), text });
      if (this.gameMessages.length > 20) this.gameMessages.shift();
    });
    // Who hit me: the server names the attacker in the damage packet (ids there are offset by one; 0 means none).
    bot._client.on('damage_event', (packet: { entityId: number; sourceCauseId: number }) => {
      if (!bot.entity || packet.entityId !== bot.entity.id || !packet.sourceCauseId) return;
      const attacker: any = bot.entities[packet.sourceCauseId - 1];
      if (attacker?.type === 'player' && attacker.username && attacker.username !== bot.username) this.emitter.emit('attacked', attacker.username);
    });
    // A thrown item appears at the thrower's eye height, right on top of them; drops from blocks and mobs do not.
    const thrownBy = new Map<number, string>();
    bot.on('entitySpawn', (e: any) => {
      if (e.name !== 'item') return;
      const thrower: any = Object.values(bot.players).find((p: any) => p.entity && p.username !== bot.username
        && Math.hypot(p.entity.position.x - e.position.x, p.entity.position.z - e.position.z) < 0.7
        && Math.abs(e.position.y - (p.entity.position.y + 1.32)) < 0.5);
      if (!thrower) return;
      thrownBy.set(e.id, thrower.username);
      // Thrown by someone: it is for whoever they threw it to. Near this actor it may be a gift; farther off it is left a while.
      if (bot.entity && e.position.distanceTo(bot.entity.position) > 3) { this.leaveItems.add(e.id); setTimeout(() => this.leaveItems.delete(e.id), 60_000).unref(); }
      if (thrownBy.size > 200) thrownBy.delete(thrownBy.keys().next().value!);
    });
    bot.on('playerCollect', (collector: any, collected: any) => {
      const from = thrownBy.get(collected.id);
      if (!from || collector !== bot.entity) return;
      thrownBy.delete(collected.id);
      const stack = collected.getDroppedItem?.();
      this.emitter.emit('gift', { from, item: stack?.name ?? 'unknown', count: stack?.count ?? 1 });
    });
    bot.on('entityDead', (e: any) => {
      const hit = this.lastHit.get(e.id);
      this.lastHit.delete(e.id);
      if (hit && Date.now() - hit < 5000) this.emitter.emit('kill', { name: e.type === 'player' ? (e.username ?? 'player') : (e.name ?? 'unknown'), player: e.type === 'player' });
    });
    bot._client.on('difficulty', (packet: { difficulty: unknown }) => {
      const d = packet.difficulty;
      this.difficulty = typeof d === 'number' ? ['peaceful', 'easy', 'normal', 'hard'][d] : typeof d === 'string' ? d : undefined;
    });
    bot.loadPlugin(pathfinder);

    return new Promise((resolve, reject) => {
      let settled = false;
      let kickReason = '';
      const fail = (reason: string) => {
        if (!settled) { settled = true; reject(new Error(reason)); }
      };
      const timer = setTimeout(() => { fail('no spawn within 45s'); bot.end('connect timeout'); }, 45_000);

      bot.once('spawn', () => {
        clearTimeout(timer);
        // Work must not start against a half-loaded world: searches would wrongly find nothing.
        const loaded = Promise.race([bot.waitForChunksToLoad().catch(() => {}), new Promise((r) => setTimeout(r, 15_000))]);
        void loaded.then(() => {
          if (settled) return;
          this.bot = bot;
          this.configureMovement(bot);
          this.lastHealth = bot.health;
          settled = true;
          resolve();
        });
      });
      bot.on('spawn', () => { this.emitter.emit('spawn'); });
      bot.on('kicked', (reason: any) => {
        // The reason arrives as text, a chat component or NBT depending on the stage: flatten whichever it is.
        const flat = typeof reason === 'string' ? reason : typeof reason?.value === 'string' ? reason.value : typeof reason?.text === 'string' && reason.text ? reason.text : JSON.stringify(reason);
        kickReason = flat.slice(0, 300);
      });
      bot.on('error', (err) => { log(`backend error: ${err.message}`); fail(err.message); });
      bot.on('end', (reason) => {
        clearTimeout(timer);
        const why = kickReason ? `kicked: ${kickReason}` : String(reason);
        fail(why);
        if (this.bot === bot) {
          this.bot = null;
          this.emitter.emit('disconnect', why);
        }
      });
      bot.on('chat', (sender, text) => {
        if (sender !== bot.username) this.emitter.emit('chat', { sender, text, whisper: false });
      });
      bot.on('whisper', (sender, text) => {
        if (sender !== bot.username) this.emitter.emit('chat', { sender, text, whisper: true });
      });
      bot.on('death', () => { this.emitter.emit('death'); });
      // Door assist: an open door leaves a gap barely wider than the actor, and the pathfinder walks
      // down the middle of the cell and snags on the door panel. While travelling next to an open
      // door, ease sideways onto the centre of the gap, as a player would by strafing.
      bot.on('physicsTick', () => {
        if (!bot.pathfinder.isMoving()) return;
        const me = bot.entity.position;
        for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const block: any = bot.blockAt(me.floored().offset(dx, 0, dz));
          if (!block || !this.doorIds.has(block.type) || !block.shapes?.length) continue;
          const [x1, , z1, x2, , z2] = block.shapes[0] as number[];
          // The panel lies along one edge; the gap is the rest of the cell on that axis.
          const alongX = x2! - x1! < 0.5;
          const lo = alongX ? x1! : z1!;
          const centre = lo < 0.5 ? ((alongX ? x2! : z2!) + 1) / 2 : lo / 2;
          const axis = alongX ? 'x' : 'z';
          const target = block.position[axis] + centre;
          const off = target - me[axis];
          if (Math.abs(off) > 0.02 && Math.abs(off) < 0.6) me[axis] += Math.sign(off) * Math.min(Math.abs(off), 0.06);
          return;
        }
      });
      // Doors and gates opened on the way are shut again once the actor is through: penned animals stay
      // penned, and nothing follows it indoors.
      const gatesOpened = new Map<string, any>();
      // The hook goes on once the actor has spawned: before that the library has not finished loading itself.
      let activate: any = null;
      bot.once('spawn', () => {
        activate = bot.activateBlock.bind(bot);
        (bot as any).activateBlock = async (block: any, ...rest: any[]) => {
          if (block && (this.gateIds.has(block.type) || this.doorIds.has(block.type)) && block.getProperties().open !== true) gatesOpened.set(String(block.position), block.position.clone());
          return activate(block, ...rest);
        };
      });
      bot.on('physicsTick', () => {
        if (!gatesOpened.size || this.waysStayOpen) return;
        for (const [key, pos] of gatesOpened) {
          const away = bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5));
          if (away < 1.7) continue; // still in the gateway
          gatesOpened.delete(key);
          const gate: any = bot.blockAt(pos);
          if (activate && away < 4.5 && gate && (this.gateIds.has(gate.type) || this.doorIds.has(gate.type)) && gate.getProperties().open === true) void activate(gate).catch(() => {});
        }
      });
      bot.on('blockUpdate', (was: any, now: any) => {
        if (!this.scaffoldOk || this.settingBlock || this.bot !== bot || !now?.position || !SCAFFOLD.includes(now.name) || !/^(air|cave_air|short_grass)$/.test(was?.name ?? '')) return;
        if (now.position.distanceTo(bot.entity.position) <= 5.5) this.emitter.emit('scaffolded', { x: now.position.x, y: now.position.y, z: now.position.z });
      });
      // Every block of land this actor digs, by whatever means, is said: what it leaves open to the sky it covers up.
      bot.on('diggingCompleted', (block: any) => { if (this.bot === bot && block?.position && LAND.test(block.name)) this.emitter.emit('dug_land', { x: block.position.x, y: block.position.y, z: block.position.z }); });
      // Reflex: an actor that is not travelling floats instead of sinking and drowning.
      let floating = false;
      let lastFood = bot.food;
      bot.on('physicsTick', () => {
        const idleInWater = Boolean((bot.entity as any).isInWater) && !bot.pathfinder.isMoving();
        if (idleInWater !== floating) {
          floating = idleInWater;
          bot.setControlState('jump', floating);
        }
      });
      bot.on('health', () => {
        // Health packets also arrive while joining; only a drop while connected is damage.
        if (this.bot === bot && bot.health < this.lastHealth) this.emitter.emit('hurt', bot.health);
        this.lastHealth = bot.health;
        if (this.bot === bot && bot.food !== lastFood) { lastFood = bot.food; this.emitter.emit('food', bot.food); }
      });
      bot.on('breath', () => { if (this.bot === bot) this.emitter.emit('breath', bot.oxygenLevel ?? 20); });
      // A hostile creature near: said at once, so the answer to danger does not wait for a timer. The test
      // is a few comparisons, because every creature in view reports every move.
      let lastHostileSaid = 0;
      const hostileNear = (e: any) => {
        if (e?.type !== 'hostile' || this.bot !== bot || !bot.entity) return;
        const now = Date.now();
        if (now - lastHostileSaid < 300) return;
        const dx = e.position.x - bot.entity.position.x;
        const dz = e.position.z - bot.entity.position.z;
        if (dx * dx + dz * dz > HOSTILE_NEAR * HOSTILE_NEAR || Math.abs(e.position.y - bot.entity.position.y) > 8) return;
        lastHostileSaid = now;
        this.emitter.emit('hostile');
      };
      bot.on('entitySpawn', hostileNear);
      bot.on('entityMoved', hostileNear);
    });
  }

  disconnect(reason: string): void {
    this.bot?.end(reason);
  }

  private configureMovement(bot: Bot): void {
    const m = new Movements(bot);
    m.canDig = true;
    m.canOpenDoors = true; // doors and gates are how houses are entered; closing them again is the caller's job
    // The pathfinder only knows fence gates. Teach it wooden doors: a closed door's lower half is
    // something to use (open), its upper half does not block, and an open door is walked through.
    const doorIds = new Set(bot.registry.blocksArray.filter((b) => b.name.endsWith('_door') && !/iron|copper/.test(b.name)).map((b) => b.id));
    this.doorIds = doorIds;
    const gateIds = new Set(bot.registry.blocksArray.filter((b) => b.name.endsWith('_fence_gate')).map((b) => b.id));
    this.gateIds = gateIds;
    const getBlock = m.getBlock.bind(m);
    m.getBlock = (pos: any, dx: number, dy: number, dz: number) => {
      const block: any = getBlock(pos, dx, dy, dz);
      if (block && gateIds.has(block.type)) {
        // The library only opens a closed gate straight ahead, and takes an open one for a solid block
        // (which it would then try to dig out of someone's fence). An open gate is simply walked through.
        const here = bot.entity.position.floored();
        const inGateway = block.position.x === here.x && block.position.z === here.z && block.position.y === here.y;
        if (block.getProperties().open === true || inGateway) {
          block.safe = true;
          block.physical = false;
          block.openable = false;
        }
      }
      if (block && doorIds.has(block.type)) {
        const state = block.getProperties();
        // A door the actor is standing in must not trap it: treat that cell as open.
        const here = bot.entity.position.floored();
        const inDoorway = block.position.x === here.x && block.position.z === here.z && Math.abs(block.position.y - here.y) <= 1;
        if (state.open === true || state.half === 'upper' || inDoorway) {
          block.safe = true;
          block.physical = false;
          block.openable = false;
        } else {
          block.openable = true;
        }
      }
      return block;
    };
    // Stepping off a roof or a ledge is ordinary: a fall of up to five blocks costs a heart at most
    // (the damage is the distance fallen less three). The library's own limit of three strands an
    // actor on any house it wakes on.
    m.maxDropDown = 4;
    m.allow1by1towers = false; // towers of rubble were left all over the town and at the mine's mouth, and actors fell from them
    m.allowParkour = false; // a jump across a gap on a slow server ends in the gap: ravines took actor after actor
    // Walking costs no hunger; sprinting and the jumps that go with it emptied a full food bar in under
    // four minutes of ordinary work. Sprinting is kept for running from danger (runAway).
    m.allowSprinting = false;
    m.dontMineUnderFallingBlock = true;
    m.dontCreateFlow = true;
    (m as any).liquidCost = 6; // water is a way like any other, a little slower than land
    for (const block of bot.registry.blocksArray) {
      if (block.boundingBox === 'block' && !NATURAL_TERRAIN.test(block.name)) m.blocksCantBreak.add(block.id);
    }
    // Travel must not alter builds: no digging and no scaffold placing right beside a placed block,
    // even when the block in the way looks natural (a farm wall of deepslate).
    const besideBuild = new Map<string, boolean>();
    setInterval(() => besideBuild.clear(), 30_000).unref();
    const touchesBuild = (block: { position: Vec3 } | null): number => {
      if (!block) return 0;
      const key = block.position.toString();
      let hit = besideBuild.get(key);
      if (hit === undefined) {
        hit = false;
        for (let dx = -1; dx <= 1 && !hit; dx++) {
          for (let dy = -1; dy <= 1 && !hit; dy++) {
            for (let dz = -1; dz <= 1 && !hit; dz++) {
              const near = bot.blockAt(block.position.offset(dx, dy, dz));
              if (near && claimsGround(near.name)) hit = true;
            }
          }
        }
        besideBuild.set(key, hit);
      }
      return hit ? 100 : 0;
    };
    // Caves hold monsters at any hour and routes through them have killed actors: where no daylight
    // reaches, every step costs far more, so travel keeps to the surface unless the goal is below.
    m.exclusionAreasStep.push(((block: { skyLight?: number } | null) => (!this.underground && block?.skyLight === 0 ? 8 : 0)) as any);
    // Walking over tilled soil tramples crops: go around fields.
    m.exclusionAreasStep.push(((block: { name?: string } | null) => (block?.name === 'farmland' ? 60 : 0)) as any);
    // Powder snow swallows whoever steps on it and freezes them to death: never a step worth taking.
    m.exclusionAreasStep.push(((block: { name?: string } | null) => (block?.name === 'powder_snow' ? 100 : 0)) as any);
    // Deep water is swum, at a small price over wading: the surface is always passable on foot or by swimming, and
    // the breath reflex brings an actor up for air.
    m.exclusionAreasStep.push(((block: { name?: string; position?: Vec3 } | null) => (block?.name === 'water' && block.position && bot.blockAt(block.position.offset(0, 1, 0), false)?.name === 'water' ? 4 : 0)) as any);
    const powder = bot.registry.blocksByName.powder_snow?.id;
    if (powder !== undefined) m.blocksToAvoid.add(powder);
    // Above ground the way is walked, not dug: no route cuts through the land (the owner's rule). Leaves and plants part.
    m.exclusionAreasBreak.push(((block: { name?: string } | null) => (this.mayDig || /_leaves$|grass$|fern$|^vine$|^snow$|bush$/.test(block?.name ?? '') ? 0 : 100)) as any);
    m.exclusionAreasBreak.push(touchesBuild as any);
    m.exclusionAreasPlace.push(((block: { position: Vec3 } | null) => (this.scaffoldOk ? 0 : touchesBuild(block))) as any);
    // In the town every hole dug and every block set to climb on is left for all to see: a route that
    // needs one costs as much as a long way round.
    const lightly = (block: { position: Vec3 } | null): number => {
      const a = this.lightly;
      return a && block && block.position.x >= a.minX && block.position.x <= a.maxX && block.position.z >= a.minZ && block.position.z <= a.maxZ ? TREAD_LIGHTLY_COST : 0;
    };
    m.exclusionAreasBreak.push(lightly as any);
    m.exclusionAreasPlace.push(((block: { position: Vec3 } | null) => (this.scaffoldOk ? 0 : lightly(block))) as any);
    // On the surface the route planner is given nothing to build with: there is never a need to bridge or
    // step up on set-down blocks above ground, where one can always walk round or swim, and the cobblestone
    // it left lay all over the town. Below ground, in a mine, it may floor a gap (cavesAreFine).
    this.scaffoldIds = SCAFFOLD.map((n) => bot.registry.itemsByName[n]?.id).filter((id): id is number => id !== undefined);
    m.scafoldingBlocks = this.underground ? this.scaffoldIds : [];
    bot.pathfinder.setMovements(m);
    // The limit is time on the clock since the search began, not time spent searching: at a fifth of each
    // tick, four seconds on the clock was under one second of search, and walks of any length gave up
    // with "took too long to decide". Twelve seconds on the clock is about two and a half of search.
    bot.pathfinder.thinkTimeout = 12_000;
    // The planner works in every game tick until it has a route. Left at its default it takes 40 ms of each
    // 50, and sixteen workers planning at once filled every core of the machine: a third of the tick is enough.
    bot.pathfinder.tickTimeout = 10;
  }

  // ---- observation

  position(): Vec {
    return round(this.b.entity.position);
  }

  inventory(): Record<string, number> {
    return tally(this.b.inventory.items());
  }

  gear(): Gear {
    const bot = this.b;
    const worn = (slot: number) => bot.inventory.slots[slot]?.name ?? null;
    // Armour sits in window slots 5 to 8: head, chest, legs, feet.
    return { ...bestHeld(bot.inventory.items().map((i) => i.name)), head: worn(5), torso: worn(6), legs: worn(7), feet: worn(8) };
  }

  async wearBest(signal: AbortSignal): Promise<string[]> {
    const bot = this.b;
    const put: string[] = [];
    for (const [slot, name] of Object.entries(betterToWear(bot.inventory.items().map((i) => i.name), this.gear()))) {
      throwIfAborted(signal);
      const piece = bot.inventory.items().find((i) => i.name === name);
      if (!piece) continue;
      try { await bot.equip(piece, slot as 'head' | 'torso' | 'legs' | 'feet'); put.push(name); } catch { /* a window is open or the piece has gone: the next pass tries again */ }
    }
    return put;
  }

  usesLeft(match: RegExp): number {
    const bot = this.b;
    return bot.inventory.items().filter((i) => match.test(i.name)).reduce((sum, i: any) => {
      const max = Number(bot.registry.itemsByName[i.name]?.maxDurability ?? i.maxDurability ?? 0);
      return sum + Math.max(0, max - Number(i.durabilityUsed ?? 0)) * i.count;
    }, 0);
  }

  private entityInfo(e: any): EntityInfo {
    const bot = this.b;
    const base = { id: e.id as number, pos: round(e.position), distance: Math.round(bot.entity.position.distanceTo(e.position) * 10) / 10 };
    if (e.type === 'player') return { ...base, kind: 'player', name: e.username ?? 'unknown', held: e.heldItem?.name };
    if (e.name === 'item') {
      const stack = e.getDroppedItem?.();
      return { ...base, kind: 'item', name: stack?.name ?? 'unknown', count: stack?.count ?? 1 };
    }
    const kind = e.type === 'hostile' ? 'hostile' : PASSIVE_TYPES.has(e.type) ? 'passive' : 'other';
    return { ...base, kind, name: e.name ?? e.type ?? 'unknown' };
  }

  entities(radius: number): EntityInfo[] {
    const bot = this.b;
    return Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.isValid !== false && e.position.distanceTo(bot.entity.position) <= radius)
      .map((e) => this.entityInfo(e))
      .sort((a, c) => a.distance - c.distance);
  }

  entity(id: number): EntityInfo | null {
    const e = this.b.entities[id];
    return e && e.isValid !== false ? this.entityInfo(e) : null;
  }

  observe(radius = 24): Observation {
    const bot = this.b;
    const near = this.entities(radius);
    const pick = (kind: EntityInfo['kind']) => near.filter((e) => e.kind === kind).slice(0, 8);
    return {
      observed_at: Date.now(),
      dimension: String(bot.game.dimension),
      pos: this.position(),
      health: Math.round(bot.health * 10) / 10,
      food: bot.food,
      in_water: Boolean((bot.entity as any).isInWater),
      air: bot.oxygenLevel ?? 20,
      held: bot.heldItem?.name ?? null,
      inventory: this.inventory(),
      free_slots: bot.inventory.emptySlotCount(),
      time_of_day: bot.time.timeOfDay,
      is_day: bot.time.isDay,
      difficulty: this.difficulty,
      nearby: { players: pick('player'), hostiles: pick('hostile'), passives: pick('passive'), items: pick('item') },
    };
  }

  blockName(pos: Vec): string | null {
    return this.b.blockAt(toVec3(pos), false)?.name ?? null;
  }

  blockAt(pos: Vec): BlockInfo | null {
    const block = this.b.blockAt(toVec3(pos));
    if (!block) return null;
    const info: BlockInfo = { name: block.name, properties: block.getProperties(), sky_light: block.skyLight };
    if (block.name.endsWith('_sign')) {
      try {
        const text = ((block as any).getSignText?.() as string[] | undefined)?.map((side) => side.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');
        if (text) info.text = text;
      } catch { /* unreadable sign data */ }
    }
    return info;
  }

  scanBlocks(match: (name: string) => boolean, opts: { radius: number; max: number }): { pos: Vec; name: string }[] {
    const bot = this.b;
    // From the index, which already holds every block that is not bulk terrain: the world search this
    // replaces took one to two seconds every time an actor's surroundings were described.
    if (this.index) return this.index.scan(match, bot.entity.position, opts.radius, opts.max).map((hit) => ({ pos: { x: hit.pos.x, y: hit.pos.y, z: hit.pos.z }, name: hit.name }));
    const ids = new Set(bot.registry.blocksArray.filter((block) => match(block.name)).map((block) => block.id));
    const found = bot.findBlocks({ matching: (block: any) => ids.has(block.type), useExtraInfo: false, maxDistance: opts.radius, count: opts.max });
    return found.map((p) => ({ pos: { x: p.x, y: p.y, z: p.z }, name: bot.blockAt(p)?.name ?? 'unknown' }));
  }

  findBlocks(names: string[], opts: { radius: number; max: number; exposedOnly: boolean }): Vec[] {
    const bot = this.b;
    const ids = names.map((n) => bot.registry.blocksByName[n]?.id).filter((id): id is number => id !== undefined);
    if (!ids.length) return [];
    const count = opts.exposedOnly ? opts.max * 4 : opts.max;
    this.partialSearch = false;
    // The world itself is searched only for bulk terrain (stone, soil, grass), which the index does not keep,
    // and then no farther than this: the work grows with the cube of the distance and is done in one go.
    const reach = Math.min(opts.radius, WORLD_SEARCH_REACH);
    const searchWorld = (): Vec3[] => {
      // What lies only deep down is not looked for from the surface: the search would read every block in reach to find none.
      if (names.every((n) => DEEP_ONLY.test(n)) && bot.entity.position.y - reach > DEEP_BELOW) return [];
      const began = performance.now();
      const seen = bot.findBlocks({ matching: ids, maxDistance: reach, count });
      const took = performance.now() - began;
      if (took > 250) this.opts.log(`slow block search: ${Math.round(took)} ms for ${names.length} kinds (${names[0]}…) within ${reach}, up to ${opts.max}, found ${seen.length}`);
      return seen;
    };
    // The index answers when it can; the world itself is searched only for bulk terrain or before the columns in range are read.
    let found = this.index?.find(names, bot.entity.position, opts.radius, count) ?? null;
    if (found && this.index && !this.index.settled(bot.entity.position, opts.radius)) this.partialSearch = true;
    // The check is made on a short-range question with everything in range read: at long range the world search it needs holds the thread for seconds.
    if (found && !this.indexChecked && !this.partialSearch && opts.radius <= WORLD_SEARCH_REACH && found.length > 0 && found.length < count) {
      // Once per connection the index is held against the world search. If they disagree the index is dropped.
      this.indexChecked = true;
      const world = searchWorld();
      // Sound: everything the index names is really there. Complete: everything the world search finds
      // well inside the range is in the index (at the very edge the two measure distance differently).
      const here = bot.entity.position;
      const has = new Set(found.map((p) => `${p.x},${p.y},${p.z}`));
      const wrong = found.slice(0, 300).filter((p) => !names.includes(bot.blockAt(p, false)?.name ?? '')).length;
      const inside = world.filter((p) => p.offset(0.5, 0.5, 0.5).distanceTo(here) <= opts.radius - 3);
      const missed = inside.filter((p) => !has.has(`${p.x},${p.y},${p.z}`)).length;
      const agree = wrong === 0 && missed === 0;
      this.opts.log(`block index check (${names[0]}… within ${opts.radius}): index ${found.length}, world search ${world.length}; ${wrong} index entries not really there, ${missed} of ${inside.length} interior blocks missing from the index: ${agree ? 'sound and complete' : 'INDEX SWITCHED OFF'}; ${JSON.stringify(this.index!.state())}`);
      if (!agree) { this.index!.stop(); this.index = null; found = world; }
    }
    found ??= searchWorld();
    const exposed = (p: Vec3) => NEIGHBORS.some(([dx, dy, dz]) => {
      const n = bot.blockAt(p.offset(dx, dy, dz), false);
      // Leaves do not hide what is behind them: a log wrapped in foliage is in plain view.
      return n !== null && (n.boundingBox !== 'block' || n.name.endsWith('_leaves'));
    });
    if (!opts.exposedOnly) return found.slice(0, opts.max).map((p) => ({ x: p.x, y: p.y, z: p.z }));
    const out: Vec[] = [];
    for (const p of found) {
      if (out.length >= opts.max) break;
      if (exposed(p)) out.push({ x: p.x, y: p.y, z: p.z });
    }
    return out;
  }

  findPlayer(username: string): EntityInfo | null {
    const key = Object.keys(this.b.players).find((n) => n.toLowerCase() === username.toLowerCase());
    const entity = key ? this.b.players[key]?.entity : null;
    return entity ? this.entityInfo(entity) : null;
  }

  playerId(username: string): string | null {
    const players = this.bot?.players ?? {};
    const key = Object.keys(players).find((n) => n.toLowerCase() === username.toLowerCase());
    return key ? (players[key]?.uuid ?? null) : null;
  }

  // ---- movement

  /**
   * What lies about is picked up before moving on (the owner's rule): every job walks through here, so every job
   * does it, at the moment it is done where it stands. Not with something hostile near, not what was thrown to
   * somebody, not with a full pack, and for a few seconds at most.
   */
  private async sweep(signal: AbortSignal): Promise<void> {
    const bot = this.b;
    if (this.sweeping || !bot.entity || bot.inventory.emptySlotCount() < 2) return;
    const here = bot.entity.position;
    const loose = () => Object.values(bot.entities).filter((e) => e.name === 'item' && !this.leaveItems.has(e.id)
      && Math.hypot(e.position.x - here.x, e.position.z - here.z) <= SWEEP_REACH && Math.abs(e.position.y - here.y) <= 3)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
    if (!loose().length) return;
    if (Object.values(bot.entities).some((e: any) => e.type === 'hostile' && e.position.distanceTo(here) <= 12)) return;
    this.sweeping = true;
    const until = Date.now() + 8000;
    try {
      for (;;) {
        const item = loose()[0];
        if (!item || signal.aborted || Date.now() >= until || bot.inventory.emptySlotCount() < 2) return;
        if (this.leaveItems.size > 500) this.leaveItems.clear();
        this.leaveItems.add(item.id); // tried once, whatever comes of it
        const p = item.position;
        await this.walk({ kind: 'near', pos: { x: p.x, y: p.y, z: p.z }, range: 1 }, { signal, timeoutMs: 4000 });
        for (let i = 0; i < 6 && bot.entities[item.id]; i++) await bot.waitForTicks(2);
      }
    } catch (err) {
      throwIfAborted(signal);
      void err; // a missed item is not worth a failed job
    } finally {
      this.sweeping = false;
    }
  }

  async goto(target: MoveTarget, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MoveResult> {
    if (opts.timeoutMs >= 8000) await this.sweep(opts.signal);
    // A closed door by the destination (a chest inside the storehouse): the route planner cannot work out a
    // door from a distance and searched until its time ran out, so every walk to the store failed. Go to the
    // door, open it by hand, and the rest of the way is plain.
    if (target.kind === 'near' || target.kind === 'reach') {
      const door = this.closedDoorBy(target.pos);
      if (door && this.b.entity.position.distanceTo(door) > 3) {
        await this.walk({ kind: 'near', pos: { x: door.x, y: door.y, z: door.z }, range: 2 }, { signal: opts.signal, timeoutMs: Math.min(opts.timeoutMs, 60_000) });
        if (await this.openWaysOut()) this.opts.log(`opened the door at ${door.x}, ${door.y}, ${door.z} on the way in`);
      }
    }
    // The face of the land is what is kept (the owner's rule): no route digs above ground, and one that has to get
    // from below to the surface takes stairs that are there before it may cut a way of its own. Below, rock is dug freely.
    const below = () => this.underground || (this.b.blockAt(this.b.entity.position)?.skyLight ?? 15) < 4;
    const up = await this.byKnownStairs(target, opts);
    if (up && opts.signal.aborted) return { arrived: false, pos: this.position(), reason: 'timeout' };
    this.mayDig = below();
    let first: MoveResult;
    try { first = await this.walk(target, opts); } finally { this.mayDig = false; }
    if (first.arrived || opts.signal.aborted || first.reason === 'target_gone') return first;
    // Shut in: the route planner does not always see how to open a door or gate. Any closed one within
    // arm's reach is opened by hand and the walk tried once more.
    const waysOpened = await this.openWaysOut();
    if (waysOpened) {
      this.opts.log(`shut in: opened ${waysOpened} door${waysOpened === 1 ? '' : 's'} or gate${waysOpened === 1 ? '' : 's'} by hand and set off again`);
      return this.walk(target, opts);
    }
    // Boxed in by something set down in passing (a crafting table left inside a doorway): take it up and try again.
    const bot0 = this.b;
    if (first.reason === 'no_path') {
      const taken = await this.takeUpWorkBlocks();
      if (taken) {
        this.opts.log(`boxed in: took up ${taken} work block${taken === 1 ? '' : 's'} left in the way and set off again`);
        return this.walk(target, opts);
      }
      // Penned in by a low wall or fence (a flower bed finished round its builder, an animal pen): one piece
      // is lifted out, the actor steps through, and the piece is put back.
      const gap = await this.liftBarrier();
      if (gap) {
        this.opts.log(`penned in: lifted a ${gap.name} at ${gap.pos.x}, ${gap.pos.y}, ${gap.pos.z} to get out`);
        const out = await this.walk({ kind: 'xz', x: gap.pos.x + (gap.pos.x - Math.floor(bot0.entity.position.x)) * 2 + 0.5, z: gap.pos.z + (gap.pos.z - Math.floor(bot0.entity.position.z)) * 2 + 0.5, range: 1 }, { signal: opts.signal, timeoutMs: 15_000 });
        const back = await this.putBack(gap);
        this.opts.log(back ? `put the ${gap.name} back` : `could NOT put the ${gap.name} back at ${gap.pos.x}, ${gap.pos.y}, ${gap.pos.z}: a gap is left there`);
        void out;
        return this.walk(target, opts);
      }
    }
    if (first.reason === 'no_path') {
      // Perched on a pillar of loose blocks (what is left of a climb): come down through it, a block at a time.
      const lowered = await this.comeDownPillar(opts.signal);
      if (lowered) {
        this.opts.log(`perched on a pillar: dug down ${lowered} block${lowered === 1 ? '' : 's'} of it and set off again`);
        return this.walk(target, opts);
      }
      // Buried, with no way the planner can find: cut steps up to daylight by hand or pick.
      const risen = await this.cutWayUp(opts.signal);
      if (risen) {
        this.opts.log(`buried with no way out: cut ${risen} steps up towards daylight and set off again`);
        return this.walk(target, opts);
      }
    }
    // Stranded on a height: a new arrival wakes on the highest block at the world's spawn, which is a
    // village roof, and the usual limit on drops leaves it no way down (nothing built may be dug or
    // built on). A fall is accepted that hurts but leaves at least five health: the damage is the
    // distance fallen less three.
    const bot = this.b;
    const moves: any = bot.pathfinder.movements;
    const usual = moves.maxDropDown;
    // Only under the open sky and in good health: below ground the same leap goes into ravines, and taken
    // again and again by an actor already hurt it was the commonest way to die.
    const underSky = (bot.blockAt(bot.entity.position)?.skyLight ?? 0) >= 12;
    const most = underSky ? Math.min(6, Math.floor(bot.health) - 8) : usual;
    if (first.reason !== 'no_path' || most <= usual) return first;
    moves.maxDropDown = most;
    try { return await this.walk(target, opts); } finally { moves.maxDropDown = usual; }
  }

  /** Digs up crafting tables, furnaces and scaffolding within two blocks at foot or head height. Returns how many. */
  private async takeUpWorkBlocks(): Promise<number> {
    const bot = this.b;
    const here = bot.entity.position.floored();
    let taken = 0;
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = 0; dy <= 1; dy++) {
      const block = bot.blockAt(here.offset(dx, dy, dz));
      if (!block || !/^(crafting_table|furnace|scaffolding)$/.test(block.name) || !bot.canDigBlock(block)) continue;
      try {
        const tool = bot.pathfinder.bestHarvestTool(block);
        if (tool) await bot.equip(tool, 'hand');
        await bot.dig(block);
        taken += 1;
      } catch { /* out of reach after all */ }
    }
    if (taken) await bot.waitForTicks(10);
    return taken;
  }

  /** Digs out one piece of low wall or fence beside the actor, at foot height, and picks it up. Null when there is none. */
  private async liftBarrier(): Promise<{ pos: Vec3; name: string } | null> {
    const bot = this.b;
    const here = bot.entity.position.floored();
    for (const dy of [0, -1]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const block = bot.blockAt(here.offset(dx, dy, dz));
      if (!block || !/_wall$|_fence$/.test(block.name) || !bot.canDigBlock(block)) continue;
      // Only a barrier with open ground beyond it is a way out.
      const beyond = bot.blockAt(here.offset(dx * 2, 0, dz * 2));
      if (!beyond || beyond.boundingBox === 'block') continue;
      try {
        const tool = bot.pathfinder.bestHarvestTool(block);
        if (tool) await bot.equip(tool, 'hand');
        await bot.dig(block);
        await bot.waitForTicks(6);
        return { pos: block.position.clone(), name: block.name };
      } catch { /* try the next side */ }
    }
    return null;
  }

  /** Sets a lifted barrier piece back where it stood. True when it is there again. */
  private async putBack(gap: { pos: Vec3; name: string }): Promise<boolean> {
    const bot = this.b;
    try {
      await bot.waitForTicks(10);
      const item = bot.inventory.items().find((i) => i.name === gap.name);
      const under = bot.blockAt(gap.pos.offset(0, -1, 0));
      if (!item || !under || under.boundingBox !== 'block') return false;
      if (bot.entity.position.distanceTo(gap.pos.offset(0.5, 0, 0.5)) < 1.2) return false; // still standing in the gap
      await bot.equip(item, 'hand');
      await bot.lookAt(gap.pos.offset(0.5, 0.5, 0.5), true);
      await bot.placeBlock(under, vec3(0, 1, 0));
      return bot.blockAt(gap.pos)?.name === gap.name;
    } catch {
      return bot.blockAt(gap.pos)?.name === gap.name;
    }
  }

  /** Digs the block underfoot while it is a loose block standing clear on at least three sides. Returns how many were dug. */
  private async comeDownPillar(signal: AbortSignal): Promise<number> {
    const bot = this.b;
    let dug = 0;
    for (let n = 0; n < 24; n++) {
      throwIfAborted(signal);
      const feet = bot.entity.position.floored();
      const under = bot.blockAt(feet.offset(0, -1, 0));
      if (!under || !/^(cobblestone|cobbled_deepslate|dirt|netherrack|gravel|sand)$/.test(under.name)) break;
      const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => bot.blockAt(feet.offset(dx!, -1, dz!))?.boundingBox !== 'block').length;
      if (open < 3) break;
      // Not over a long drop: the block below that must be there to land on.
      const landing = bot.blockAt(feet.offset(0, -2, 0));
      if (!landing || landing.boundingBox !== 'block') break;
      try {
        const tool = bot.pathfinder.bestHarvestTool(under);
        if (tool) await bot.equip(tool, 'hand');
        await bot.dig(under);
        await bot.waitForTicks(8);
        dug += 1;
      } catch { break; }
    }
    return dug;
  }

  /**
   * Cuts rising steps from where the actor stands until open sky is overhead: each step clears the two
   * blocks ahead-and-up and the one above the head, then steps up. Only when the actor stands in the
   * dark with rock all round, and never into water or lava. Returns how many steps were cut.
   */
  async climbOut(signal: AbortSignal): Promise<number> {
    this.b.pathfinder.setGoal(null);
    return this.cutWayUp(signal, true);
  }

  private async cutWayUp(signal: AbortSignal, forced = false): Promise<number> {
    const bot = this.b;
    const at = bot.entity.position.floored();
    const start = bot.blockAt(at);
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
    const solid = (v: Vec3) => bot.blockAt(v)?.boundingBox === 'block';
    // Only when the actor is truly shut in: the ground it can walk to from here, stepping up one and down three,
    // is a handful of squares. On a staircase, in a tunnel or on open ground there is far more, and nothing is cut.
    const seen = new Set<string>([at.toString()]);
    const queue: Vec3[] = [at];
    while (queue.length && seen.size < 14) {
      const here = queue.pop()!;
      for (const [dx, dz] of dirs) for (const dy of [1, 0, -1, -2, -3]) {
        const next = here.offset(dx, dy, dz);
        if (seen.has(next.toString())) continue;
        // A square to stand on: floor beneath, two clear above it, and headroom over the present square when stepping up.
        if (!solid(next.offset(0, -1, 0)) || solid(next) || solid(next.offset(0, 1, 0))) continue;
        if (dy === 1 && solid(here.offset(0, 2, 0))) continue;
        if (dy < 0 && solid(here.offset(dx, 1, dz))) continue;
        seen.add(next.toString());
        queue.push(next);
        break;
      }
    }
    // A roomy cave is not being shut in: whoever is lost in one makes for known stairs first (the worker's stuck
    // reflex), and cuts only when there are none (forced).
    if (!start || (!forced && seen.size >= 14)) return 0;
    const wet = (name: string | undefined) => name === 'water' || name === 'lava';
    // Only the land itself is cut: never a floor, a roof or a wall somebody made.
    const natural = (name: string) => NATURAL_TERRAIN.test(name) || name.endsWith('_leaves') || name.endsWith('_ore');
    let steps = 0;
    let heading = 0;
    let turns = 0;
    // A few steps at a time: the walk is tried again after each stretch, and the cutting carries on if it still fails.
    while (steps < 8 && turns < 4) {
      throwIfAborted(signal);
      const feet = bot.entity.position.floored();
      const [dx, dz] = dirs[heading]!;
      const cells = [feet.offset(0, 2, 0), feet.offset(dx, 1, dz), feet.offset(dx, 2, dz)];
      const around = [...cells, feet.offset(dx, 3, dz), feet.offset(dx * 2, 1, dz * 2), feet.offset(dx * 2, 2, dz * 2)];
      if (around.some((c) => wet(bot.blockAt(c)?.name)) || cells.some((c) => { const b = bot.blockAt(c); return !b || (b.boundingBox === 'block' && (!b.diggable || !natural(b.name))); })
        // Loose gravel or sand overhead comes down on whoever digs under it.
        || cells.some((c) => /^(gravel|sand|red_sand)$/.test(bot.blockAt(c)?.name ?? '') || /^(gravel|sand|red_sand)$/.test(bot.blockAt(c.offset(0, 1, 0))?.name ?? ''))) {
        heading = (heading + 1) % 4;
        turns += 1;
        continue;
      }
      try {
        for (const c of cells) {
          const block = bot.blockAt(c);
          if (!block || block.boundingBox !== 'block') continue;
          const tool = bot.pathfinder.bestHarvestTool(block);
          if (tool) await bot.equip(tool, 'hand');
          await bot.dig(block);
        }
        // Up onto the step: forward and a jump.
        await bot.lookAt(feet.offset(dx + 0.5, 1.5, dz + 0.5), true);
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        await bot.waitForTicks(12);
        bot.clearControlStates();
        await bot.waitForTicks(4);
      } catch { bot.clearControlStates(); break; }
      if (bot.entity.position.floored().y > feet.y) { steps += 1; turns = 0; } else { heading = (heading + 1) % 4; turns += 1; }
    }
    return steps;
  }

  /** Takes known stairs when the destination lies well above or below. True when the actor came out at the other end. */
  private async byKnownStairs(target: MoveTarget, opts: { signal: AbortSignal; timeoutMs: number }): Promise<boolean> {
    const bot = this.b;
    const me = this.position();
    const dark = (bot.blockAt(bot.entity.position)?.skyLight ?? 15) < 4;
    const pos = target.kind === 'near' || target.kind === 'reach' ? target.pos : null;
    const rise = pos ? pos.y - me.y : target.kind === 'xz' && dark && !this.underground ? Infinity : 0;
    if (Math.abs(rise) <= 12) return false;
    // Stairs are for going below or coming up from it, not for a walk over hills.
    if (rise > 0 && !dark) return false;
    if (rise < 0 && ((bot.blockAt(toVec3({ x: Math.floor(pos!.x), y: Math.floor(pos!.y), z: Math.floor(pos!.z) }))?.skyLight ?? 0) >= 4)) return false;
    const away = (p: Vec) => Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z);
    const from = (line: Vec[]) => line.reduce((best, p, i) => (away(p) < away(line[best]!) ? i : best), 0);
    const end = (line: Vec[]) => (rise > 0 ? line[0]! : line.at(-1)!);
    const fits = this.stairs.filter((line) => line.length > 1 && away(line[from(line)]!) <= 64
      && (rise > 0 ? line[0]!.y > me.y + 6 : line.at(-1)!.y < me.y - 6)
      && (!pos || Math.abs(end(line).y - pos.y) < Math.abs(rise)));
    const line = fits.sort((a, b) => away(a[from(a)]!) - away(b[from(b)]!))[0];
    if (!line) return false;
    const i = from(line);
    const points = rise > 0 ? line.slice(0, i + 1).reverse() : line.slice(i);
    for (const p of points) {
      if (opts.signal.aborted) return false;
      if (!(await this.walk({ kind: 'near', pos: p, range: 2 }, { signal: opts.signal, timeoutMs: 60_000 })).arrived) return false;
      if (pos && rise < 0 && this.position().y <= pos.y + 2) break;
    }
    this.opts.log(`took the known stairs ${rise > 0 ? 'up' : 'down'} by ${line[0]!.x}, ${line[0]!.y}, ${line[0]!.z} rather than dig`);
    return true;
  }

  /** Opens every closed door and gate within arm's reach. Returns how many were opened. */
  /** A closed door within a few blocks of a spot, if the spot is in view. */
  private closedDoorBy(pos: Vec): Vec3 | null {
    const bot = this.b;
    const centre = toVec3({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
    for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = -2; dy <= 2; dy++) {
      const block: any = bot.blockAt(centre.offset(dx, dy, dz));
      if (!block || !this.doorIds.has(block.type)) continue;
      const state = block.getProperties();
      if (state.open === true || state.half === 'upper') continue;
      return block.position;
    }
    return null;
  }

  private async openWaysOut(): Promise<number> {
    const bot = this.b;
    const here = bot.entity.position.floored();
    let opened = 0;
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const block: any = bot.blockAt(here.offset(dx, dy, dz));
      if (!block || !(this.doorIds.has(block.type) || this.gateIds.has(block.type))) continue;
      const state = block.getProperties();
      if (state.open === true || state.half === 'upper') continue;
      try { await bot.activateBlock(block); await bot.waitForTicks(3); opened += 1; } catch { /* locked or out of reach */ }
    }
    return opened;
  }

  private async walk(target: MoveTarget, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MoveResult> {
    const bot = this.b;
    throwIfAborted(opts.signal);
    // Standing in a closed doorway, the door panel blocks the way even though the path looks free: open it first.
    const feet = bot.blockAt(bot.entity.position.floored());
    if (feet && (this.doorIds.has(feet.type) || this.gateIds.has(feet.type)) && feet.getProperties().open !== true) {
      try { await bot.activateBlock(feet); await bot.waitForTicks(4); } catch { /* the walk below will report it */ }
    }
    let goal;
    if (target.kind === 'near') {
      goal = new goals.GoalNear(target.pos.x, target.pos.y, target.pos.z, target.range);
    } else if (target.kind === 'xz') {
      goal = new goals.GoalNearXZ(target.x, target.z, target.range);
    } else if (target.kind === 'reach') {
      goal = new goals.GoalLookAtBlock(toVec3(target.pos), bot.world, { reach: REACH - 0.5 });
    } else {
      const entity = bot.entities[target.id];
      if (!entity) return { arrived: false, pos: this.position(), reason: 'target_gone' };
      goal = new goals.GoalFollow(entity, target.range);
    }

    let timedOut = false;
    let stalled = false;
    let stallState = '';
    const cancel = () => { bot.pathfinder.setGoal(null); bot.clearControlStates(); };
    const timer = setTimeout(() => { timedOut = true; cancel(); }, opts.timeoutMs);
    // Standing quite still for ten seconds without digging is not walking: the planner has a route it
    // cannot follow (a perch, a gap, a block it will not break). Say so, and let the escapes have a turn.
    let lastSpot = bot.entity.position.clone();
    let stillSince = Date.now();
    const watch = setInterval(() => {
      const here = bot.entity.position;
      // Standing still while the route is still being worked out is thinking, not a stall.
      if (here.distanceTo(lastSpot) > 0.25 || (bot as any).targetDigBlock) { lastSpot = here.clone(); stillSince = Date.now(); return; }
      // With a route in hand, ten seconds without a step is a stall. With none yet, the planner is given three
      // searches' worth of time: past that it is going round in circles (a destination it cannot reach).
      if (Date.now() - stillSince >= (bot.pathfinder.isMoving() ? STALL_MS : PLANNING_MS)) {
        stalled = true;
        stallState = bot.pathfinder.isMoving() ? `route follower ${bot.pathfinder.isMining() ? 'was waiting on a dig that never finished' : 'had nothing in hand'}, ${bot.entity.onGround ? 'on the ground' : 'not on the ground'}` : 'no route was found in forty seconds of searching';
        cancel();
        // The route follower can be left waiting for ever on a dig or a change of tool the server never
        // answered; it only lets go when told the dig is over. Without this the actor stands still on
        // open ground through every later walk until its process is restarted.
        bot.stopDigging();
        (bot as any).emit('diggingAborted', null);
      }
    }, 2000);
    opts.signal.addEventListener('abort', cancel, { once: true });
    try {
      await bot.pathfinder.goto(goal);
      // The library also resolves when it cannot find even a first step, so confirm the goal was met.
      if (target.kind !== 'entity' && !goal.isEnd(bot.entity.position.floored() as any)) {
        return { arrived: false, pos: this.position(), reason: 'no_path', detail: 'no way to take even one step toward the destination from here (boxed in by water, a drop, or blocks that may not be dug)' };
      }
      return { arrived: true, pos: this.position() };
    } catch (err) {
      throwIfAborted(opts.signal);
      const detail = `${(err as Error).name}: ${(err as Error).message}`;
      if (stalled) return { arrived: false, pos: this.position(), reason: 'no_path', detail: `stood still for ten seconds with a route planned but no way to follow it (${stallState})` };
      const reason = timedOut ? 'timeout' : /no ?path/i.test(detail) ? 'no_path' : 'error';
      return { arrived: false, pos: this.position(), reason, detail };
    } finally {
      clearTimeout(timer);
      clearInterval(watch);
      opts.signal.removeEventListener('abort', cancel);
    }
  }

  async runAway(from: Vec, ms: number, signal: AbortSignal): Promise<void> {
    const bot = this.b;
    throwIfAborted(signal);
    bot.pathfinder.setGoal(null);
    const me = bot.entity.position;
    try {
      await bot.look(Math.atan2(-(me.x - from.x), -(me.z - from.z)), 0, true);
      for (const control of ['forward', 'sprint', 'jump'] as const) bot.setControlState(control, true);
      await new Promise((resolve) => setTimeout(resolve, ms));
    } finally {
      bot.clearControlStates();
    }
  }

  cavesAreFine(on: boolean): void {
    this.underground = on;
    const moves: any = this.bot?.pathfinder?.movements;
    if (moves) moves.scafoldingBlocks = on || this.scaffoldOk ? this.scaffoldIds : [];
  }

  setScaffolding(on: boolean): void {
    this.scaffoldOk = on;
    const moves: any = this.bot?.pathfinder?.movements;
    if (!moves) return;
    moves.scafoldingBlocks = on || this.underground ? this.scaffoldIds : [];
    moves.allow1by1towers = on;
  }

  heldBy(entityId: number): string | null {
    const e: any = this.bot?.entities[entityId];
    return (e?.heldItem ?? e?.equipment?.[0])?.name ?? null;
  }

  online(): string[] {
    return Object.keys(this.bot?.players ?? {}).filter((n) => n !== this.username);
  }

  async punch(entityId: number, blows: number, signal: AbortSignal): Promise<number> {
    const bot = this.b;
    let landed = 0;
    try { await bot.unequip('hand'); } catch { /* a full pack: whatever is held is held */ }
    if (bot.heldItem && /sword|axe|pickaxe|shovel|hoe/.test(bot.heldItem.name)) return 0; // never with a weapon
    for (let i = 0; i < blows * 3 && landed < blows; i++) {
      throwIfAborted(signal);
      const e = bot.entities[entityId];
      if (!e) return landed;
      if (e.position.distanceTo(bot.entity.position) > 3) { await this.walk({ kind: 'entity', id: entityId, range: 2 }, { signal, timeoutMs: 4000 }); continue; }
      await bot.lookAt(e.position.offset(0, 1.4, 0), true);
      bot.attack(e);
      landed += 1;
      await bot.waitForTicks(14);
    }
    return landed;
  }

  async surface(ms: number, signal: AbortSignal): Promise<void> {
    const bot = this.b;
    throwIfAborted(signal);
    bot.pathfinder.setGoal(null);
    try {
      bot.setControlState('jump', true); // in water, jumping is swimming up
      await new Promise((resolve) => setTimeout(resolve, ms));
    } finally {
      bot.clearControlStates();
    }
  }

  stopMovement(): void {
    if (!this.bot) return;
    this.bot.pathfinder.setGoal(null);
    this.bot.clearControlStates();
    try { this.bot.stopDigging(); } catch { /* not digging */ }
  }

  // ---- world actions

  /**
   * Waits until the server's view of the inventory has arrived. On 26.3 the server answers each
   * craft or container click sequence with a full resync; acting before it lands gets the next
   * clicks rejected and can lose items.
   */
  private async settleInventory(): Promise<void> {
    const bot = this.b;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); bot._client.removeListener('window_items', done); resolve(); };
      const timer = setTimeout(done, 1500);
      bot._client.once('window_items', done);
    });
    await bot.waitForTicks(3);
  }

  async dig(pos: Vec, signal: AbortSignal): Promise<DigResult> {
    const bot = this.b;
    throwIfAborted(signal);
    const at = toVec3(pos);
    const block = bot.blockAt(at);
    if (!block) return { dug: false, block: 'unloaded', reason: 'out_of_reach' };
    if (block.name === 'air' || block.name === 'cave_air') return { dug: true, block: 'air' };
    if (!block.diggable) return { dug: false, block: block.name, reason: 'unbreakable' };
    if (!bot.canDigBlock(block)) return { dug: false, block: block.name, reason: 'out_of_reach' };

    const tool = bot.pathfinder.bestHarvestTool(block);
    if (tool) await bot.equip(tool, 'hand');
    if (block.harvestTools && !(bot.heldItem && block.harvestTools[bot.heldItem.type])) {
      const needs = Object.keys(block.harvestTools).map((id) => bot.registry.items[Number(id)]?.name ?? id);
      return { dug: false, block: block.name, reason: 'missing_tool', needs_tool: needs };
    }

    const stop = () => { try { bot.stopDigging(); } catch { /* already stopped */ } };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await bot.dig(block, true);
    } catch (err) {
      throwIfAborted(signal);
      return { dug: false, block: block.name, reason: 'error', detail: (err as Error).message };
    } finally {
      signal.removeEventListener('abort', stop);
    }
    const after = bot.blockAt(at);
    return after && after.name === block.name
      ? { dug: false, block: block.name, reason: 'error', detail: 'block still present after digging' }
      : { dug: true, block: block.name };
  }

  async collectDrops(opts: { radius: number; signal: AbortSignal; timeoutMs: number }): Promise<void> {
    const bot = this.b;
    const deadline = Date.now() + opts.timeoutMs;
    const tried = new Set<number>();
    const nearest = () => Object.values(bot.entities)
      .filter((e) => e.name === 'item' && !tried.has(e.id) && e.position.distanceTo(bot.entity.position) <= opts.radius)
      .sort((a, c) => a.position.distanceTo(bot.entity.position) - c.position.distanceTo(bot.entity.position))[0];
    // A broken block's drop appears a few ticks later and may still be falling.
    for (let i = 0; i < 10 && !nearest(); i++) await bot.waitForTicks(2);
    for (;;) {
      throwIfAborted(opts.signal);
      const drop = nearest();
      if (!drop || Date.now() >= deadline) return;
      tried.add(drop.id);
      await this.goto({ kind: 'near', pos: drop.position, range: 0.7 }, { signal: opts.signal, timeoutMs: Math.max(deadline - Date.now(), 1000) });
      // Fresh drops cannot be picked up for half a second; wait for the item to leave the world.
      for (let i = 0; i < 15 && bot.entities[drop.id]; i++) await bot.waitForTicks(2);
    }
  }

  async place(item: string, pos: Vec, signal: AbortSignal): Promise<PlaceResult> {
    const bot = this.b;
    throwIfAborted(signal);
    const at = toVec3(pos);
    const target = bot.blockAt(at);
    if (!target) return { placed: false, now: 'unloaded', reason: 'out_of_reach' };
    const becomes = PLANTED_AS[item] ?? item;
    if (target.name === becomes) return { placed: true, already: true, now: target.name };
    if (target.boundingBox === 'block') return { placed: false, now: target.name, reason: 'occupied' };
    const stack = bot.inventory.items().find((i) => i.name === item);
    if (!stack) return { placed: false, now: target.name, reason: 'no_item' };
    if (bot.entity.position.distanceTo(at.offset(0.5, 0.5, 0.5)) > REACH + 1) return { placed: false, now: target.name, reason: 'out_of_reach' };

    const feet = bot.entity.position.floored();
    if ((feet.equals(at) || feet.offset(0, 1, 0).equals(at))) {
      return { placed: false, now: target.name, reason: 'occupied', detail: 'the actor is standing in the target position' };
    }
    // A block is placed against an existing solid neighbour; prefer the one below.
    const support = NEIGHBORS.map(([dx, dy, dz]) => ({ ref: bot.blockAt(at.offset(dx, dy, dz)), face: vec3(-dx, -dy, -dz) }))
      .filter((s) => s.ref !== null && s.ref.boundingBox === 'block')
      // Clicking a door, chest or similar block uses it and places nothing: attach to plain blocks first.
      .sort((a, c) => Number(USABLE.test(a.ref!.name)) - Number(USABLE.test(c.ref!.name)))[0];
    if (!support?.ref) return { placed: false, now: target.name, reason: 'no_support' };
    const sneak = USABLE.test(support.ref.name);

    let detail: string | undefined;
    try {
      await bot.equip(stack, 'hand');
      // Sneaking places against a usable block where a plain click would open it.
      if (sneak) { bot.setControlState('sneak', true); await bot.waitForTicks(2); }
      this.settingBlock = true;
      await bot.placeBlock(support.ref, support.face);
    } catch (err) {
      throwIfAborted(signal);
      detail = (err as Error).message; // placeBlock can time out even when the block landed; observe below
    } finally {
      this.settingBlock = false;
      if (sneak) bot.setControlState('sneak', false);
    }
    const now = bot.blockAt(at)?.name ?? 'unloaded';
    return now === becomes ? { placed: true, now } : { placed: false, now, reason: 'error', detail };
  }

  async craft(item: string, times: number, table: Vec | null, signal: AbortSignal): Promise<CraftResult> {
    const bot = this.b;
    throwIfAborted(signal);
    const def = bot.registry.itemsByName[item];
    if (!def) return { crafted: 0, reason: 'no_recipe', detail: `unknown item ${item}` };
    const tableBlock = table ? bot.blockAt(toVec3(table)) : null;
    if (table && tableBlock?.name !== 'crafting_table') {
      return { crafted: 0, reason: 'needs_table', detail: `no crafting table at ${table.x},${table.y},${table.z} (found ${tableBlock?.name ?? 'unloaded'})` };
    }
    const usable = bot.recipesFor(def.id, null, 1, tableBlock);
    if (!usable.length) {
      if (!bot.recipesAll(def.id, null, true).length) return { crafted: 0, reason: 'no_recipe' };
      if (!tableBlock && !bot.recipesAll(def.id, null, false).length) return { crafted: 0, reason: 'needs_table' };
      // Say what the library itself counts as missing for the recipe that comes closest.
      const shortfalls = bot.recipesAll(def.id, null, tableBlock ?? false).map((r: any) => (r.delta as { id: number; metadata: number | null; count: number }[])
        .filter((d) => d.count < 0 && bot.inventory.count(d.id, d.metadata) < -d.count)
        .map((d) => `${-d.count - bot.inventory.count(d.id, d.metadata)} ${bot.registry.items[d.id]?.name ?? d.id}${d.metadata ? ` (variant ${d.metadata})` : ''}`));
      const closest = shortfalls.sort((x, y) => x.length - y.length)[0];
      return { crafted: 0, reason: 'missing_ingredients', detail: closest ? `short of ${closest.join(', ') || 'nothing countable'} (${shortfalls.length} recipe variants checked)` : 'the game lists no recipe variant for this' };
    }
    const before = this.inventory()[item] ?? 0;
    let failure: string | undefined;
    try {
      // One craft per call to the library, each followed by a settle, keeps the click stream valid.
      for (let i = 0; i < times; i++) {
        throwIfAborted(signal);
        await bot.craft(usable[0]!, 1, tableBlock ?? undefined);
        await this.settleInventory();
      }
    } catch (err) {
      throwIfAborted(signal);
      failure = (err as Error).message;
      await this.settleInventory();
    }
    const crafted = (this.inventory()[item] ?? 0) - before;
    return failure ? { crafted, reason: 'error', detail: failure } : { crafted };
  }

  async openContainer(pos: Vec, signal: AbortSignal): Promise<ContainerSession> {
    const bot = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(pos));
    if (!block) throw new Error(`no loaded block at ${pos.x},${pos.y},${pos.z}`);
    const win: any = await bot.openContainer(block);
    const contents = () => tally(win.containerItems());
    const move = async (direction: 'deposit' | 'withdraw', item: string, count: number) => {
      const def = bot.registry.itemsByName[item];
      if (!def) return 0;
      const before = contents()[item] ?? 0;
      try {
        await win[direction](def.id, null, count);
      } catch { /* partial moves are measured below */ }
      await bot.waitForTicks(6);
      const delta = (contents()[item] ?? 0) - before;
      return direction === 'deposit' ? delta : -delta;
    };
    return {
      contents,
      free_slots: () => win.inventoryStart - win.containerItems().length,
      deposit: (item, count) => move('deposit', item, count),
      withdraw: (item, count) => move('withdraw', item, count),
      close: () => win.close(),
    };
  }

  async useBlock(pos: Vec, signal: AbortSignal, withItem?: string): Promise<BlockInfo | null> {
    const bot = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(pos));
    if (!block || bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > REACH + 1) return this.blockAt(pos);
    try {
      if (withItem) {
        const stack = bot.inventory.items().find((i) => i.name === withItem);
        if (!stack) return this.blockAt(pos);
        await bot.equip(stack, 'hand');
      }
      await bot.activateBlock(block);
      await bot.waitForTicks(3);
    } catch { /* the observed state below is the answer */ }
    return this.blockAt(pos);
  }

  async useItem(item: string, at: Vec, signal: AbortSignal): Promise<Record<string, number>> {
    const bot = this.b;
    throwIfAborted(signal);
    const stack = bot.inventory.items().find((i) => i.name === item);
    if (!stack) return this.inventory();
    try {
      await bot.equip(stack, 'hand');
      await bot.lookAt(toVec3(at), true);
      await bot.waitForTicks(2);
      bot.activateItem();
      await bot.waitForTicks(6);
      bot.deactivateItem();
      await bot.waitForTicks(2);
    } catch { /* the inventory below is the answer */ }
    return this.inventory();
  }

  async hold(item: string | null): Promise<boolean> {
    const bot = this.b;
    try {
      if (item === null) { await bot.unequip('hand'); return bot.heldItem === null; }
      const stack = bot.inventory.items().find((i) => i.name === item);
      if (!stack) return false;
      await bot.equip(stack, 'hand');
      return bot.heldItem?.name === item;
    } catch {
      return false;
    }
  }

  async useOnEntity(entityId: number, item: string): Promise<boolean> {
    const bot = this.b;
    const entity = bot.entities[entityId];
    if (!entity || !(await this.hold(item))) return false;
    try {
      await bot.lookAt(entity.position.offset(0, (entity.height ?? 1) * 0.6, 0), true);
      await (bot as any).activateEntity(entity);
      return true;
    } catch {
      return false;
    }
  }

  townWorks(): { x: number; z: number }[] {
    return this.works;
  }

  treadLightlyIn(area: { minX: number; maxX: number; minZ: number; maxZ: number } | null, heart: { x: number; z: number } | null = null, works: { x: number; z: number }[] = []): void {
    this.works = works;
    this.lightly = area;
    this.heart = heart;
  }

  avoid(spots: { x: number; z: number }[]): void {
    this.fallSites = spots;
  }

  useStairs(lines: Vec[][]): void {
    this.stairs = lines;
  }

  hazards(): { x: number; z: number }[] {
    return this.fallSites;
  }

  townHeart(): { x: number; z: number } | null {
    return this.heart;
  }

  lightArea(): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
    return this.lightly;
  }

  keepWaysOpen(on: boolean): void {
    this.waysStayOpen = on;
  }

  heard(pattern: RegExp, withinMs: number): string | null {
    const since = Date.now() - withinMs;
    return [...this.gameMessages].reverse().find((m) => m.at >= since && pattern.test(m.text))?.text ?? null;
  }

  async eat(signal: AbortSignal): Promise<{ ate: string | null; food: number }> {
    const bot = this.b;
    throwIfAborted(signal);
    const food = bot.inventory.items()
      .filter((i) => bot.registry.foodsByName[i.name] && !UNSAFE_FOOD.has(i.name))
      .sort((a, c) => bot.registry.foodsByName[c.name]!.foodPoints - bot.registry.foodsByName[a.name]!.foodPoints)[0];
    if (!food) return { ate: null, food: bot.food };
    try {
      await bot.equip(food, 'hand');
      await bot.consume();
    } catch {
      throwIfAborted(signal);
      return { ate: null, food: bot.food };
    }
    return { ate: food.name, food: bot.food };
  }

  async toss(item: string, count: number, toward: Vec | null, signal: AbortSignal): Promise<number> {
    const bot = this.b;
    throwIfAborted(signal);
    const def = bot.registry.itemsByName[item];
    const before = this.inventory()[item] ?? 0;
    if (!def || before === 0) return 0;
    try {
      if (toward) await bot.lookAt(toVec3(toward).offset(0, 1.2, 0), true);
      const mine = (e: any) => { if (e.name === 'item' && e.position.distanceTo(bot.entity.position) <= 3) this.leaveItems.add(e.id); };
      bot.on('entitySpawn', mine);
      setTimeout(() => bot.removeListener('entitySpawn', mine), 2000).unref();
      await bot.toss(def.id, null, Math.min(count, before));
      await this.settleInventory();
    } catch { /* measured below */ }
    return before - (this.inventory()[item] ?? 0);
  }

  async sleep(bed: Vec, signal: AbortSignal): Promise<{ sleeping: boolean; reason?: string }> {
    const bot = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(bed));
    if (!block || !block.name.endsWith('_bed')) return { sleeping: false, reason: `no bed at that position (found ${block?.name ?? 'nothing loaded'})` };
    try {
      await bot.sleep(block);
      return { sleeping: true };
    } catch (err) {
      throwIfAborted(signal);
      return { sleeping: bot.isSleeping, reason: (err as Error).message };
    }
  }

  bodyState(): Record<string, unknown> {
    const bot: any = this.bot;
    if (!bot?.entity) return { connected: false };
    const e = bot.entity;
    const at = e.position;
    const name = (dy: number) => bot.blockAt(at.offset(0, dy, 0))?.name ?? null;
    return {
      pos: { x: at.x, y: at.y, z: at.z }, velocity: { x: e.velocity.x, y: e.velocity.y, z: e.velocity.z }, on_ground: e.onGround,
      in_block: name(0), head_block: name(1), under_block: name(-1), in_web: e.isInWeb ?? null, in_water: e.isInWater ?? null,
      mounted_on: bot.vehicle ? (bot.vehicle.name ?? bot.vehicle.displayName ?? 'something') : null, sleeping: bot.isSleeping,
      physics_enabled: bot.physicsEnabled, effects: Object.keys(e.effects ?? {}), game_mode: bot.game?.gameMode,
      controls: Object.fromEntries(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].map((c) => [c, bot.getControlState(c)])),
      route: { moving: bot.pathfinder?.isMoving?.(), digging: bot.pathfinder?.isMining?.(), building: bot.pathfinder?.isBuilding?.(), has_goal: Boolean(bot.pathfinder?.goal) },
      dig_target: bot.targetDigBlock ? bot.targetDigBlock.name : null, held: bot.heldItem?.name ?? null, using_item: bot.usingHeldItem ?? null,
    };
  }

  columnTop(x: number, z: number, open: (name: string) => boolean): number | null {
    const key = `${x},${z}`;
    const known = this.tops.get(key);
    if (known !== undefined) return known;
    const bot = this.b;
    let top: number | null = null;
    for (let y = 319; y >= -64; y--) {
      const block = bot.blockAt(vec3(x, y, z), false);
      if (!block) return null; // not loaded: nothing is remembered
      if (!open(block.name)) { top = y; break; }
    }
    if (this.tops.size > 60_000) this.tops.clear();
    this.tops.set(key, top);
    return top;
  }

  async writeSign(pos: Vec, lines: string[], signal: AbortSignal): Promise<boolean> {
    const bot: any = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(pos));
    if (!block?.name.endsWith('_sign')) return false;
    const words = () => ((bot.blockAt(toVec3(pos))?.getSignText?.() ?? []) as string[]).join(' ').replace(/\s+/g, ' ').trim();
    const wanted = lines.join(' ').replace(/\s+/g, ' ').trim();
    if (words() === wanted) return true;
    try {
      // A sign just set is open for its writer already; one that stood before is opened by using it.
      for (let round = 0; round < 2; round++) {
        if (round) { await bot.activateBlock(block); await bot.waitForTicks(6); }
        bot.updateSign(block, lines.slice(0, 4).join('\n'));
        await bot.waitForTicks(12);
        if (words() === wanted) return true;
      }
    } catch { /* what the sign now says is what counts */ }
    return words() === wanted;
  }

  lastSearchPartial(): boolean {
    return this.partialSearch;
  }

  isSleeping(): boolean {
    return this.bot?.isSleeping ?? false;
  }

  async wake(): Promise<void> {
    try { if (this.bot?.isSleeping) await this.bot.wake(); } catch { /* already awake */ }
  }

  async collectFurnace(furnace: Vec, signal: AbortSignal): Promise<number> {
    const bot = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(furnace));
    if (!block || !/furnace|smoker/.test(block.name)) return 0;
    let taken = 0;
    let window: any;
    try {
      window = await bot.openFurnace(block);
      taken = window.outputItem()?.count ?? 0;
      if (taken > 0) { await window.takeOutput(); await bot.waitForTicks(4); }
    } catch { taken = 0; }
    try { window?.close(); } catch { /* closed */ }
    await this.settleInventory();
    return taken;
  }

  async smelt(furnace: Vec, input: string, fuel: string, count: number, fuelCount: number, signal: AbortSignal, leave = false): Promise<{ made: number; reason?: string; left?: number }> {
    const bot = this.b;
    throwIfAborted(signal);
    const block = bot.blockAt(toVec3(furnace));
    const inputDef = bot.registry.itemsByName[input];
    const fuelDef = bot.registry.itemsByName[fuel];
    if (!block || !/furnace|smoker/.test(block.name)) return { made: 0, reason: `no furnace at that position (found ${block?.name ?? 'nothing loaded'})` };
    if (!inputDef || !fuelDef) return { made: 0, reason: 'unknown input or fuel item' };
    const total = () => Object.values(this.inventory()).reduce((a, b) => a + b, 0);
    let window: any;
    let reason: string | undefined;
    let made = 0;
    try {
      window = await bot.openFurnace(block);
      const heldBefore = total();
      // Whatever an interrupted job left in the output is taken first, so it neither jams nor miscounts.
      if (window.outputItem()) { await window.takeOutput(); await bot.waitForTicks(4); }
      // So is a different fuel or a different input left in the way: the slot would refuse this job's as "destination full".
      if (window.fuelItem() && window.fuelItem().type !== fuelDef.id) { await window.takeFuel(); await bot.waitForTicks(4); }
      if (window.inputItem() && window.inputItem().type !== inputDef.id) { await window.takeInput(); await bot.waitForTicks(4); }
      await window.putFuel(fuelDef.id, null, fuelCount);
      await bot.waitForTicks(4);
      await window.putInput(inputDef.id, null, count);
      if (leave) {
        // Loaded and left burning: the actor has other work, and comes back for what it makes.
        await bot.waitForTicks(4);
        try { window.close(); } catch { /* closed */ }
        await this.settleInventory();
        return { made: 0, left: count };
      }
      // Ten seconds per item, plus slack. Stop early when the output stops growing for a while.
      const deadline = Date.now() + count * 11_000 + 8_000;
      let last = 0;
      let lastChange = Date.now();
      while (Date.now() < deadline) {
        throwIfAborted(signal);
        const out = window.outputItem()?.count ?? 0;
        if (out !== last) { last = out; lastChange = Date.now(); }
        if (out >= count || Date.now() - lastChange > 25_000) break;
        await bot.waitForTicks(10);
      }
      made = window.outputItem()?.count ?? 0;
      if (made > 0) await window.takeOutput();
      await bot.waitForTicks(4);
      // Unburnt input comes back too, so nothing is left behind in someone's furnace.
      if (window.inputItem()) await window.takeInput();
      void heldBefore;
    } catch (err) {
      if (signal.aborted) { try { window?.close(); } catch { /* closed */ } throw signal.reason; }
      reason = (err as Error).message;
    }
    try { window?.close(); } catch { /* closed */ }
    await this.settleInventory();
    return reason ? { made, reason } : { made };
  }

  async attack(entityId: number): Promise<boolean> {
    const bot = this.b;
    const entity = bot.entities[entityId];
    if (!entity || entity.isValid === false) return false;
    // The server kicks a client that attacks an item, an experience orb or an arrow.
    if (!['player', 'hostile', 'mob', 'animal', 'passive', 'water_creature', 'ambient'].includes(String(entity.type)) || /^(item|experience_orb|arrow|spectral_arrow|trident)$/.test(String(entity.name))) return false;
    if (entity.position.distanceTo(bot.entity.position) > MELEE_REACH) return false;
    const weapon = bot.inventory.items()
      .map((item) => ({ item, rank: weaponRank(item.name) }))
      .filter((w) => w.rank > 0)
      .sort((a, c) => c.rank - a.rank)[0]?.item;
    try {
      if (weapon && bot.heldItem?.type !== weapon.type) await bot.equip(weapon, 'hand');
      await bot.lookAt(entity.position.offset(0, (entity.height ?? 1.6) * 0.7, 0), true);
      bot.attack(entity);
      this.lastHit.set(entityId, Date.now());
      if (this.lastHit.size > 50) this.lastHit.delete(this.lastHit.keys().next().value!);
    } catch {
      return false;
    }
    return true;
  }

  chat(text: string): void {
    this.b.chat(text);
  }
}
