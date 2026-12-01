// Keeping animals: lead a pair into the town's pen with the food they follow, breed them there,
// and take the surplus for meat. Two animals and a little wheat are a supply that never runs out.
import type { EntityInfo, Vec } from '../backend/types.ts';
import { engage } from '../combat.ts';
import { throwIfAborted } from '../core/errors.ts';
import type { ActorRoutine, Ctx } from '../env.ts';
import { MINUTE, Params, blocked, completed, fmt, held, travelTo } from './helpers.ts';

const PEN = 'animal-pen';
const PEN_SIZE = 7; // the design is seven by seven, wall included, with the gate in the middle of the south side
/** What each animal follows and breeds on. */
const BAIT: Record<string, string> = { cow: 'wheat', sheep: 'wheat', mooshroom: 'wheat', pig: 'carrot', chicken: 'wheat_seeds' };
const ANIMAL_HELP = `"cow" (default), ${Object.keys(BAIT).filter((a) => a !== 'cow').map((a) => `"${a}"`).join(', ')}`;
const REACH = 3.5; // how far a hand reaches over the wall
const NO_HUNT_BELOW = -5; // gentler characters do not kill animals

/** far is where a leader stands: the end away from the gate, so that whatever follows has room to come right in. */
interface Pen { origin: Vec; centre: Vec; far: Vec; front: Vec; atGate: Vec; gate: Vec; outside: Vec; holds: (p: Vec) => boolean }

function townPen(ctx: Ctx): Pen | null {
  const me = ctx.env.backend.position();
  const built = ctx.env.townBuildings().filter((b) => b.design === PEN).sort((a, b) => Math.hypot(a.origin.x - me.x, a.origin.z - me.z) - Math.hypot(b.origin.x - me.x, b.origin.z - me.z))[0];
  if (!built) return null;
  const o = built.origin;
  return {
    origin: o,
    centre: { x: o.x + 3, y: o.y, z: o.z + 3 },
    far: { x: o.x + 3.5, y: o.y, z: o.z + 1.5 },
    front: { x: o.x + 3.5, y: o.y, z: o.z + PEN_SIZE + 1.5 }, // two blocks out from the gate, in line with it
    atGate: { x: o.x + 3.5, y: o.y, z: o.z + PEN_SIZE + 0.5 }, // right against the gate, outside
    gate: { x: o.x + 3, y: o.y, z: o.z + PEN_SIZE - 1 },
    outside: { x: o.x + 3, y: o.y, z: o.z + PEN_SIZE + 1 },
    holds: (p) => p.x > o.x + 0.5 && p.x < o.x + PEN_SIZE - 0.5 && p.z > o.z + 0.5 && p.z < o.z + PEN_SIZE - 0.5 && Math.abs(p.y - o.y) < 3,
  };
}

const NO_PEN = blocked('the town has no animal pen yet', 'Build one first: find_site {width: 7, depth: 7} near the town, then build {schematic: "animal-pen", x, y, z}.');

/** Leaves the pen with an empty hand (so nothing follows) and shuts the gate. Returns whether the gate is shut. */
async function shutIn(ctx: Ctx, pen: Pen): Promise<boolean> {
  const { backend } = ctx.env;
  await backend.hold(null);
  await backend.goto({ kind: 'near', pos: { x: pen.outside.x + 0.5, y: pen.outside.y, z: pen.outside.z + 0.5 }, range: 0.8 }, { signal: ctx.signal, timeoutMs: 30_000 });
  if (backend.blockAt(pen.gate)?.properties.open === true) {
    await backend.useBlock(pen.gate, ctx.signal);
    await ctx.env.clock.sleep(400, ctx.signal); // the server's word on the gate, not the click
  }
  return backend.blockAt(pen.gate)?.properties.open !== true;
}

const inPen = (ctx: Ctx, pen: Pen, animal: string): EntityInfo[] => ctx.env.backend.entities(24).filter((e) => e.kind === 'passive' && e.name === animal && pen.holds(e.pos));

// ---- lead_animals

interface LeadParams { animal: string; count: number; fromPen: boolean }
const LEAD_HELP = `{animal?: ${ANIMAL_HELP}, count?: 2, from_pen?: false}. Start it within sight of the animals (explore {find: {animals: ["cow"]}} finds them) with their food carried: wheat for cows and sheep, carrots for pigs, wheat seeds for chickens. from_pen: true first opens the gates of the enclosure they are kept in, and shuts them again once they are out.`;

export const leadAnimals: ActorRoutine<LeadParams> = {
  name: 'lead_animals',
  summary: 'Lead animals to the town\'s pen: they follow whoever holds their food. Walks them there a few blocks at a time, takes them in through the gate and shuts it behind them. Two of a kind are enough to breed from.',
  params: LEAD_HELP,
  parse(raw) {
    const p = new Params('lead_animals', LEAD_HELP, raw ?? {});
    const animal = p.string('animal', 'cow');
    if (!BAIT[animal]) throw p.error(`"${animal}" is not an animal this works for. Choose from ${Object.keys(BAIT).join(', ')}`);
    return { animal, count: p.number('count', { min: 1, max: 6, fallback: 2 }), fromPen: p.has('from_pen') && (raw as any).from_pen === true };
  },
  goal: (p) => `leading ${p.count} ${p.animal}${p.count === 1 ? '' : 's'} to the town's pen`,
  until: (p) => `${p.count} are inside the pen with the gate shut`,
  deadlineMs: () => 45 * MINUTE,
  async run(ctx, p) {
    const { backend, clock } = ctx.env;
    const pen = townPen(ctx);
    if (!pen) return NO_PEN;
    const bait = BAIT[p.animal]!;
    if (held(backend, [bait]) < 1) return blocked(`no ${bait} carried: ${p.animal}s follow only someone holding it`, `Carry at least one ${bait}, then start again beside the animals.`, { carried: backend.inventory() });
    const wild = () => backend.entities(40).filter((e) => e.kind === 'passive' && e.name === p.animal && !pen.holds(e.pos)).sort((a, b) => a.distance - b.distance);
    if (!wild().length) return blocked(`no ${p.animal} in sight outside the pen`, `Find some with explore {find: {animals: ["${p.animal}"]}}, then run lead_animals again from beside them.`, { pos: backend.position(), in_the_pen: inPen(ctx, pen, p.animal).length });
    backend.keepWaysOpen(true); // every gate on the way has to stay open for whoever follows
    let lostFor = 0;
    let mark = backend.position();
    let shutOldGate = false;
    const oldGates: Vec[] = [];
    try {
      // Animals kept behind a fence cannot come however much they want the food: open the gates of
      // their enclosure first. They are shut again once the animals are out.
      const first = wild()[0]!;
      const gateNames = ctx.env.game.blocksMatching(/_fence_gate$/);
      // Only when asked for: animals behind someone's fence are not taken by default.
      for (const gate of p.fromPen ? backend.findBlocks(gateNames, { radius: 24, max: 12, exposedOnly: false }) : []) {
        if (Math.hypot(gate.x - first.pos.x, gate.z - first.pos.z) > 10 || (gate.x === pen.gate.x && gate.z === pen.gate.z)) continue;
        if (backend.blockAt(gate)?.properties.open === true) continue;
        if (!(await backend.goto({ kind: 'near', pos: gate, range: 3 }, { signal: ctx.signal, timeoutMs: 30_000 })).arrived) continue;
        if ((await backend.useBlock(gate, ctx.signal))?.properties.open === true) oldGates.push(gate);
      }
      // Right in among them: from outside a fence they see the food but cannot come.
      await backend.goto({ kind: 'entity', id: wild()[0]!.id, range: 1.5 }, { signal: ctx.signal, timeoutMs: MINUTE });
      if (!(await backend.hold(bait))) return blocked(`could not take the ${bait} in hand`, 'Check that it is carried and try again.');
      await clock.sleep(3000, ctx.signal); // let them notice it and gather
      for (let leg = 0; leg < 400; leg++) {
        throwIfAborted(ctx.signal);
        const me = backend.position();
        const left = Math.hypot(pen.front.x - me.x, pen.front.z - me.z);
        if (left <= 1.2) break;
        // Standing still leg after leg means the way is shut or the footing is bad: say so rather than wait it out.
        if (leg % 6 === 5) {
          if (Math.hypot(me.x - mark.x, me.z - mark.z) < 1.5) {
            await backend.hold(null);
            return blocked(`could not get any nearer the pen: still at ${fmt(me)} after six tries, ${Math.round(left)} blocks short`, 'Step away with go_to to open ground a few blocks off, then run lead_animals again beside the animals.', { pos: me, pen: pen.origin, blocks_left: Math.round(left), in_the_pen: inPen(ctx, pen, p.animal).length });
          }
          mark = me;
        }
        // A few blocks at a time: the animals walk slower than the actor does.
        // A dozen blocks ahead, walked for a few seconds at a time: far enough for the route to find its way
        // round a fence or out through a gate, short enough for the animals to keep up.
        const step = Math.min(12, left);
        const final = left <= 10;
        if (final) await backend.goto({ kind: 'near', pos: pen.front, range: 0.8 }, { signal: ctx.signal, timeoutMs: 30_000 });
        else await backend.goto({ kind: 'xz', x: me.x + ((pen.front.x - me.x) / left) * step, z: me.z + ((pen.front.z - me.z) / left) * step, range: 2 }, { signal: ctx.signal, timeoutMs: 4000 });
        await backend.hold(bait);
        // Wait for them to catch up. They follow only within a few blocks of the food, so when none
        // is close the actor goes back among them and draws them on again, rather than walking off alone.
        const close = () => backend.entities(6).filter((e) => e.kind === 'passive' && e.name === p.animal).length;
        for (let wait = 0; wait < 10 && close() < 1; wait++) await clock.sleep(1000, ctx.signal);
        await clock.sleep(final ? 4000 : 800, ctx.signal);
        if (close() < 1) {
          const strayed = wild()[0];
          if (!strayed || ++lostFor > 8) {
            await backend.hold(null);
            return blocked(`the ${p.animal}s stopped following near ${fmt(backend.position())}`, 'Go back to them and run lead_animals again; it carries on from wherever they are.', { pos: backend.position(), pen: pen.origin, blocks_left: Math.round(left), went_back_for_them: lostFor });
          }
          await backend.goto({ kind: 'entity', id: strayed.id, range: 1.5 }, { signal: ctx.signal, timeoutMs: 40_000 });
          await backend.hold(bait);
          await clock.sleep(2000, ctx.signal);
          continue;
        }
        // Out of their old pen and following: its gate is shut behind them, then gates are held open again for the way ahead.
        const clearOfGates = oldGates.every((g) => Math.hypot(g.x - backend.position().x, g.z - backend.position().z) >= 5 && !backend.entities(16).some((e) => e.kind === 'passive' && e.name === p.animal && Math.hypot(e.pos.x - g.x, e.pos.z - g.z) < 3 && close() > 0 && e.distance > 6));
        if (!shutOldGate && leg >= 2 && clearOfGates && close() >= Math.min(p.count, 2)) {
          shutOldGate = true;
          for (const gate of oldGates) {
            if (backend.blockAt(gate)?.properties.open !== true) continue;
            await backend.goto({ kind: 'near', pos: gate, range: 3 }, { signal: ctx.signal, timeoutMs: 20_000 });
            await backend.useBlock(gate, ctx.signal);
          }
          await backend.hold(bait);
        }
        if (leg % 5 === 0) ctx.save({ blocks_left: Math.round(left) });
      }
      // In front of the gate: let them gather there, then walk straight in to the far end. An animal
      // makes for the food in a straight line, so one drawn from the side only presses against the fence.
      const gathered = () => backend.entities(5).filter((e) => e.kind === 'passive' && e.name === p.animal && !pen.holds(e.pos)).length;
      const still = p.count - inPen(ctx, pen, p.animal).length;
      for (let wait = 0; wait < 20 && gathered() < (wait < 8 ? still : 1); wait++) await clock.sleep(1000, ctx.signal);
      await backend.goto({ kind: 'near', pos: pen.far, range: 0.8 }, { signal: ctx.signal, timeoutMs: 30_000 });
      await backend.hold(bait);
      // Inside: wait for the followers to come through the gate.
      for (let wait = 0; wait < 25 && inPen(ctx, pen, p.animal).length < p.count; wait++) await clock.sleep(1000, ctx.signal);
    } finally {
      backend.keepWaysOpen(false);
    }
    const shut = await shutIn(ctx, pen);
    const inside = inPen(ctx, pen, p.animal).length;
    const evidence = { pen: pen.origin, in_the_pen: inside, wanted: p.count, gate_shut: shut, [`${bait}_left`]: held(backend, [bait]) };
    if (inside >= p.count) return completed(`${inside} ${p.animal}${inside === 1 ? ' is' : 's are'} in the pen at ${fmt(pen.origin)} and the gate is ${shut ? 'shut' : 'STILL OPEN'}`, { ...evidence, next: `Feed two of them with breed {animal: "${p.animal}"} and a young one is born; they can breed again five minutes later.` });
    return blocked(`${inside} of ${p.count} ${p.animal}s made it into the pen`, 'Run lead_animals again beside the ones still outside.', evidence);
  },
};

// ---- breed

export const breed: ActorRoutine<{ animal: string }> = {
  name: 'breed',
  summary: 'Feed two animals in the town\'s pen, over the wall from outside, so that a young one is born. Needs two of their food (wheat for cows and sheep). The same pair can breed again five minutes later; the young are grown in twenty.',
  params: `{animal?: ${ANIMAL_HELP}}`,
  parse(raw) {
    const p = new Params('breed', `{animal?: ${ANIMAL_HELP}}`, raw ?? {});
    const animal = p.string('animal', 'cow');
    if (!BAIT[animal]) throw p.error(`"${animal}" is not an animal this works for. Choose from ${Object.keys(BAIT).join(', ')}`);
    return { animal };
  },
  goal: (p) => `breeding ${p.animal}s in the town's pen`,
  until: () => 'a young one is born',
  deadlineMs: () => 10 * MINUTE,
  async run(ctx, p) {
    const { backend, clock } = ctx.env;
    const pen = townPen(ctx);
    if (!pen) return NO_PEN;
    const bait = BAIT[p.animal]!;
    if (held(backend, [bait]) < 2) return blocked(`breeding takes two ${bait} and you carry ${held(backend, [bait])}`, `Bring two ${bait}, then breed again.`, { carried: backend.inventory() });
    const walk = await travelTo(backend, pen.outside.x, pen.outside.z, 3, ctx.signal, 6 * MINUTE);
    if (!walk.arrived) return blocked(`could not reach the pen at ${fmt(pen.origin)}: ${walk.reason}`, 'Walk there with go_to, then breed again.', { pos: walk.pos });
    // From outside, over the wall: every time the gate opens an animal may slip out, and they come
    // to whoever holds their food anyway.
    await backend.goto({ kind: 'near', pos: pen.atGate, range: 0.6 }, { signal: ctx.signal, timeoutMs: 30_000 });
    const before = inPen(ctx, pen, p.animal);
    if (before.length < 2) {
      return blocked(`the pen holds ${before.length} ${p.animal}${before.length === 1 ? '' : 's'}: breeding takes two`, `Bring more with lead_animals {animal: "${p.animal}"}.`, { pen: pen.origin, gate_shut: backend.blockAt(pen.gate)?.properties.open !== true });
    }
    await backend.hold(bait);
    const inReach = () => inPen(ctx, pen, p.animal).filter((e) => e.distance <= REACH).sort((a, b) => a.distance - b.distance);
    for (let wait = 0; wait < 20 && inReach().length < 2; wait++) await clock.sleep(1000, ctx.signal);
    let fed = 0;
    const done = new Set<number>();
    for (let tries = 0; tries < 6 && fed < 2; tries++) {
      throwIfAborted(ctx.signal);
      const animal = inReach().find((e) => !done.has(e.id));
      if (!animal) { await clock.sleep(1500, ctx.signal); continue; }
      const had = held(backend, [bait]);
      await backend.useOnEntity(animal.id, bait);
      await clock.sleep(700, ctx.signal);
      done.add(animal.id);
      if (held(backend, [bait]) < had) fed += 1; // the food left the hand: it was eaten
    }
    for (let wait = 0; wait < 14 && inPen(ctx, pen, p.animal).length <= before.length; wait++) await clock.sleep(1000, ctx.signal);
    const now = inPen(ctx, pen, p.animal).length;
    const shut = await shutIn(ctx, pen);
    const evidence = { pen: pen.origin, fed, in_the_pen_before: before.length, in_the_pen_now: now, gate_shut: shut, [`${bait}_left`]: held(backend, [bait]) };
    if (now > before.length) return completed(`a young ${p.animal} was born: ${now} in the pen now`, { ...evidence, next: 'The pair can breed again in five minutes; the young one is grown in twenty. cull_pen takes the surplus for meat and always leaves two.' });
    return blocked(`fed ${fed} of 2, but no young ${p.animal} appeared`, 'An animal will not eat again within five minutes of breeding, and young ones cannot breed. Try again later.', evidence);
  },
};

// ---- cull_pen

export const cullPen: ActorRoutine<{ animal: string; keep: number }> = {
  name: 'cull_pen',
  summary: 'Take the surplus animals in the town\'s pen for meat (and leather or wool), always leaving a breeding pair. The meat is for the pantry: cook it and put it in the workshop chest.',
  params: `{animal?: ${ANIMAL_HELP}, keep?: 2}`,
  parse(raw) {
    const p = new Params('cull_pen', `{animal?: ${ANIMAL_HELP}, keep?: 2}`, raw ?? {});
    const animal = p.string('animal', 'cow');
    if (!BAIT[animal]) throw p.error(`"${animal}" is not an animal this works for. Choose from ${Object.keys(BAIT).join(', ')}`);
    return { animal, keep: p.number('keep', { min: 2, max: 12, fallback: 2 }) };
  },
  goal: (p) => `taking surplus ${p.animal}s from the pen, leaving ${p.keep}`,
  until: (p) => `only ${p.keep} are left in the pen`,
  deadlineMs: () => 10 * MINUTE,
  async run(ctx, p) {
    const { backend, clock, config } = ctx.env;
    if (config.aggression < NO_HUNT_BELOW) return blocked(`${config.name} will not kill animals: that is not in its nature`, 'Ask a neighbour who hunts to do it.', { aggression: config.aggression });
    const pen = townPen(ctx);
    if (!pen) return NO_PEN;
    const walk = await travelTo(backend, pen.outside.x, pen.outside.z, 3, ctx.signal, 6 * MINUTE);
    if (!walk.arrived) return blocked(`could not reach the pen at ${fmt(pen.origin)}: ${walk.reason}`, 'Walk there with go_to, then try again.', { pos: walk.pos });
    const start = inPen(ctx, pen, p.animal).length;
    // Counted from outside: with nothing to take the gate is never opened, so nothing slips out.
    if (start <= p.keep) return blocked(`nothing to take: the pen holds ${start} ${p.animal}${start === 1 ? '' : 's'} and ${p.keep} are kept to breed from`, start >= 2 ? 'Breed more first with breed (two wheat), then come back.' : `Bring a pair with lead_animals {animal: "${p.animal}"} first.`, { pen: pen.origin, in_the_pen: start, gate_shut: backend.blockAt(pen.gate)?.properties.open !== true });
    await backend.hold(null);
    await backend.goto({ kind: 'near', pos: { x: pen.centre.x + 0.5, y: pen.centre.y, z: pen.centre.z + 0.5 }, range: 1.5 }, { signal: ctx.signal, timeoutMs: 30_000 });
    let taken = 0;
    while (inPen(ctx, pen, p.animal).length > p.keep) {
      throwIfAborted(ctx.signal);
      const target = inPen(ctx, pen, p.animal).sort((a, b) => a.distance - b.distance)[0]!;
      if ((await engage(backend, clock, target.id, ctx.signal, 20_000)) !== 'gone') break;
      taken += 1;
      await backend.collectDrops({ radius: 6, signal: ctx.signal, timeoutMs: 5000 });
    }
    const shut = await shutIn(ctx, pen);
    const left = inPen(ctx, pen, p.animal).length;
    const evidence = { pen: pen.origin, in_the_pen_before: start, taken, left, gate_shut: shut, carried: Object.fromEntries(Object.entries(backend.inventory()).filter(([name]) => /beef|porkchop|mutton|chicken|leather|wool|feather/.test(name))) };
    if (!taken) return blocked(`nothing to take: the pen holds ${start} ${p.animal}${start === 1 ? '' : 's'} and ${p.keep} are kept to breed from`, 'Breed more first with breed.', evidence);
    return completed(`took ${taken} ${p.animal}${taken === 1 ? '' : 's'} from the pen; ${left} left to breed from`, { ...evidence, next: 'Cook the meat (smelt) and put what you can spare in the workshop chest.' });
  },
};
