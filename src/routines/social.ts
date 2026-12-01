// Routines that involve someone else: handing items over, picking them up, following, fighting.
import { engage } from '../combat.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorRoutine } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { MINUTE, Params, blocked, completed, fmt, travelTo } from './helpers.ts';

/** Prototype threshold, to be tuned: below this aggression an actor does not attack players at all. */
export const ATTACK_PLAYERS_MIN_AGGRESSION = 5;

// ---- give

interface GiveParams { to: string; item: string; count: number }
const GIVE_HELP = '{to: "PlayerName", item: "oak_log", count: 4}. Walks to the player and throws the items at their feet; they still have to pick them up.';

export function giveRoutine(game: GameData): ActorRoutine<GiveParams> {
  return {
    name: 'give',
    summary: 'Hand items to a visible player or actor by walking over and throwing them at their feet.',
    params: GIVE_HELP,
    parse(raw) {
      const p = new Params('give', GIVE_HELP, raw);
      const item = p.string('item');
      if (!game.isItem(item)) throw p.error(`unknown item "${item}"`);
      return { to: p.string('to'), item, count: p.number('count', { min: 1, max: 2304, fallback: 1 }) };
    },
    goal: (p) => `giving ${p.count} ${p.item} to ${p.to}`,
    until: (p) => `${p.count} ${p.item} have left the inventory beside ${p.to}`,
    deadlineMs: () => 5 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      if ((backend.inventory()[p.item] ?? 0) < p.count) await ctx.child('prepare', { items: { [p.item]: p.count } });
      const have = backend.inventory()[p.item] ?? 0;
      if (have < p.count) return blocked(`only ${have} ${p.item} carried, not ${p.count}`, 'Obtain more first (prepare), or give a smaller count.', { held: have });
      const player = backend.findPlayer(p.to);
      if (!player) return blocked(`${p.to} is not in view`, 'Go to where they are first, or ask them to come closer.', { players_in_view: backend.observe(64).nearby.players.map((e) => e.name) });
      const move = await backend.goto({ kind: 'entity', id: player.id, range: 2.5 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE });
      const now = backend.findPlayer(p.to);
      if (!move.arrived || !now) return blocked(`could not get next to ${p.to}`, 'Try again when they are standing still and reachable.', { pos: move.pos, reason: move.reason });
      const tossed = await backend.toss(p.item, p.count, now.pos, ctx.signal);
      const evidence = { thrown: tossed, at: now.pos, held_now: backend.inventory()[p.item] ?? 0 };
      if (tossed >= p.count) return completed(`threw ${tossed} ${p.item} to ${p.to} at ${fmt(now.pos)}; they still need to pick them up`, evidence);
      return blocked(`only ${tossed} of ${p.count} ${p.item} could be thrown`, 'Check the inventory and try again.', evidence);
    },
  };
}

// ---- pick_up

export const pickUp: ActorRoutine<{ radius: number }> = {
  name: 'pick_up',
  summary: 'Collect items lying on the ground nearby (for example something another player threw over).',
  params: '{radius?: 8}',
  parse(raw) {
    return { radius: new Params('pick_up', '{radius?: 8}', raw ?? {}).number('radius', { min: 1, max: 24, fallback: 8 }) };
  },
  goal: () => 'picking up items from the ground',
  until: () => 'no reachable items remain nearby',
  deadlineMs: () => 2 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const before = backend.inventory();
    await backend.collectDrops({ radius: p.radius, signal: ctx.signal, timeoutMs: 40_000 });
    const after = backend.inventory();
    const gained = Object.fromEntries(Object.entries(after).map(([name, n]) => [name, n - (before[name] ?? 0)] as const).filter(([, n]) => n > 0));
    const left = backend.observe(p.radius).nearby.items.map((e) => e.name);
    if (!Object.keys(gained).length) return blocked('picked up nothing', left.length ? 'Items are in view but could not be reached.' : 'There were no items on the ground nearby.', { items_still_in_view: left });
    return completed(`picked up ${Object.entries(gained).map(([n, c]) => `${c} ${n}`).join(', ')}`, { gained, items_still_in_view: left });
  },
};

// ---- follow

interface FollowParams { player: string; minutes: number; distance: number }
const FOLLOW_HELP = '{player: "Name", minutes?: 3, distance?: 3}. Stays within the distance of the player for that long.';

export const follow: ActorRoutine<FollowParams> = {
  name: 'follow',
  summary: 'Stay close to a player or actor for a set time, catching up whenever they move away.',
  params: FOLLOW_HELP,
  parse(raw) {
    const p = new Params('follow', FOLLOW_HELP, raw);
    return { player: p.string('player'), minutes: p.number('minutes', { min: 0.2, max: 30, fallback: 3 }), distance: p.number('distance', { min: 2, max: 16, fallback: 3 }) };
  },
  goal: (p) => `following ${p.player}`,
  until: (p) => `${p.minutes} minutes have passed`,
  deadlineMs: (p) => (p.minutes + 2) * MINUTE,
  async run(ctx, p) {
    const { backend, clock } = ctx.env;
    const end = clock.now() + p.minutes * MINUTE;
    let lostSince: number | null = null;
    let lastSeen = backend.findPlayer(p.player)?.pos ?? null;
    let catchUps = 0;
    while (clock.now() < end) {
      throwIfAborted(ctx.signal);
      const target = backend.findPlayer(p.player);
      if (!target) {
        lostSince ??= clock.now();
        if (clock.now() - lostSince > 20_000) {
          return blocked(`lost sight of ${p.player}`, 'Go to their last seen position or ask where they are, then follow again.', { last_seen: lastSeen, pos: backend.position() });
        }
        await clock.sleep(1000, ctx.signal);
        continue;
      }
      lostSince = null;
      lastSeen = target.pos;
      // Start moving only when clearly outside the distance, so the actor does not jitter.
      if (target.distance > p.distance + 2) {
        catchUps += 1;
        await backend.goto({ kind: 'entity', id: target.id, range: p.distance }, { signal: ctx.signal, timeoutMs: 8000 });
      } else {
        await clock.sleep(500, ctx.signal);
      }
    }
    const final = backend.findPlayer(p.player);
    return completed(`followed ${p.player} for ${p.minutes} minutes`, { final_distance: final?.distance ?? null, caught_up_times: catchUps, pos: backend.position() });
  },
};

// ---- fight

interface FightParams { target: string; seconds: number }
const FIGHT_HELP = '{target: "PlayerName" or a mob type such as "zombie", seconds?: 30}. Attacks until the target is gone or time runs out.';

/**
 * A few blows with the fist, for someone who has given offence. Never with a weapon and never to the death. The
 * timid (-10) never hit a player, whatever they think of them; the rest do when they are of a violent turn, or
 * have come to dislike that person.
 */
export const mayScuffle = (aggression: number, opinion: number): boolean => aggression > -10 && (aggression >= ATTACK_PLAYERS_MIN_AGGRESSION || opinion <= -4);

export function scuffleRoutine(opinionOf: (name: string) => number): ActorRoutine<{ target: string }> {
  return {
    name: 'scuffle',
    summary: 'Land a few bare-fisted blows on a player who has offended you, and leave it at that. Only for the violent, or on someone you dislike (opinion -4 or lower); a -10 character never can.',
    params: '{target: their name}',
    parse(raw) { return { target: new Params('scuffle', '{target}', raw).string('target') }; },
    goal: (p) => `having a go at ${p.target}`,
    until: () => 'a few blows have landed',
    deadlineMs: () => MINUTE,
    async run(ctx, p) {
      const { backend, config } = ctx.env;
      if (!mayScuffle(config.aggression, opinionOf(p.target))) return blocked(`${config.name} will not hit ${p.target}: that is not in its nature`, 'Say what you think of them instead.', { aggression: config.aggression, opinion: opinionOf(p.target) });
      const target = backend.findPlayer(p.target);
      if (!target) return blocked(`${p.target} is not in view`, 'Let it go, or say it out loud.', { pos: backend.position() });
      const landed = await backend.punch(target.id, 3, ctx.signal);
      return landed ? completed(`landed ${landed} blows on ${p.target} with the fist, and left it at that`, { landed }) : blocked(`could not land a blow on ${p.target}`, 'Let it go.', {});
    },
  };
}

/**
 * A free-for-all. Only among those who have thrown in with it and the one who called it: nobody else is touched.
 * The violent go on to the end; the rest give up when they are badly hurt.
 */
export const brawl: ActorRoutine<{ caller: string | null; minutes: number }> = {
  name: 'brawl',
  summary: 'Join a free-for-all in the middle of the town: go there and fight whoever else has joined, the one who called it included, until you are the last, badly hurt, or time is up. Only for those of a violent turn, or who have been talked into it; a -10 character never can.',
  params: '{caller?: the person who called it, minutes?: 3}',
  parse(raw) {
    const p = new Params('brawl', '{caller?, minutes?}', raw ?? {});
    return { caller: p.has('caller') ? p.string('caller') : null, minutes: p.number('minutes', { min: 1, max: 6, fallback: 3 }) };
  },
  goal: () => 'fighting in the free-for-all',
  until: () => 'I am the last, badly hurt, or time is up',
  deadlineMs: (p) => (p.minutes + 8) * MINUTE,
  async run(ctx, p) {
    const { backend, clock, config } = ctx.env;
    if (config.aggression <= -10 || (config.aggression < ATTACK_PLAYERS_MIN_AGGRESSION && !ctx.env.agreedToFight())) return blocked(`${config.name} will not join a fight with players`, 'Only someone of a violent turn, or who has been talked into it by a persuasion roll, joins one.', { aggression: config.aggression });
    const heart = ctx.env.townView().heart;
    if (heart) await travelTo(backend, heart.x, heart.z, 8, ctx.signal, 5 * MINUTE);
    ctx.env.joinBrawl(p.caller);
    const until = clock.now() + p.minutes * MINUTE;
    const giveUpAt = config.aggression >= ATTACK_PLAYERS_MIN_AGGRESSION ? 0 : 6;
    const health = () => backend.observe(1).health;
    let rounds = 0;
    let beaten = 0;
    let idle = 0;
    try {
      while (clock.now() < until && health() > giveUpAt) {
        throwIfAborted(ctx.signal);
        const in_it = new Set(ctx.env.brawlers().map((n) => n.toLowerCase()));
        const foe = backend.entities(32).filter((e) => e.kind === 'player' && in_it.has(e.name.toLowerCase()) && e.name !== config.name).sort((a, b) => a.distance - b.distance)[0];
        if (!foe) { if (++idle > 48) break; await clock.sleep(2500, ctx.signal); continue; } // the others may be on their way
        idle = 0;
        rounds += 1;
        if ((await engage(backend, clock, foe.id, ctx.signal, 20_000, () => health() > giveUpAt && clock.now() < until)) === 'gone') beaten += 1;
      }
    } finally {
      ctx.env.leaveBrawl();
    }
    const evidence = { rounds, gone_before_me: beaten, health_now: health() };
    if (!rounds) return blocked('nobody came to the fight', 'Say so, and get on with something else.', evidence);
    if (health() <= giveUpAt) return completed(`gave up the fight at health ${Math.round(health())}; ${beaten} went before me`, evidence);
    return completed(`still standing when it was over; ${beaten} went before me`, evidence);
  },
};

export const fight: ActorRoutine<FightParams> = {
  name: 'fight',
  summary: 'Attack a named player or the nearest mob of a type. Characters below the aggression threshold refuse to attack players; a -10 character never can.',
  params: FIGHT_HELP,
  parse(raw) {
    const p = new Params('fight', FIGHT_HELP, raw);
    return { target: p.string('target'), seconds: p.number('seconds', { min: 5, max: 120, fallback: 30 }) };
  },
  goal: (p) => `fighting ${p.target}`,
  until: (p) => `${p.target} is gone, or ${p.seconds} seconds have passed`,
  deadlineMs: (p) => p.seconds * 1000 + MINUTE,
  async run(ctx, p) {
    const { backend, clock, config } = ctx.env;
    const player = backend.findPlayer(p.target);
    const target = player ?? backend.entities(32).find((e) => e.name === p.target && e.kind !== 'item');
    if (!target) return blocked(`no ${p.target} in view`, 'Move closer or pick a target that is visible.', { pos: backend.position() });
    if (target.kind === 'player' && (config.aggression <= -10 || (config.aggression < ATTACK_PLAYERS_MIN_AGGRESSION && !ctx.env.agreedToFight()))) {
      return blocked(
        `${config.name} will not attack ${target.name}: its aggression is ${config.aggression}, and only characters at ${ATTACK_PLAYERS_MIN_AGGRESSION} or above attack players`,
        'Choose something other than violence: talk, leave, or ask someone else.',
        { aggression: config.aggression, target: target.name },
      );
    }
    const health = backend.observe(1).health;
    const result = await engage(backend, clock, target.id, ctx.signal, p.seconds * 1000);
    const evidence = { target: target.name, result, health_before: health, health_now: backend.observe(1).health };
    // Out of view is not beaten: for a player the server's own word is asked for (the actor may be the one who fell).
    if (target.kind === 'player') {
      const word = backend.heard(new RegExp(`^${target.name} .*\b${config.name}\b`), 60_000);
      return word ? completed(`${target.name} is beaten (${word})`, evidence) : blocked(`${target.name} was not beaten: ${result === 'gone' ? 'out of sight, or it was you who fell' : result}`, 'Fight again, or break off.', evidence);
    }
    if (result === 'gone') return completed(`${target.name} is gone (killed, or left view)`, evidence);
    return blocked(`${target.name} is still there: ${result}`, 'Fight again, or break off.', evidence);
  },
};
