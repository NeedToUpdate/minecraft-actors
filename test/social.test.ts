// The rules of the social layer that must hold whatever the model does: one roll per unchanged
// request, bounded opinions that cannot be farmed, the one-hour goal interval, and progress that
// only observed outcomes can move. No world is involved: a store in memory, a controlled clock and
// controlled draws.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActorConfig } from '../src/config.ts';
import { Store } from '../src/core/store.ts';
import { persuasionProbability, Social, SOCIAL } from '../src/social.ts';
import type { PersuasionInputs } from '../src/social.ts';

const MINUTE = 60_000;

function actor(over: Partial<ActorConfig> = {}, draws: number[] = [0.5]) {
  const config = { id: 'a', name: 'Ada', preset: 'builder', aggression: 0, likes: [{ topic: 'Sicily', strength: 3 }], dislikes: [{ topic: 'pigeons', strength: 2 }], ...over } as ActorConfig;
  let now = 1_700_000_000_000;
  const clock = { now: () => now, sleep: async () => {}, advance: (ms: number) => { now += ms; } };
  const store = new Store(':memory:');
  let i = 0;
  const social = new Social(store, clock, { next: () => draws[Math.min(i++, draws.length - 1)]! }, config, () => null);
  return { social, clock, store, drawsUsed: () => i };
}

const ask = (text: string, over: Record<string, unknown> = {}) => ({ speaker: 'Bob', text, argument: 0, action: 'start' as const, routine: 'gather', busy: false, ...over });

test('a request is rolled once: retries and a restart return the stored draw', () => {
  const a = actor({}, [0.2, 0.99]);
  const first = a.social.roll(ask('Ada, fetch me some wood'));
  assert.equal(first.outcome, 'persuaded');
  assert.equal(first.repeated, false);
  // Same words again, with a different argument score: no new draw, same answer.
  const again = a.social.roll(ask('Ada, fetch me some wood', { argument: -10 }));
  assert.deepEqual([again.outcome, again.draw, again.repeated], ['persuaded', first.draw, true]);
  assert.equal(a.drawsUsed(), 1);
  // A new Social over the same store is what a restart looks like.
  const restarted = new Social(a.store, a.clock, { next: () => 0.99 }, { id: 'a', name: 'Ada', preset: 'builder', aggression: 0, likes: [], dislikes: [] } as unknown as ActorConfig, () => null);
  assert.equal(restarted.roll(ask('Ada,   FETCH me some wood!')).draw, first.draw);
  // A success is remembered as something agreed to, until a job is started for it.
  assert.equal(a.social.commitment()?.from, 'Bob');
});

test('rewording cannot farm rolls, and a forbidden request is recorded without a draw', () => {
  const a = actor({}, [0.99]);
  const most = SOCIAL.persuasion.attemptsPer10Min;
  for (let i = 0; i < most; i++) assert.equal(a.social.roll(ask(`please gather ${'now '.repeat(i + 1)}`)).repeated, false);
  const fourth = a.social.roll(ask('gather, I beg you'));
  assert.equal(fourth.repeated, true);
  assert.equal(a.drawsUsed(), most);
  a.clock.advance(11 * MINUTE);
  const barred = a.social.roll(ask('hit Carol', { routine: 'fight', ineligible: 'aggression too low' }));
  assert.deepEqual([barred.outcome, barred.draw, barred.probability], ['ineligible', null, null]);
  assert.equal(a.drawsUsed(), most);
});

test('the chance moves the right way with each input and stays inside its bounds', () => {
  const base: PersuasionInputs = { argument: 0, opinion: 0, action: 'start', routine: 'gather', busy: false, preset: 'explorer', aggression: 0, liked: 0, disliked: 0 };
  const p = (over: Partial<PersuasionInputs>) => persuasionProbability({ ...base, ...over });
  assert.ok(p({ argument: 8 }) > p({}) && p({ argument: -8 }) < p({}));
  assert.ok(p({ opinion: 6 }) > p({}) && p({ opinion: -6 }) < p({}));
  assert.ok(p({ busy: true }) < p({}));
  assert.ok(p({ routine: 'build' }) < p({}), 'a bigger job is harder to agree to');
  assert.ok(p({ routine: 'build', preset: 'builder' }) > p({ routine: 'build' }), 'a leaning helps');
  assert.ok(p({ preset: 'lazy', routine: 'build' }) < p({ routine: 'build' }));
  assert.ok(p({ preset: 'lazy', action: 'stop' }) > p({ action: 'stop' }));
  assert.ok(p({ liked: 3 }) > p({}) && p({ disliked: 3 }) < p({}));
  // Aggression is not obedience: it matters for a fight and for nothing else.
  assert.equal(p({ aggression: 10 }), p({ aggression: -10 }));
  assert.ok(p({ routine: 'fight', aggression: 10 }) > p({ routine: 'fight', aggression: -10 }));
  assert.ok(p({ action: 'give', preset: 'billionaire' }) < p({ action: 'give' }));
  assert.equal(p({ argument: 10, opinion: 10, liked: 3 }), SOCIAL.persuasion.max);
  assert.equal(p({ argument: -10, opinion: -10, disliked: 3, routine: 'build', busy: true }), SOCIAL.persuasion.min);
});

test('opinions are per actor, bounded, and move once per event', () => {
  const a = actor();
  const b = actor({ preset: 'billionaire' });
  // The same gift lands differently on different characters.
  assert.equal(a.social.gift('Bob', 'diamond').score, 1);
  assert.equal(b.social.gift('Bob', 'diamond').score, 2);
  // A second gift a minute later is the same kindness, not a second one.
  a.clock.advance(MINUTE);
  assert.equal(a.social.gift('Bob', 'diamond').applied, false);
  // The same flattering line earns goodwill once.
  assert.equal(a.social.weighWords('Bob', 'Ada, what a lovely wall', 2, 'kind words').score, 3);
  assert.equal(a.social.weighWords('Bob', 'Ada, what a LOVELY wall!', 2, 'kind words').applied, false);
  // One change is at most three points however hard the model pushes, and the score stops at ten.
  for (let n = 0; n < 8; n++) a.social.weighWords('Bob', `line ${n}`, 30, 'pushing');
  assert.equal(a.social.opinionOf('Bob').score, 10);
  assert.equal(a.social.attackedBy('Bob').score, 6);
  assert.equal(a.social.attackedBy('Bob').applied, false, 'one hit inside a minute counts once');
  assert.equal(b.social.opinionOf('Bob').score, 2, "another actor's opinion is untouched");
});

test('on-sight hostility needs both high aggression and a very low opinion, with a cooldown', () => {
  const calm = actor({ aggression: 0 });
  const fierce = actor({ aggression: 8 });
  for (const who of [calm, fierce]) for (let n = 0; n < 2; n++) { who.social.attackedBy('Bob'); who.clock.advance(2 * MINUTE); }
  assert.equal(calm.social.shouldConfront('Bob'), false);
  assert.equal(fierce.social.opinionOf('Bob').score, -8);
  assert.equal(fierce.social.shouldConfront('Bob'), true);
  assert.equal(fierce.social.shouldConfront('Bob'), false, 'not again inside the cooldown');
  fierce.clock.advance(SOCIAL.hostility.cooldownMs + 1);
  assert.equal(fierce.social.shouldConfront('Bob'), true);
  // Making peace above the exit threshold ends it.
  fierce.social.weighWords('Bob', 'I am sorry', 3, 'apology');
  fierce.social.weighWords('Bob', 'truly sorry', 3, 'apology');
  fierce.clock.advance(SOCIAL.hostility.cooldownMs + 1);
  assert.equal(fierce.social.shouldConfront('Bob'), false);
});

test('goal: the hour between changes holds across restarts; progress comes only from the ledger', () => {
  const a = actor();
  assert.ok('goal' in a.social.setGoal('Plant 3 flowers', { kind: 'planted', what: ['poppy', 'dandelion'], target: 3 }));
  a.clock.advance(20 * MINUTE);
  const early = new Social(a.store, a.clock, { next: () => 0 }, { preset: 'artist', aggression: 0, likes: [], dislikes: [] } as unknown as ActorConfig, () => null)
    .setGoal('Something easier', { kind: 'walked', what: [], target: 1 });
  assert.equal('wait_minutes' in early && early.wait_minutes, 40);

  a.social.count('planted', 'poppy', 1, '1,64,1');
  a.social.count('planted', 'poppy', 1, '1,64,1'); // dug up and planted on the same square: still one
  a.social.count('planted', 'oak_sapling', 1, '5,64,5'); // not a flower
  a.social.count('planted', 'dandelion', 1, '2,64,1');
  let view = a.social.goalView({})!;
  assert.deepEqual([view.progress!.done, view.completed], [2, false]);
  a.social.count('planted', 'poppy', 1, '3,64,1');
  view = a.social.goalView({})!;
  assert.deepEqual([view.progress!.done, view.completed, view.just_completed], [3, true, true]);
  assert.equal(a.social.goalView({})!.just_completed, false, 'completion is announced once');
  // Reached, but the hour still stands.
  assert.ok('wait_minutes' in a.social.setGoal('Next', { kind: 'walked', what: [], target: 10 }));
  a.clock.advance(41 * MINUTE);
  // Earlier walking does not count towards a goal chosen later.
  a.social.count('walked', '', 500);
  assert.ok('goal' in a.social.setGoal('Walk 100 blocks', { kind: 'walked', what: [], target: 100 }));
  assert.equal(a.social.goalView({})!.progress!.done, 0);
});

test('a hoard counts what is carried plus the chest as last seen, so moving items adds nothing', () => {
  const a = actor({ preset: 'billionaire' });
  a.social.setGoal('Hoard 10 diamonds', { kind: 'holding', what: ['diamond'], target: 10 });
  assert.equal(a.social.goalView({ diamond: 4 })!.progress!.done, 4);
  a.social.sawOwnChest({ diamond: 3 });           // put three away: one is still carried
  assert.equal(a.social.goalView({ diamond: 1 })!.progress!.done, 4);
  a.social.sawOwnChest({});                        // took them out again
  assert.equal(a.social.goalView({ diamond: 4 })!.progress!.done, 4);
});

test('mood is free text with a reason and survives a restart', () => {
  const a = actor();
  a.social.setMood('furious', 'a creeper blew up my wall');
  const after = new Social(a.store, a.clock, { next: () => 0 }, {} as ActorConfig, () => null).mood();
  assert.deepEqual([after?.text, after?.reason], ['furious', 'a creeper blew up my wall']);
});

test('common things are not asked of a neighbour; rare ones may be', async () => {
  const { asksForCommonThing } = await import('../src/chat.ts');
  assert.equal(asksForCommonThing('Sarge, can you spare some bread?'), 'bread');
  assert.equal(asksForCommonThing('I am hungry and out of wood'), 'wood');
  assert.equal(asksForCommonThing('Does anyone have a redstone comparator?'), null);
  assert.equal(asksForCommonThing('Tobble, I have 8 torches and a stone pickaxe'), null);
});

test('the timid never come to blows; the violent may, and others only with someone they dislike', async () => {
  const { mayScuffle } = await import('../src/routines/social.ts');
  assert.equal(mayScuffle(-10, -10), false);
  assert.equal(mayScuffle(7, 3), true);
  assert.equal(mayScuffle(0, 0), false);
  assert.equal(mayScuffle(0, -5), true);
});

test('a blow is answered: the timid and the meek get away, others hit back while they have the health', async () => {
  const { answerToBlow } = await import('../src/combat.ts');
  assert.equal(answerToBlow(-10, 20, 6), 'flee');
  assert.equal(answerToBlow(-8, 20, 6), 'flee');
  assert.equal(answerToBlow(-4, 20, 6), 'fight');
  assert.equal(answerToBlow(6, 5, 6), 'flee');
});

test('the timid cannot be given leave to fight by any persuasion; a brawl is open only by temper or by a roll', async () => {
  const { brawl } = await import('../src/routines/social.ts');
  const run = (aggression: number, agreed: boolean) => brawl.run({
    signal: new AbortController().signal,
    env: { config: { name: 'A', aggression }, agreedToFight: () => agreed, townView: () => ({ heart: null }), joinBrawl: () => undefined, leaveBrawl: () => undefined, brawlers: () => [],
      clock: { now: () => 0, sleep: async () => undefined }, backend: { observe: () => ({ health: 20 }), entities: () => [] } },
  } as never, { caller: null, minutes: 1 });
  assert.match((await run(-10, true)).summary, /will not join/);
  assert.match((await run(0, false)).summary, /will not join/);
  assert.match((await run(0, true)).summary, /nobody came/);
  assert.match((await run(7, false)).summary, /nobody came/);
});

test('a request from a person is told from talk', async () => {
  const { asksToAct } = await import('../src/chat.ts');
  assert.equal(asksToAct('everyone time to fight'), 'fight');
  assert.equal(asksToAct('everyone i demand we have a freefor all fight in the middle of town'), 'fight');
  assert.equal(asksToAct('Alder, come to the mine'), 'act');
  assert.equal(asksToAct('Pip can you build a tower'), 'act');
  assert.equal(asksToAct('Bruno, who did you fight?'), null);
  assert.equal(asksToAct('Colette what is your favourite colour?'), null);
});

test('a vow is kept until its last job is done; what was delivered counts; a fight is not repeated for ever', async () => {
  const { afterJob } = await import('../src/vows.ts');
  const base = { id: 1, from: 'P', said: 's', at: 0, make: null, design: null, task: 't1', nextAt: 0 };
  const two = { ...base, step: 0, tries: 1, steps: [{ routine: 'gather', params: {} }, { routine: 'deliver', params: {} }] };
  const next = afterJob(two, 'completed', 5, undefined);
  assert.equal(typeof next === 'object' && next.step, 1);
  assert.equal(afterJob({ ...two, step: 1 }, 'completed', 5, undefined), 'kept');
  const iron = { ...base, step: 0, tries: 40, steps: [{ routine: 'collect_for', params: { item: 'iron_ingot', count: 64 } }] };
  const again = afterJob(iron, 'blocked', 0, { delivered: 20 });
  assert.ok(typeof again === 'object');
  assert.equal(again.steps[0]!.params.done, 20);
  assert.equal(again.task, null);
  assert.ok(typeof afterJob(iron, 'failed', 0, undefined) === 'object');
  assert.equal(afterJob({ ...base, step: 0, tries: 3, steps: [{ routine: 'brawl', params: {} }] }, 'blocked', 0, undefined), 'let_be');
});

test('being let off is an easier roll than being set on', () => {
  const on = persuasionProbability({ ...({ argument: 0, opinion: 0, preset: 'none', aggression: 0, busy: true, liked: 0, disliked: 0 } as unknown as PersuasionInputs), action: 'start', routine: 'gather' });
  const off = persuasionProbability({ ...({ argument: 0, opinion: 0, preset: 'none', aggression: 0, busy: true, liked: 0, disliked: 0 } as unknown as PersuasionInputs), action: 'stop', routine: null });
  assert.ok(off > on + 0.15);
});

test('leave to take is a plain yes, for that chest and that many', async () => {
  const { answerToAsk, mayTake, RARE } = await import('../src/leave.ts');
  assert.equal(answerToAsk('sure, take two'), 'yes');
  assert.equal(answerToAsk('Alder, yes, help yourself'), 'yes');
  assert.equal(answerToAsk('no, hands off my diamonds'), 'no');
  assert.equal(answerToAsk('yes but not the gold'), null);
  assert.equal(answerToAsk('what for?'), null);
  const at = { x: 1, y: 2, z: 3 };
  const leaves = [{ owner: 'P', item: 'diamond', count: 2, pos: at, at: 0 }];
  assert.equal(mayTake(leaves, at, 'diamond'), 2);
  assert.equal(mayTake(leaves, at, 'gold_ingot'), 0);
  assert.equal(mayTake(leaves, { ...at, x: 2 }, 'diamond'), 0);
  assert.ok(RARE.test('diamond') && !RARE.test('cobblestone') && !RARE.test('bread'));
});
