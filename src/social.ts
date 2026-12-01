// An actor's inner life that must hold without the model: what it thinks of others, its mood,
// persuasion rolls, and measured progress towards its long-term goal. All of it is persisted per
// actor. The model supplies judgement (an argument score, a mood in words, a nudge to an opinion);
// it never supplies a probability, a draw, a count or an outcome.
import type { ActorConfig } from './config.ts';
import type { Clock, Rng } from './core/clock.ts';
import type { Store } from './core/store.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS opinions (
  who TEXT PRIMARY KEY,              -- stable identity (player id), or "name:<lowercase>" until one is seen
  name TEXT NOT NULL,                -- display name when last seen
  score REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS opinion_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  who TEXT NOT NULL,
  ts INTEGER NOT NULL,
  delta REAL NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,              -- conversation | gift | attack
  dedupe_key TEXT UNIQUE             -- the same event never moves a score twice
);
CREATE TABLE IF NOT EXISTS persuasion (
  request_key TEXT PRIMARY KEY,      -- speaker + what was said: one roll per unchanged request
  ts INTEGER NOT NULL,
  speaker TEXT NOT NULL,
  request TEXT NOT NULL,
  inputs TEXT NOT NULL,
  probability REAL,
  draw REAL,
  outcome TEXT NOT NULL              -- persuaded | not_persuaded | ineligible
);
CREATE TABLE IF NOT EXISTS ledger (counter TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger_spots (counter TEXT NOT NULL, spot TEXT NOT NULL, PRIMARY KEY (counter, spot));
`;

/** Prototype weights. None of these numbers was agreed in the product plan; they are meant to be tuned. */
export const SOCIAL = {
  opinion: { min: -10, max: 10, maxStep: 3, attack: -4, gift: 1, valuedGift: 2, giftDedupeMs: 600_000, attackDedupeMs: 60_000 },
  hostility: { enterAt: -7, exitAbove: -4, cooldownMs: 600_000, radius: 12, minAggression: 5 },
  persuasion: {
    base: 0.7, perArgument: 0.035, perOpinion: 0.025,
    perEffort: -0.03, lazyPerEffort: -0.04, lazyStop: 0.15, stop: 0.2, busy: -0.03,
    leaning: 0.12, perLikeStrength: 0.04, perDislikeStrength: -0.05,
    perAggressionWhenViolent: 0.02, giveAway: -0.05, hoarderGiveAway: -0.2,
    min: 0.1, max: 0.97, attemptsPer10Min: 10,
  },
  commitmentMs: 30 * 60_000,
  goalChangeMs: 60 * 60_000, // agreed default: a long-term goal may be replaced at most once an hour
};

/** How much work each job is, 0 (nothing) to 3 (a long project). Unknown jobs count as 1. */
const ROUTINE_EFFORT: Record<string, number> = {
  go_to: 0.5, follow: 1, give: 0.5, pick_up: 0, transfer: 0.5, stash: 0.5, fetch: 0.5, craft: 0.5, prepare: 1, smelt: 1,
  gather: 1, farm: 1, plant_trees: 1, hunt: 1.5, fight: 2, brawl: 2, scuffle: 0.5, explore: 2, strip_mine: 2.5, build: 3, claim_home: 3,
  sleep: 0, shelter: 0, macro: 1,
};

/** Jobs each work preference leans towards. A leaning raises the chance of agreeing; nothing is ever locked out. */
const LEANING: Record<string, string[]> = {
  builder: ['build', 'claim_home'],
  explorer: ['explore', 'go_to', 'follow'],
  adventurer: ['strip_mine', 'fight', 'hunt', 'explore'],
  organizer: ['stash', 'fetch', 'transfer', 'smelt'],
  lazy: ['sleep', 'shelter'],
  artist: ['plant_trees', 'build'],
  train_planner: ['build', 'strip_mine'],
  billionaire: ['strip_mine', 'stash'],
};

/** Gifts each work preference values more than an ordinary kindness. */
const VALUED_GIFT: Record<string, RegExp> = {
  billionaire: /diamond|emerald|gold|netherite/,
  builder: /_planks$|_log$|cobblestone|bricks?$|_door$|glass/,
  artist: /_sapling$|_dye$|_tulip$|^(poppy|dandelion|allium|blue_orchid|azure_bluet|oxeye_daisy|cornflower|painting|flower_pot)$/,
  lazy: /./, // any effort spared
  organizer: /chest|barrel|_sign$|item_frame/,
  explorer: /map|compass|boat|bread|^cooked_/,
  adventurer: /_sword$|torch|_helmet$|_chestplate$|_leggings$|_boots$|shield|bow|arrow/,
  train_planner: /rail|minecart|iron_ingot|redstone/,
};

export type RequestAction = 'start' | 'stop' | 'alter' | 'give' | 'other';

export interface PersuasionInputs {
  argument: number;        // -10..10, the model's reading of how good the argument is
  opinion: number;         // -10..10, what the actor thinks of the speaker
  action: RequestAction;
  routine: string | null;  // the job the request amounts to, when it is one
  busy: boolean;           // a job is under way that the request would interrupt
  preset: string;
  aggression: number;
  liked: number;           // strength of the strongest like named in the request (0 when none)
  disliked: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The chance of agreeing. Pure and bounded; every trait comes from stored state, not from the model. */
export function persuasionProbability(i: PersuasionInputs, w = SOCIAL.persuasion): number {
  const effort = i.action === 'stop' ? 0 : ROUTINE_EFFORT[i.routine ?? ''] ?? 1;
  let p = w.base + w.perArgument * clamp(i.argument, -10, 10) + w.perOpinion * clamp(i.opinion, -10, 10) + w.perEffort * effort;
  if (i.preset === 'lazy') p += w.lazyPerEffort * effort + (i.action === 'stop' ? w.lazyStop : 0);
  if (i.action === 'stop') p += w.stop; // being let off is easier to agree to than being set on
  if (i.busy && i.action !== 'stop') p += w.busy;
  if (i.routine && i.action !== 'stop' && LEANING[i.preset]?.includes(i.routine)) p += w.leaning;
  if (i.action === 'give') p += i.preset === 'billionaire' ? w.hoarderGiveAway : w.giveAway;
  // Aggression matters only for violent requests: it is not a general readiness to obey.
  if (['fight', 'brawl', 'scuffle', 'hunt'].includes(i.routine ?? '')) p += w.perAggressionWhenViolent * clamp(i.aggression, -10, 10);
  p += w.perLikeStrength * i.liked + w.perDislikeStrength * i.disliked;
  return clamp(p, w.min, w.max);
}

export const MEASURES = ['placed', 'planted', 'mined', 'crafted', 'stored', 'killed', 'walked', 'gifts_received', 'slept', 'holding'] as const;
export type Measure = (typeof MEASURES)[number];
const MEASURE_WORDS: Record<Measure, string> = {
  placed: 'blocks placed', planted: 'planted', mined: 'blocks dug', crafted: 'crafted', stored: 'items put into containers',
  killed: 'confirmed kills', walked: 'blocks walked', gifts_received: 'gifts received', slept: 'nights slept in a bed', holding: 'held (carried plus your own chest when last opened)',
};

export interface Goal {
  text: string;
  set_at: number;
  measure?: { kind: Measure; what: string[]; target: number; baseline: number };
  completed_at?: number;
}

export interface GoalView {
  text: string;
  measured: boolean;
  progress?: { done: number; target: number; counts: string; of: string[] };
  completed: boolean;
  minutes_until_change_allowed: number;
}

export interface RollRequest {
  speaker: string;         // display name of whoever asked
  text: string;            // what they actually said, as recorded
  argument: number;
  action: RequestAction;
  routine: string | null;
  busy: boolean;
  ineligible?: string;     // a runtime rule forbids the request outright: recorded, never rolled
}

export interface RollResult {
  outcome: 'persuaded' | 'not_persuaded' | 'ineligible';
  probability: number | null;
  draw: number | null;
  repeated: boolean;       // true when this request was already rolled: the stored result is returned
  note?: string;
}

const normal = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 160);

export class Social {
  private store: Store;
  private clock: Clock;
  private rng: Rng;
  private config: ActorConfig;
  private idOf: (name: string) => string | null;

  constructor(store: Store, clock: Clock, rng: Rng, config: ActorConfig, idOf: (name: string) => string | null) {
    this.store = store;
    this.clock = clock;
    this.rng = rng;
    this.config = config;
    this.idOf = idOf;
    store.db.exec(SCHEMA);
  }

  // ---- opinions

  /** The key an opinion is kept under: the player's stable id once seen, so a renamed player is the same person. */
  private who(name: string): string {
    const id = this.idOf(name);
    const known = this.store.db.prepare('SELECT who FROM opinions WHERE lower(name) = ? ORDER BY updated_at DESC').get(name.toLowerCase()) as { who: string } | undefined;
    if (id && known?.who.startsWith('name:')) {
      // First met by name only (they were offline or out of the player list): keep one record.
      this.store.db.prepare('UPDATE opinions SET who = ? WHERE who = ?').run(id, known.who);
      this.store.db.prepare('UPDATE opinion_events SET who = ? WHERE who = ?').run(id, known.who);
    }
    return id ?? known?.who ?? `name:${name.toLowerCase()}`;
  }

  opinionOf(name: string): { name: string; score: number; reasons: string[] } {
    const who = this.who(name);
    const row = this.store.db.prepare('SELECT name, score FROM opinions WHERE who = ?').get(who) as { name: string; score: number } | undefined;
    const reasons = (this.store.db.prepare('SELECT reason FROM opinion_events WHERE who = ? ORDER BY id DESC LIMIT 3').all(who) as { reason: string }[]).map((r) => r.reason);
    return { name: row?.name ?? name, score: row?.score ?? 0, reasons };
  }

  opinions(limit = 12): { name: string; score: number }[] {
    return (this.store.db.prepare('SELECT name, score FROM opinions ORDER BY updated_at DESC LIMIT ?').all(limit) as { name: string; score: number }[]);
  }

  /** Moves an opinion once per event. A repeated dedupe key changes nothing and says so. */
  adjust(name: string, delta: number, reason: string, source: 'conversation' | 'gift' | 'attack', dedupeKey: string): { applied: boolean; score: number } {
    const o = SOCIAL.opinion;
    const who = this.who(name);
    const step = clamp(delta, -o.maxStep - (source === 'attack' ? 1 : 0), o.maxStep);
    const before = (this.store.db.prepare('SELECT score FROM opinions WHERE who = ?').get(who) as { score: number } | undefined)?.score ?? 0;
    const inserted = this.store.db.prepare('INSERT OR IGNORE INTO opinion_events (who, ts, delta, reason, source, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)')
      .run(who, this.clock.now(), step, reason.slice(0, 160), source, `${who}:${dedupeKey}`);
    if (!inserted.changes) return { applied: false, score: before };
    const score = clamp(Math.round((before + step) * 10) / 10, o.min, o.max);
    this.store.db.prepare('INSERT INTO opinions (who, name, score, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(who) DO UPDATE SET name = excluded.name, score = excluded.score, updated_at = excluded.updated_at')
      .run(who, name, score, this.clock.now());
    return { applied: true, score };
  }

  /** Something the person said changed how the actor sees them. One change per line said; a repeated line earns nothing. */
  weighWords(name: string, said: string, change: number, reason: string): { applied: boolean; score: number } {
    return this.adjust(name, change, reason, 'conversation', `said:${normal(said)}`);
  }

  /** A gift seen arriving (the giver threw it, this actor picked it up). Weighed by what this character values. */
  gift(from: string, item: string): { applied: boolean; score: number; delta: number } {
    const o = SOCIAL.opinion;
    const delta = VALUED_GIFT[this.config.preset]?.test(item) ? o.valuedGift : o.gift;
    this.count('gifts_received', '', 1, `${from.toLowerCase()}:${Math.floor(this.clock.now() / 10_000)}`);
    return { ...this.adjust(from, delta, `gave me ${item}`, 'gift', `gift:${Math.floor(this.clock.now() / o.giftDedupeMs)}`), delta };
  }

  attackedBy(name: string): { applied: boolean; score: number } {
    const o = SOCIAL.opinion;
    return this.adjust(name, o.attack, 'attacked me', 'attack', `attack:${Math.floor(this.clock.now() / o.attackDedupeMs)}`);
  }

  private hostileTo = new Map<string, number>(); // who -> when the last encounter began

  /**
   * True when the actor may start a fight with this player on sight: its aggression allows attacking
   * players at all, its opinion is low enough (with a wider band to leave than to enter), and the
   * last encounter with them is long enough ago.
   */
  shouldConfront(name: string): boolean {
    const h = SOCIAL.hostility;
    if (this.config.aggression < h.minAggression) return false;
    const who = this.who(name);
    const { score } = this.opinionOf(name);
    const last = this.hostileTo.get(who);
    if (last !== undefined && score > h.exitAbove) { this.hostileTo.delete(who); return false; }
    if (score > (last === undefined ? h.enterAt : h.exitAbove)) return false;
    if (last !== undefined && this.clock.now() - last < h.cooldownMs) return false;
    this.hostileTo.set(who, this.clock.now());
    return true;
  }

  // ---- mood: free text chosen by the model, kept until it chooses another

  mood(): { text: string; reason: string; set_at: number } | null {
    return this.store.get<{ text: string; reason: string; set_at: number } | null>('mood', null);
  }

  setMood(text: string, reason: string): { text: string; reason: string; set_at: number } {
    const mood = { text: text.slice(0, 60), reason: reason.slice(0, 200), set_at: this.clock.now() };
    this.store.set('mood', mood);
    return mood;
  }

  // ---- persuasion: the draw happens here, once per unchanged request

  /** How strongly the request touches something the actor likes or dislikes, by the topics saved in its profile. */
  interest(text: string): { liked: number; disliked: number } {
    const said = ` ${normal(text)} `;
    const strongest = (items: ActorConfig['likes']) => Math.max(0, ...items.filter((i) => said.includes(` ${normal(i.topic)} `)).map((i) => i.strength));
    return { liked: strongest(this.config.likes), disliked: strongest(this.config.dislikes) };
  }

  roll(req: RollRequest): RollResult & { inputs: PersuasionInputs } {
    const who = this.who(req.speaker);
    const key = `${who}:${normal(req.text)}`;
    const inputs: PersuasionInputs = {
      argument: clamp(req.argument, -10, 10), opinion: this.opinionOf(req.speaker).score, action: req.action, routine: req.routine,
      busy: req.busy, preset: this.config.preset, aggression: this.config.aggression, ...this.interest(req.text),
    };
    const stored = (k: string) => this.store.db.prepare('SELECT * FROM persuasion WHERE request_key = ?').get(k) as any;
    const replay = (row: any, note?: string) => ({ outcome: row.outcome, probability: row.probability, draw: row.draw, repeated: true, inputs: JSON.parse(row.inputs) as PersuasionInputs, ...(note ? { note } : {}) });

    const before = stored(key);
    if (before) return replay(before);
    // Rewording the same plea over and over is not a new argument: after a few attempts the last answer stands.
    const recent = this.store.db.prepare('SELECT * FROM persuasion WHERE speaker = ? AND ts > ? ORDER BY ts DESC').all(who, this.clock.now() - 600_000) as any[];
    if (recent.length >= SOCIAL.persuasion.attemptsPer10Min) return replay(recent[0], `${req.speaker} has already tried ${recent.length} times in ten minutes; the last answer stands for now.`);

    const save = (outcome: RollResult['outcome'], probability: number | null, draw: number | null) => {
      this.store.db.prepare('INSERT INTO persuasion (request_key, ts, speaker, request, inputs, probability, draw, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(key, this.clock.now(), who, req.text.slice(0, 300), JSON.stringify(inputs), probability, draw, outcome);
      return { outcome, probability, draw, repeated: false, inputs };
    };
    if (req.ineligible) return { ...save('ineligible', null, null), note: req.ineligible };
    const probability = Math.round(persuasionProbability(inputs) * 1000) / 1000;
    const draw = Math.round(this.rng.next() * 1000) / 1000;
    const result = save(draw < probability ? 'persuaded' : 'not_persuaded', probability, draw);
    if (result.outcome === 'persuaded') this.store.set('commitment', { from: req.speaker, text: req.text.slice(0, 300), at: this.clock.now() });
    return result;
  }

  /** What the actor agreed to after a successful roll and has not started yet. */
  commitment(): { from: string; text: string; at: number } | null {
    const c = this.store.get<{ from: string; text: string; at: number } | null>('commitment', null);
    return c && this.clock.now() - c.at < SOCIAL.commitmentMs ? c : null;
  }

  clearCommitment(): void {
    this.store.set('commitment', null);
  }

  // ---- the ledger: lifetime counts of what the actor was observed to do

  /** Adds to a counter. With a spot, the same spot counts once for good (planting on one square over and over earns one). */
  count(kind: Measure, what: string, n: number, spot?: string): void {
    if (n <= 0) return;
    const counter = `${kind}:${what}`;
    if (spot !== undefined && !this.store.db.prepare('INSERT OR IGNORE INTO ledger_spots (counter, spot) VALUES (?, ?)').run(counter, spot).changes) return;
    this.store.db.prepare('INSERT INTO ledger (counter, n) VALUES (?, ?) ON CONFLICT(counter) DO UPDATE SET n = n + excluded.n').run(counter, Math.round(n));
  }

  total(kind: Measure, what: string[]): number {
    if (!what.length) return (this.store.db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM ledger WHERE counter LIKE ?').get(`${kind}:%`) as { n: number }).n;
    const one = this.store.db.prepare('SELECT COALESCE(n, 0) AS n FROM ledger WHERE counter = ?');
    return what.reduce((sum, name) => sum + ((one.get(`${kind}:${name}`) as { n: number } | undefined)?.n ?? 0), 0);
  }

  /** What was in the actor's own chest when it last looked inside. */
  sawOwnChest(contents: Record<string, number>): void {
    this.store.set('own_chest', { contents, at: this.clock.now() });
  }

  // ---- the long-term goal

  goal(): Goal | null {
    return this.store.get<Goal | null>('goal', null);
  }

  private measured(goal: Goal, carried: Record<string, number>): number {
    const m = goal.measure!;
    if (m.kind !== 'holding') return this.total(m.kind, m.what) - m.baseline;
    const chest = this.store.get<{ contents: Record<string, number> } | null>('own_chest', null)?.contents ?? {};
    return m.what.reduce((sum, name) => sum + (carried[name] ?? 0) + (chest[name] ?? 0), 0);
  }

  /**
   * Replaces the goal, unless the current one was set less than the interval ago. The interval is
   * kept in stored time, so a restart or a new conversation does not lift it. A goal saved before
   * measurements existed may be restated once with one.
   */
  setGoal(text: string, measure: { kind: Measure; what: string[]; target: number } | null): { goal: Goal } | { wait_minutes: number; goal: Goal } {
    const current = this.goal();
    const wait = current ? current.set_at + SOCIAL.goalChangeMs - this.clock.now() : 0;
    const unmeasuredLegacy = current && !current.measure && measure;
    if (current && wait > 0 && !unmeasuredLegacy) return { wait_minutes: Math.ceil(wait / 60_000), goal: current };
    const goal: Goal = { text, set_at: this.clock.now(), ...(measure ? { measure: { ...measure, baseline: measure.kind === 'holding' ? 0 : this.total(measure.kind, measure.what) } } : {}) };
    this.store.set('goal', goal);
    return { goal };
  }

  /** The goal with its progress as counted from the ledger. Marks it completed the first time the target is met. */
  goalView(carried: Record<string, number>): (GoalView & { just_completed: boolean }) | null {
    const goal = this.goal();
    if (!goal) return null;
    const wait = Math.max(0, Math.ceil((goal.set_at + SOCIAL.goalChangeMs - this.clock.now()) / 60_000));
    if (!goal.measure) return { text: goal.text, measured: false, completed: false, minutes_until_change_allowed: 0, just_completed: false };
    const done = Math.max(0, this.measured(goal, carried));
    const just = !goal.completed_at && done >= goal.measure.target;
    if (just) this.store.set('goal', { ...goal, completed_at: this.clock.now() });
    return {
      text: goal.text, measured: true,
      progress: { done, target: goal.measure.target, counts: MEASURE_WORDS[goal.measure.kind], of: goal.measure.what },
      completed: just || goal.completed_at !== undefined, minutes_until_change_allowed: wait, just_completed: just,
    };
  }
}
