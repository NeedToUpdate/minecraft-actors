// Mock execution backend: a small deterministic world behind the same interface as the live one.
// It simulates outcomes (movement takes time, blocks need tools, crafting consumes items) so the
// real task system, routines and controllers can be exercised with no server and no accounts.
// Results from this backend are MOCK evidence, never proof of live behaviour.
import { NO_GEAR } from '../gear.ts';
import type { Gear } from '../gear.ts';
import { EventEmitter } from 'node:events';
import type { Clock } from '../core/clock.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { GameData } from '../gamedata.ts';
import type {
  BackendEvents, BlockInfo, ContainerSession, CraftResult, DigResult, EntityInfo, ExecutionBackend,
  MoveResult, MoveTarget, Observation, PlaceResult, Vec,
} from './types.ts';

const WALK_SPEED = 4.3;       // blocks per second
const DIG_MS = 600;
const REACH = 4.5;
const MAX_CLIMB = 5;          // blocks above ground the actor can still get to
const SLOTS = 36;
const GROUND_Y = 63;

const key = (v: Vec) => `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
const dist = (a: Vec, b: Vec) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const NEIGHBORS = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;

export class MockWorld {
  private overrides = new Map<string, string>();
  containers = new Map<string, Record<string, number>>();
  players = new Map<string, Vec>();

  /** Flat terrain: grass at y=63 over dirt and stone, air above. */
  get(pos: Vec): string {
    const set = this.overrides.get(key(pos));
    if (set !== undefined) return set;
    const y = Math.floor(pos.y);
    return y > GROUND_Y ? 'air' : y === GROUND_Y ? 'grass_block' : y >= GROUND_Y - 3 ? 'dirt' : 'stone';
  }

  set(pos: Vec, block: string): void {
    this.overrides.set(key(pos), block);
  }

  tree(x: number, z: number, height = 4, log = 'oak_log'): void {
    for (let i = 1; i <= height; i++) this.set({ x, y: GROUND_Y + i, z }, log);
  }

  chest(pos: Vec, contents: Record<string, number> = {}): void {
    this.set(pos, 'chest');
    this.containers.set(key(pos), { ...contents });
  }

  /** Every placed (non-terrain) block. */
  all(): { pos: Vec; name: string }[] {
    return [...this.overrides].map(([k, name]) => {
      const [x, y, z] = k.split(',').map(Number) as [number, number, number];
      return { pos: { x, y, z }, name };
    });
  }

  /** Placed (non-terrain) blocks with one of the names, for searches. */
  placed(names: Set<string>): Vec[] {
    const out: Vec[] = [];
    for (const [k, name] of this.overrides) {
      if (!names.has(name)) continue;
      const [x, y, z] = k.split(',').map(Number) as [number, number, number];
      out.push({ x, y, z });
    }
    return out;
  }
}

export interface MockOptions {
  world: MockWorld;
  clock: Clock;
  game: GameData;
  username: string;
  start?: Vec;
  inventory?: Record<string, number>;
}

export class MockBackend implements ExecutionBackend {
  readonly kind = 'mock';
  readonly username: string;
  connected = false;
  pos: Vec;
  health = 20;
  food = 20;
  items: Record<string, number>;
  /** Everything the actor said, for assertions. */
  said: string[] = [];
  attacked: number[] = [];
  private world: MockWorld;
  private clock: Clock;
  private game: GameData;
  private emitter = new EventEmitter();
  private drops: { pos: Vec; item: string }[] = [];
  private moving: AbortController | null = null;

  constructor(opts: MockOptions) {
    this.world = opts.world;
    this.clock = opts.clock;
    this.game = opts.game;
    this.username = opts.username;
    this.pos = opts.start ?? { x: 0.5, y: GROUND_Y + 1, z: 0.5 };
    this.items = { ...opts.inventory };
  }

  on<K extends keyof BackendEvents>(event: K, fn: BackendEvents[K]): void {
    this.emitter.on(event, fn);
  }

  // ---- scripted outside events, used by scenarios

  hear(sender: string, text: string, whisper = false): void {
    this.emitter.emit('chat', { sender, text, whisper });
  }

  die(): void {
    this.items = {};
    this.health = 20;
    this.food = 20;
    this.pos = { x: 0.5, y: GROUND_Y + 1, z: 0.5 };
    this.emitter.emit('death');
  }

  drop(reason: string): void {
    this.connected = false;
    this.emitter.emit('disconnect', reason);
  }

  // ---- connection

  async connect(): Promise<void> {
    this.connected = true;
    this.emitter.emit('spawn');
  }

  disconnect(): void {
    this.connected = false;
  }

  // ---- observation

  position(): Vec {
    return { ...this.pos };
  }

  inventory(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.items).filter(([, n]) => n > 0));
  }

  private freeSlots(): number {
    return SLOTS - Object.values(this.inventory()).reduce((used, n) => used + Math.ceil(n / 64), 0);
  }

  private give(item: string, n: number): void {
    this.items[item] = (this.items[item] ?? 0) + n;
  }

  private playerInfo(name: string, pos: Vec): EntityInfo {
    return { id: [...this.world.players.keys()].indexOf(name) + 1000, kind: 'player', name, pos, distance: Math.round(dist(pos, this.pos) * 10) / 10 };
  }

  observe(radius = 24): Observation {
    const players = [...this.world.players].map(([name, pos]) => this.playerInfo(name, pos)).filter((p) => p.distance <= radius);
    const items = this.drops.filter((d) => dist(d.pos, this.pos) <= radius).map((d, i) => ({ id: 5000 + i, kind: 'item' as const, name: d.item, pos: d.pos, distance: dist(d.pos, this.pos), count: 1 }));
    return {
      observed_at: this.clock.now(), dimension: 'overworld', pos: this.position(), health: this.health, food: this.food, in_water: false, air: 20, held: null,
      inventory: this.inventory(), free_slots: this.freeSlots(), time_of_day: 6000, is_day: true,
      nearby: { players, hostiles: [], passives: [], items },
    };
  }

  blockName(pos: Vec): string | null {
    return this.world.get(pos);
  }

  blockAt(pos: Vec): BlockInfo | null {
    return { name: this.world.get(pos), properties: {} };
  }

  findBlocks(names: string[], opts: { radius: number; max: number; exposedOnly: boolean }): Vec[] {
    const exposed = (p: Vec) => NEIGHBORS.some(([dx, dy, dz]) => this.world.get({ x: p.x + dx, y: p.y + dy, z: p.z + dz }) === 'air');
    return this.world.placed(new Set(names))
      .filter((p) => dist(p, this.pos) <= opts.radius && (!opts.exposedOnly || exposed(p)))
      .sort((a, b) => dist(a, this.pos) - dist(b, this.pos))
      .slice(0, opts.max);
  }

  entities(radius: number): EntityInfo[] {
    return [...this.world.players].map(([name, pos]) => this.playerInfo(name, pos)).filter((p) => p.distance <= radius).sort((a, b) => a.distance - b.distance);
  }

  entity(id: number): EntityInfo | null {
    return this.entities(64).find((e) => e.id === id) ?? null;
  }

  scanBlocks(match: (name: string) => boolean, opts: { radius: number; max: number }): { pos: Vec; name: string }[] {
    return this.world.all()
      .filter((b) => match(b.name) && dist(b.pos, this.pos) <= opts.radius)
      .sort((a, b) => dist(a.pos, this.pos) - dist(b.pos, this.pos))
      .slice(0, opts.max);
  }

  findPlayer(username: string): EntityInfo | null {
    for (const [name, pos] of this.world.players) {
      if (name.toLowerCase() === username.toLowerCase() && dist(pos, this.pos) <= 64) return this.playerInfo(name, pos);
    }
    return null;
  }

  // ---- movement

  async goto(target: MoveTarget, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MoveResult> {
    throwIfAborted(opts.signal);
    let dest: Vec;
    let range: number;
    if (target.kind === 'entity') {
      const player = [...this.world.players].find(([name]) => this.playerInfo(name, { x: 0, y: 0, z: 0 }).id === target.id);
      if (!player) return { arrived: false, pos: this.position(), reason: 'target_gone' };
      [dest, range] = [player[1], target.range];
    } else if (target.kind === 'reach') {
      if (target.pos.y - (GROUND_Y + 1) > MAX_CLIMB) return { arrived: false, pos: this.position(), reason: 'no_path', detail: 'too high to reach' };
      [dest, range] = [{ x: target.pos.x + 0.5, y: GROUND_Y + 1, z: target.pos.z + 0.5 }, REACH - 1.5];
    } else if (target.kind === 'xz') {
      [dest, range] = [{ x: target.x, y: this.pos.y, z: target.z }, target.range];
    } else {
      [dest, range] = [target.pos, target.range];
    }

    const stop = new AbortController();
    this.moving = stop;
    const onAbort = () => stop.abort(opts.signal.reason);
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const startedAt = this.clock.now();
    try {
      for (;;) {
        const flat = { x: dest.x, y: this.pos.y, z: dest.z };
        const left = dist(this.pos, flat) - range;
        if (left <= 0) return { arrived: true, pos: this.position() };
        if (this.clock.now() - startedAt >= opts.timeoutMs) return { arrived: false, pos: this.position(), reason: 'timeout' };
        const step = Math.min(left, WALK_SPEED * 0.25);
        await this.clock.sleep((step / WALK_SPEED) * 1000, stop.signal);
        const total = dist(this.pos, flat);
        this.pos = { x: this.pos.x + ((flat.x - this.pos.x) * step) / total, y: this.pos.y, z: this.pos.z + ((flat.z - this.pos.z) * step) / total };
      }
    } catch (err) {
      throwIfAborted(opts.signal);
      return { arrived: false, pos: this.position(), reason: 'error', detail: String(err) };
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
      if (this.moving === stop) this.moving = null;
    }
  }

  stopMovement(): void {
    this.moving?.abort(new Error('movement stopped'));
  }

  // ---- world actions

  async dig(pos: Vec, signal: AbortSignal): Promise<DigResult> {
    throwIfAborted(signal);
    const block = this.world.get(pos);
    if (block === 'air') return { dug: true, block: 'air' };
    if (block === 'bedrock') return { dug: false, block, reason: 'unbreakable' };
    if (dist({ x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 }, this.pos) > REACH + MAX_CLIMB) return { dug: false, block, reason: 'out_of_reach' };
    const tools = this.game.harvestTools(block);
    if (tools && !tools.some((t) => (this.items[t] ?? 0) > 0)) return { dug: false, block, reason: 'missing_tool', needs_tool: tools };
    await this.clock.sleep(DIG_MS, signal);
    if (this.world.get(pos) !== block) return { dug: false, block, reason: 'error', detail: 'the block changed while digging' };
    this.world.set(pos, 'air');
    this.drops.push({ pos: { ...pos }, item: this.game.dropOf(block) });
    return { dug: true, block };
  }

  async collectDrops(opts: { radius: number; signal: AbortSignal; timeoutMs: number }): Promise<void> {
    throwIfAborted(opts.signal);
    const near = this.drops.filter((d) => dist(d.pos, this.pos) <= opts.radius + MAX_CLIMB);
    if (!near.length) return;
    await this.clock.sleep(300, opts.signal);
    for (const d of near) {
      if (this.freeSlots() <= 0 && !(this.items[d.item]! % 64)) continue;
      this.give(d.item, 1);
      this.drops.splice(this.drops.indexOf(d), 1);
    }
  }

  async place(item: string, pos: Vec, signal: AbortSignal): Promise<PlaceResult> {
    throwIfAborted(signal);
    const now = this.world.get(pos);
    if (now === item) return { placed: true, now };
    if (now !== 'air') return { placed: false, now, reason: 'occupied' };
    if (!(this.items[item]! > 0)) return { placed: false, now, reason: 'no_item' };
    if (dist(pos, this.pos) > REACH + 1) return { placed: false, now, reason: 'out_of_reach' };
    if (key(pos) === key(this.pos)) return { placed: false, now, reason: 'occupied', detail: 'the actor is standing in the target position' };
    const supported = NEIGHBORS.some(([dx, dy, dz]) => this.world.get({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz }) !== 'air');
    if (!supported) return { placed: false, now, reason: 'no_support' };
    await this.clock.sleep(250, signal);
    this.give(item, -1);
    this.world.set(pos, item);
    return { placed: true, now: item };
  }

  async craft(item: string, times: number, table: Vec | null, signal: AbortSignal): Promise<CraftResult> {
    throwIfAborted(signal);
    const options = this.game.recipes(item);
    if (!options.length) return { crafted: 0, reason: 'no_recipe' };
    if (table && this.world.get(table) !== 'crafting_table') return { crafted: 0, reason: 'needs_table', detail: 'no crafting table at that position' };
    const usable = options.filter((o) => table || !o.needsTable);
    if (!usable.length) return { crafted: 0, reason: 'needs_table' };
    const option = usable.find((o) => Object.entries(o.ingredients).every(([name, n]) => (this.items[name] ?? 0) >= n * times));
    if (!option) return { crafted: 0, reason: 'missing_ingredients' };
    await this.clock.sleep(200 * times, signal);
    for (const [name, n] of Object.entries(option.ingredients)) this.give(name, -n * times);
    this.give(item, option.makes * times);
    return { crafted: option.makes * times };
  }

  async openContainer(pos: Vec, signal: AbortSignal): Promise<ContainerSession> {
    throwIfAborted(signal);
    const contents = this.world.containers.get(key(pos));
    if (!contents) throw new Error(`${this.world.get(pos)} is not a container`);
    const free = () => 27 - Object.values(contents).reduce((used, n) => used + Math.ceil(n / 64), 0);
    return {
      contents: () => Object.fromEntries(Object.entries(contents).filter(([, n]) => n > 0)),
      free_slots: free,
      deposit: async (item, count) => {
        const room = free() * 64 + ((64 - ((contents[item] ?? 0) % 64)) % 64);
        const moved = Math.max(0, Math.min(count, this.items[item] ?? 0, room));
        this.give(item, -moved);
        contents[item] = (contents[item] ?? 0) + moved;
        return moved;
      },
      withdraw: async (item, count) => {
        const moved = Math.max(0, Math.min(count, contents[item] ?? 0));
        contents[item] = (contents[item] ?? 0) - moved;
        this.give(item, moved);
        return moved;
      },
      close: () => {},
    };
  }

  playerId(username: string): string | null {
    return `mock:${username.toLowerCase()}`;
  }

  async useItem(): Promise<Record<string, number>> {
    return this.inventory();
  }

  async runAway(): Promise<void> {}

  usesLeft(): number {
    return 0;
  }

  cavesAreFine(): void {
    /* the mock world has no dark */
  }

  async climbOut(): Promise<number> {
    return 0;
  }

  async surface(): Promise<void> {
    /* no water to rise through */
  }

  treadLightlyIn(): void {
    /* the mock world keeps no mess */
  }

  avoid(): void {
    /* nothing to avoid in a mock world */
  }

  useStairs(): void {
    /* a mock world has no stairs */
  }

  hazards(): { x: number; z: number }[] {
    return [];
  }

  lightArea(): null {
    return null;
  }

  townWorks(): { x: number; z: number }[] {
    return [];
  }

  townHeart(): null {
    return null;
  }

  gear(): Gear {
    return NO_GEAR;
  }

  async wearBest(): Promise<string[]> {
    return [];
  }

  async hold(): Promise<boolean> {
    return false;
  }

  async useOnEntity(): Promise<boolean> {
    return false;
  }

  keepWaysOpen(): void {}

  heard(): string | null {
    return null;
  }

  async useBlock(pos: Vec, signal: AbortSignal): Promise<BlockInfo | null> {
    throwIfAborted(signal);
    return this.blockAt(pos);
  }

  async eat(signal: AbortSignal): Promise<{ ate: string | null; food: number }> {
    throwIfAborted(signal);
    const food = Object.keys(this.inventory()).filter((i) => this.game.isFood(i)).sort((a, b) => this.game.foodPoints(b) - this.game.foodPoints(a))[0];
    if (!food) return { ate: null, food: this.food };
    await this.clock.sleep(1600, signal);
    this.give(food, -1);
    this.food = Math.min(20, this.food + this.game.foodPoints(food));
    return { ate: food, food: this.food };
  }

  async toss(item: string, count: number): Promise<number> {
    const moved = Math.min(count, this.items[item] ?? 0);
    this.give(item, -moved);
    return moved;
  }

  async sleep(): Promise<{ sleeping: boolean; reason?: string }> {
    return { sleeping: false, reason: 'not simulated' };
  }

  bodyState(): Record<string, unknown> {
    return {};
  }

  columnTop(x: number, z: number, open: (name: string) => boolean): number | null {
    for (let y = 300; y >= -60; y--) {
      const name = this.blockName({ x, y, z });
      if (!name) return null;
      if (!open(name)) return y;
    }
    return null;
  }

  async collectFurnace(): Promise<number> {
    return 0;
  }

  async writeSign(): Promise<boolean> {
    return false;
  }

  setScaffolding(): void {
    /* routes in a mock world need none */
  }

  heldBy(): string | null {
    return null;
  }

  online(): string[] {
    return [];
  }

  async punch(): Promise<number> {
    return 0;
  }

  lastSearchPartial(): boolean {
    return false;
  }

  isSleeping(): boolean {
    return false;
  }

  async wake(): Promise<void> {}

  async smelt(): Promise<{ made: number; reason?: string }> {
    return { made: 0, reason: 'not simulated' };
  }

  async attack(entityId: number): Promise<boolean> {
    this.attacked.push(entityId);
    return true;
  }

  chat(text: string): void {
    this.said.push(text);
  }
}
