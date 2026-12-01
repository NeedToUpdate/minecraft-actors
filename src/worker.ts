// One actor's runtime: connection, task execution, local controllers and manual stop.
// Everything here works without Claude; the model only starts tasks and reads events.
import { RARE, answerToAsk, mayTake } from './leave.ts';
import type { Leave } from './leave.ts';
import { afterJob } from './vows.ts';
import type { Vow, VowStep } from './vows.ts';
import { ATTACK_PLAYERS_MIN_AGGRESSION, mayScuffle, scuffleRoutine } from './routines/social.ts';
import { signLines } from './routines/signs.ts';
import { topOfColumn, slowWork, timed } from './routines/helpers.ts';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isDark } from './backend/types.ts';
import type { EntityInfo, ExecutionBackend, Vec } from './backend/types.ts';
import { asksToAct, isAddressedTo, isGroupCall, operatorCommand } from './chat.ts';
import { engage, answerToBlow } from './combat.ts';
import type { ActorConfig } from './config.ts';
import { Body, PRIORITY } from './core/body.ts';
import type { Clock, Rng } from './core/clock.ts';
import { systemClock, systemRng } from './core/clock.ts';
import { EventLog } from './core/events.ts';
import { Store } from './core/store.ts';
import { TaskManager } from './core/tasks.ts';
import type { ActorEnv, HomeInfo, TownBuilding, TownMine } from './env.ts';
import { guardBackend } from './env.ts';
import { GameData } from './gamedata.ts';
import { armourPoints, betterToWear, describe, ironClad, nerve, plan } from './gear.ts';
import type { Step } from './gear.ts';
import { basicsMissing, gearStock } from './routines/gear.ts';
import { townBounds } from './routines/town.ts';
import { watered } from './routines/farm.ts';
import { SHARED, chestsIn, isShared } from './routines/home.ts';
import { sharedStock } from './routines/gear.ts';
import { oneStaircase } from './stairs.ts';
import { buildRoutines } from './routines/index.ts';
import { SchematicStore } from './schematic.ts';
import { SOCIAL, Social } from './social.ts';
import type { GoalView, Measure } from './social.ts';
import { survey } from './survey.ts';

export interface WorkerOptions {
  config: ActorConfig;
  dataDir: string;
  backend: ExecutionBackend;
  clock?: Clock;
  rng?: Rng;
  quiet?: boolean;
}

const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;
const LOGIN_GAP_MS = 6_000;      // the server throttles connections from one address closer together than this
const HUNGER_CHECK_MS = 3_000;
const FORAGE_AT_FOOD = 8;          // prototype: hunt unprompted at or below this food level
const FORAGE_MIN_AGGRESSION = -5;  // prototype: characters gentler than this never hunt

// Threat handling. Prototype defaults, to be tuned; none of these are agreed product values.
const CONSUMER_GAP_MS = 150;      // the least time between two passes of one reflex
const THREAT_ENTER_RADIUS = 8;    // a hostile this close starts a response
const THREAT_EXIT_RADIUS = 14;    // the response ends when none is this close (wider, to avoid flip-flopping)
const FLEE_BELOW_AGGRESSION = -4; // actors below this never fight mobs
const THREAD_WATCH_MS = 5000;
const THREAD_HELD_MS = 400;        // longer than this without the event loop turning is reported
const FORGOTTEN_PAUSE_MS = 60_000;  // how long a job paused by request may sit with nothing else running
const DUTY_AFTER_IDLE_MS = 20_000; // long enough for a decision that is on its way to arrive first
const DUTY_REST_MS = 15 * 60_000;   // a duty that could not be done is not tried again before this
const BED_FIRST = -2;               // the place of "claim a bed in the town"
const DROPS_WITHIN = 700;           // blocks: about how far an actor walks in the five minutes dropped items last
const SHUN_WITHIN = 64;              // a death this near a stand of trees makes it one to keep away from
/** Jobs whose digging is part of the work in hand: their holes are looked at when they are done. */
const DIGGING_JOBS = new Set(['build', 'claim_home', 'settle', 'town_build', 'gather', 'farm', 'water_plot', 'water_pool', 'road', 'shelter', 'tidy', 'town_wall']);
const DEFEND_FOR_MS = 8000;  // how long after the last blow an assailant is still answered
const DEFEND_WITHIN = 16;
const FROZEN_AFTER_MS = 3 * 60_000;  // somewhere to go this long without a step is a jammed route follower
const COMMISSION_REMIND_MS = 6 * 60_000; // a commission not yet met is put to the actor again after this
const STORE_NEARLY_FULL = 5;             // free slots in the fullest shared chest at which a bigger store is commissioned
const HOME_GROWS_MS = 90 * 60_000;       // how long after a house is designed its owner is asked for a better one
const OWN_EVERY_MS = 20 * 60_000;        // how often a builder is asked for a piece of its own (a miner half as often)
/** What small talk is about. */
const TALK = ['what they like best in the world', 'what they cannot stand', 'their favourite food', 'a sound or a smell they love or hate', 'which animal they like least', 'the colour they would paint the town', 'what they would build if nobody could stop them', 'the best or worst day they ever had here', 'what they secretly collect', 'what they think of one of your own likes or dislikes', 'what makes a good neighbour or a bad one', 'what they would never eat'];
const GIFTS = /^(dandelion|poppy|.+_tulip|cornflower|allium|azure_bluet|oxeye_daisy|lily_of_the_valley|bread|apple|cooked_.+|torch|.+_sapling|flint|feather|egg|brown_egg|blue_egg|wheat|raw_copper|copper_ingot|lapis_lazuli|redstone|coal|iron_ingot)$/;
/** Too rare, or not to be had by anything the actors can do, to build with. */
const TOO_RARE = ['raw_gold', 'redstone', 'diamond', 'lapis_lazuli', 'emerald', 'netherrack', 'glowstone_dust', 'quartz', 'prismarine_shard', 'string', 'honeycomb'];
// What to build is never decided here (the owner's rule, 2026-12-01): code says that it is time and what a house must
// have to be lived in; what it is and how it looks is thought up by the actor's own Claude, in the moment.
const HOME_BRIEF = (step: number): string => (step === 1
  ? 'You have no home. Think up your own house. To be lived in it needs a door, a chest, a crafting table, and light inside on every floor (or monsters appear in there). Everything else about it is yours to imagine.'
  : `This is to be your house number ${step}, finer than your last. It needs a door, a chest, a crafting table, and light inside on every floor. What it is and how it outdoes the last is yours to imagine.`);
const REFLEX_LIMIT_MS = 2 * 60_000;  // no reflex pass takes this long unless it has hung
const LOST_BELOW_MS = 90_000;    // this long in the dark with no mining job is being lost
const STUCK_AFTER_MS = 6 * 60_000;  // this long on one spot in the dark is being stuck, not working
const LOW_AIR = 10;                 // half a breath left
const UNDERGROUND_JOBS = new Set(['strip_mine', 'armour_up', 'spelunk', 'leave_mine', 'supply_town']);
const KIT_FIRST = -1;               // the place of "get the basic kit" among the standing duties
const HOME_WITHIN = 40;             // blocks beyond the town's outermost homes and works that still count as being in town
const DUTY_AGAIN_MS = 8 * 60_000;   // nor one that was done: the others on the list get their turn
/** Jobs that may hold a chest, furnace or crafting window open: armour is not put on in the middle of one. */
const HANDS_IN_A_WINDOW = new Set(['transfer', 'fetch', 'stash', 'get_food', 'smelt', 'craft', 'give']);
const FLEE_DISTANCE = 18;
/** Mobs that only attack when provoked: leave them alone. */
const NEUTRAL_MOBS = new Set(['enderman', 'zombified_piglin', 'piglin', 'iron_golem', 'spider', 'cave_spider']);
/** Mobs no melee fighter should stand next to. */
const NEVER_MELEE = new Set(['creeper', 'warden', 'ravager']);

/** Shared buildings a town of this size wants, by design name and how many. Prototype list. */
/** The works worth knowing the way to; roads, lamps and ornaments are counted but not listed. */
const TOWN_PLACES = new Set(['town-centre', 'workshop', 'storehouse', 'water-pool', 'animal-pen', 'rail-station', 'watch-cairn']);
/** Only the works that have a job of their own: what to build besides is nobody's plan. */
const TOWN_WANTS: Record<string, number> = { road: 4, 'town-wall': 1 };

/** Something this actor has been told to design and build: issued, judged and built by code; only the design is the model's. */
export interface Commission { id: string; kind: 'storage' | 'home' | 'own' | 'promise'; tier: number; brief: string; min_blocks: number; min_chests: number; issued_at: number; attempts: number }

export class ActorWorker {
  readonly config: ActorConfig;
  readonly store: Store;
  readonly events: EventLog;
  readonly body = new Body();
  readonly tasks: TaskManager<ActorEnv>;
  readonly backend: ExecutionBackend;
  readonly game: GameData;
  readonly clock: Clock;
  private rng: Rng;
  readonly routines;
  readonly schematics: SchematicStore;
  readonly social: Social;
  private logFile: string;
  private townFile: string;
  private idleSince = 0;
  private stuckAt: { pos: Vec; since: number } | null = null;
  private lastCause = '';
  private nextCommissionAt = 0;
  private nextShiftAt = 0;
  private nextRoadAt = 0;

  /** True for a name that is not one of the actors: a person on the server. */
  private isPerson(name: string): boolean {
    return !this.config.actor_names.some((n) => n.toLowerCase() === name.toLowerCase()) && name.toLowerCase() !== this.config.name.toLowerCase();
  }
  private frozenAt: { pos: Vec; since: number } | null = null;
  private nextLeaveAt = 0;
  private nextCoverAt = 0;
  private nextFurnishAt = 0;
  private nextSignsAt = 0;
  private nextSignAt = 0;
  private nextLitterAt = 0;
  private nextScaffoldAt = 0;
  private nextTalkAt = 0;
  private nextPeekAt = 0;
  private nextPackAt = 0;
  private assailant: { name: string; at: number; blows: number } | null = null;
  private nextProjectAt = 0;
  private lastProjectAt = 0;
  private darkSince = 0;
  private nextClimbAt = 0;
  private lastReflexError = '';
  private lastDeath: { pos: Vec; at: number } | null = null;
  private lastFieldsAt = 0;
  private lightAreaAt = 0;
  private dutyNext = 0;
  private dutyRests = new Map<number, number>();
  private lastDuty: { index: number; id: string } | null = null;
  private quiet: boolean;
  private stopped: boolean;
  private deaths = 0;
  private lastHurtAt = 0;
  private shelter = { active: false };
  private shuttingDown = false;
  private reconnectDelay = RECONNECT_MIN_MS;
  private life = new AbortController(); // aborted once, at shutdown
  private control = new AbortController(); // aborts controller actions on manual stop or disconnect

  constructor(opts: WorkerOptions) {
    this.config = opts.config;
    this.clock = opts.clock ?? systemClock;
    this.rng = opts.rng ?? systemRng;
    this.quiet = opts.quiet ?? false;
    mkdirSync(opts.dataDir, { recursive: true });
    this.logFile = path.join(opts.dataDir, 'worker.log');
    this.townFile = path.join(opts.dataDir, '..', '..', 'town.json');
    this.store = new Store(path.join(opts.dataDir, 'state.db'));
    this.events = new EventLog(this.store, this.clock);
    this.stopped = this.store.get('stopped', false);
    this.game = new GameData(this.config.server.version);
    this.social = new Social(this.store, this.clock, this.rng, this.config, (name) => (opts.backend.connected ? opts.backend.playerId(name) : null));
    this.backend = guardBackend(opts.backend, this.config, (l) => this.log(l), {
      count: (kind, what, n, spot) => this.social.count(kind, what, n, spot),
      sawContainer: (pos, contents) => {
        const chest = this.home()?.chest;
        if (chest && chest.x === pos.x && chest.y === pos.y && chest.z === pos.z) this.social.sawOwnChest(contents);
      },
    });
    this.routines = buildRoutines(this.game);
    const scuffle = scuffleRoutine((name) => this.social.opinionOf(name).score);
    this.routines.set(scuffle.name, scuffle as never);
    // Shared designs ship with the project; an actor's own designs live in its data directory.
    this.schematics = new SchematicStore([path.join(opts.dataDir, 'schematics'), path.resolve(import.meta.dirname, '..', 'schematics')], this.game);

    const env: ActorEnv = {
      config: this.config,
      backend: this.backend,
      game: this.game,
      clock: this.clock,
      rng: this.rng,
      log: (l) => this.log(l),
      home: () => this.home(),
      setHome: (home) => this.claimHome(home),
      townHomes: () => this.townHomes(),
      townPlots: () => this.townPlots(),
      claimPlot: (cells) => this.claimPlot(cells),
      woods: () => this.woods(),
      shunnedWoods: () => this.woodsList().filter((w) => w.shunned),
      noteWoods: (at) => this.noteWoods(at),
      appointed: (what) => this.appointed(what),
      appoint: (what, at, by) => this.appoint(what, at, by),
      agreedToFight: () => this.agreedToFight(),
      brawlers: () => Object.entries(this.readShared<Record<string, number>>('town-brawl.json', {})).filter(([, at]) => this.clock.now() - at < 6 * 60_000).map(([name]) => name),
      joinBrawl: (also) => this.writeShared('town-brawl.json', { ...this.readShared<Record<string, number>>('town-brawl.json', {}), [this.config.name]: this.clock.now(), ...(also ? { [also]: this.clock.now() } : {}) }),
      leaveBrawl: () => { const all = this.readShared<Record<string, number>>('town-brawl.json', {}); delete all[this.config.name]; this.writeShared('town-brawl.json', all); },
      mayTakeFrom: (pos, item) => this.mayTakeFrom(pos, item),
      keepingPromise: () => { const t = this.vows()[0]?.task; return t !== null && t !== undefined && this.tasks.get(t)?.state === 'running'; },
      tookFrom: (pos, item, count) => this.tookFrom(pos, item, count),
      scaffold: () => this.store.get<Vec[]>('scaffold', []),
      forgetScaffold: (done) => { const gone = new Set(done.map((p) => `${p.x},${p.y},${p.z}`)); this.store.set('scaffold', this.store.get<Vec[]>('scaffold', []).filter((p) => !gone.has(`${p.x},${p.y},${p.z}`))); },
      sites: () => this.sites(),
      siteOf: (design) => this.sites().find((x) => x.design === design && x.by === this.config.name)?.origin ?? null,
      reserveSite: (design, origin, size) => this.writeShared('town-sites.json', [...this.sites().filter((x) => x.design !== design), { design, by: this.config.name, origin, size: { x: size.x, z: size.z }, at: this.clock.now() }]),
      myHoles: () => this.myHoles(),
      forgetHoles: (done) => this.forgetHoles(done),
      staircases: () => this.staircases(),
      townMine: (level) => this.townMines()[String(level)] ?? null,
      openTownMine: (mine) => this.saveTownMines({ ...this.townMines(), [String(mine.level)]: mine }),
      nextMineBranch: (level) => {
        const all = this.townMines();
        const mine = all[String(level)];
        if (!mine) return 0;
        this.saveTownMines({ ...all, [String(level)]: { ...mine, branches: mine.branches + 1 } });
        return mine.branches;
      },
      townBuildings: () => this.townBuildings(),
      recordBuilding: (design, origin, more) => this.recordBuilding(design, origin, more),
      townView: () => this.townView(),
      state: { get: (key, fallback) => this.store.get(key, fallback), set: (key, value) => this.store.set(key, value) },
      shelter: this.shelter,
      schematics: this.schematics,
    };
    this.tasks = new TaskManager<ActorEnv>({
      store: this.store, events: this.events, clock: this.clock, body: this.body, env,
      routines: this.routines,
      canRun: () => !this.stopped && this.backend.connected,
      log: (l) => this.log(l),
    });

    this.backend.on('chat', (m) => this.onChat(m.sender, m.text, m.whisper));
    this.backend.on('death', () => void this.onDeath());
    this.backend.on('dug_land', (pos) => this.noteDug(pos));
    this.backend.on('scaffolded', (pos) => this.store.set('scaffold', [...this.store.get<Vec[]>('scaffold', []), pos].slice(-400)));
    this.events.on((e) => { if (e.type === 'task_finished') this.noteScarce(e.data as { outcome?: { summary?: string } }); });
    this.backend.on('hurt', (health) => {
      if (!this.backend.connected) return;
      this.lastHurtAt = this.clock.now();
      // One event per few seconds of damage is enough to wake a decision; every tick is not.
      const o = this.backend.observe(12);
      const event = this.events.emit('hurt', { health, in_water: o.in_water, air: o.air, hostiles: o.nearby.hostiles.map((h) => h.name) }, `hurt:${Math.floor(this.clock.now() / 5000)}`);
      if (event) this.log(`hurt: health ${Math.round(health)}${o.in_water ? ', in water' : ''}`);
    });
    this.backend.on('disconnect', (reason) => void this.onDisconnect(reason));
    // What others are seen to do to this actor moves its opinion of them, once per event, without the model.
    this.backend.on('gift', (g) => {
      const o = this.social.gift(g.from, g.item);
      this.log(`gift from ${g.from}: ${g.count} ${g.item}; opinion of them ${o.applied ? `now ${o.score}` : `stays ${o.score} (a recent gift already counted)`}`);
      this.events.emit('gift', { from: g.from, item: g.item, count: g.count, opinion_of_them: o.score }, `gift:${g.from}:${Math.floor(this.clock.now() / 10_000)}`);
    });
    this.backend.on('attacked', (by) => {
      const o = this.social.attackedBy(by);
      const event = this.events.emit('attacked_by_player', { by, opinion_of_them: o.score, health: this.backend.connected ? this.backend.observe(1).health : null }, `attacked:${by}:${Math.floor(this.clock.now() / 60_000)}`);
      if (event) this.log(`hit by player ${by}; opinion of them now ${o.score}`);
    });
    this.backend.on('kill', (k) => {
      this.social.count('killed', k.player ? 'player' : k.name, 1);
      this.log(`kill confirmed: ${k.name}`);
      // What the dead leave is taken up before anything else goes on (a mob's drops lie underfoot and go with the next walk).
      if (k.player) void this.clock.sleep(1500).then(() => { if (this.backend.connected && !this.stopped) this.tasks.start({ routine: 'pick_up', params: { radius: 12 }, mode: 'interrupt', requester: 'reflex' }); }).catch(() => undefined);
    });
  }

  log(line: string): void {
    const stamped = `${new Date(this.clock.now()).toISOString().slice(11, 19)} [${this.config.name}] ${line}`;
    if (!this.quiet) console.log(stamped);
    try { appendFileSync(this.logFile, stamped + '\n'); } catch { /* logging must never break the worker */ }
  }

  // ---- lifecycle

  async start(): Promise<void> {
    if (this.stopped) this.log('manual stop is active from before the restart; tasks stay paused until resume');
    await this.connect();
    slowWork.log = (line) => this.log(line);
    this.startReflexes();
    void this.threadWatch();
    void this.nightLoop();
  }

  /**
   * At dusk the actor takes shelter on its own, as an interrupting task: whatever it was doing is
   * suspended and resumes by itself at dawn. A long build can then span several days unattended.
   */
  private async nightLoop(): Promise<void> {
    let lastStarted = 0;
    try {
      for (;;) {
        await this.clock.sleep(5000, this.life.signal);
        if (!this.config.auto_shelter || this.stopped || !this.backend.connected) continue;
        if (!isDark(this.backend.observe(1).time_of_day) || this.clock.now() - lastStarted < 120_000) continue;
        if (this.tasks.stack().some((t) => t.routine === 'shelter' || t.routine === 'sleep')) continue;
        // Already under solid ground (mining, in a tunnel): that is shelter enough; do not interrupt.
        if (this.isUnderground()) continue;
        lastStarted = this.clock.now();
        this.log('dusk: taking shelter; the current task resumes at dawn');
        this.tasks.start({ routine: 'shelter', params: {}, mode: 'interrupt', requester: 'night routine' });
      }
    } catch { /* shutdown */ }
  }

  /** True when several blocks of solid ground lie directly overhead. */
  private isUnderground(): boolean {
    const p = this.backend.position();
    let solid = 0;
    for (let dy = 2; dy <= 10; dy++) {
      const name = this.backend.blockName({ x: Math.floor(p.x), y: Math.floor(p.y) + dy, z: Math.floor(p.z) });
      if (name && !/^(air|cave_air|water|.+_leaves|.+_log)$/.test(name)) solid++;
    }
    return solid >= 3;
  }

  /**
   * One pass of a local reflex. A reflex that throws is logged and tried again on its next pass: one bad
   * moment (a register half written, a block that went away) must never switch off hunger, duties or the
   * answer to danger for the rest of the run, which is what an unguarded loop did.
   */
  private async reflex(name: string, pass: () => unknown): Promise<void> {
    try {
      // A pass that never comes back (a climb that was under way when the connection dropped) would end
      // every reflex after it and hold the body for good: three actors stood for an hour that way. It is
      // given two minutes, then left behind, and whatever hold it had on the body is let go.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), REFLEX_LIMIT_MS); });
      const began = performance.now();
      const running = pass();
      const held = performance.now() - began;
      if (held >= 150) this.log(`slow work: the ${name} reflex held the thread for ${Math.round(held)} ms before its first pause`);
      const done = await Promise.race([Promise.resolve(running).then(() => 'done' as const), late]);
      clearTimeout(timer);
      if (done === 'late') {
        this.log(`reflex ${name} did not come back in ${REFLEX_LIMIT_MS / 60_000} minutes: left behind, its hold on the body let go`);
        this.control.abort();
        this.control = new AbortController();
        this.body.release(name);
      }
    } catch (err) {
      if (this.life.signal.aborted) throw err;
      const text = (err as Error)?.message ?? String(err);
      if (text !== this.lastReflexError) this.log(`reflex ${name} failed and will be tried again: ${text}`);
      this.lastReflexError = text;
    }
  }

  /**
   * One consumer. It sleeps until the event it is for arrives (wake), or until its heartbeat, which is
   * only a net under the events; then it makes one guarded pass. Each reflex has its own, so a slow one
   * (cutting a way out of a cave takes minutes) never stands between an actor and its answer to a
   * creeper or to running out of air, which is what a single loop of reflexes did.
   */
  private consume(name: string, heartbeatMs: number, pass: () => unknown): () => void {
    let wake: (() => void) | null = null;
    let pending = false;
    void (async () => {
      try {
        for (;;) {
          if (!pending) await Promise.race([new Promise<void>((resolve) => { wake = resolve; }), this.clock.sleep(heartbeatMs, this.life.signal)]);
          wake = null;
          pending = false;
          await this.reflex(name, pass);
          await this.clock.sleep(CONSUMER_GAP_MS, this.life.signal); // a storm of events is one pass, not one each
        }
      } catch { /* shutdown */ }
    })();
    return () => { pending = true; wake?.(); };
  }

  /** Starts the reflexes as consumers and joins each to the events that concern it. */
  private startReflexes(): void {
    const breath = this.consume('breath', 2000, () => this.checkBreath());
    const threat = this.consume('threat', 1500, () => this.checkThreat());
    const defence = this.consume('defence', 4000, () => this.checkAssailant());
    this.consume('stuck', 5000, () => this.checkStuck());
    this.consume('frozen', 15_000, () => this.checkFrozen());
    // Upkeep is one consumer because its passes decide what job to start next and must not cross one another.
    const upkeep = this.consume('upkeep', HUNGER_CHECK_MS, async () => {
      await this.reflex('hunger', () => this.checkHunger());
      await this.reflex('grudge', () => this.checkGrudge());
      await this.reflex('gear', () => this.checkGear());
      await this.reflex('duty', () => this.checkDuty());
      await this.reflex('commission', () => this.checkCommission());
      await this.reflex('vows', () => this.checkVows());
      await this.reflex('projects', () => this.checkProjects());
      await this.reflex('holes', () => this.checkHoles());
      await this.reflex('houses', () => this.checkHouses());
      await this.reflex('reading signs', () => this.readSigns());
      await this.reflex('pack', () => this.checkPack());
      await this.reflex('chests', () => this.checkChests());
      await this.reflex('small talk', () => this.checkSmallTalk());
      await this.reflex('scaffold', () => this.checkScaffold());
      await this.reflex('litter', () => this.checkLitter());
      await this.reflex('signs', () => this.checkSigns());
    });
    this.backend.on('breath', () => breath());
    this.backend.on('hurt', () => { breath(); threat(); });
    this.backend.on('hostile', () => threat());
    this.backend.on('attacked', (by) => {
      const was = this.assailant;
      const now = this.clock.now();
      this.assailant = { name: by, at: now, blows: was && was.name === by && now - was.at < 15_000 ? was.blows + 1 : 1 };
      defence();
    });
    this.backend.on('food', () => upkeep());
    this.backend.on('spawn', () => upkeep());
    this.events.on((e) => { if (e.type === 'task_finished' || e.type === 'connected') upkeep(); });
  }

  /**
   * Watches the one thread everything runs on. Anything that holds it (a long look at the world, a
   * runaway loop) delays the connection's keep-alives and the reflexes, so a hold is logged with its
   * length and what the actor was doing: it is a bug to be fixed, never something to live with.
   */
  private async threadWatch(): Promise<void> {
    const delay = monitorEventLoopDelay({ resolution: 20 });
    delay.enable();
    try {
      for (;;) {
        await this.clock.sleep(THREAD_WATCH_MS, this.life.signal);
        const held = Math.round(delay.max / 1e6);
        delay.reset();
        if (held >= THREAD_HELD_MS) {
          const doing = this.tasks.stack().filter((t) => t.state === 'running').map((t) => t.routine).join(' > ') || 'no task';
          this.log(`MAIN THREAD HELD for ${held} ms (while: ${doing})`);
          this.events.emit('thread_held', { ms: held, doing });
        }
      }
    } catch { /* shutdown */ } finally {
      delay.disable();
    }
  }

  private async connect(): Promise<void> {
    const { host, port, version } = this.config.server;
    try {
      await this.loginTurn();
      this.log(`connecting to ${host}:${port} (${version}) via ${this.backend.kind}`);
      await this.backend.connect();
      this.reconnectDelay = RECONNECT_MIN_MS;
      this.control = new AbortController();
      const o = this.backend.observe(1);
      this.log(`joined at ${o.pos.x},${o.pos.y},${o.pos.z} in ${o.dimension}; health ${o.health}, food ${o.food}`);
      this.events.emit('connected', { pos: o.pos, dimension: o.dimension, health: o.health, food: o.food });
      this.tasks.pump();
    } catch (err) {
      this.log(`connection failed: ${(err as Error).message}`);
      this.scheduleReconnect();
    }
  }

  /**
   * The server lets one address connect only every few seconds, and every actor shares this
   * machine's address. Each waits here until the last login by any of them is long enough ago.
   */
  private async loginTurn(): Promise<void> {
    const file = path.join(path.dirname(this.townFile), 'last-login');
    for (let tries = 0; tries < 200; tries++) {
      let last = 0;
      try { last = Number(readFileSync(file, 'utf8')) || 0; } catch { /* nobody has logged in yet */ }
      const wait = last + LOGIN_GAP_MS - this.clock.now();
      if (wait <= 0) break;
      await this.clock.sleep(wait + this.rng.next() * 2000, this.life.signal);
    }
    try { writeFileSync(file, String(this.clock.now())); } catch { /* the gap is best effort */ }
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.log(`retrying in ${Math.round(delay / 1000)}s`);
    void this.clock.sleep(delay, this.life.signal).then(() => this.connect(), () => {});
  }

  private async onDisconnect(reason: string): Promise<void> {
    this.log(`disconnected: ${reason}`);
    this.control.abort();
    await this.tasks.halt('disconnected');
    this.events.emit('disconnected', { reason });
    this.scheduleReconnect();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.life.abort();
    this.control.abort();
    await this.tasks.halt('disconnected');
    this.backend.disconnect('worker shutdown');
    this.store.close();
  }

  // ---- manual stop: operator control, independent of the model

  isStopped(): boolean {
    return this.stopped;
  }

  async stop(by: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.store.set('stopped', true); // persisted first: a restart must not unlock it
    this.log(`MANUAL STOP by ${by}`);
    this.control.abort();
    if (this.backend.connected) this.backend.stopMovement();
    await this.tasks.halt('stop');
    if (this.backend.connected) this.backend.stopMovement();
    this.events.emit('manual_stop', { by });
  }

  resume(by: string): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.store.set('stopped', false);
    this.control = new AbortController();
    this.log(`RESUMED by ${by}`);
    this.events.emit('manual_resume', { by });
    this.tasks.pump();
  }

  // ---- surroundings

  private settingCache: { at: number; pos: Vec; text: string } | null = null;

  /** One or two sentences on what is built around the actor, refreshed when it moves or time passes. */
  setting(): string {
    const pos = this.backend.position();
    const c = this.settingCache;
    const stale = !c || this.clock.now() - c.at > 60_000 || Math.hypot(pos.x - c.pos.x, pos.y - c.pos.y, pos.z - c.pos.z) > 16;
    if (stale) this.settingCache = { at: this.clock.now(), pos, text: survey(this.backend, 48).summary };
    return this.settingCache!.text;
  }

  // ---- home

home(): HomeInfo | null {
    return this.store.get<HomeInfo | null>('home', null);
  }

  /** Homes every actor has claimed, kept in one shared file so nobody claims a house twice. */
  townHomes(): Record<string, HomeInfo> {
    try { return JSON.parse(readFileSync(this.townFile, 'utf8')); } catch { return {}; }
  }

  private claimHome(home: HomeInfo): void {
    this.store.set('home', home);
    writeFileSync(this.townFile, JSON.stringify({ ...this.townHomes(), [this.config.name]: home }, null, 2));
  }

  private get plotsFile(): string {
    return path.join(path.dirname(this.townFile), 'town-plots.json');
  }

  private get buildingsFile(): string {
    return path.join(path.dirname(this.townFile), 'town-buildings.json');
  }

  private builtRecord(): TownBuilding[] {
    try { return JSON.parse(readFileSync(this.buildingsFile, 'utf8')); } catch { return []; }
  }

  /** What stands in the town: what the actors have built (shared record), and the places this actor remembers being told of. */
  townBuildings(): TownBuilding[] {
    const places = this.places();
    return [
      ...(places.town_centre ? [{ design: 'town-centre', origin: places.town_centre, by: places.town_centre.by }] : []),
      ...(places.shared_chest ? [{ design: 'shared-chest', origin: places.shared_chest, by: places.shared_chest.by, shared: true, take_only: true, size: { x: 1, y: 1, z: 1 } }] : []),
      ...this.builtRecord(),
    ];
  }

  private recordBuilding(design: string, origin: Vec, more: Partial<TownBuilding> = {}): void {
    // One record per thing: the same design at the same spot (and, for a road, to the same end) replaces the old one.
    const same = (b: TownBuilding) => b.design === design && b.origin.x === origin.x && b.origin.z === origin.z
      && (more.to ? !b.to || (b.to.x === more.to.x && b.to.z === more.to.z) : b.origin.y === origin.y);
    const all = this.builtRecord().filter((b) => !same(b));
    // What a design is for, and how big it is, goes on the record: a storage station an actor designed is a shared store.
    const kind = this.townDesigns()[design]?.kind;
    let size: TownBuilding['size'];
    try { size = this.schematics.load(design).file.size; } catch { size = undefined; }
    writeFileSync(this.buildingsFile, JSON.stringify([...all, { design, origin, by: this.config.name, ...(size ? { size } : {}), ...(kind === 'storage' ? { shared: true } : {}), ...more }], null, 2));
  }

  /**
   * What stands in the town, where its heart and main works are, and what a town would still want.
   * All of it is learned from what the actors have built and claimed: nothing about any one world is configured.
   */
  townView(): { built: Record<string, number>; missing: string[]; heart: { x: number; z: number } | null; places: { what: string; at: Vec; shared_chest?: Vec }[]; progress: Record<string, unknown> } {
    return timed('the town view', () => this.townViewNow());
  }

  private townViewNow(): { built: Record<string, number>; missing: string[]; heart: { x: number; z: number } | null; places: { what: string; at: Vec; shared_chest?: Vec }[]; progress: Record<string, unknown> } {
    const built: Record<string, number> = {};
    for (const b of this.townBuildings()) built[b.design] = (built[b.design] ?? 0) + 1;
    // Homes claimed before buildings were recorded are counted from the home register.
    const recorded = new Set(this.townBuildings().map((b) => `${b.origin.x},${b.origin.z}`));
    for (const h of Object.values(this.townHomes())) if (h.schematic && h.origin && !recorded.has(`${h.origin.x},${h.origin.z}`)) built[h.schematic] = (built[h.schematic] ?? 0) + 1;
    const missing = Object.entries(TOWN_WANTS).filter(([design, n]) => (built[design] ?? 0) < n).map(([design, n]) => (n > 1 ? `${design} (${built[design] ?? 0} of ${n})` : design));
    const spots = [...Object.values(this.townHomes()).map((h) => h.origin ?? h), ...this.townBuildings().filter((b) => TOWN_PLACES.has(b.design)).map((b) => b.origin)];
    const middle = (ns: number[]) => ns.sort((a, b) => a - b)[Math.floor(ns.length / 2)]!;
    const heart = spots.length ? { x: middle(spots.map((s) => s.x)), z: middle(spots.map((s) => s.z)) } : null;
    const places: { what: string; at: Vec; shared_chest?: Vec }[] = this.townBuildings().filter((b) => TOWN_PLACES.has(b.design) || b.shared === true).map((b) => {
      if (!isShared(b)) return { what: b.design, at: b.origin };
      // The chest is remembered from whenever the building was last in view.
      const key = `shared_chest:${b.origin.x},${b.origin.y},${b.origin.z}`;
      const seen = this.backend.connected ? chestsIn((pos) => this.backend.blockName(pos), b.origin, b.size)[0] : undefined;
      if (seen) this.store.set(key, seen);
      const chest = seen ?? this.store.get<Vec | null>(key, null);
      return { what: b.design, at: b.origin, ...(chest ? { shared_chest: chest } : {}) };
    });
    const roster = Object.entries(this.townRoster()).filter(([, r]) => this.clock.now() - r.at < 30 * 60_000);
    const mines = Object.values(this.townMines()).map((m) => ({ level: m.level, entrance: m.entrance, branches_worked: m.branches }));
    const progress = {
      in_iron: roster.filter(([, r]) => r.in_iron).map(([name]) => name),
      not_in_iron: roster.filter(([, r]) => !r.in_iron).map(([name]) => name),
      with_diamond: roster.filter(([, r]) => r.diamond).map(([name]) => name),
      mines,
      homes: Object.keys(this.townHomes()).length,
      plots: Object.keys(this.townPlots()).length,
      roads: this.townBuildings().filter((b) => b.design === 'road').length,
      wall: this.townBuildings().some((b) => b.design === 'town-wall'),
    };
    const woods = this.woods()[0];
    if (woods) places.push({ what: 'woods (trees to fell, outside the town)', at: woods });
    return { built, missing, heart, places, progress };
  }

  private get rosterFile(): string {
    return path.join(path.dirname(this.townFile), 'town-roster.json');
  }

  /** What each actor last said of itself: its kit and whether it is in iron. The town's common knowledge of its own strength. */
  townRoster(): Record<string, { kit: string; armour: number; in_iron: boolean; diamond: boolean; at: number }> {
    try { return JSON.parse(readFileSync(this.rosterFile, 'utf8')); } catch { return {}; }
  }

  private signRoster(): void {
    const gear = this.backend.gear();
    const diamond = Object.values(gear).some((name) => typeof name === 'string' && /^(diamond|netherite)_/.test(name));
    try { writeFileSync(this.rosterFile, JSON.stringify({ ...this.townRoster(), [this.config.name]: { kit: describe(gear), armour: armourPoints(gear), in_iron: ironClad(gear), diamond, at: this.clock.now() } }, null, 2)); } catch { /* another worker is writing: the next minute will do */ }
  }

  /** Where the town's homes, buildings (ornaments too) and plots stand: the trees beside them are the town's own. */
  private townWorkSpots(): { x: number; z: number }[] {
    const homes = Object.values(this.townHomes()).map((h) => h.origin ?? h);
    const built = this.townBuildings().filter((b) => b.design !== 'road').map((b) => b.origin);
    const plots = Object.values(this.townPlots()).flatMap((p) => [p.from, p.to]);
    return [...homes, ...built, ...plots].map((p) => ({ x: p.x, z: p.z }));
  }

  // ---- commissions: the town grows because its actors are made to design the next, bigger thing

  private get designsFile(): string {
    return path.join(path.dirname(this.townFile), 'town-designs.json');
  }

  /** Every design an actor has authored for a commission: what it is for, whose it is, and which step of growth it was. */
  townDesigns(): Record<string, { kind: Commission['kind']; by: string; tier: number; at: number }> {
    try { return JSON.parse(readFileSync(this.designsFile, 'utf8')); } catch { return {}; }
  }

  commission(): Commission | null {
    return this.store.get<Commission | null>('commission', null);
  }

  private issue(kind: Commission['kind'], tier: number, brief: string, min_blocks: number, min_chests = 0): void {
    const c: Commission = { id: `${kind}-${tier}-${this.clock.now()}`, kind, tier, brief, min_blocks, min_chests, issued_at: this.clock.now(), attempts: 1 };
    this.store.set('commission', c);
    this.log(`commissioned: ${kind}, step ${tier} (at least ${min_blocks} blocks${min_chests ? `, ${min_chests} chests` : ''})`);
    this.events.emit('design_commission', { ...c });
  }

  /**
   * Decides, in code, when this actor must design something new: a bigger store when the shared chest is
   * nearly full, a house of its own when it has none and a better one later, and for those who build the
   * town a piece of their own every so often, each more ambitious than the last. The model is woken with
   * the commission and cannot decline it: save_schematic judges what it authors and starts the build.
   */
  private async checkCommission(): Promise<void> {
    if (this.stopped || !this.backend.connected) return;
    const now = this.clock.now();
    const open = this.commission();
    if (open) {
      if (now - open.issued_at < (open.kind === 'promise' ? 90_000 : COMMISSION_REMIND_MS)) return;
      if (open.attempts >= 3 && open.kind !== 'promise') { this.store.set('commission', null); this.log(`commission ${open.kind} given up after three askings`); return; }
      this.store.set('commission', { ...open, issued_at: now, attempts: open.attempts + 1 });
      this.events.emit('design_commission', { ...open, reminder: true });
      return;
    }
    if (this.vows().length) return; // a promise comes before anything of one's own
    if (now < this.nextCommissionAt) return;
    this.nextCommissionAt = now + 30_000;
    // Tools before projects, and what is begun before what is new.
    if (basicsMissing({ backend: this.backend, game: this.game }).some((m) => /^an? /.test(m))) return;
    const openNow = this.openProjects();
    const designs = Object.values(this.townDesigns());
    const mine = designs.filter((d) => d.by === this.config.name);
    const miner = this.config.duties.some((d) => d.routine === 'supply_town');
    const stock = sharedStock({ backend: this.backend, state: { get: (key, fallback) => this.store.get(key, fallback), set: (key, value) => this.store.set(key, value) }, townBuildings: () => this.townBuildings() });
    // A bigger store, when the one that stands is nearly full. One actor at a time is asked.
    const storesOpen = Object.entries(this.townDesigns()).some(([name, d]) => d.kind === 'storage' && now - d.at < 6 * 3_600_000 && !this.builtRecord().some((b) => b.design === name) && !this.readShared<string[]>('town-abandoned.json', []).includes(name));
    if (!storesOpen && stock && stock.fullest_free_slots !== null && stock.fullest_free_slots <= STORE_NEARLY_FULL) {
      const asked = designs.filter((d) => d.kind === 'storage').sort((a, b) => b.at - a.at)[0];
      const claim = this.readShared<{ by: string; at: number } | null>('town-commission-storage.json', null);
      if ((!asked || now - asked.at > 30 * 60_000) && (!claim || now - claim.at > 30 * 60_000)) {
        const tier = designs.filter((d) => d.kind === 'storage').length + 1;
        this.writeShared('town-commission-storage.json', { by: this.config.name, at: now });
        this.issue('storage', tier, `The town's shared chest is nearly full (${stock.fullest_free_slots} free slots, ${stock.chests} chest${stock.chests === 1 ? '' : 's'} in all). Design a bigger storage station for the whole town: a roofed building with a door, at least ${4 * tier} chests set so that each can be opened from a walkway (two side by side make one large chest), a furnace or two and a crafting table. It must be clearly bigger than any store that stands.`, 50 * tier, 4 * tier);
        return;
      }
    }
    // A house of one's own. A miner's comes once the store has iron to spare: iron first.
    if (openNow.length >= 2) return;
    const homes = mine.filter((d) => d.kind === 'home');
    const ironPutBy = (stock?.stock.iron_ingot ?? 0) + (stock?.stock.raw_iron ?? 0);
    if (!miner || ironPutBy >= 48) {
      const lastHome = homes.sort((a, b) => b.at - a.at)[0];
      if (!this.home() && !lastHome) { this.issue('home', 1, HOME_BRIEF(1), 70); return; }
      if (lastHome && this.home() && now - lastHome.at > HOME_GROWS_MS && !openNow.some((o) => o.kind === 'home')) { this.issue('home', homes.length + 1, HOME_BRIEF(homes.length + 1), Math.round(70 * 1.6 ** homes.length)); return; }
    }
    // Something of one's own, from everyone: an idea drawn at random that nobody has had lately, to be made in this
    // actor's own way. Those whose work is the town make one oftener than the miners.
    const every = miner ? OWN_EVERY_MS * 2 : OWN_EVERY_MS;
    const last = this.store.get<number>('own_commission_at', 0) || now - every + ((this.config.control_port % 9) + 1) * 2 * 60_000;
    if (!this.store.get<number>('own_commission_at', 0)) this.store.set('own_commission_at', last);
    if (now - last < every) return;
    this.store.set('own_commission_at', now);
    const own = mine.filter((d) => d.kind === 'own');
    const floor = miner ? Math.min(20 + 8 * own.length, 80) : Math.min(30 + 12 * own.length, 150);
    const standing = [...new Set(this.builtRecord().map((x) => x.design))].slice(-14).join(', ') || 'nothing yet';
    const others = Object.entries(this.townDesigns()).filter(([, d]) => d.by !== this.config.name).map(([name]) => name).slice(-10).join(', ');
    this.issue('own', own.length + 1, `Think something up and build it: anything at all, large or odd or useful or beautiful, that comes out of who you are and what has been happening to you lately. Nobody tells you what. Standing already: ${standing}.${others ? ` The others have thought of: ${others}.` : ''} Make something none of you has. It is your project number ${own.length + 1}.`, floor);
  }

  // ---- projects: what has been designed is built, however many goes it takes

  private sites(): { design: string; by: string; origin: Vec; size: { x: number; z: number }; at: number }[] {
    return this.readShared<{ design: string; by: string; origin: Vec; size: { x: number; z: number }; at: number }[]>('town-sites.json', []);
  }

  /** Raw things nobody has managed to find lately, and those too rare to build with. */
  private scarce(): Set<string> {
    const now = this.clock.now();
    const seen = this.readShared<Record<string, number[]>>('town-scarce.json', {});
    return new Set([...TOO_RARE, ...Object.entries(seen).filter(([, at]) => at.filter((t) => now - t < 4 * 3_600_000).length >= 2).map(([name]) => name)]);
  }

  private noteScarce(d: { outcome?: { summary?: string } }): void {
    const m = /no reachable natural ([a-z_/]+)/.exec(d.outcome?.summary ?? '');
    if (!m) return;
    const now = this.clock.now();
    const seen = this.readShared<Record<string, number[]>>('town-scarce.json', {});
    for (const name of m[1]!.split('/')) {
      if (!name || /stone$|^(dirt|deepslate|oak_log)$|_ore$/.test(name)) continue; // common enough: it was only not to be had just there
      seen[name] = [...(seen[name] ?? []).filter((t) => now - t < 4 * 3_600_000), now].slice(-5);
    }
    this.writeShared('town-scarce.json', seen);
  }

  /** What of a design's materials cannot be had, by what stands in the way. */
  private unobtainable(materials: Record<string, number>): string[] {
    const scarce = this.scarce();
    const put = sharedStock({ backend: this.backend, state: { get: (key, fallback) => this.store.get(key, fallback), set: (key, value) => this.store.set(key, value) }, townBuildings: () => this.townBuildings() })?.stock ?? {};
    const inv = this.backend.connected ? this.backend.inventory() : {};
    return Object.entries(materials).filter(([m, n]) => m !== 'air' && (inv[m] ?? 0) + (put[m] ?? 0) < n).flatMap(([m]) => { const why = this.game.lacksFor(m, scarce); return why ? [why === m ? m : `${m} (no ${why})`] : []; });
  }

  /** This actor's designs that are not standing yet and can be built: the newest first, of homes only the newest. */
  private openProjects(): { name: string; kind: Commission['kind'] }[] {
    const standing = new Set(this.builtRecord().map((b) => b.design));
    const given = new Set(this.readShared<string[]>('town-abandoned.json', []));
    const all = Object.entries(this.townDesigns()).filter(([name, d]) => d.by === this.config.name && d.kind !== 'promise' && !standing.has(name) && !given.has(name)).sort(([, x], [, y]) => y.at - x.at);
    const newestHome = all.find(([, d]) => d.kind === 'home')?.[0];
    return all.filter(([name, d]) => d.kind !== 'home' || name === newestHome).filter(([name]) => { try { return this.unobtainable(this.schematics.load(name).materials).length === 0; } catch { return false; } }).map(([name, d]) => ({ name, kind: d.kind }));
  }

  /** An unfinished project is taken up again when nothing of the kind is in hand. A miner does so between shifts. */
  private checkProjects(): void {
    const now = this.clock.now();
    if (now < this.nextProjectAt || this.stopped || !this.backend.connected || !this.backend.observe(1).is_day) return;
    this.nextProjectAt = now + 45_000;
    const stack = this.tasks.stack();
    const BUILDING = ['build', 'settle', 'town_build', 'claim_home'];
    const tries = this.store.get<Record<string, { n: number; at: number; task: string }>>('project_tries', {});
    // What came of the last go: a site that cannot be used is given up for another.
    for (const [name, t] of Object.entries(tries)) {
      const ended = this.tasks.get(t.task);
      if (ended?.state === 'blocked' && /site is occupied|could not get to the building site/.test(ended.outcome?.summary ?? '') && this.sites().some((x) => x.design === name)
        // Never what is already half up: only a site where next to nothing stands is given up, and one merely hard to reach is tried again first.
        && Number((ended.outcome?.evidence as { blocks_in_place?: number } | undefined)?.blocks_in_place ?? 0) < 30 && (t.n >= 3 || /site is occupied/.test(ended.outcome?.summary ?? ''))) {
        this.writeShared('town-sites.json', this.sites().filter((x) => x.design !== name));
        this.log(`the site of ${name} cannot be used: another is looked for`);
      }
      if (t.n >= 8 && !this.builtRecord().some((b) => b.design === name) && ended && ended.state !== 'running' && ended.state !== 'paused') {
        const given = this.readShared<string[]>('town-abandoned.json', []);
        if (!given.includes(name)) { this.writeShared('town-abandoned.json', [...given, name]); this.writeShared('town-sites.json', this.sites().filter((x) => x.design !== name)); this.log(`${name} is given up after ${t.n} goes`); }
      }
    }
    if (this.vows()[0]?.steps.length) return;
    if (stack.some((t) => BUILDING.includes(t.routine)) || stack.some((t) => t.state === 'running' && ['supply_town', 'road', 'gear_up', 'drop_off', 'sleep', 'shelter'].includes(t.routine))) return;
    const due = this.openProjects().find((o) => { const t = tries[o.name]; return !t || now - t.at > 6 * 60_000; });
    if (!due) return;
    const { task } = this.tasks.start({ routine: due.kind === 'home' ? 'settle' : 'town_build', params: { design: due.name }, mode: 'interrupt', requester: 'commission' });
    this.store.set('project_tries', { ...tries, [due.name]: { n: (tries[due.name]?.n ?? 0) + 1, at: now, task: task.id } });
    this.lastProjectAt = now;
    this.log(`taking up an unfinished project: ${due.name} (go ${(tries[due.name]?.n ?? 0) + 1})`);
  }

  /**
   * Judges a design the actor has just saved against its open commission. Accepted: the design is put on
   * the town's record, the commission is closed and the build is started here, ahead of whatever was
   * running. Refused: says exactly what is short, and the commission stays open.
   */
  judgeDesign(name: string, design: { size: { x: number; y: number; z: number }; blocks: number; materials: Record<string, number> }, stock: boolean): { accepted: true; kind: string; started: { id: string; routine: string } } | { accepted: false; why: string[] } | null {
    const c = this.commission();
    if (!c) return null;
    const why: string[] = [];
    if (stock) why.push(`"${name}" is the name of a stock design: give yours a name of its own`);
    if (this.townDesigns()[name] && this.townDesigns()[name]!.by !== this.config.name) why.push(`"${name}" is another actor's design: give yours a name of its own`);
    if (this.sites().some((x) => x.design === name) || this.builtRecord().some((b) => b.design === name)) why.push(`"${name}" already stands or is being built: give this one another name`);
    if (design.blocks < c.min_blocks) why.push(`it has ${design.blocks} blocks and this commission asks for at least ${c.min_blocks}`);
    if ((design.materials.chest ?? 0) < c.min_chests) why.push(`it has ${design.materials.chest ?? 0} chests and this commission asks for at least ${c.min_chests}`);
    if (c.kind === 'home' && !Object.keys(design.materials).some((m) => m.endsWith('_door'))) why.push('a house needs a door');
    if (c.kind === 'home' && (design.materials.chest ?? 0) < 1) why.push('a house needs a chest');
    // Anything with a door is gone into: in the dark of it monsters appear.
    const entered = Object.keys(design.materials).some((m) => m.endsWith('_door'));
    const lights = (design.materials.torch ?? 0) + (design.materials.wall_torch ?? 0) + (design.materials.lantern ?? 0);
    const wanted = Math.max(1, Math.ceil((design.size.x * design.size.z) / 40));
    if (entered && lights < wanted) why.push(`it has ${lights} lights and needs at least ${wanted} torches inside, on every floor, or monsters appear in there`);
    if (c.kind === 'home' && (design.materials.crafting_table ?? 0) < 1) why.push('a house needs a crafting table');
    if (design.size.x > 16 || design.size.z > 16 || design.size.y > 14) why.push(`it is ${design.size.x} by ${design.size.y} by ${design.size.z}: keep within 16 wide, 16 deep and 14 high`);
    const cannot = this.unobtainable(design.materials);
    if (cannot.length) why.push(`these cannot be had here: ${cannot.slice(0, 8).join(', ')}. Use what the land gives: wood of the trees about, cobblestone, stone, stone bricks, andesite, diorite, granite, dirt, flowers, torches, fences, walls, slabs`);
    if (why.length) return { accepted: false, why };
    this.writeShared('town-designs.json', { ...this.townDesigns(), [name]: { kind: c.kind, by: this.config.name, tier: c.tier, at: this.clock.now() } });
    this.store.set('commission', null);
    if (c.kind === 'promise') {
      const vow = this.vows().find((v) => v.make !== null && v.design === null);
      if (vow) this.saveVow({ ...vow, design: name, steps: [{ routine: 'town_build', params: { design: name } }], step: 0, task: null, tries: 0, nextAt: 0 });
      this.checkVows();
      const now = this.vows().find((v) => v.design === name);
      this.log(`promise to ${vow?.from ?? 'someone'}: "${name}" (${design.blocks} blocks) is to be raised`);
      return { accepted: true, kind: c.kind, started: { id: now?.task ?? 'soon', routine: 'town_build' } };
    }
    const mode = this.tasks.stack().some((t) => ['road', 'supply_town', 'build'].includes(t.routine)) ? 'queue' : 'interrupt';
    const { task } = c.kind === 'home'
      ? this.tasks.start({ routine: 'settle', params: { design: name }, mode, requester: 'commission' })
      : this.tasks.start({ routine: 'town_build', params: { design: name }, mode, requester: 'commission' });
    this.log(`commission ${c.kind} met by "${name}" (${design.blocks} blocks, ${design.size.x} by ${design.size.y} by ${design.size.z}): building it now (task ${task.id})`);
    return { accepted: true, kind: c.kind, started: { id: task.id, routine: task.routine } };
  }

  /** Places a person has appointed for the town, by what they are for. */
  appointed(what: string): Vec | null {
    return this.places()[what] ?? null;
  }

  /** Kept in this actor's own memory: no place is configured or written into a shared file. */
  private places(): Record<string, Vec & { by: string }> {
    return this.store.get<Record<string, Vec & { by: string }>>('places', {});
  }

  appoint(what: string, at: Vec, by: string): void {
    this.store.set('places', { ...this.places(), [what]: { x: Math.round(at.x), y: Math.round(at.y), z: Math.round(at.z), by } });
    this.remember(`${by} said the ${what.replace(/_/g, ' ')} is at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}`, `told by ${by}`);
    this.log(`appointed by ${by}: ${what} at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}`);
  }

  private readShared<T>(file: string, fallback: T): T {
    try { return JSON.parse(readFileSync(path.join(path.dirname(this.townFile), file), 'utf8')) as T; } catch { return fallback; }
  }

  private writeShared(file: string, value: unknown): void {
    try { writeFileSync(path.join(path.dirname(this.townFile), file), JSON.stringify(value, null, 2)); } catch { /* the register is a help, not a need */ }
  }

  private get hazardsFile(): string {
    return path.join(path.dirname(this.townFile), 'town-hazards.json');
  }

  /** Where actors have fallen to their deaths, away from the town's own works: a shared, learned list. */
  fallSites(): Vec[] {
    try { return JSON.parse(readFileSync(this.hazardsFile, 'utf8')); } catch { return []; }
  }

  private noteFallSite(at: Vec): void {
    const spot = { x: Math.round(at.x), y: Math.round(at.y), z: Math.round(at.z) };
    const near = (p: { x: number; z: number }, within: number) => Math.hypot(p.x - spot.x, p.z - spot.z) <= within;
    // Not beside the town's works or the way into its mine: those must stay reachable, and are mended, not shunned.
    if (this.townBuildings().some((b) => near(b.origin, 24)) || Object.values(this.townMines()).some((m) => near(m.entrance, 24))) return;
    const all = this.fallSites();
    if (all.some((s) => near(s, 6))) return;
    try { writeFileSync(this.hazardsFile, JSON.stringify([spot, ...all].slice(0, 60), null, 2)); } catch { /* the register is a help, not a need */ }
    this.log(`the fall at ${spot.x}, ${spot.y}, ${spot.z} is noted: walks keep clear of it from now on`);
  }

  private get woodsFile(): string {
    return path.join(path.dirname(this.townFile), 'town-woods.json');
  }

  private woodsList(): (Vec & { shunned?: boolean })[] {
    try { return JSON.parse(readFileSync(this.woodsFile, 'utf8')); } catch { return []; }
  }

  woods(): Vec[] {
    return this.woodsList().filter((w) => !w.shunned);
  }

  /** An actor died here: any stand of trees close by is shunned from now on. Mobs keep to the shade under trees by day. */
  private shunWoodsNear(at: Vec): void {
    const list = this.woodsList();
    const near = list.filter((w) => !w.shunned && Math.hypot(w.x - at.x, w.z - at.z) <= SHUN_WITHIN && Math.abs(w.y - at.y) <= 24);
    if (!near.length) return;
    for (const w of near) w.shunned = true;
    try { writeFileSync(this.woodsFile, JSON.stringify(list, null, 2)); } catch { /* the register is a help, not a need */ }
    this.log(`the woods at ${near.map((w) => `${w.x}, ${w.z}`).join(' and ')} are shunned from now on: an actor died there`);
  }

  /** A stand of trees found outside the town is remembered for everyone: one spot per stand, the latest first. */
  private noteWoods(at: Vec): void {
    const spot = { x: Math.round(at.x), y: Math.round(at.y), z: Math.round(at.z) };
    const all = this.woodsList();
    // Trees seen where someone died stay shunned: a fresh sighting does not make the place safe.
    if (all.some((w) => w.shunned && Math.hypot(w.x - spot.x, w.z - spot.z) <= SHUN_WITHIN)) return;
    const others = all.filter((w) => w.shunned || Math.hypot(w.x - spot.x, w.z - spot.z) > 32);
    try { writeFileSync(this.woodsFile, JSON.stringify([spot, ...others].slice(0, 12), null, 2)); } catch { /* the register is a help, not a need */ }
  }

  private get minesFile(): string {
    return path.join(path.dirname(this.townFile), 'town-mines.json');
  }

  // ---- holes: whoever opens the land covers it up again

  /** A block of land dug near the top of its column goes on this actor's own list. */
  private noteDug(pos: Vec): void {
    const around = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]].map(([dx, dz]) => topOfColumn(this.backend, pos.x + dx!, pos.z + dz!)).filter((y): y is number => y !== null);
    if (!around.length || pos.y < Math.max(...around) - 8) return; // deep down: nobody sees it
    // The mouth and stairs of a mine are meant to be open.
    if (this.staircases().some((line) => line.some((p, i) => Math.hypot(p.x - pos.x, p.z - pos.z) <= (i === 0 ? 6 : 4) && Math.abs(p.y - pos.y) <= 8))) return;
    const all = this.store.get<(Vec & { at: number })[]>('holes', []);
    this.store.set('holes', [...all, { ...pos, at: this.clock.now() }].slice(-400));
  }

  private myHoles(): (Vec & { at: number })[] {
    return this.store.get<(Vec & { at: number })[]>('holes', []);
  }

  private forgetHoles(done: Vec[]): void {
    const gone = new Set(done.map((p) => `${p.x},${p.y},${p.z}`));
    this.store.set('holes', this.myHoles().filter((p) => !gone.has(`${p.x},${p.y},${p.z}`)));
  }

  // ---- signs: read as they come into view, put up on what this actor has built

  /** Signs in view are read into this actor's own memory; one that is gone from a place in view is forgotten. */
  private readSigns(): void {
    const now = this.clock.now();
    if (now < this.nextSignsAt || !this.backend.connected) return;
    this.nextSignsAt = now + 20_000;
    const here = this.backend.position();
    const known = this.signs();
    const seen = this.backend.findBlocks(this.game.blocksMatching(/_sign$/), { radius: 40, max: 60, exposedOnly: false });
    const next = known.filter((s) => Math.hypot(s.x - here.x, s.z - here.z) > 24 || seen.some((p) => p.x === s.x && p.y === s.y && p.z === s.z));
    for (const p of seen) {
      const text = this.backend.blockAt(p)?.text?.slice(0, 90);
      if (!text) continue;
      const old = next.find((s) => s.x === p.x && s.y === p.y && s.z === p.z);
      if (old?.text === text) continue;
      if (old) old.text = text; else next.push({ x: p.x, y: p.y, z: p.z, text });
      this.log(`read a sign at ${p.x}, ${p.y}, ${p.z}: "${text}"`);
    }
    this.store.set('signs', next.slice(-60));
  }

  signs(): (Vec & { text: string })[] {
    return this.store.get<(Vec & { text: string })[]>('signs', []);
  }

  /** Where a sign is wanting on what is this actor's: its buildings, its field, a mine it opened. One at a time, nearest within a walk. */
  private checkSigns(): void {
    const now = this.clock.now();
    if (now < this.nextSignAt || this.stopped || !this.backend.connected || !this.backend.observe(1).is_day) return;
    this.nextSignAt = now + 30_000;
    const stack = this.tasks.stack();
    if (stack.some((t) => t.routine === 'put_sign' || (t.state === 'running' && (DIGGING_JOBS.has(t.routine) || UNDERGROUND_JOBS.has(t.routine))))) return;
    const me = this.config.name;
    const title = (design: string) => design.replace(/[-_]/g, ' ').replace(new RegExp(`^${me}s? `, 'i'), '');
    const wants: { id: string; pos: Vec; text: string }[] = [];
    for (const b of this.builtRecord()) {
      if (b.by !== me || ['road', 'town-wall', 'lamp-post', 'flower-bed', 'stone-bench', 'floor-patch', 'floor-patch-row'].includes(b.design)) continue;
      let pos: Vec = { x: b.origin.x - 1, y: b.origin.y, z: b.origin.z - 1 };
      try {
        const d = this.schematics.load(b.design);
        const door = d.targets.find((t) => t.block.endsWith('_door') && t.state.half !== 'upper');
        // Beside the way in, not in it.
        if (door) pos = { x: b.origin.x + door.offset.x + (door.offset.x > 0 && door.offset.z > 0 && door.offset.x < d.file.size.x - 1 ? 1 : 0), y: b.origin.y + door.offset.y, z: b.origin.z + door.offset.z + (door.offset.z === 0 ? -1 : door.offset.z >= d.file.size.z - 1 ? 1 : 0) };
      } catch { /* no design on file: the corner will do */ }
      const home = this.home();
      const mine = home?.origin && home.origin.x === b.origin.x && home.origin.z === b.origin.z;
      wants.push({ id: `${b.design}@${b.origin.x},${b.origin.z}`, pos, text: mine ? `${me}'s house` : isShared(b) ? `${title(b.design)} shared by all` : `${title(b.design)} by ${me}` });
    }
    const plot = this.townPlots()[me];
    if (plot) wants.push({ id: `plot@${plot.from.x},${plot.from.z}`, pos: { x: plot.from.x - 2, y: plot.from.y + 1, z: plot.from.z - 2 }, text: `${me}'s field` });
    for (const m of Object.values(this.townMines())) if (m.by === me && m.ready !== false && m.retired !== true) wants.push({ id: `mine@${m.entrance.x},${m.entrance.z}`, pos: { x: m.entrance.x, y: m.entrance.y, z: m.entrance.z + 3 }, text: 'Town mine shared stairs down' });
    const tries = this.store.get<Record<string, { task: string; at: number }>>('signed', {});
    const here = this.backend.position();
    const due = wants.filter((w) => Math.hypot(w.pos.x - here.x, w.pos.z - here.z) <= 64 && signLines(w.text))
      .find((w) => { const t = tries[w.id]; return !t || (this.tasks.get(t.task)?.state !== 'completed' && now - t.at > 10 * 60_000); });
    if (!due) return;
    const { task } = this.tasks.start({ routine: 'put_sign', params: { text: due.text, ...due.pos }, mode: 'interrupt', requester: 'reflex' });
    this.store.set('signed', { ...tries, [due.id]: { task: task.id, at: now } });
  }

  /**
   * A full pack sends its owner home to empty it, ahead of whatever is going on: with no room nothing can be
   * crafted or picked up. Someone down the mine comes up first (a full pack ends the trip by itself).
   */
  private checkPack(): void {
    const now = this.clock.now();
    if (now < this.nextPackAt || this.stopped || !this.backend.connected || this.shelter.active) return;
    this.nextPackAt = now + 10_000;
    const o = this.backend.observe(1);
    if (o.free_slots > 1 || o.health < 6) return;
    const stack = this.tasks.stack();
    if (stack.some((t) => ['drop_off', 'deliver', 'leave_mine', 'shelter', 'sleep'].includes(t.routine) && t.state === 'running') || stack.some((t) => t.routine === 'drop_off')) return;
    const at = this.backend.position();
    const below = (this.backend.blockAt({ x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) })?.sky_light ?? 15) < 4;
    if (below && stack.some((t) => t.state === 'running' && UNDERGROUND_JOBS.has(t.routine))) return;
    this.nextPackAt = now + 4 * 60_000;
    // The materials of a build in hand stay with the builder.
    const keep = new Set<string>();
    for (const t of stack) {
      const params = this.tasks.get(t.id)?.params as { schematic?: string; design?: string } | undefined;
      const design = params?.schematic ?? params?.design;
      if (design) { try { for (const m of Object.keys(this.schematics.load(design).materials)) keep.add(m); } catch { /* not a design on file */ } }
    }
    this.log(`the pack is full (${o.free_slots} slots free): going home to drop things off`);
    this.tasks.start({ routine: 'drop_off', params: { keep: [...keep].slice(0, 24) }, mode: 'interrupt', requester: 'reflex' });
  }

  // ---- other people's chests

  /** Whose a chest is: the actor's own or everyone's (null), or somebody's; "somebody" when nothing says whose. */
  private chestOwner(pos: Vec): string | null {
    const same = (v?: Vec) => v !== undefined && v.x === pos.x && v.y === pos.y && v.z === pos.z;
    if (same(this.home()?.chest)) return null;
    for (const [owner, h] of Object.entries(this.townHomes())) if (owner !== this.config.name && same(h.chest)) return owner;
    for (const b of this.townBuildings()) {
      if (!isShared(b)) continue;
      const size = b.size ?? { x: 10, y: 4, z: 7 };
      if (pos.x >= b.origin.x && pos.x < b.origin.x + size.x && pos.y >= b.origin.y && pos.y < b.origin.y + size.y && pos.z >= b.origin.z && pos.z < b.origin.z + size.z) return null;
    }
    // A sign beside it, or the house it stands in, says whose it is.
    const sign = this.signs().filter((s) => Math.hypot(s.x - pos.x, s.z - pos.z) <= 6).map((s) => /^([A-Za-z_]+)'s\b/.exec(s.text)?.[1]).find(Boolean);
    if (sign) return sign === this.config.name ? null : sign;
    const house = this.builtRecord().find((b) => b.size && pos.x >= b.origin.x && pos.x < b.origin.x + b.size.x && pos.z >= b.origin.z && pos.z < b.origin.z + b.size.z);
    if (house) return house.by === this.config.name ? null : house.by;
    return 'somebody';
  }

  private leaves(): Leave[] {
    return this.store.get<Leave[]>('leaves', []).filter((l) => this.clock.now() - l.at < 3 * 3_600_000);
  }

  private mayTakeFrom(pos: Vec, item: string): number {
    return this.chestOwner(pos) === null ? Infinity : mayTake(this.leaves(), pos, item);
  }

  private tookFrom(pos: Vec, item: string, count: number): void {
    let left = count;
    this.store.set('leaves', this.leaves().map((l) => {
      if (left <= 0 || l.item !== item || l.pos.x !== pos.x || l.pos.y !== pos.y || l.pos.z !== pos.z) return l;
      const n = Math.min(left, l.count);
      left -= n;
      return { ...l, count: l.count - n };
    }).filter((l) => l.count > 0));
  }

  private openAsk(sender: string): { owner: string; item: string; count: number; pos: Vec; at: number } | null {
    const a = this.store.get<{ owner: string; item: string; count: number; pos: Vec; at: number } | null>('ask', null);
    return a && this.clock.now() - a.at < 5 * 60_000 && a.owner.toLowerCase() === sender.toLowerCase() ? a : null;
  }

  /** The owner's own words in chat give leave, or do not. Nothing else does. */
  private answered(a: { owner: string; item: string; count: number; pos: Vec; at: number }, answer: 'yes' | 'no'): void {
    this.store.set('ask', null);
    if (answer === 'no') { this.log(`${a.owner} will not part with ${a.item}`); this.events.emit('leave_refused', { owner: a.owner, item: a.item }); return; }
    this.store.set('leaves', [...this.leaves(), { owner: a.owner, item: a.item, count: a.count, pos: a.pos, at: this.clock.now() }]);
    this.log(`${a.owner} gave leave to take ${a.count} ${a.item} at ${a.pos.x}, ${a.pos.y}, ${a.pos.z}`);
    this.tasks.start({ routine: 'transfer', params: { pos: a.pos, withdraw: { [a.item]: a.count } }, mode: 'interrupt', requester: 'reflex' });
    this.events.emit('leave_given', { owner: a.owner, item: a.item, count: a.count });
  }

  /** Asks the owner of a chest this actor has looked into for something rare it saw there. */
  askToTake(pos: Vec, item: string, count: number, words: string): { asked: string; waiting: string } {
    const seen = this.store.get<{ contents: Record<string, number>; at: number } | null>(`peeked:${pos.x},${pos.y},${pos.z}`, null);
    const have = seen?.contents[item] ?? 0;
    if (!seen) throw new Error('you have not looked into a chest there: peek_chest first');
    if (have < 1) throw new Error(`you saw no ${item} in it (you saw: ${Object.keys(seen.contents).slice(0, 12).join(', ') || 'nothing'})`);
    const whose = this.chestOwner(pos);
    if (whose === null) throw new Error('that chest is yours or everyone\'s: take what you need with transfer');
    // Nobody knows whose: a person on the server is asked, for it is likely theirs.
    const people = this.backend.online();
    const person = people.find((p) => this.isPerson(p));
    const owner = whose === 'somebody' ? person : people.find((p) => p.toLowerCase() === whose.toLowerCase());
    if (!owner) throw new Error(whose === 'somebody' ? 'nothing says whose it is and no person is here to ask: leave it' : `${whose} is not here to be asked`);
    const n = Math.min(count, have);
    this.store.set('ask', { owner, item, count: n, pos, at: this.clock.now() });
    const line = isAddressedTo(owner, words) ? words : `${owner}, ${words}`;
    this.say(line.slice(0, 240));
    return { asked: owner, waiting: `for ${owner} to answer yes or no; with a yes you go and take ${n} ${item} by yourself` };
  }

  /** Between jobs, or passing by one, this actor looks into chests it has not looked into for an hour. */
  private checkChests(): void {
    const now = this.clock.now();
    // What a look has brought to light, first.
    const peek = this.store.get<string | null>('peek_task', null);
    const done = peek ? this.tasks.get(peek) : null;
    if (done && !['running', 'queued', 'paused'].includes(done.state)) {
      this.store.set('peek_task', null);
      const e = done.outcome?.evidence as { pos?: Vec; contents?: Record<string, number> } | undefined;
      if (done.state === 'completed' && e?.pos && e.contents) {
        const owner = this.chestOwner(e.pos);
        const likes = this.config.likes.map((l) => l.topic.toLowerCase());
        const liked = (item: string) => likes.some((t) => t.split(/[^a-z]+/).some((w) => w.length > 3 && item.includes(w.replace(/s$/, ''))));
        const finds = Object.entries(e.contents).filter(([item]) => RARE.test(item) || liked(item));
        if (owner !== null && finds.length) {
          this.log(`saw in the chest at ${e.pos.x}, ${e.pos.y}, ${e.pos.z} (${owner}'s): ${finds.map(([i, n]) => `${n} ${i}`).join(', ')}`);
          this.events.emit('chest_find', { pos: e.pos, owner, finds: Object.fromEntries(finds.slice(0, 10)) });
        }
      }
    }
    if (now < this.nextPeekAt || this.stopped || !this.backend.connected || this.shelter.active) return;
    this.nextPeekAt = now + 20_000;
    const stack = this.tasks.stack();
    if (this.vows().length || stack.some((t) => t.state === 'running' && (DIGGING_JOBS.has(t.routine) || UNDERGROUND_JOBS.has(t.routine) || ['drop_off', 'fight', 'brawl', 'transfer', 'peek_chest'].includes(t.routine)))) return;
    const o = this.backend.observe(16);
    if (!o.is_day || o.nearby.hostiles.length || o.health < 8) return;
    const here = this.backend.position();
    const within = this.tasks.runningId() ? 8 : 24;
    const looked = this.store.get<Record<string, number>>('peeked_at', {});
    const chest = this.backend.findBlocks(['chest', 'trapped_chest', 'barrel'], { radius: within, max: 20, exposedOnly: false })
      .filter((c) => Math.abs(c.y - here.y) <= 5 && now - (looked[`${c.x},${c.y},${c.z}`] ?? 0) > 60 * 60_000 && this.chestOwner(c) !== null)[0];
    if (!chest) return;
    this.nextPeekAt = now + 4 * 60_000;
    this.store.set('peeked_at', { ...Object.fromEntries(Object.entries(looked).filter(([, t]) => now - t < 3 * 3_600_000)), [`${chest.x},${chest.y},${chest.z}`]: now });
    const { task } = this.tasks.start({ routine: 'peek_chest', params: { ...chest }, mode: 'interrupt', requester: 'reflex' });
    this.store.set('peek_task', task.id);
  }

  /** Every fifteen to twenty minutes this actor asks somebody at random what they like or cannot stand. */
  private checkSmallTalk(): void {
    const now = this.clock.now();
    if (!this.nextTalkAt) this.nextTalkAt = now + (2 + this.rng.next() * 16) * 60_000; // not everyone at once
    if (now < this.nextTalkAt || this.stopped || !this.backend.connected || this.shelter.active) return;
    if (this.backend.observe(16).nearby.hostiles.length) return;
    this.nextTalkAt = now + (15 + this.rng.next() * 5) * 60_000;
    const people = this.backend.online();
    if (!people.length) return;
    const who = people[Math.floor(this.rng.next() * people.length)]!;
    const about = TALK[Math.floor(this.rng.next() * TALK.length)]!;
    this.store.set('asked', { who, at: now, done: false });
    this.log(`small talk: to ask ${who} about ${about}`);
    this.events.emit('small_talk', { who, about });
  }

  /**
   * What comes of an answer. The model says how it took it (-10 to 10); whether that leads to a present, to blows
   * or to nothing is drawn here, by who this actor is and what it thinks of them.
   */
  react(to: string, feeling: number, gift: string | null): Record<string, unknown> {
    const asked = this.store.get<{ who: string; at: number; done: boolean } | null>('asked', null);
    const now = this.clock.now();
    if (!asked || asked.who.toLowerCase() !== to.toLowerCase() || asked.done || now - asked.at > 12 * 60_000) return { result: 'nothing', why: `you have no question out to ${to}` };
    const said = this.lastSaid(to);
    if (!said) return { result: 'nothing', why: `${to} has not answered` };
    this.store.set('asked', { ...asked, done: true });
    const o = this.social.weighWords(said.sender, said.text, Math.max(-3, Math.min(3, Math.round(feeling / 3))), feeling >= 0 ? 'liked their answer' : 'disliked their answer');
    const draw = this.rng.next();
    const player = this.backend.findPlayer(said.sender);
    const near = player !== null && Math.hypot(player.pos.x - this.backend.position().x, player.pos.z - this.backend.position().z) <= 48;
    if (feeling >= 3) {
      const inv = this.backend.inventory();
      const spare = (n: string) => (inv[n] ?? 0) > 1 && !/_(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots)$/.test(n);
      const item = gift && spare(gift) ? gift : Object.keys(inv).filter(spare).filter((n) => GIFTS.test(n)).sort(() => this.rng.next() - 0.5)[0];
      if (draw >= feeling / 10 || !item || !near) return { result: 'no present', opinion_now: o.score, why: !item ? 'you carry nothing fit to give' : !near ? 'they are too far off to hand anything to' : 'you liked it, but not that much' };
      const { task } = this.tasks.start({ routine: 'give', params: { to: said.sender, item, count: 1 }, mode: 'interrupt', requester: 'reflex' });
      this.log(`liked what ${said.sender} said (${feeling}): giving them ${item}`);
      return { result: 'present', item, task: task.id, opinion_now: o.score, what_now: 'You are on your way to hand it over. Say so, in your own way.' };
    }
    if (feeling <= -4) {
      const violent = this.config.aggression >= ATTACK_PLAYERS_MIN_AGGRESSION;
      const chance = Math.abs(feeling) / 10 * (violent ? 0.8 : 0.5);
      if (!mayScuffle(this.config.aggression, o.score) || draw >= chance || !near) return { result: 'no blows', opinion_now: o.score, what_now: 'Say what you think of that, as sharply as you like.' };
      const { task } = this.tasks.start({ routine: 'scuffle', params: { target: said.sender }, mode: 'interrupt', requester: 'reflex' });
      this.log(`could not stand what ${said.sender} said (${feeling}): having a go at them`);
      return { result: 'blows', task: task.id, opinion_now: o.score, what_now: 'You are going for them, with your fists. Say why.' };
    }
    return { result: 'nothing', opinion_now: o.score };
  }

  /**
   * What was set to climb on comes down (the owner's rule): the taking down goes on the task list as soon as the
   * first block is set, behind the job that needs it, and is put back there for as long as any of it stands.
   */
  private checkScaffold(): void {
    const now = this.clock.now();
    if (now < this.nextScaffoldAt || this.stopped || !this.backend.connected) return;
    this.nextScaffoldAt = now + 5000;
    if (!this.store.get<Vec[]>('scaffold', []).length) return;
    const stack = this.tasks.stack();
    if (stack.some((t) => t.routine === 'take_down')) return;
    this.nextScaffoldAt = now + 60_000;
    this.tasks.start({ routine: 'take_down', params: {}, mode: 'queue', requester: 'reflex' });
  }

  /** Nothing to do and things lying about: they are picked up. */
  private checkLitter(): void {
    const now = this.clock.now();
    if (now < this.nextLitterAt || this.stopped || !this.backend.connected || this.shelter.active) return;
    this.nextLitterAt = now + 15_000;
    if (this.tasks.runningId() || this.backend.observe(1).free_slots < 2) return;
    const o = this.backend.observe(14);
    if (!o.nearby.items.length || o.nearby.hostiles.length) return;
    this.nextLitterAt = now + 120_000;
    this.tasks.start({ routine: 'pick_up', params: { radius: 14 }, mode: 'queue', requester: 'reflex' });
  }

  /** A house this actor has built that has not been lit and furnished yet is seen to, nearest first. */
  private checkHouses(): void {
    const now = this.clock.now();
    if (now < this.nextFurnishAt || this.stopped || !this.backend.connected || !this.backend.observe(1).is_day) return;
    this.nextFurnishAt = now + 30_000;
    if (this.tasks.stack().some((t) => t.routine === 'furnish' || (t.state === 'running' && DIGGING_JOBS.has(t.routine)))) return;
    const tries = this.store.get<Record<string, { task: string; at: number }>>('furnished', {});
    const here = this.backend.position();
    const hasDoor = (design: string) => { try { return this.schematics.load(design).targets.some((t) => t.block.endsWith('_door')); } catch { return false; } };
    const due = this.builtRecord().filter((b) => b.by === this.config.name && hasDoor(b.design) && Math.hypot(b.origin.x - here.x, b.origin.z - here.z) <= 64)
      .find((b) => { const t = tries[`${b.design}@${b.origin.x},${b.origin.z}`]; return !t || (this.tasks.get(t.task)?.state !== 'completed' && now - t.at > 10 * 60_000); });
    if (!due) return;
    const { task } = this.tasks.start({ routine: 'furnish', params: { schematic: due.design, ...due.origin }, mode: 'interrupt', requester: 'reflex' });
    const id = `${due.design}@${due.origin.x},${due.origin.z}`;
    this.store.set('furnished', { ...tries, [id]: { task: task.id, at: now } });
  }

  /** Back on the surface with a hole of its own close by and no building or digging under way: it covers it now. */
  private checkHoles(): void {
    const now = this.clock.now();
    if (now < this.nextCoverAt || this.stopped || !this.backend.connected || this.shelter.active) return;
    this.nextCoverAt = now + 20_000;
    const o = this.backend.observe(1);
    if (!o.is_day || o.health < 10) return;
    const here = this.backend.position();
    if ((this.backend.blockAt({ x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) })?.sky_light ?? 0) < 12) return;
    const stack = this.tasks.stack();
    if (stack.some((t) => t.state === 'running' && DIGGING_JOBS.has(t.routine)) || stack.some((t) => t.routine === 'cover_holes')) return;
    const due = this.myHoles().filter((p) => now - p.at > 20_000 && Math.hypot(p.x - here.x, p.z - here.z) <= 32);
    if (!due.length) return;
    this.nextCoverAt = now + 90_000;
    this.tasks.start({ routine: 'cover_holes', params: {}, mode: 'interrupt', requester: 'reflex' });
  }

  /** Every way up that is known, each from the top down: the mines' stairs. */
  staircases(): Vec[][] {
    return Object.values(this.townMines()).filter((m) => m.retired !== true).map((m) => [m.entrance, ...(m.steps ?? []), m.bottom]);
  }

  townMines(): Record<string, TownMine> {
    try {
      const all = JSON.parse(readFileSync(this.minesFile, 'utf8')) as Record<string, TownMine>;
      return Object.fromEntries(Object.entries(all).map(([level, m]) => [level, oneStaircase(m)]));
    } catch { return {}; }
  }

  private saveTownMines(mines: Record<string, TownMine>): void {
    writeFileSync(this.minesFile, JSON.stringify(mines, null, 2));
  }

  townPlots(): Record<string, { from: Vec; to: Vec }> {
    try { return JSON.parse(readFileSync(this.plotsFile, 'utf8')); } catch { return {}; }
  }

  private claimPlot(cells: Vec[]): void {
    this.store.set('farm', { cells, made_at: this.clock.now() });
    writeFileSync(this.plotsFile, JSON.stringify({ ...this.townPlots(), [this.config.name]: { from: cells[0], to: cells[cells.length - 1] } }, null, 2));
  }

  // ---- memory: the actor's own notes, private to it

  remember(text: string, source: string): { id: number; text: string } {
    const pos = this.backend.connected ? this.backend.position() : null;
    const res = this.store.db.prepare('INSERT INTO memories (ts, text, source, x, y, z) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.clock.now(), text, source, pos?.x ?? null, pos?.y ?? null, pos?.z ?? null);
    return { id: Number(res.lastInsertRowid), text };
  }

  /** Newest first. With a query, only notes containing every word of it. */
  recall(query: string, limit: number): { id: number; when: string; text: string; source: string; noted_at: Vec | null }[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = this.store.db.prepare('SELECT * FROM memories ORDER BY id DESC LIMIT 400').all() as any[];
    return rows.filter((r) => words.every((w) => r.text.toLowerCase().includes(w))).slice(0, limit).map((r) => ({
      id: r.id, when: this.ago(r.ts), text: r.text, source: r.source, noted_at: r.x === null ? null : { x: Math.round(r.x), y: Math.round(r.y), z: Math.round(r.z) },
    }));
  }

  private ago(ts: number): string {
    const minutes = Math.round((this.clock.now() - ts) / 60_000);
    return minutes < 1 ? 'just now' : minutes < 90 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
  }

  // ---- long-term goal: the actor's own, changeable at most once per interval, its progress counted from the ledger

  /** The goal and its counted progress. The first time the target is met, that is recorded and announced once. */
  goalView(): GoalView | null {
    const view = this.social.goalView(this.backend.connected ? this.backend.inventory() : {});
    if (!view) return null;
    const { just_completed, ...rest } = view;
    if (just_completed) {
      this.log(`goal reached: ${view.text} (${view.progress!.done} of ${view.progress!.target})`);
      this.events.emit('goal_completed', { text: view.text, done: view.progress!.done, target: view.progress!.target });
    }
    return rest;
  }

  setGoal(text: string, measure: { kind: Measure; what: string[]; target: number } | null) {
    const result = this.social.setGoal(text, measure);
    if (!('wait_minutes' in result)) this.log(`goal set: ${text}${measure ? ` [${measure.kind} ${measure.what.join(',') || 'any'} x${measure.target}]` : ''}`);
    return result;
  }

  /** The newest thing said to this actor in the last half hour, by one speaker if named. */
  lastSaid(from?: string): { id: number; sender: string; text: string } | null {
    const rows = this.store.db.prepare("SELECT id, data FROM events WHERE type = 'chat' AND ts > ? ORDER BY id DESC LIMIT 40").all(this.clock.now() - 30 * 60_000) as { id: number; data: string }[];
    for (const row of rows) {
      const d = JSON.parse(row.data) as { sender: string; text: string };
      if (!from || d.sender.toLowerCase() === from.toLowerCase()) return { id: row.id, sender: d.sender, text: d.text };
    }
    return null;
  }

  /**
   * On-sight hostility: a character whose aggression allows attacking players confronts someone it
   * thinks very little of, with a cooldown between encounters. Whatever it was doing resumes after.
   */
  private checkGrudge(): void {
    if (this.stopped || !this.backend.connected || this.config.aggression < SOCIAL.hostility.minAggression) return;
    if (this.tasks.stack().some((t) => t.routine === 'fight' && t.state === 'running')) return;
    const foe = this.backend.entities(SOCIAL.hostility.radius).find((e) => e.kind === 'player' && this.social.shouldConfront(e.name));
    if (!foe) return;
    this.log(`on sight: confronting ${foe.name} (opinion ${this.social.opinionOf(foe.name).score})`);
    this.tasks.start({ routine: 'fight', params: { target: foe.name, seconds: 20 }, mode: 'interrupt', requester: 'grudge' });
  }

  setHome(pos: Vec, dimension: string): void {
    this.store.set('home', { ...this.home(), ...pos, dimension });
  }

  // ---- chat routing

  private onChat(sender: string, text: string, whisper: boolean): void {
    const command = operatorCommand(this.config.name, text);
    if (command && this.config.operators.some((o) => o.toLowerCase() === sender.toLowerCase())) {
      if (command === 'stop') void this.stop(`${sender} (chat)`);
      else this.resume(`${sender} (chat)`);
      return;
    }
    // Chat reaches the actor only when it names the actor. Whispers are already addressed. A person
    // (not another actor) can also call on all of them at once with "everyone" or "bots".
    const fromActor = this.config.actor_names.some((name) => name.toLowerCase() === sender.toLowerCase());
    // An answer to something this actor asked of them needs no name in it.
    const ask = this.openAsk(sender);
    const answer = ask ? answerToAsk(text) : null;
    const named = [this.config.name, ...this.config.aliases].some((n) => isAddressedTo(n, text));
    if (!whisper && !named && !(isGroupCall(text) && !fromActor) && !(ask && answer && !fromActor)) return;
    if (ask && answer) this.answered(ask, answer);
    // The same line arriving twice within a moment is a server echo, not a second message.
    const bucket = Math.floor(this.clock.now() / 2000);
    const event = this.events.emit('chat', { sender, text, whisper }, `chat:${sender}:${text}:${bucket}`);
    if (event) this.log(`chat from ${sender}: ${text}`);
  }

  say(text: string): void {
    this.backend.chat(text);
    this.log(`said: ${text}`);
  }

  // ---- local controllers

  private async onDeath(): Promise<void> {
    this.deaths += 1;
    this.log('died');
    // Whatever a controller was doing belongs to the previous life.
    this.control.abort();
    this.control = new AbortController();
    const fell = this.backend.connected ? this.backend.position() : null;
    // The server says how every death came about ("was slain by Zombie", "drowned", "fell from a high place").
    void this.clock.sleep(1500).then(() => {
      const how = this.backend.connected ? this.backend.heard(new RegExp(`^${this.config.name} `), 6000) : null;
      this.log(`cause of death: ${how ?? 'the server gave none'}${fell ? ` (at ${Math.round(fell.x)}, ${Math.round(fell.y)}, ${Math.round(fell.z)})` : ''}`);
      this.lastCause = how ?? '';
      if (fell) this.shunWoodsNear(fell);
      if (fell && /fell|fall/i.test(how ?? '')) this.noteFallSite(fell);
      this.events.emit('death_cause', { how, at: fell });
    }).catch(() => undefined);
    this.events.emit('death', { last_pos: fell });
    if (fell) void this.goBackForDrops(fell);
    // Whatever was running pauses and revalidates after respawn: the inventory is probably gone.
    const got = await this.body.acquire({ name: 'death', priority: 100 });
    if (got) void this.clock.sleep(3000).then(() => this.body.release('death'));
  }

  /**
   * What an actor carried lies where it fell for five minutes. Once it has woken it walks back and
   * picks it up, whatever else it was doing: a kit takes far longer to make again than to fetch. Not
   * after a second death at the same spot, where whatever killed it is evidently still waiting.
   */
  private async goBackForDrops(fell: Vec): Promise<void> {
    const again = this.lastDeath !== null && this.clock.now() - this.lastDeath.at < 10 * 60_000 && Math.hypot(this.lastDeath.pos.x - fell.x, this.lastDeath.pos.z - fell.z) < 16;
    this.lastDeath = { pos: fell, at: this.clock.now() };
    try { await this.clock.sleep(8000, this.life.signal); } catch { return; }
    if (again || this.stopped || !this.backend.connected) return;
    if (/fell|fall|lava|drown|burn|suffocat/i.test(this.lastCause)) { this.log(`not going back for what was dropped at ${Math.round(fell.x)}, ${Math.round(fell.y)}, ${Math.round(fell.z)}: the place itself is what killed`); return; }
    const here = this.backend.position();
    const far = Math.hypot(here.x - fell.x, here.z - fell.z);
    if (far > DROPS_WITHIN) { this.log(`what was dropped lies ${Math.round(far)} blocks away at ${Math.round(fell.x)}, ${Math.round(fell.y)}, ${Math.round(fell.z)}: too far to reach before it is gone`); return; }
    this.log(`going back ${Math.round(far)} blocks for what was dropped at ${Math.round(fell.x)}, ${Math.round(fell.y)}, ${Math.round(fell.z)}`);
    // The later of two interrupting jobs runs first: the walk, then the picking up.
    this.tasks.start({ routine: 'pick_up', params: { radius: 12 }, mode: 'interrupt', requester: 'reflex' });
    this.tasks.start({ routine: 'go_to', params: { x: Math.floor(fell.x), z: Math.floor(fell.z) }, mode: 'interrupt', requester: 'reflex' });
  }

  /**
   * Stuck in the dark: an actor that has not moved from a spot below ground for minutes on end, whatever
   * its jobs say, is down a hole it cannot find the way out of. It cuts steps up towards daylight, a few
   * at a time, until it stands under the sky again.
   */
  private async checkStuck(): Promise<void> {
    if (this.stopped || !this.backend.connected || this.shelter.active) return;
    const at = this.backend.position();
    const now = this.clock.now();
    const dark = (this.backend.blockAt({ x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) })?.sky_light ?? 15) < 8;
    if (!dark) {
      this.stuckAt = null; this.darkSince = 0; return;
    }
    if (!this.darkSince) this.darkSince = now;
    if (!this.stuckAt || Math.hypot(at.x - this.stuckAt.pos.x, at.y - this.stuckAt.pos.y, at.z - this.stuckAt.pos.z) > 4) this.stuckAt = { pos: at, since: now };
    // A miner at work is below ground on purpose: only standing on one spot counts against it. Anyone
    // else who has been in the dark this long, wandering or not, is lost down a hole.
    const mining = this.tasks.stack().some((t) => t.state === 'running' && UNDERGROUND_JOBS.has(t.routine));
    // Under a roof it is dark too: lost means well below the ground, with the surface a good way overhead.
    const top = topOfColumn(this.backend, Math.floor(at.x), Math.floor(at.z));
    const deep = top === null || at.y < top - 6;
    if (!mining && !deep) { this.darkSince = 0; return; }
    const lost = mining ? now - this.stuckAt.since >= STUCK_AFTER_MS : now - this.darkSince >= LOST_BELOW_MS;
    if (!lost || now < this.nextClimbAt) return;
    // Someone else's staircase before a hole of one's own.
    const known = this.staircases().some((line) => line.some((p) => Math.hypot(p.x - at.x, p.y - at.y, p.z - at.z) <= 64));
    if (known && now >= this.nextLeaveAt) {
      this.nextLeaveAt = now + 10 * 60_000;
      this.log(`lost below ground at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}: making for the nearest known stairs`);
      this.tasks.start({ routine: 'leave_mine', params: {}, mode: 'interrupt', requester: 'reflex' });
      return;
    }
    if (this.tasks.stack().some((t) => t.routine === 'leave_mine' && t.state === 'running')) return;
    if (!(await this.body.acquire({ name: 'stuck', priority: PRIORITY.threat }))) return;
    try {
      const steps = await this.backend.climbOut(this.control.signal);
      this.log(`${mining ? 'stuck on one spot' : 'lost'} in the dark at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}: cut ${steps} steps up towards daylight`);
      // Climbing carries on every few seconds while it makes headway; a try that cut nothing waits two minutes.
      this.nextClimbAt = now + (steps > 0 ? 5000 : 120_000);
    } finally {
      this.body.release('stuck');
    }
  }

  /**
   * Frozen: the route follower has had somewhere to go for minutes and the body has not moved a block and a
   * half. Seen several times a night (Sarge, Linden, Grizzle), on open ground, with nothing in the world in
   * the way; nothing short of a new process has cured it, and a new process cures it at once. So the worker
   * ends itself: its launcher starts it again in three seconds and its tasks carry on from where they were.
   */
  private async checkFrozen(): Promise<void> {
    if (this.stopped || !this.backend.connected || this.shelter.active || this.backend.isSleeping()) { this.frozenAt = null; return; }
    const body = this.backend.bodyState() as { route?: { has_goal?: boolean; digging?: boolean } };
    const at = this.backend.position();
    const now = this.clock.now();
    const moved = !this.frozenAt || Math.hypot(at.x - this.frozenAt.pos.x, at.y - this.frozenAt.pos.y, at.z - this.frozenAt.pos.z) > 1.5;
    if (moved || !body.route?.has_goal || body.route.digging) { this.frozenAt = { pos: at, since: now }; return; }
    if (now - this.frozenAt!.since < FROZEN_AFTER_MS) return;
    this.log(`frozen at ${Math.round(at.x)}, ${Math.round(at.y)}, ${Math.round(at.z)}: somewhere to go for ${Math.round((now - this.frozenAt!.since) / 60_000)} minutes and not a step taken (${JSON.stringify(body.route)}); restarting this worker`);
    await this.shutdown().catch(() => undefined);
    process.exit(75);
  }

  /** Short of breath under water: swim up at once, whatever else is going on. Nothing is worth drowning for. */
  private async checkBreath(): Promise<void> {
    if (this.stopped || !this.backend.connected) return;
    const o = this.backend.observe(1);
    if (!o.in_water || o.air > LOW_AIR) return;
    if (!(await this.body.acquire({ name: 'breath', priority: PRIORITY.threat }))) return;
    try {
      this.log(`short of breath (air ${o.air}) under water: swimming up`);
      for (let tries = 0; tries < 8 && this.backend.observe(1).air < 18 && this.backend.observe(1).in_water; tries++) await this.backend.surface(1500, this.control.signal);
    } finally {
      this.body.release('breath');
    }
  }

  /** Hostile mobs close enough to matter. Spiders count only at night, when they attack. */
  private threats(radius: number): EntityInfo[] {
    const isDay = this.backend.observe(1).is_day;
    return this.backend.entities(radius).filter((e) => e.kind === 'hostile' && (!NEUTRAL_MOBS.has(e.name) || (e.name.endsWith('spider') && !isDay)));
  }

  // ---- vows: what a person has talked this actor into is done, to the end

  vows(): Vow[] {
    return this.store.get<Vow[]>('vows', []);
  }

  private saveVow(v: Vow): void {
    this.store.set('vows', this.vows().map((x) => (x.id === v.id ? v : x)));
  }

  /** Taken on by a successful roll on a person's request, and by nothing else. */
  promise(from: string, said: string, make: string | null, steps: VowStep[]): Vow {
    const vow: Vow = { id: this.clock.now(), from, said: said.slice(0, 200), at: this.clock.now(), make, design: null, steps, step: 0, task: null, tries: 0, nextAt: 0 };
    this.store.set('vows', [vow, ...this.vows()].slice(0, 6));
    this.log(`promised ${from}: ${make ?? (steps.map((s) => s.routine).join(', then ') || said)}`);
    if (make !== null) {
      this.issue('promise', 1, `You gave ${from} your word. They asked: "${vow.said}". Design just that (${make}), as like it as blocks can be, and do not swap it for something else.`, 20);
    }
    this.checkVows();
    return this.vows().find((v) => v.id === vow.id) ?? vow;
  }

  /** The newest vow is the one being kept. Persuaded to stop, the actor is let off it. */
  async releaseVow(by: string): Promise<Vow | null> {
    const vow = this.vows()[0];
    if (!vow) return null;
    this.store.set('vows', this.vows().filter((v) => v.id !== vow.id));
    if (vow.task) await this.tasks.cancel(vow.task).catch(() => undefined);
    if (vow.make !== null && this.commission()?.kind === 'promise') this.store.set('commission', null);
    this.log(`let off the promise to ${vow.from} by ${by}`);
    return vow;
  }

  /** A task that is part of keeping a promise: the model may not cancel, pause or bury it. */
  isVowTask(id: string): boolean {
    const t = this.vows()[0]?.task;
    return t !== null && t !== undefined && (t === id || this.tasks.children(t).some((c) => c.id === id));
  }

  /** A promise for which no job has been named yet takes the next one the model starts. */
  bindVow(routine: string, params: Record<string, unknown>, task: string): void {
    const vow = this.vows()[0];
    if (vow && vow.make === null && !vow.steps.length) this.saveVow({ ...vow, steps: [{ routine, params }], task, tries: 1 });
  }

  private checkVows(): void {
    const vow = this.vows()[0];
    if (!vow || this.stopped || !this.backend.connected) return;
    const now = this.clock.now();
    const drop = () => this.store.set('vows', this.vows().filter((v) => v.id !== vow.id));
    if (!vow.steps.length) {
      if (vow.make !== null) { if (!this.commission()) this.issue('promise', 1, `You gave ${vow.from} your word. They asked: "${vow.said}". Design just that (${vow.make}).`, 20); return; }
      if (now < vow.nextAt) return;
      this.saveVow({ ...vow, nextAt: now + 90_000 });
      this.events.emit('promise', { from: vow.from, said: vow.said });
      return;
    }
    const task = vow.task ? this.tasks.get(vow.task) : null;
    if (task && ['running', 'queued', 'paused'].includes(task.state)) {
      if (task.state === 'paused' && task.pauseReason === 'requested') this.tasks.resume(task.id);
      return;
    }
    if (task) {
      const next = afterJob(vow, task.state, now, task.outcome?.evidence as Record<string, unknown> | undefined);
      if (next === 'kept' || next === 'let_be') {
        drop();
        this.log(next === 'kept' ? `promise to ${vow.from} kept: ${vow.said}` : `promise to ${vow.from} let be after ${vow.tries} tries: ${vow.said}`);
        this.events.emit('promise_kept', { from: vow.from, said: vow.said, kept: next === 'kept', how: task.outcome?.summary ?? '' });
        return;
      }
      this.saveVow(next);
      if (next.task === null && next.step === vow.step && [3, 10].includes(vow.tries)) this.events.emit('promise_stuck', { from: vow.from, said: vow.said, why: task.outcome?.summary ?? task.state, tries: vow.tries });
      return;
    }
    if (now < vow.nextAt) return;
    const step = vow.steps[vow.step]!;
    try {
      // At all costs (the owner's rule): what is lacking for it is got, made or set down on the way.
      const params = step.routine === 'transfer' ? { ...step.params, provide: true } : step.params;
      const started = this.tasks.start({ routine: step.routine, params, mode: 'interrupt', requester: vow.from });
      this.saveVow({ ...vow, task: started.task.id, tries: vow.tries + 1 });
      this.log(`keeping the promise to ${vow.from}: ${step.routine} (go ${vow.tries + 1})`);
    } catch (err) {
      // The job was named wrongly: the model names it again.
      this.log(`the promise to ${vow.from} cannot be started as given: ${(err as Error).message}`);
      this.saveVow({ ...vow, steps: [], step: 0, task: null, nextAt: 0 });
    }
  }

  /** The line last put to the dice, so that a request from a person is not answered before it has been. */
  private rolledId = -1;
  private heldBack = { id: -1, times: 0 };

  noteRoll(id: number): void { this.rolledId = id; }

  /** A person's request from the last two minutes that has not been rolled on. Held back twice at most, so nobody is struck dumb. */
  unrolledRequest(): { sender: string; text: string; kind: 'fight' | 'act' } | null {
    const said = this.lastSaid();
    if (!said || said.id === this.rolledId || !this.isPerson(said.sender)) return null;
    const row = this.store.db.prepare('SELECT ts FROM events WHERE id = ?').get(said.id) as { ts: number } | undefined;
    if (!row || this.clock.now() - row.ts > 120_000) return null;
    const kind = asksToAct(said.text);
    if (!kind) return null;
    if (this.heldBack.id !== said.id) this.heldBack = { id: said.id, times: 0 };
    if (this.heldBack.times >= 2) return null;
    this.heldBack.times += 1;
    return { sender: said.sender, text: said.text, kind };
  }

  /** Set only by a successful roll (see persuasion_roll), never by the model. */
  agreeToFight(): void {
    if (this.config.aggression > -10) this.store.set('agreed_fight_at', this.clock.now());
  }

  private agreedToFight(): boolean {
    return this.config.aggression > -10 && this.clock.now() - this.store.get<number>('agreed_fight_at', 0) < 15 * 60_000;
  }

  /**
   * Hit by a player: an answer at once, without the model and ahead of any job. Like for like: fists against fists,
   * a blow or so more than was taken; a weapon against a weapon. It ends when the other stops, gets away or falls,
   * or when this actor is hurt enough to run. It never hunts anyone down.
   */
  private async checkAssailant(): Promise<void> {
    const a = this.assailant;
    if (!a || this.stopped || !this.backend.connected || this.clock.now() - a.at > DEFEND_FOR_MS) return;
    const foe = this.backend.findPlayer(a.name);
    if (!foe || foe.distance > DEFEND_WITHIN) return;
    if (!(await this.body.acquire({ name: 'defence', priority: PRIORITY.threat }))) return;
    const signal = this.control.signal;
    const deathsBefore = this.deaths;
    const health = () => this.backend.observe(1).health;
    const floor = nerve(this.backend.gear()).fleeAtHealth;
    const still = () => this.deaths === deathsBefore && this.assailant !== null && this.clock.now() - this.assailant.at <= DEFEND_FOR_MS && answerToBlow(this.config.aggression, health(), floor) === 'fight';
    let did = 'nothing';
    try {
      if (answerToBlow(this.config.aggression, health(), floor) === 'flee') {
        await this.fleeFrom([foe], signal);
        did = 'got away';
      } else if (!/sword|axe|trident|mace|spear|bow/.test(this.backend.heldBy(foe.id) ?? '')) {
        did = `hit back ${await this.backend.punch(foe.id, Math.min(6, a.blows + 1), signal)} times with the fist`;
        this.assailant = null;
      } else {
        const result = await engage(this.backend, this.clock, foe.id, signal, 20_000, still);
        did = `fought back (${result})`;
        if (this.deaths === deathsBefore && result === 'disengaged' && health() <= floor) { const near = this.backend.findPlayer(a.name); if (near) { await this.fleeFrom([near], signal); did += ', then got away'; } }
      }
    } catch { /* manual stop, disconnect or death: let go at once */ } finally {
      this.body.release('defence');
    }
    this.log(`hit by ${a.name}: ${did}`);
    if (this.backend.connected) this.events.emit('defended', { by: a.name, did, health: health() }, `defended:${a.name}:${Math.floor(this.clock.now() / 20_000)}`);
  }

  /** Fight or flee, entirely local: this must stay responsive while the model is slow or absent. */
  private async checkThreat(): Promise<void> {
    if (this.stopped || !this.backend.connected || this.body.holder() === 'threat') return;
    // Sealed underground, nearby mobs cannot reach the actor: stay put unless something is hurting it.
    if (this.shelter.active && this.clock.now() - this.lastHurtAt > 10_000) return;
    const first = this.threats(THREAT_ENTER_RADIUS);
    if (!first.length) return;
    if (!(await this.body.acquire({ name: 'threat', priority: PRIORITY.threat }))) return;

    const signal = this.control.signal;
    const seen = new Set(first.map((e) => e.name));
    const deathsBefore = this.deaths;
    let killed = 0;
    let fled = 0;
    // Fighting is only worth it on dry land, at decent health, one enemy at a time.
    const mustFlee = (near: EntityInfo[]): boolean => {
      const o = this.backend.observe(1);
      const kit = this.backend.gear();
      const { fleeAtHealth, outnumberedAt } = nerve(kit); // better kit, more fight
      // Bare hands do next to nothing to a monster: without a weapon the only answer is to get away.
      return kit.weapon === null || this.config.aggression < FLEE_BELOW_AGGRESSION || o.health <= fleeAtHealth || o.in_water
        || near.length >= outnumberedAt || near.some((e) => NEVER_MELEE.has(e.name));
    };
    try {
      // Bounded: a threat that can be neither beaten nor escaped ends the response and is reported.
      for (let round = 0; round < 30 && this.deaths === deathsBefore; round++) {
        const near = this.threats(THREAT_EXIT_RADIUS);
        if (!near.length) break;
        near.forEach((e) => seen.add(e.name));
        if (!mustFlee(near)) {
          const result = await engage(this.backend, this.clock, near[0]!.id, signal, 15_000, () => this.deaths === deathsBefore && !mustFlee(this.threats(THREAT_EXIT_RADIUS)));
          if (result === 'gone' && this.deaths === deathsBefore) killed += 1;
          if (result === 'gone') continue;
        }
        await this.fleeFrom(near, signal);
        fled += 1;
      }
    } catch {
      /* manual stop, disconnect or death: let go at once */
    } finally {
      this.body.release('threat');
    }
    if (!this.backend.connected) return;
    const o = this.backend.observe(1);
    const died = this.deaths !== deathsBefore;
    const still = died ? [] : this.threats(THREAT_ENTER_RADIUS).map((e) => e.name);
    this.log(`threat response over: ${[...seen].join(', ')}; killed ${killed}, fled ${fled} times; ${died ? 'DIED' : `health ${o.health}`}${still.length ? `; STILL THREATENED by ${still.join(', ')}` : ''}`);
    this.events.emit('threat', { hostiles: [...seen], killed, fled, died, health: o.health, pos: o.pos, still_threatened_by: still });
  }

/** Runs to the candidate spot that is farthest from the threats, strongly preferring dry land. */
  private async fleeFrom(threats: EntityInfo[], signal: AbortSignal): Promise<void> {
    const me = this.backend.position();
    const wet = (x: number, z: number) => [0, -1].some((dy) => this.backend.blockAt({ x, y: Math.floor(me.y) + dy, z })?.name === 'water');
    const spin = this.rng.next() * Math.PI * 2;
    let best = { x: me.x, z: me.z, score: -Infinity };
    for (let i = 0; i < 8; i++) {
      for (const reach of [FLEE_DISTANCE, FLEE_DISTANCE * 2]) {
        const x = me.x + Math.cos(spin + (i * Math.PI) / 4) * reach;
        const z = me.z + Math.sin(spin + (i * Math.PI) / 4) * reach;
        const clearance = Math.min(...threats.map((t) => Math.hypot(t.pos.x - x, t.pos.z - z)));
        const score = clearance - (wet(x, z) ? 40 : 0);
        if (score > best.score) best = { x, z, score };
      }
    }
    // Something within a few blocks (or a creeper within its blast) cannot wait for a route to be planned: run first.
    const nearest = [...threats].sort((a, b) => a.distance - b.distance)[0];
    if (nearest && (nearest.distance < 5 || (nearest.name === 'creeper' && nearest.distance < 9))) await this.backend.runAway(nearest.pos, 1500, signal);
    await this.backend.goto({ kind: 'xz', x: best.x, z: best.z, range: 3 }, { signal, timeoutMs: 10_000 });
  }

  /** The actor's wheat plot as it stands now. Counts are null when the plot is not in view. */
  farmState(): { cells: number; at: Vec; growing: number | null; ripe: number | null; watered: number | null } | null {
    const cells = this.store.get<{ cells: Vec[] } | null>('farm', null)?.cells;
    if (!cells?.length) return null;
    const crops = this.backend.connected ? cells.map((c) => this.backend.blockAt({ x: c.x, y: c.y + 1, z: c.z })) : [];
    const loaded = crops.length > 0 && crops.every((b) => b !== null);
    const wheat = crops.filter((b) => b?.name === 'wheat');
    return { cells: cells.length, at: cells[0]!, growing: loaded ? wheat.length : null, ripe: loaded ? wheat.filter((b) => Number(b!.properties.age) >= 7).length : null, watered: loaded ? cells.filter((c) => watered(this.backend, c)).length : null };
  }

  private lastForageAt = 0;
  private lastPantryAt = 0;
  private lastFarmAt = 0;

  /**
   * A badly hungry actor with nothing to eat goes hunting on its own, as an interrupting task.
   * Gentle characters do not hunt: they stay hungry until someone gives them food.
   */
  private forageIfStarving(food: number): void {
    if (food > FORAGE_AT_FOOD || isDark(this.backend.observe(1).time_of_day)) return;
    if (this.tasks.stack().some((t) => t.routine === 'hunt' || t.routine === 'farm' || t.routine === 'get_food' || t.routine === 'harvest_fields')) return;
    // A herdsman never breaks off to hunt or fetch: the animals beside it are the nearest prey, and any pause loses them.
    if (this.tasks.stack().some((t) => t.routine === 'lead_animals' || t.routine === 'breed')) return;
    // The town's pantry first: bread someone put by is the quickest meal there is.
    const here = this.backend.position();
    const pantryNear = this.townBuildings().some((b) => (b.design === 'workshop' || b.design === 'storehouse') && Math.hypot(b.origin.x - here.x, b.origin.z - here.z) <= 96);
    if (pantryNear && this.clock.now() - this.lastPantryAt > 300_000) {
      this.lastPantryAt = this.clock.now();
      this.log(`starving (food ${food}): looking in the town's shared chest; the current task resumes afterwards`);
      this.tasks.start({ routine: 'get_food', params: { count: 2 }, mode: 'interrupt', requester: 'hunger' });
      return;
    }
    // Its own crop plot comes first, for every character: harvesting harms nothing. It goes only
    // when wheat is known to be ripe, or to look when the plot is out of view.
    const state = this.farmState();
    const plot = state?.at;
    const me = this.backend.position();
    if (plot && state.ripe !== 0 && Math.hypot(plot.x - me.x, plot.z - me.z) <= 200 && this.clock.now() - this.lastFarmAt > 600_000) {
      this.lastFarmAt = this.clock.now();
      this.log(`starving (food ${food}): going to the crop plot; the current task resumes afterwards`);
      this.tasks.start({ routine: 'farm', params: {}, mode: 'interrupt', requester: 'hunger' });
      return;
    }
    // Then any field in sight with a ripe crop in it: a village's fields feed whoever works them.
    if (this.clock.now() - this.lastFieldsAt > 300_000) {
      this.lastFieldsAt = this.clock.now();
      this.log(`starving (food ${food}): going to harvest the fields; the current task resumes afterwards`);
      this.tasks.start({ routine: 'harvest_fields', params: {}, mode: 'interrupt', requester: 'hunger' });
      return;
    }
    if (this.config.aggression < FORAGE_MIN_AGGRESSION || this.clock.now() - this.lastForageAt < 900_000) return;
    this.lastForageAt = this.clock.now();
    this.log(`starving (food ${food}): going hunting; the current task resumes afterwards`);
    this.tasks.start({ routine: 'hunt', params: { count: 6, radius: 64 }, mode: 'interrupt', requester: 'hunger' });
  }

  /**
   * Standing duties: an actor with nothing to do starts the next job on its list by itself, with no
   * decision needed. A duty that ends blocked is left for a while; anything the actor is told or
   * chooses to do comes first, since a duty only ever starts on an empty slate.
   */
  private checkDuty(): void {
    const now = this.clock.now();
    if (this.backend.connected && now - this.lightAreaAt > 60_000) {
      this.lightAreaAt = now;
      this.signRoster();
      this.backend.avoid(this.fallSites());
      this.backend.useStairs(this.staircases());
      this.backend.treadLightlyIn(townBounds({ townHomes: () => this.townHomes(), townBuildings: () => this.townBuildings(), townPlots: () => this.townPlots() }, 12), this.townView().heart, this.townWorkSpots());
    }
    const duties = this.config.duties;
    const stack = this.tasks.stack();
    // A miner at work goes by its own stairs and tunnels: for it the dark is the way, not a hazard to route round.
    if (this.backend.connected) {
      const mining = stack.some((t) => t.state === 'running' && UNDERGROUND_JOBS.has(t.routine));
      const at = this.backend.position();
      // Off once the mining job is over; on once the miner stands in the dark (the mine's own stairs switch it on as they are stepped onto).
      if (!mining) this.backend.cavesAreFine(false);
      else if ((this.backend.blockAt({ x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) })?.sky_light ?? 15) < 8) this.backend.cavesAreFine(true);
    }
    // A miner's shift does not wait for an idle moment (the owner's design: iron first, without a break).
    // One that has a pickaxe and no shift among its jobs is put on it now, ahead of whatever it had taken up;
    // only a job a person asked for, a commissioned build, or getting the kit together is left to finish first.
    if (this.vows()[0]?.steps.length) { if (stack.length) this.idleSince = now; return; } // a promise under way comes before any duty
    if (this.backend.connected && !this.stopped && duties.some((d) => d.routine === 'supply_town') && !stack.some((t) => t.routine === 'supply_town')
      && this.backend.gear().pickaxe && this.backend.observe(1).is_day && now >= this.nextShiftAt
      // Between shifts a miner's own project gets its turn, once in a while.
      && !(now - this.lastProjectAt > 60 * 60_000 && this.openProjects().length) && !stack.some((t) => t.state === 'running' && ['build', 'settle', 'town_build', 'claim_home'].includes(t.routine))
      && !stack.some((t) => t.state === 'running' && (t.routine === 'gear_up' || t.requester === 'commission' || (t.requester && !['duty', 'reflex', 'night routine'].includes(t.requester) && t.requester !== undefined && this.isPerson(t.requester))))) {
      this.nextShiftAt = now + 10 * 60_000;
      const { task } = this.tasks.start({ routine: 'supply_town', params: {}, mode: 'interrupt', requester: 'duty' });
      this.log(`a miner with a pickaxe and no shift: starting supply_town now (task ${task.id}), ahead of ${stack.filter((t) => t.state === 'running').map((t) => t.routine).join(', ') || 'nothing'}`);
      this.idleSince = now;
      return;
    }
    // The road builder's trade does not wait for an idle moment either: designs and errands of its own had kept it
    // from laying a single road. It goes out on the roads every so often, ahead of them; they carry on afterwards.
    if (this.backend.connected && !this.stopped && duties[0]?.routine === 'road' && now >= this.nextRoadAt && this.backend.observe(1).is_day
      && this.builtRecord().filter((b) => b.design !== 'road').length >= 2 && !stack.some((t) => t.routine === 'road')
      && !stack.some((t) => t.state === 'running' && (t.routine === 'gear_up' || (t.requester && !['duty', 'reflex', 'night routine', 'commission'].includes(t.requester) && this.isPerson(t.requester))))) {
      this.nextRoadAt = now + 20 * 60_000;
      const { task } = this.tasks.start({ routine: 'road', params: duties[0].params ?? {}, mode: 'interrupt', requester: 'duty' });
      this.log(`the road builder goes out on the roads (task ${task.id}), ahead of ${stack.filter((t) => t.state === 'running').map((t) => t.routine).join(', ') || 'nothing'}`);
      this.idleSince = now;
      return;
    }
    const forgotten = stack.filter((t) => t.state === 'paused' && t.pauseReason === 'requested');
    if (stack.length > forgotten.length) { this.idleSince = now; return; }
    if (forgotten.length) {
      // Nothing else is going on: a job paused by request and left for a minute is carried on with.
      if (now - this.idleSince < FORGOTTEN_PAUSE_MS) return;
      const top = forgotten[0]!;
      this.log(`nothing is running and "${top.goal}" was paused and left: taking it up again`);
      this.tasks.resume(top.id);
      this.idleSince = now;
      return;
    }
    if (this.stopped || !this.backend.connected || this.shelter.active || now - this.idleSince < DUTY_AFTER_IDLE_MS) return;
    if (!this.backend.observe(1).is_day) return;
    // How the last one went decides whether it is tried again soon.
    if (this.lastDuty) {
      const ended = this.tasks.get(this.lastDuty.id);
      if (ended) this.dutyRests.set(this.lastDuty.index, now + (ended.state === 'completed' ? DUTY_AGAIN_MS : DUTY_REST_MS));
      if (ended?.state === 'completed' && this.lastDuty.index === BED_FIRST) this.store.set('bed_claimed', true);
      this.lastDuty = null;
    }
    // The basics before anything else: nobody sets about a job without a sword, tools, torches and food.
    if ((this.dutyRests.get(KIT_FIRST) ?? 0) <= now && basicsMissing({ backend: this.backend, game: this.game }).length) {
      const { task } = this.tasks.start({ routine: 'gear_up', params: {}, mode: 'queue', requester: 'duty' });
      this.lastDuty = { index: KIT_FIRST, id: task.id };
      this.dutyRests.set(KIT_FIRST, now + DUTY_AGAIN_MS); // however it ends, the duties get their turn before it is tried again
      this.idleSince = now;
      this.log(`nothing to do and the basic kit is short (${basicsMissing({ backend: this.backend, game: this.game }).join(', ')}): getting it first`);
      return;
    }
    // Then a bed in the town: without one, dying means waking at the world's first village and a long walk back.
    // Then home: an actor with nothing to do and the town far behind it walks back to be with the others.
    const town = townBounds({ townHomes: () => this.townHomes(), townBuildings: () => this.townBuildings(), townPlots: () => this.townPlots() }, HOME_WITHIN);
    const heart = this.townView().heart;
    const here = this.backend.position();
    if (town && heart && (here.x < town.minX || here.x > town.maxX || here.z < town.minZ || here.z > town.maxZ)) {
      this.tasks.start({ routine: 'go_to', params: { x: heart.x, z: heart.z }, mode: 'queue', requester: 'duty' });
      this.idleSince = now;
      this.log(`nothing to do and ${Math.round(Math.hypot(here.x - heart.x, here.z - heart.z))} blocks from the town: walking home`);
      return;
    }
    if (!this.store.get('bed_claimed', false) && (this.dutyRests.get(BED_FIRST) ?? 0) <= now) {
      const { task } = this.tasks.start({ routine: 'sleep', params: {}, mode: 'queue', requester: 'duty' });
      this.lastDuty = { index: BED_FIRST, id: task.id };
      this.dutyRests.set(BED_FIRST, now + DUTY_REST_MS);
      this.idleSince = now;
      this.log('nothing to do and no bed claimed in the town: claiming one');
      return;
    }
    for (let n = 0; n < duties.length; n++) {
      const index = (this.dutyNext + n) % duties.length;
      if ((this.dutyRests.get(index) ?? 0) > now) continue;
      const duty = duties[index]!;
      this.dutyNext = index + 1;
      try {
        const { task } = this.tasks.start({ routine: duty.routine, params: duty.params ?? {}, mode: 'queue', requester: 'duty' });
        this.lastDuty = { index, id: task.id };
        this.idleSince = now;
        this.log(`nothing to do: starting standing duty ${duty.routine}`);
      } catch (err) {
        this.dutyRests.set(index, now + DUTY_REST_MS);
        this.log(`standing duty ${duty.routine} could not start: ${(err as Error).message}`);
      }
      return;
    }
  }

  /** Armour that has come into the pack is put on at once, with no decision needed. Not while a chest or furnace may be open. */
  private async checkGear(): Promise<void> {
    if (this.stopped || !this.backend.connected || this.tasks.stack().some((t) => t.state === 'running' && HANDS_IN_A_WINDOW.has(t.routine))) return;
    if (!Object.keys(betterToWear(Object.keys(this.backend.inventory()), this.backend.gear())).length) return;
    try {
      const put = await this.backend.wearBest(this.control.signal);
      if (put.length) this.log(`put on ${put.join(', ')}: now ${describe(this.backend.gear())}`);
    } catch { /* stopped or disconnected */ }
  }

  /** The actor's fighting kit and the steps up from it, counted against its pack and the chests it has looked in. */
  gearView(): { summary: string; weapon: string | null; tools: Record<string, string | null>; missing_basics: string[]; worn: Record<string, string | null>; armour_points: number; can_make_now: Step[]; next_steps: Step[]; top: boolean } | null {
    if (!this.backend.connected) return null;
    const gear = this.backend.gear();
    const ahead = plan(gear, gearStock({ backend: this.backend, state: this.store, townBuildings: () => this.townBuildings() }));
    return { summary: describe(gear), weapon: gear.weapon, tools: { pickaxe: gear.pickaxe, axe: gear.axe, shovel: gear.shovel }, missing_basics: basicsMissing({ backend: this.backend, game: this.game }), worn: { head: gear.head, torso: gear.torso, legs: gear.legs, feet: gear.feet }, armour_points: armourPoints(gear), can_make_now: ahead.make, next_steps: ahead.next, top: ahead.top };
  }

  private async checkHunger(): Promise<void> {
    if (this.stopped || !this.backend.connected || this.body.holder() === 'hunger') return;
    const o = this.backend.observe(1);
    if (o.food > this.config.hunger_threshold) return;
    const foods = Object.keys(o.inventory).filter((i) => this.game.isFood(i));
    if (!foods.length) {
      this.forageIfStarving(o.food);
      if (this.events.emit('hungry_no_food', { food: o.food }, `hungry:${Math.floor(this.clock.now() / 900_000)}`)) this.log(`hungry (food ${o.food}) with nothing to eat`);
      return;
    }
    if (!(await this.body.acquire({ name: 'hunger', priority: PRIORITY.hunger }))) return;
    try {
      const result = await this.backend.eat(this.control.signal);
      this.log(result.ate ? `ate ${result.ate}; food now ${result.food}` : 'tried to eat but could not');
    } catch {
      /* stopped or disconnected mid-meal */
    } finally {
      this.body.release('hunger');
    }
  }
}
