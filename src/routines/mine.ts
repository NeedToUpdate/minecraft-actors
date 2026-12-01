// Strip mining: go down to a level where the ore occurs, dig a straight tunnel, take every ore
// block that the tunnel exposes, and walk back to where the job started.
// Ore is never targeted through solid rock: only blocks the tunnel has uncovered are mined.
import type { ExecutionBackend, Vec } from '../backend/types.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { Outcome } from '../core/tasks.ts';
import type { ActorRoutine } from '../env.ts';
import type { GameData } from '../gamedata.ts';
import { reach, shortfalls } from './supplies.ts';
import type { Supply } from './supplies.ts';
import { MINUTE, Params, blocked, completed, findNaturalPatient, fmt, held, nearbyBuild, surfaceBlock, travelTo, inTown } from './helpers.ts';

interface MineParams { item: string; count: number; level: number; length: number; shared: boolean }
const HELP = '{item: "coal" | "raw_iron" | "raw_copper" | "raw_gold" | "redstone" | "lapis_lazuli" | "diamond", count: 8, level?: y to tunnel at (default depends on the ore), length?: 48, shared?: false}. count is the total to hold. shared: true works the town\'s own mine for that level: the first actor cuts walkable stairs down and records them, and everyone after walks down them and takes the next free branch tunnel off the gallery at the bottom.';
/** Prototype tunnel heights per ore, to be tuned. */
const LEVELS: Record<string, number> = { coal: 56, raw_copper: 44, raw_iron: 16, lapis_lazuli: 0, raw_gold: -16, redstone: -56, diamond: -56 };
const HEADINGS = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
const LIQUID = /^(water|lava)$/;

export function stripMineRoutine(game: GameData): ActorRoutine<MineParams> {
  return {
    name: 'strip_mine',
    summary: 'Dig down to an ore level and tunnel in a straight line, taking every ore the tunnel uncovers (not only the one asked for) and setting torches on the way, then return to the starting point. Makes its own pickaxes, the iron one for deep ores included, and its torches when coal or a spare log is carried.',
    params: HELP,
    parse(raw) {
      const p = new Params('strip_mine', HELP, raw);
      const item = p.string('item');
      if (LEVELS[item] === undefined) throw p.error(`"${item}" is not an ore product this routine mines. Choose from ${Object.keys(LEVELS).join(', ')}`);
      return { item, count: p.number('count', { min: 1, max: 256 }), level: p.number('level', { min: -59, max: 120, fallback: LEVELS[item]! }), length: p.number('length', { min: 8, max: 128, fallback: 48 }), shared: p.has('shared') && (raw as any).shared === true };
    },
    goal: (p) => `strip mining for ${p.item} (target ${p.count} held)`,
    until: (p) => `inventory holds ${p.count} ${p.item}, or the tunnel is ${p.length} blocks long`,
    deadlineMs: () => 40 * MINUTE,
    async run(ctx, p) {
      const { backend, rng } = ctx.env;
      const ores = game.naturalSource(p.item) ?? [];
      const have = () => held(backend, [p.item]);
      // Nobody sinks a shaft of their own: in a town there is one mine, and an ore found higher up is looked
      // for from the stairs that are already there rather than from a second hole in the ground.
      if (ctx.env.townView().heart || ctx.env.appointed('mine_entrance')) p.shared = true;
      if (p.shared && !ctx.env.townMine(p.level)) {
        const deeper = [56, 44, 16, 0, -16, -56].find((level) => level <= p.level && ctx.env.townMine(level) !== null && ctx.env.townMine(level)!.retired !== true);
        if (deeper !== undefined) p.level = deeper;
      }
      let start = (ctx.progress.start as Vec | undefined) ?? backend.position();
      // The town's own mine, if its stairs are already cut: everyone goes in by the same way.
      let townMine = p.shared ? ctx.env.townMine(p.level) : null;
      const mineOpener = ctx.env.config.name;
      const stale = (m: { at?: number }) => ctx.env.clock.now() - (m.at ?? 0) > 40 * MINUTE;
      if (townMine && townMine.ready === false && townMine.by !== mineOpener && !stale(townMine)) {
        // Its stairs are being cut by someone else: go and wait at the entrance until they are through.
        await travelTo(backend, townMine.entrance.x, townMine.entrance.z, 6, ctx.signal, 10 * MINUTE);
        for (let wait = 0; wait < 40 && townMine && townMine.ready === false && !stale(townMine); wait++) {
          await ctx.env.clock.sleep(15_000, ctx.signal);
          townMine = ctx.env.townMine(p.level);
        }
      }
      // Still being cut by someone else: one mine is enough, so this actor does something else meanwhile.
      if (townMine && townMine.ready === false && townMine.by !== mineOpener && !stale(townMine)) {
        return blocked(`the town's mine is still being opened by ${townMine.by}: its stairs are not through yet`, 'Do other work and come back: once the stairs reach the ore everyone can go down them.', { entrance: townMine.entrance, opened_by: townMine.by });
      }
      // Stairs left unfinished (given up, or this actor's own from before) are carried on from where they stop:
      // what several actors each cut a part of is still one way down.
      const unfinished = townMine && townMine.ready === false ? townMine : null;
      if (unfinished) townMine = null;
      /** The mine whose stairs lead down to this one's, when it opens underground. */
      let atAppointed = false;
      // With a way in appointed by a person there is one mine for everyone: no private shafts beside it.
      if (ctx.env.appointed('mine_entrance')) p.shared = true;
      const parentOf = (m: { via?: number } | null) => (m?.via !== undefined ? ctx.env.townMine(m.via) : null);
      /** Where on the surface the way to a mine begins. */
      const wayIn = (m: { entrance: Vec; via?: number }) => parentOf(m)?.entrance ?? m.entrance;
      // With no mine at this level yet, the stairs of a shallower one are the way down to start from.
      const above = p.shared && !townMine && !unfinished && !ctx.progress.start
        ? [56, 44, 16, 0, -16].map((level) => ctx.env.townMine(level)).filter((m): m is NonNullable<typeof m> => m !== null && m.ready !== false && m.level > p.level).sort((a, b) => a.level - b.level)[0] ?? null
        : null;
      let via = (ctx.progress.via as number | undefined) ?? unfinished?.via ?? above?.level;
      if (above) {
        const walk = await travelTo(backend, above.entrance.x, above.entrance.z, 3, ctx.signal, 10 * MINUTE);
        if (!walk.arrived) return blocked(`could not reach the entrance of the town's mine at ${fmt(above.entrance)}: ${walk.detail ?? walk.reason}`, 'Walk there with go_to, then start again.', { pos: walk.pos });
        start = above.bottom;
        ctx.save({ start, via });
      } else if (unfinished && !ctx.progress.start) {
        const walk = await travelTo(backend, wayIn(unfinished).x, wayIn(unfinished).z, 3, ctx.signal, 10 * MINUTE);
        if (!walk.arrived) return blocked(`could not reach the unfinished stairs of the town's mine at ${fmt(unfinished.entrance)}: ${walk.detail ?? walk.reason}`, 'Walk there with go_to, then start again.', { pos: walk.pos });
        start = unfinished.entrance;
        ctx.save({ start });
      } else if (p.shared && !townMine && !ctx.progress.start && !above) {
        // The town's mine is opened at the edge of the town, not wherever its first miner happens to stand.
        // Where a person has said the way in is to be, it is there and nowhere else.
        const appointed = ctx.env.appointed('mine_entrance');
        const heart = ctx.env.townView().heart;
        if (appointed) {
          const walk = await travelTo(backend, appointed.x, appointed.z, 1, ctx.signal, 10 * MINUTE);
          if (!walk.arrived) return blocked(`could not reach the place appointed for the mine's entrance at ${fmt(appointed)}: ${walk.detail ?? walk.reason}`, 'Walk there with go_to, then start again.', { pos: walk.pos });
          atAppointed = true;
        } else if (heart && Math.hypot(heart.x - backend.position().x, heart.z - backend.position().z) > 40) await travelTo(backend, heart.x, heart.z, 16, ctx.signal, 10 * MINUTE);
        start = backend.position();
      }
      if (unfinished || above) {
        /* already at the way in */
      } else if (!ctx.progress.start && townMine) {
        const walk = await travelTo(backend, wayIn(townMine).x, wayIn(townMine).z, 3, ctx.signal, 10 * MINUTE);
        if (!walk.arrived) return blocked(`could not reach the entrance of the town's mine at ${fmt(townMine.entrance)}: ${walk.detail ?? walk.reason}`, 'Walk there with go_to, then start again.', { pos: walk.pos });
        start = townMine.entrance;
        ctx.save({ start });
      } else if (!ctx.progress.start) {
        const built = (v: Vec) => inTown(backend, v) || nearbyBuild(backend, { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) }) !== null;
        // A mine is never opened in the town or beside something that is someone's: walk out to free ground first.
        // Old workings, with their torches and loose stone, are free ground.
        if (built(start) && !atAppointed) {
          // From inside the town the way out is the nearest of its four edges; a town can be wider than any search round the actor.
          const town = backend.lightArea();
          if (town && inTown(backend, start)) {
            const out = [{ x: town.minX - 10, z: start.z }, { x: town.maxX + 10, z: start.z }, { x: start.x, z: town.minZ - 10 }, { x: start.x, z: town.maxZ + 10 }]
              .sort((p, q) => Math.hypot(p.x - start.x, p.z - start.z) - Math.hypot(q.x - start.x, q.z - start.z));
            for (const edge of out) {
              const left = await travelTo(backend, edge.x, edge.z, 4, ctx.signal, 4 * MINUTE);
              if (left.arrived || !inTown(backend, backend.position())) break;
            }
            start = backend.position();
          }
          let clear: Vec | null = built(start) ? null : start;
          search: for (const reach of clear ? [] : [14, 22, 32, 44, 60]) for (let i = 0; i < 8; i++) {
            const x = Math.floor(start.x + Math.cos((i * Math.PI) / 4) * reach);
            const z = Math.floor(start.z + Math.sin((i * Math.PI) / 4) * reach);
            const ground = surfaceBlock(backend, x, z, start.y);
            if (ground && !/^(water|lava)$/.test(ground.name) && !built({ x, y: ground.y + 1, z })) { clear = { x, y: ground.y + 1, z }; break search; }
          }
          const walk = clear ? await travelTo(backend, clear.x, clear.z, 2, ctx.signal, 3 * MINUTE) : null;
          if (!walk?.arrived || built(backend.position())) {
            const here = backend.position();
            const why = inTown(backend, here) ? 'still inside the town' : `beside ${nearbyBuild(backend, { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) }) ?? 'something built'}`;
            return blocked(`found no free ground to open a mine on: ${why}, and nothing clear within 60 blocks`, 'Walk well away from the town and from houses and farms (go_to), then start again. Old mine workings are fine to start from.', { pos: here });
          }
          start = backend.position();
        }
        ctx.save({ start });
      }
      const tier = () => Math.max(-1, ...Object.keys(backend.inventory()).map((name) => PICK_TIER[name] ?? -1));
      /** How many blocks the carried pickaxes, and the stone ones that the carried sticks can still become, will dig. */
      const capacity = () => backend.usesLeft(/_pickaxe$/) + Math.floor(held(backend, ['stick']) / 2) * STONE_PICK_USES;
      /** The miner's supply: pickaxe wear, about 2.3 blocks of it per block of tunnel, with the way back kept in reserve. */
      const wear: Supply = { what: 'pickaxe wear', left: capacity, perBlock: 2.3, reserve: (blocksToEntrance) => (p.shared ? 6 : blocksToEntrance + 4) };
      /** The digging a trip takes: stairs down, the tunnel with its ore, and re-cutting part of the way out. */
      const plan = () => {
        const depth = unfinished ? Math.max(0, unfinished.bottom.y - p.level) : Math.max(0, Math.floor(backend.position().y) - p.level);
        const cut = townMine?.ready !== false && townMine !== null; // the town's stairs are there to walk down
        const down = cut ? 0 : depth * 3;
        const back = cut ? 16 : depth + p.length + 4; // as far as the entrance will be from the end of the tunnel
        return { down, tunnel: Math.round(p.length * 2.3), back, needed: down + Math.round(p.length * 2.3) + back };
      };
      const needed = PICK_TIER[ORE_TOOL[p.item] ?? 'stone_pickaxe'] ?? 1;
      /**
       * A pickaxe of at least the given tier, made again whenever the last one wears out: a stone
       * pickaxe lasts about 130 blocks and the way down is often longer. Null when one is held.
       */
      const pick = async (atLeast: number): Promise<Outcome | null> => {
        if (tier() >= atLeast) return null;
        const made = await ctx.child('prepare', { items: { [atLeast >= 2 ? 'iron_pickaxe' : 'stone_pickaxe']: 1 } });
        return tier() >= atLeast ? null : made;
      };
      // The pickaxe the ore itself needs comes first: there is no point going down for diamonds with a stone one.
      if (!ctx.progress.equipped) {
        // For the deep ores the iron pickaxe is made at the bottom, so the long dig down does not wear
        // it out: its three ingots are carried, and a stone pickaxe does the digging on the way.
        let lacking: Outcome | null;
        if (needed >= 2 && tier() < 2) {
          const iron = await ctx.child('prepare', { items: { iron_ingot: 3 } });
          lacking = iron.status === 'completed' ? await pick(1) : iron;
        } else {
          lacking = await pick(needed);
        }
        if (lacking) {
          return needed >= 2
            ? blocked(`${p.item} needs an iron pickaxe, and one could not be made: ${lacking.summary}`, 'An iron pickaxe is three iron ingots and two sticks. Mine the iron first with strip_mine {item: "raw_iron", count: 3}; after that this job smelts it and makes the pickaxe itself.', { start, carried: backend.inventory() })
            : blocked(`no pickaxe, and one could not be made: ${lacking.summary}`, lacking.recovery ?? 'A stone pickaxe is three cobblestone and two sticks. Get wood for sticks and start again.', { start });
        }
        // Plan the trip by pickaxe wear, which is known: so many blocks down, so many of tunnel, and
        // enough left over to cut the way back out. Spare pickaxes are made underground from the stone
        // dug on the way, so what has to be carried is their sticks, and a table to make them on.
        await ctx.child('prepare', { items: { crafting_table: 1 } });
        const budget = plan();
        const spares = Math.max(1, Math.ceil(Math.max(0, budget.needed - backend.usesLeft(/_pickaxe$/)) / STONE_PICK_USES));
        await ctx.child('prepare', { items: { stick: spares * 2 + (needed >= 2 ? 2 : 0) } });
        const able = capacity();
        // In the town's mine a short trip still counts: every step cut and every branch started is kept for the next actor.
        if (!p.shared && able < budget.down + budget.back + 16 * 2) {
          return blocked(`not enough pickaxe for this mine: going down to y ${p.level} and back takes about ${budget.down + budget.back} blocks of digging before any tunnel, and what you carry is good for about ${able}`,
            `Each stone pickaxe digs ${STONE_PICK_USES} blocks and needs two sticks. Bring ${Math.ceil((budget.needed - able) / STONE_PICK_USES)} more pickaxes' worth of sticks (one log makes eight sticks), or mine at a higher level.`,
            { start, plan: budget, pickaxe_blocks_available: able, sticks: held(backend, ['stick']) });
        }
        // Light for the way: torches from coal, or from charcoal baked out of a carried log.
        await ctx.child('prepare', { items: { torch: 16 } });
        ctx.save({ equipped: true, carried_at_start: Object.fromEntries(Object.keys(ORE_TOOL).map((w) => [w, held(backend, [w])])) });
      }

      let dug = Number(ctx.progress.tunnel ?? 0);
      let heading = Number(ctx.progress.heading ?? townMine?.heading ?? Math.floor(rng.next() * 4));
      let [dx, dz] = HEADINGS[heading]!;
      let torches = Number(ctx.progress.torches ?? 0);
      const baseline = (ctx.progress.carried_at_start as Record<string, number> | undefined) ?? {};
      /** Everything the mine has yielded so far, of every ore, counted from what is carried. */
      const found = () => Object.fromEntries(Object.keys(ORE_TOOL).map((w) => [w, held(backend, [w]) - (baseline[w] ?? 0)] as const).filter(([, n]) => n > 0));
      /** Every ore the pickaxe in hand can take: nothing the tunnel uncovers is left behind. */
      const worth = () => Object.keys(ORE_TOOL).filter((w) => (PICK_TIER[ORE_TOOL[w]!] ?? 9) <= tier()).flatMap((w) => game.naturalSource(w) ?? []);
      const evidence = () => ({ held: have(), target: p.count, found: found(), tunnel_length: dug, level: p.level, torches_set: torches, pickaxe_blocks_left: capacity(), ...(torches || held(backend, ['torch']) ? {} : { light: 'no torches were carried, so the mine is dark: carry coal or a spare log next time' }), pos: backend.position(), start });
      const walkStairs = (m: StairLine, down: boolean) => walkTownStairs(backend, m, down, ctx.signal);
      // The way out is dug as well as walked: it needs a pickaxe as much as the way in did.
      const goBack = async () => {
        const m = p.shared ? ctx.env.townMine(p.level) : null;
        if (m && m.ready !== false && backend.position().y < m.entrance.y - 6) {
          // Back along the gallery to the foot of the stairs, then up them.
          await backend.goto({ kind: 'near', pos: m.bottom, range: 2 }, { signal: ctx.signal, timeoutMs: 3 * MINUTE });
          const up = await walkStairs(m, false);
          const upper = m.via !== undefined ? ctx.env.townMine(m.via) : null;
          return upper ? (await walkStairs(upper, false)).arrived : up.arrived;
        }
        await pick(1);
        return (await backend.goto({ kind: 'near', pos: start, range: 3 }, { signal: ctx.signal, timeoutMs: 5 * MINUTE })).arrived;
      };

      /**
       * Cuts stairs down to the ore level: one step down for each step forward, three blocks cleared a
       * step, so anyone can walk them both ways. Turns aside from water and lava, floors over a cave
       * with loose stone, and sets a torch every few steps.
       */
      /** The lowest step of the stairs cut so far: what the town's record of an unfinished mine points at. */
      let deepest: Vec | null = null;
      const cutPoints: Vec[] = [];
      const cutStairs = async (): Promise<Outcome | null> => {
        let turns = 0;
        for (let step = 0; step < 240 && Math.floor(backend.position().y + 0.01) > p.level; step++) {
          throwIfAborted(ctx.signal);
          const worn = await pick(1);
          const me = backend.position();
          const here = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) };
          if (worn) {
            const back = await goBack();
            return blocked(`the pickaxe wore out at y ${here.y} while cutting the stairs to y ${p.level}, and another could not be made: ${worn.summary}`, 'Each stone pickaxe needs two sticks. Carry a few logs, then start again: the stairs already cut are kept.', { ...evidence(), returned_to_start: back });
          }
          const next = { x: here.x + dx, y: here.y - 1, z: here.z + dz };
          const clear = [{ ...next, y: here.y + 1 }, { ...next, y: here.y }, next];
          const floor = { ...next, y: next.y - 1 };
          const beside = [[dz, dx], [-dz, -dx]].flatMap(([sx, sz]) => clear.map((c) => ({ x: c.x + sx!, y: c.y, z: c.z + sz! })));
          const ahead = clear.map((c) => ({ x: c.x + dx, y: c.y, z: c.z + dz }));
          if ([...clear, floor, ...beside, ...ahead, { ...next, y: here.y + 2 }].some((pos) => LIQUID.test(backend.blockName(pos) ?? ''))) {
            if (++turns > 3) {
              const back = await goBack();
              return blocked(`water or lava lies on every side of the stairs at ${fmt(here)}`, 'Start the mine again from another spot.', { ...evidence(), returned_to_start: back });
            }
            heading = (heading + 1) % 4;
            [dx, dz] = HEADINGS[heading]!;
            continue;
          }
          for (const pos of clear) {
            let result = await backend.dig(pos, ctx.signal);
            if (!result.dug && result.reason === 'missing_tool' && !(await pick(1))) result = await backend.dig(pos, ctx.signal);
            if (!result.dug) {
              const back = await goBack();
              return blocked(`could not dig ${result.block} at ${fmt(pos)} while cutting the stairs (${result.reason})`, 'Start the mine again from another spot.', { ...evidence(), returned_to_start: back });
            }
          }
          if (/^(air|cave_air)$/.test(backend.blockName(floor) ?? 'air')) {
            // The rubble of the last few steps lies on them: it is what the gap is floored with.
            await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 3000 });
            const fill = ['cobblestone', 'cobbled_deepslate', 'dirt', 'andesite', 'diorite', 'granite', 'tuff'].find((name) => held(backend, [name]) > 0);
            if (!fill || !(await backend.place(fill, floor, ctx.signal)).placed) {
              if (here.y - p.level <= 12) return null; // near enough to the ore's level to work from
              if (++turns > 3) {
                const back = await goBack();
                return blocked(`the stairs came out over an open cave at ${fmt(next)} with no way round and nothing to floor it`, 'Start the mine again from another spot.', { ...evidence(), returned_to_start: back });
              }
              heading = (heading + 1) % 4;
              [dx, dz] = HEADINGS[heading]!;
              continue;
            }
          }
          await backend.goto({ kind: 'near', pos: { x: next.x + 0.5, y: next.y, z: next.z + 0.5 }, range: 0.6 }, { signal: ctx.signal, timeoutMs: 15_000 });
          deepest = { ...next };
          if (step % 6 === 5) cutPoints.push({ ...next });
          turns = 0;
          if (step % 6 === 5) torches += await torchBeside(backend, ctx.signal);
          if (step % 10 === 9) {
            ctx.save({ depth: next.y, torches, heading });
            const mineNow = ctx.env.townMine(p.level);
            if (mineNow && mineNow.ready === false && mineNow.by === mineOpener) ctx.env.openTownMine({ ...mineNow, bottom: { ...next }, heading, at: ctx.env.clock.now() });
          }
        }
        return null;
      };

      if (dug === 0 && !ctx.progress.at_level && townMine) {
        const upper = parentOf(townMine);
        if (upper && backend.position().y > upper.bottom.y + 4) await walkStairs(upper, true);
        const down = await walkStairs(townMine, true);
        if (!down.arrived) {
          const back = await goBack();
          return blocked(`could not get down the stairs of the town's mine to ${fmt(townMine.bottom)}: ${down.detail ?? 'the way was not found'}`, 'The stairs may be flooded or blocked: say so. Mine elsewhere meanwhile with strip_mine without shared.', { ...evidence(), returned_to_start: back });
        }
        ctx.save({ at_level: true });
      } else if (dug === 0 && !ctx.progress.at_level && p.shared) {
        const entrance = unfinished?.entrance ?? { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) };
        // The stairs are cut from where they are recorded to be, and nowhere else: first to the entrance,
        // then down what is already cut, and on in the direction it was going.
        const carryOn = unfinished && unfinished.bottom.y < entrance.y - 1 ? unfinished.bottom : null;
        const near = (to: Vec, within: number) => Math.hypot(backend.position().x - to.x, backend.position().z - to.z) <= within && Math.abs(backend.position().y - to.y) <= within;
        const upper = via !== undefined ? ctx.env.townMine(via) : null;
        if (upper) {
          // The way to these stairs is down the stairs of the level above.
          if (backend.position().y > upper.bottom.y + 4) await walkStairs(upper, true);
          if (!carryOn) { heading = (upper.heading + 2) % 4; [dx, dz] = HEADINGS[heading]!; } // back under the upper stairs, clear of its gallery
        } else if (!near(entrance, 3) && !(carryOn && near(carryOn, 3))) await travelTo(backend, entrance.x, entrance.z, 2, ctx.signal, 8 * MINUTE);
        if (carryOn) {
          await walkStairs({ entrance, bottom: carryOn, steps: unfinished!.steps }, true);
          await backend.goto({ kind: 'near', pos: carryOn, range: 1 }, { signal: ctx.signal, timeoutMs: 60_000 });
          heading = unfinished!.heading;
          [dx, dz] = HEADINGS[heading]!;
        }
        const claim = (ready: boolean, at: number) => ctx.env.openTownMine({ entrance, bottom: deepest ?? carryOn ?? entrance, heading, level: p.level, branches: ctx.env.townMine(p.level)?.branches ?? 0, by: mineOpener, ready, at, steps: [...(unfinished?.steps ?? []), ...cutPoints], ...(via !== undefined ? { via } : {}) });
        const from = carryOn ?? entrance;
        if (!near(from, 4)) return blocked(`could not get to where the stairs of the town's mine are to be cut, at ${fmt(from)}`, 'Walk there with go_to, then start again.', { pos: backend.position(), entrance });
        // Said before the first block is cut, so nobody else starts a second mine meanwhile.
        claim(false, ctx.env.clock.now());
        // Several may have said it at once: the one whose claim stands a moment later cuts, the others wait.
        await ctx.env.clock.sleep(1000 + Math.floor(rng.next() * 2000), ctx.signal);
        const stands = ctx.env.townMine(p.level);
        if (stands && stands.by !== mineOpener) return blocked(`the town's mine is being opened by ${stands.by}`, 'Do other work and come back: once the stairs reach the ore everyone can go down them.', { entrance: stands.entrance, opened_by: stands.by });
        const problem = await cutStairs();
        if (problem) {
          // Given up for now: how far the stairs got is kept, and the claim is let go so that anyone may carry them on.
          claim(false, 0);
          return problem;
        }
        const at = backend.position();
        claim(true, ctx.env.clock.now());
        ctx.env.log(`opened the town's mine for y ${p.level}: in at ${fmt(start)}, stairs end at ${fmt(at)}`);
        ctx.save({ at_level: true, heading });
      }
      // The branch tunnel this trip works: off the gallery at the foot of the stairs, alternately left and right.
      const mine = p.shared ? ctx.env.townMine(p.level) : null;
      if (mine) {
        const branch = Number(ctx.progress.branch ?? ctx.env.nextMineBranch(p.level));
        ctx.save({ branch });
        const [gx, gz] = HEADINGS[mine.heading]!;
        const along = 3 * (Math.floor(branch / 2) + 1);
        if (dug === 0) await backend.goto({ kind: 'near', pos: { x: mine.bottom.x + gx * along, y: mine.bottom.y, z: mine.bottom.z + gz * along }, range: 1 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
        heading = (mine.heading + (branch % 2 ? 1 : 3)) % 4;
        [dx, dz] = HEADINGS[heading]!;
      }

      // Descend in short legs, checking the pickaxe between them. The pathfinder cuts its own stairs
      // and refuses to break blocks next to liquid.
      if (dug === 0 && !p.shared) {
        let stuck = 0;
        for (let leg = 0; leg < 60 && backend.position().y - p.level > 2; leg++) {
          throwIfAborted(ctx.signal);
          const worn = await pick(Math.min(needed, 1));
          const me = backend.position();
          if (worn) {
            const back = await goBack();
            return blocked(`the pickaxe wore out at y ${Math.floor(me.y)} on the way down to y ${p.level}, and another could not be made: ${worn.summary}`, 'Each stone pickaxe needs two sticks, and a deep mine uses several. Carry a few logs, then start again.', { ...evidence(), returned_to_start: back });
          }
          const next = Math.max(p.level, Math.floor(me.y) - 10);
          const down = await backend.goto({ kind: 'near', pos: { x: Math.floor(me.x) + dx * 4, y: next, z: Math.floor(me.z) + dz * 4 }, range: 2 }, { signal: ctx.signal, timeoutMs: 2 * MINUTE });
          torches += await torchBeside(backend, ctx.signal);
          ctx.save({ depth: Math.floor(backend.position().y), torches });
          if (down.arrived || backend.position().y < me.y - 2) { stuck = 0; continue; }
          if (++stuck >= 3) {
            const at = Math.floor(backend.position().y);
            // Close enough to the ore's level is good enough to tunnel from.
            if (at - p.level <= 12) break;
            const back = await goBack();
            return blocked(`could not dig below y ${at} on the way to y ${p.level}: ${down.detail ?? down.reason}`, 'Water, lava or a cave is in the way. Start again from another spot.', { ...evidence(), returned_to_start: back });
          }
        }
      }
      ctx.save({ heading });

      let reason = '';
      while (have() < p.count && dug < p.length) {
        throwIfAborted(ctx.signal);
        if (Math.hypot(backend.position().x - start.x, backend.position().z - start.z) > 300) {
          return blocked('died in the mine and woke far away with nothing', 'Everything carried is lost. Rest, eat and re-equip before mining again.', { pos: backend.position(), mine_start: start, tunnel_length: dug });
        }
        // The reserve is the way back: with fifty blocks of pickaxe left and forty-eight blocks to the entrance, it is time to go.
        const wayBack = Math.round(Math.hypot(backend.position().x - start.x, backend.position().y - start.y, backend.position().z - start.z));
        if (reach([wear], wayBack).blocks < 1) { reason = `turned back with about ${capacity()} blocks of pickaxe left and ${wayBack} blocks to the entrance`; break; }
        const worn = await pick(needed);
        if (worn) { reason = `stopped: the pickaxe wore out and another could not be made (${worn.summary})`; break; }
        const me = backend.position();
        const feet = { x: Math.floor(me.x) + dx, y: Math.floor(me.y + 0.01), z: Math.floor(me.z) + dz };
        const head = { ...feet, y: feet.y + 1 };
        // Never open the tunnel into water or lava, and never walk out over a drop.
        const around = [feet, head, { ...feet, y: feet.y - 1 }, { ...head, y: head.y + 1 }, { x: feet.x + dx, y: feet.y, z: feet.z + dz }, { x: feet.x + dx, y: head.y, z: feet.z + dz }];
        const wet = around.find((pos) => LIQUID.test(backend.blockName(pos) ?? ''));
        if (wet) { reason = `stopped: ${backend.blockName(wet)} ahead at ${fmt(wet)}`; break; }
        if (/^(air|cave_air)$/.test(backend.blockName({ ...feet, y: feet.y - 1 }) ?? 'air')) {
          // A gap underfoot is floored with the tunnel's own rubble; a cave open ahead as well ends the branch.
          const open = /^(air|cave_air)$/.test(backend.blockName(feet) ?? '') && /^(air|cave_air)$/.test(backend.blockName({ x: feet.x + dx, y: feet.y, z: feet.z + dz }) ?? '');
          const fill = ['cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'dirt'].find((name) => held(backend, [name]) > 0);
          if (open || !fill || !(await backend.place(fill, { ...feet, y: feet.y - 1 }, ctx.signal)).placed) {
            reason = `stopped: the tunnel reached an open cave at ${fmt(feet)}`;
            if (fill) {
              // Close the opening: across the tunnel's mouth if the stone will hold there, else one step back where the walls are whole.
              let shut = (await backend.place(fill, feet, ctx.signal)).placed && (await backend.place(fill, head, ctx.signal)).placed;
              if (!shut) {
                const here = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) };
                await backend.goto({ kind: 'near', pos: { x: here.x - dx * 2, y: here.y, z: here.z - dz * 2 }, range: 0 }, { signal: ctx.signal, timeoutMs: 15_000 });
                // Only from a square away: a block set where the actor still stands is a block set in its own head.
                const stood = backend.position();
                const clear = Math.hypot(stood.x - (here.x + 0.5), stood.z - (here.z + 0.5)) >= 1.4;
                shut = clear && (await backend.place(fill, here, ctx.signal)).placed && (await backend.place(fill, { ...here, y: here.y + 1 }, ctx.signal)).placed;
              }
              reason += shut ? '; the opening is walled up' : '; the opening could not be walled up';
            }
            break;
          }
        }
        for (const pos of [head, feet]) {
          const result = await backend.dig(pos, ctx.signal);
          if (!result.dug) { reason = `stopped: could not dig ${result.block} at ${fmt(pos)} (${result.reason})`; break; }
        }
        if (reason) break;
        await backend.goto({ kind: 'near', pos: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, range: 0.6 }, { signal: ctx.signal, timeoutMs: 15_000 });
        dug += 1;
        // A torch on the floor behind, every eight blocks.
        if (dug % 8 === 0 && held(backend, ['torch']) > 0) {
          const put = await backend.place('torch', { x: feet.x - dx, y: feet.y, z: feet.z - dz }, ctx.signal);
          if (put.placed && !put.already) torches += 1;
        }
        // Ore the tunnel has just exposed, of any kind, within arm's reach of it.
        for (const ore of backend.findBlocks(worth(), { radius: 5, max: 12, exposedOnly: true })) {
          throwIfAborted(ctx.signal);
          const near = await backend.goto({ kind: 'reach', pos: ore }, { signal: ctx.signal, timeoutMs: 20_000 });
          if (!near.arrived) continue;
          const result = await backend.dig(ore, ctx.signal);
          if (result.dug) await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 6000 });
          else if (result.reason === 'missing_tool') { reason = `stopped: ${result.block} needs ${game.cheapestFirst(result.needs_tool ?? []).slice(0, 2).join(' or ')}`; break; }
          if (have() >= p.count) break;
        }
        ctx.save({ tunnel: dug, held: have(), torches });
        if (reason) break;
        if (backend.observe(1).free_slots === 0) { reason = 'stopped: inventory is full'; break; }
      }

      // A cave the tunnel breaks into is left alone: ore in plain view there is not worth a walk among what lives in the dark.
      const back = await goBack();
      const result = { ...evidence(), returned_to_start: back, ...(reason ? { stopped_because: reason } : {}) };
      const others = Object.entries(found()).filter(([w]) => w !== p.item).map(([w, n]) => `${n} ${w}`).join(', ');
      if (have() >= p.count) return completed(`holding ${have()} ${p.item}${others ? ` (also found: ${others})` : ''}${back ? '; back at the starting point' : '; could NOT get back to the starting point'}`, result);
      return blocked(`mined ${dug} blocks of tunnel and hold ${have()} of ${p.count} ${p.item}${others ? `; also found: ${others}` : ''}${reason ? `; ${reason}` : ''}`, reason.startsWith('turned back') ? 'Make more pickaxes (two sticks and three cobblestone each; carry spare sticks) and start again: the stairs already dug make the next trip shorter.' : 'Start again to dig a new tunnel in another direction, or try a different level.', result);
    },
  };
}

/** Sets one carried torch on the floor beside the actor. Returns how many were set (0 or 1). */
async function torchBeside(backend: ExecutionBackend, signal: AbortSignal): Promise<number> {
  if (held(backend, ['torch']) === 0) return 0;
  const me = backend.position();
  const feet = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const spot = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
    if (!/^(air|cave_air)$/.test(backend.blockName(spot) ?? '') || /^(air|cave_air|water|lava)$/.test(backend.blockName({ ...spot, y: spot.y - 1 }) ?? 'air')) continue;
    const put = await backend.place('torch', spot, signal);
    if (put.placed && !put.already) return 1;
  }
  return 0;
}

// ---- spelunk

interface SpelunkParams { minutes: number; radius: number; want: string[] }
const SPELUNK_HELP = '{minutes?: 8, radius?: 48, want?: ["coal", "raw_iron"] (default: every ore)}. Start it at a cave mouth, a ravine or a cliff face. Unlike strip_mine it digs no tunnel: it takes only ore that is already in plain view.';
/** Ore products and the pickaxe each needs at least. */
type StairLine = { entrance: Vec; bottom: Vec; steps?: Vec[] };

/** Points along the town's stairs from the top down: the recorded ones, or a straight line where none were kept. */
function stairPoints(m: StairLine): Vec[] {
  if (m.steps?.length) return [...m.steps, m.bottom];
  const drop = Math.max(1, m.entrance.y - m.bottom.y);
  const points: Vec[] = [];
  for (let d = 8; d < drop; d += 8) points.push({ x: Math.round(m.entrance.x + ((m.bottom.x - m.entrance.x) * d) / drop), y: m.entrance.y - d, z: Math.round(m.entrance.z + ((m.bottom.z - m.entrance.z) * d) / drop) });
  return [...points, m.bottom];
}

/** Walks the town's stairs a stretch at a time, down or up. A whole staircase is too long a route to plan in one go. */
async function walkTownStairs(backend: ExecutionBackend, m: StairLine, down: boolean, signal: AbortSignal): Promise<{ arrived: boolean; detail?: string }> {
  const points = down ? stairPoints(m) : [...stairPoints(m).slice(0, -1).reverse(), m.entrance];
  backend.cavesAreFine(true);
  const me = backend.position();
  // Start from the point nearest in height that still lies ahead.
  const ahead = points.filter((pt) => (down ? pt.y < me.y - 1 : pt.y > me.y + 1));
  let last: { arrived: boolean; detail?: string; reason?: string } = { arrived: true };
  for (const pt of ahead) {
    throwIfAborted(signal);
    last = await backend.goto({ kind: 'near', pos: pt, range: 2 }, { signal, timeoutMs: 90_000 });
    if (!last.arrived && Math.abs(backend.position().y - pt.y) > 3) return { arrived: false, detail: last.detail ?? last.reason };
  }
  const end = down ? m.bottom : m.entrance;
  return { arrived: Math.hypot(backend.position().x - end.x, backend.position().z - end.z) <= 4 && Math.abs(backend.position().y - end.y) <= 3, detail: last.detail ?? last.reason };
}

// ---- leave_mine

/**
 * Out of the town's mine by its own stairs. The stairs need no pickaxe to climb, which is what an actor
 * left below with a broken one has: the ordinary walk home cannot plan a way up through eighty blocks of rock.
 */
export const leaveMine: ActorRoutine<Record<string, never>> = {
  name: 'leave_mine',
  summary: 'Walk out of the town\'s shared mine by its stairs: along the gallery to the foot of the stairs and up them to daylight. Needs no pickaxe.',
  params: '{}',
  parse: () => ({}),
  goal: () => 'leaving the town\'s mine by its stairs',
  until: () => 'standing at the mine\'s entrance',
  deadlineMs: () => 15 * MINUTE,
  async run(ctx) {
    const { backend } = ctx.env;
    const me = backend.position();
    // The known stairs (a mine's, or a way out somebody cut) with the nearest step, wherever that step is.
    const away = (p: Vec) => Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z);
    const lines = ctx.env.staircases().map((line) => ({ line, i: line.reduce((best, p, i) => (away(p) < away(line[best]!) ? i : best), 0) }))
      .filter(({ line }) => me.y < line[0]!.y - 3).sort((p, q) => away(p.line[p.i]!) - away(q.line[q.i]!)).slice(0, 2);
    if (!lines.length) return blocked('no known stairs lead up from here', 'Walk home with go_to.', { pos: me });
    let detail: string | undefined;
    backend.cavesAreFine(true);
    try {
      for (const { line, i } of lines) {
        const foot = await backend.goto({ kind: 'near', pos: line[i]!, range: 2 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
        if (!foot.arrived) { detail = foot.detail ?? foot.reason; continue; }
        const up = await walkTownStairs(backend, { entrance: line[0]!, bottom: line.at(-1)!, steps: line.slice(1, -1) }, false, ctx.signal);
        if (up.arrived) return completed(`up the stairs to ${fmt(line[0]!)}`, { pos: backend.position() });
        detail = up.detail;
      }
    } finally { backend.cavesAreFine(false); }
    return blocked(`could not get up the known stairs: ${detail ?? 'the way was not found'}`, 'The stairs may be blocked or flooded: say so.', { pos: backend.position() });
  },
};

// ---- quarry

const STONE = /^(stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff)$/;
export const isStone = (name: string): boolean => STONE.test(name);

/** Plain stone, taken from a side room off the town's stairs, so that the land above keeps its face. */
export const quarry: ActorRoutine<{ count: number; items: string[] }> = {
  name: 'quarry',
  summary: 'Get plain stone (cobblestone) from a side room off the mine\'s stairs, a little way below ground, and come back up. gather goes this way by itself once the town has a mine.',
  params: '{count: 32, items?: ["cobblestone"]}',
  parse(raw) {
    const p = new Params('quarry', '{count, items?}', raw);
    return { count: p.number('count', { min: 1, max: 512 }), items: p.names('item', 'items') ?? ['cobblestone'] };
  },
  goal: (p) => `quarrying ${p.items.join('/')} below ground (target ${p.count} held)`,
  until: (p) => `inventory holds ${p.count}`,
  deadlineMs: () => 25 * MINUTE,
  async run(ctx, p) {
    const { backend } = ctx.env;
    const have = () => held(backend, p.items);
    const mine = [56, 44, 16, 0, -16, -56].map((level) => ctx.env.townMine(level)).find((m) => m && m.ready !== false && m.retired !== true);
    if (!mine) return blocked('the town has no mine whose stairs are cut', 'Open one with strip_mine {item: "raw_iron", count: 8}.', {});
    const line = stairPoints(mine);
    const landing = line.find((pt) => pt.y <= mine.entrance.y - 14) ?? line.at(-1)!;
    const walk = await travelTo(backend, mine.entrance.x, mine.entrance.z, 3, ctx.signal, 8 * MINUTE);
    if (!walk.arrived && backend.position().y > mine.entrance.y - 3) return blocked(`could not reach the mine's entrance at ${fmt(mine.entrance)}: ${walk.detail ?? walk.reason}`, 'Walk there with go_to, then try again.', { pos: walk.pos });
    const down = await walkTownStairs(backend, { entrance: mine.entrance, bottom: landing, steps: line.filter((pt) => pt.y > landing.y) }, true, ctx.signal);
    if (!down.arrived) return blocked(`could not get down the mine's stairs to ${fmt(landing)}: ${down.detail ?? 'the way was not found'}`, 'The stairs may be blocked: say so.', { pos: backend.position() });
    const [hx, hz] = HEADINGS[mine.heading]!;
    let dug = 0;
    for (const [dx, dz] of [[-hz, hx], [hz, -hx]] as const) {
      for (let n = 1; n <= 32 && have() < p.count; n++) {
        throwIfAborted(ctx.signal);
        const feet = { x: landing.x + dx * n, y: landing.y, z: landing.z + dz * n };
        const cells = [{ ...feet, y: feet.y + 1 }, feet];
        const round = [...cells, { ...feet, y: feet.y + 2 }, { x: feet.x + dx, y: feet.y, z: feet.z + dz }, { x: feet.x + dx, y: feet.y + 1, z: feet.z + dz }];
        if (round.some((c) => LIQUID.test(backend.blockName(c) ?? '')) || /^(air|cave_air)$/.test(backend.blockName({ ...feet, y: feet.y - 1 }) ?? 'air')) break;
        let stopped = false;
        for (const cell of cells) {
          if (/^(air|cave_air|torch|wall_torch)$/.test(backend.blockName(cell) ?? '')) continue;
          if ((await backend.dig(cell, ctx.signal)).dug) dug += 1; else { stopped = true; break; }
        }
        if (stopped) break;
        await backend.goto({ kind: 'near', pos: feet, range: 1 }, { signal: ctx.signal, timeoutMs: 15_000 });
        if (n % 4 === 0) await backend.collectDrops({ radius: 4, signal: ctx.signal, timeoutMs: 4000 });
        if (n % 8 === 2) await torchBeside(backend, ctx.signal);
      }
      await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 5000 });
      if (have() >= p.count) break;
    }
    const up = await walkTownStairs(backend, { ...mine, steps: line.slice(0, -1) }, false, ctx.signal);
    backend.cavesAreFine(false);
    const evidence = { held: have(), target: p.count, dug, back_on_the_surface: up.arrived };
    return have() >= p.count ? completed(`holding ${have()} of ${p.items.join('/')}`, evidence) : blocked(`quarried ${dug} blocks and hold ${have()} of ${p.count}`, 'The side room is worked out or a pickaxe is lacking: strip_mine further down brings stone too.', evidence);
  },
};

const ORE_TOOL: Record<string, string> = { coal: 'wooden_pickaxe', raw_copper: 'stone_pickaxe', raw_iron: 'stone_pickaxe', lapis_lazuli: 'stone_pickaxe', raw_gold: 'iron_pickaxe', redstone: 'iron_pickaxe', diamond: 'iron_pickaxe', emerald: 'iron_pickaxe' };
const PICK_RANK = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'];
/** What each pickaxe can mine, as a tier: copper digs what stone digs. */
const PICK_TIER: Record<string, number> = { wooden_pickaxe: 0, golden_pickaxe: 0, stone_pickaxe: 1, copper_pickaxe: 1, iron_pickaxe: 2, diamond_pickaxe: 3, netherite_pickaxe: 4 };
const RETREAT_AT_HEALTH = 9;
/** One torch lights about this many blocks of passage. */
const TORCH_EVERY = 8;
/** Blocks a stone pickaxe digs before it breaks. */
const STONE_PICK_USES = 131;

export function spelunkRoutine(game: GameData): ActorRoutine<SpelunkParams> {
  return {
    name: 'spelunk',
    summary: 'Explore the caves and cliffs around you for ore in plain view: walks in, mines each exposed ore block, sets carried torches as it goes, and comes back to where it started. Turns back when hurt or out of time.',
    params: SPELUNK_HELP,
    parse(raw) {
      const p = new Params('spelunk', SPELUNK_HELP, raw ?? {});
      const want = p.names('want', 'want') ?? Object.keys(ORE_TOOL);
      const unknown = want.filter((w) => !ORE_TOOL[w]);
      if (unknown.length) throw p.error(`not an ore product: ${unknown.join(', ')}. Choose from ${Object.keys(ORE_TOOL).join(', ')}`);
      return { minutes: p.number('minutes', { min: 2, max: 20, fallback: 8 }), radius: p.number('radius', { min: 8, max: 64, fallback: 48 }), want };
    },
    goal: (p) => `exploring caves for ${p.want.length > 3 ? 'ore' : p.want.join(' and ')}`,
    until: (p) => `no ore is left in view, ${p.minutes} minutes have passed, or health falls to ${RETREAT_AT_HEALTH}`,
    deadlineMs: (p) => (p.minutes + 8) * MINUTE,
    async run(ctx, p) {
      const { backend, clock } = ctx.env;
      const start = (ctx.progress.start as Vec | undefined) ?? backend.position();
      if (!ctx.progress.start) ctx.save({ start });
      const began = clock.now();
      const pickRank = () => Math.max(-1, ...Object.keys(backend.inventory()).map((name) => PICK_RANK.indexOf(name)));
      // A stone pickaxe takes coal, copper and iron; make one if none that good is carried.
      if (pickRank() < 1) {
        const made = await ctx.child('prepare', { items: { stone_pickaxe: 1 } });
        if (made.status !== 'completed' && pickRank() < 0) return blocked(`no pickaxe: ${made.summary}`, 'A wooden pickaxe is three planks and two sticks; a stone one three cobblestone and two sticks. Get those, then go again.', { ...made.evidence });
      }
      // A cave trip is planned by its torches: one every eight blocks, and no farther than they last.
      if (!ctx.progress.lit) {
        if (held(backend, ['torch']) < 8) await ctx.child('prepare', { items: { torch: 16 } });
        ctx.save({ lit: true });
      }
      const light: Supply = { what: 'torches', left: () => held(backend, ['torch']), perBlock: 1 / TORCH_EVERY };
      const planned = reach([light]);
      if (!ctx.progress.mined && planned.blocks < TORCH_EVERY) {
        return blocked('no torches: a cave trip goes only as far as its torches light it, one every eight blocks',
          'Make torches first: prepare {items: {"torch": 16}} needs sticks and coal, or a spare log to bake into charcoal. Then go again.',
          { torches: light.left(), short_of: shortfalls([light], 32), carried: backend.inventory() });
      }
      const blocks = (rank: number) => p.want.filter((w) => PICK_RANK.indexOf(ORE_TOOL[w]!) <= rank).flatMap((w) => game.naturalSource(w) ?? []);
      const mined: Record<string, number> = { ...((ctx.progress.mined as Record<string, number> | undefined) ?? {}) };
      const skip = new Set<string>();
      let torches = Number(ctx.progress.torches ?? 0);
      let lowest = Number(ctx.progress.lowest ?? Math.floor(start.y));
      let lastTorch: Vec | null = null;
      let why = 'no more ore in view';

      for (;;) {
        throwIfAborted(ctx.signal);
        const o = backend.observe(12);
        if (Math.hypot(o.pos.x - start.x, o.pos.z - start.z) > 200) {
          return blocked('died underground and woke far from the cave with nothing', 'Everything carried is lost. Rest, eat and re-equip before going down again; a sealed tunnel (strip_mine) is safer than an open cave.', { ore_blocks_mined: mined, pos: o.pos, cave_start: start });
        }
        if (o.health <= RETREAT_AT_HEALTH) { why = `health fell to ${o.health}`; break; }
        if (clock.now() - began > p.minutes * MINUTE) { why = `${p.minutes} minutes passed`; break; }
        if (o.free_slots === 0) { why = 'the inventory is full'; break; }
        if (light.left() === 0 && backend.blockAt({ x: Math.floor(o.pos.x), y: Math.floor(o.pos.y + 0.01), z: Math.floor(o.pos.z) })?.sky_light === 0) { why = 'the torches ran out'; break; }
        const ore = (await findNaturalPatient(backend, blocks(pickRank()), p.radius, 24)).find((b) => !skip.has(fmt(b)));
        if (!ore) break;
        const name = backend.blockName(ore) ?? 'ore';
        let move = await backend.goto({ kind: 'reach', pos: ore }, { signal: ctx.signal, timeoutMs: MINUTE });
        if (!move.arrived) move = await backend.goto({ kind: 'near', pos: ore, range: 2 }, { signal: ctx.signal, timeoutMs: 40_000 });
        const dug = await backend.dig(ore, ctx.signal);
        if (!dug.dug) { skip.add(fmt(ore)); continue; }
        await backend.collectDrops({ radius: 5, signal: ctx.signal, timeoutMs: 5000 });
        mined[name] = (mined[name] ?? 0) + 1;
        const me = backend.position();
        lowest = Math.min(lowest, Math.floor(me.y));
        // Light the way in the dark: a torch on the floor beside the actor every eight blocks or so.
        const feet = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) };
        if (backend.blockAt(feet)?.sky_light === 0 && (!lastTorch || Math.hypot(lastTorch.x - feet.x, lastTorch.y - feet.y, lastTorch.z - feet.z) >= TORCH_EVERY) && (await torchBeside(backend, ctx.signal))) {
          torches += 1;
          lastTorch = feet;
        }
        ctx.save({ mined, torches, lowest });
      }

      const back = await backend.goto({ kind: 'near', pos: start, range: 3 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
      const inv = backend.inventory();
      const carried = Object.fromEntries(p.want.filter((w) => (inv[w] ?? 0) > 0).map((w) => [w, inv[w]!]));
      const total = Object.values(mined).reduce((a, b) => a + b, 0);
      const evidence = { ore_blocks_mined: mined, carried, torches_set: torches, torches_left: light.left(), planned_reach_blocks: planned.blocks, lowest_y: lowest, stopped_because: why, back_at_start: back.arrived, pos: backend.position(), health: backend.observe(1).health, out_of_reach: skip.size };
      if (!total) return blocked(`no ore taken: ${why}${skip.size ? ` (${skip.size} ore blocks seen but out of reach)` : ''}`, 'Start at another cave mouth or cliff (explore finds them), or dig for it with strip_mine.', evidence);
      if (!back.arrived) return blocked(`mined ${total} ore blocks but could not get back to the start at ${fmt(start)}: ${back.reason}`, 'Use go_to to the surface, or go_to {home: true}.', evidence);
      return completed(`mined ${total} ore blocks (${Object.entries(mined).map(([n, c]) => `${c} ${n}`).join(', ')}) and came back; stopped because ${why}`, evidence);
    },
  };
}
