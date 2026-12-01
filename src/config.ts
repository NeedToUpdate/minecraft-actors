// Actor configuration: config/server.json and config/local.json (yours, not in the repository) plus one entry in
// the roster: config/actors.json, or the file named by MC_ROSTER.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface Interest {
  topic: string;
  strength: number;           // 1 (mild) to 3 (strong); the owner can edit it
  note?: string;              // a stance or anecdote that colours how the topic comes up
}

export interface ActorConfig {
  id: string;                 // stable identity; names the persistent directory
  name: string;               // in-game username and the name players address
  aliases: string[];          // shorter names that address it as well
  server: { host: string; port: number; version: string };
  control_port: number;       // localhost port of this actor's control API
  preset: string;             // work preference; biases choices, never gates routines
  aggression: number;         // -10..+10; at -10 the actor never hits a player
  style: string;              // how the actor talks
  backstory: string;
  likes: Interest[];
  dislikes: Interest[];
  ambition_hint: string;      // seed for the actor's first long-term ambition
  role: string;               // the job this actor does for the town, if it has one; a duty, on top of its own leanings
  /** Jobs the actor starts by itself, in turn, whenever it has nothing to do: no decision is needed for them. */
  duties: { routine: string; params?: Record<string, unknown> }[];
  actor_names: string[];      // every actor in the roster, so chat from another actor can be told from a person's
  group: { members: string[]; anchor: string | null; inner_distance: number; outer_distance: number };
  hunger_threshold: number;   // eat when food drops to this level
  operators: string[];        // players whose "!stop <name>" / "!resume <name>" chat is obeyed
  may_damage_builds: boolean; // personality allows wrecking what others built (also needs high aggression)
  auto_shelter: boolean;      // take shelter at dusk without being told
  town: { name: string } | null; // the shared settlement's name; where it lies is learned from what the actors build, never configured
}

const DEFAULTS = {
  aliases: [] as string[],
  preset: 'explorer',
  aggression: 0,
  style: '',
  backstory: '',
  likes: [] as Interest[],
  dislikes: [] as Interest[],
  ambition_hint: '',
  role: '',
  duties: [] as ActorConfig['duties'],
  actor_names: [] as string[],
  group: { members: [] as string[], anchor: null, inner_distance: 3, outer_distance: 10 },
  hunger_threshold: 17,       // health only regenerates at 18 food or more
  operators: [] as string[],
  may_damage_builds: false,
  auto_shelter: true,
  town: null as ActorConfig['town'],
};

/** Prototype threshold, to be tuned: below this aggression no actor damages builds, whatever its personality. */
export const DAMAGE_BUILDS_MIN_AGGRESSION = 8;

/**
 * Every actor steers around houses and creations. Only a character whose personality allows it
 * and whose aggression is high may be told to harvest or hunt inside them.
 */
export function mayDamageBuilds(config: ActorConfig): boolean {
  return config.may_damage_builds && config.aggression >= DAMAGE_BUILDS_MIN_AGGRESSION;
}

export function projectRoot(): string {
  return path.resolve(import.meta.dirname, '..');
}

export function rosterFile(): string {
  return path.resolve(projectRoot(), process.env.MC_ROSTER ?? 'config/actors.json');
}

export function actorDataDir(id: string): string {
  return path.join(projectRoot(), 'data', 'actors', id);
}

function readJson(file: string, example: string): any {
  if (!existsSync(file)) throw new Error(`missing ${file}; copy ${example} and edit it`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function loadActorConfig(id: string): ActorConfig {
  const root = projectRoot();
  const server = readJson(path.join(root, 'config', 'server.json'), 'config/server.example.json');
  const roster = readJson(rosterFile(), 'config/actors.json from the repository');
  const localFile = path.join(root, 'config', 'local.json');
  const local = existsSync(localFile) ? JSON.parse(readFileSync(localFile, 'utf8')) : {};
  const actors: any[] = roster.actors ?? [];
  const actor = actors.find((a) => a.id === id);
  if (!actor) throw new Error(`no actor "${id}" in config/actors.json. Known actors: ${actors.map((a) => a.id).join(', ')}`);

  const shared = { ...roster.defaults, ...local };
  const config: ActorConfig = {
    ...DEFAULTS, ...shared, ...actor,
    server: { ...server, ...actor.server },
    group: { ...DEFAULTS.group, ...shared.group, ...actor.group },
    actor_names: actors.map((a) => String(a.name)).filter(Boolean),
  };
  if (!config.name || !/^[A-Za-z0-9_]{3,16}$/.test(config.name)) throw new Error(`actor ${id}: "name" must be a valid Minecraft username (3-16 letters, digits or _)${config.name ? '' : '. This one has been left blank: fill it in first'}`);
  if (!Number.isInteger(config.control_port)) throw new Error(`actor ${id}: "control_port" must be an integer`);
  if (config.aggression < -10 || config.aggression > 10) throw new Error(`actor ${id}: "aggression" must be between -10 and 10`);
  if (!config.preset) config.preset = DEFAULTS.preset;
  const clash = actors.find((a) => a.id !== id && (String(a.name).toLowerCase() === config.name.toLowerCase() || a.control_port === config.control_port));
  if (clash) throw new Error(`actor ${id} shares a name or control_port with actor ${clash.id}; both must be unique`);
  return config;
}
