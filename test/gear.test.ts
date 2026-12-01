// An actor's kit: what is worth wielding and wearing, the basics, the steps up, and the nerve it gives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_GEAR, armourPoints, bestHeld, betterToWear, describe, missingBasics, nerve, plan, weaponRank } from '../src/gear.ts';

test('a sword is recognised and a better material always wins', () => {
  assert.ok(weaponRank('stone_sword') > 0, 'a stone sword is a weapon');
  assert.ok(weaponRank('iron_sword') > weaponRank('stone_sword'));
  assert.ok(weaponRank('iron_sword') > weaponRank('iron_axe'));
  assert.ok(weaponRank('diamond_axe') > weaponRank('iron_sword'));
  assert.equal(weaponRank('wooden_pickaxe'), 0);
  assert.equal(weaponRank('wheat'), 0);
  assert.deepEqual(bestHeld(['wooden_pickaxe', 'stone_pickaxe', 'stone_sword', 'wooden_shovel', 'wheat']), { weapon: 'stone_sword', pickaxe: 'stone_pickaxe', axe: null, shovel: 'wooden_shovel' });
});

test('only armour that beats what is worn is put on, the best piece per slot', () => {
  const worn = { ...NO_GEAR, torso: 'iron_chestplate', head: 'leather_helmet' };
  assert.deepEqual(
    betterToWear(['leather_chestplate', 'copper_helmet', 'iron_helmet', 'leather_boots', 'wheat'], worn),
    { head: 'iron_helmet', feet: 'leather_boots' },
  );
  assert.equal(armourPoints({ ...NO_GEAR, head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' }), 15);
});

test('the basics are a sword, three tools, torches and food', () => {
  assert.deepEqual(missingBasics(NO_GEAR, 0, 0), ['a sword', 'a pickaxe', 'an axe', 'a shovel', 'torches (0 of 8)', 'food']);
  const kitted = { ...NO_GEAR, weapon: 'stone_sword', pickaxe: 'stone_pickaxe', axe: 'wooden_axe', shovel: 'stone_shovel' };
  assert.deepEqual(missingBasics(kitted, 8, 2), []);
  assert.deepEqual(missingBasics({ ...kitted, axe: null }, 3, 1), ['an axe', 'torches (3 of 8)']);
});

test('the plan makes the basics first, spends a stock once, and names the next step with what is to hand', () => {
  // Sword and tools that are missing are made of stone, which spares the metal for armour: twenty-three
  // raw copper cover chest, legs and helmet but not boots as well. The diamonds wait for a later go.
  const first = plan(NO_GEAR, { diamond: 2, raw_copper: 23, cobblestone: 64 });
  assert.deepEqual(first.make.map((s) => s.item), ['stone_sword', 'stone_pickaxe', 'stone_axe', 'stone_shovel', 'copper_chestplate', 'copper_leggings', 'copper_helmet']);
  // With a stone sword already in hand, the diamonds make the better one.
  assert.equal(plan({ ...NO_GEAR, weapon: 'stone_sword', pickaxe: 'stone_pickaxe', axe: 'stone_axe', shovel: 'stone_shovel' }, { diamond: 2 }).make[0]?.item, 'diamond_sword');
  assert.deepEqual(first.next.find((s) => s.slot === 'feet'), { slot: 'feet', item: 'leather_boots', needs: 4, of: 'leather', have: 0 });
  assert.equal(first.next.find((s) => s.slot === 'pickaxe')?.item, 'copper_pickaxe');
  assert.equal(first.top, false);
  // Nothing to hand: nothing to make, and the first rung of each ladder is what comes next.
  const bare = plan(NO_GEAR, {});
  assert.deepEqual(bare.make, []);
  assert.deepEqual(bare.next.map((s) => s.item), ['wooden_sword', 'wooden_pickaxe', 'wooden_axe', 'wooden_shovel', 'leather_chestplate', 'leather_leggings', 'leather_helmet', 'leather_boots']);
  // A worse material than what is already there is never proposed, and spare metal goes on better tools last.
  const kitted = { ...NO_GEAR, weapon: 'iron_sword', torso: 'iron_chestplate', pickaxe: 'stone_pickaxe', axe: 'stone_axe', shovel: 'stone_shovel' };
  assert.deepEqual(plan(kitted, { cobblestone: 64, leather: 8 }).make.map((s) => s.item), ['leather_leggings']);
  assert.equal(plan(kitted, { cobblestone: 64 }).next.find((s) => s.slot === 'weapon')?.item, 'diamond_sword');
  // Iron waits for the armour: a few ingots short of the next piece are kept, not spent on tools. Once every piece is iron they go on tools.
  assert.deepEqual(plan(kitted, { iron_ingot: 3 }).make.map((s) => s.item), []);
  const clad = { ...kitted, head: 'iron_helmet', legs: 'iron_leggings', feet: 'iron_boots' };
  assert.deepEqual(plan(clad, { iron_ingot: 3 }).make.map((s) => s.item), ['iron_pickaxe']);
  // Logs count as the planks they become: one log is a sword and a shovel.
  assert.deepEqual(plan(NO_GEAR, { oak_log: 1 }).make.map((s) => s.item), ['wooden_sword', 'wooden_shovel']);
});

test('better kit gives more nerve: bare runs at half health, full iron stands longer and faces a pair', () => {
  assert.deepEqual(nerve(NO_GEAR), { fleeAtHealth: 10, outnumberedAt: 2 });
  assert.deepEqual(nerve({ ...NO_GEAR, torso: 'leather_chestplate', legs: 'iron_leggings' }), { fleeAtHealth: 8, outnumberedAt: 2 });
  const iron = { ...NO_GEAR, weapon: 'iron_sword', head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' };
  assert.deepEqual(nerve(iron), { fleeAtHealth: 6, outnumberedAt: 3 });
  assert.equal(describe(iron), 'iron sword, no pickaxe, no axe, no shovel; armour 15 of 20 (iron helmet, iron chestplate, iron leggings, iron boots)');
  assert.equal(describe(NO_GEAR), 'no sword, no pickaxe, no axe, no shovel; armour 0 of 20 (none worn)');
});
