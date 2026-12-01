// The trip reckoning shared by miners, cave explorers and road builders.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roadGrade } from '../src/routines/farm.ts';
import { reach, shortfalls } from '../src/routines/supplies.ts';

test('the scarcest supply sets how far a trip goes, after its reserve for the way home', () => {
  const wear = { what: 'pickaxe wear', left: () => 50, perBlock: 1, reserve: (away: number) => away };
  // Fifty blocks of pickaxe left, forty-eight blocks from home: time to turn round.
  assert.equal(reach([wear], 48).blocks, 2);
  assert.equal(reach([wear], 50).blocks, 0);
  const torches = { what: 'torches', left: () => 3, perBlock: 1 / 8 };
  assert.deepEqual(reach([wear, torches], 10), { blocks: 24, limited_by: 'torches', left: 3 });
  assert.equal(reach([]).blocks, Infinity);
});

test('before setting out, a plan lists exactly what it is short of', () => {
  const paving = { what: 'cobblestone', left: () => 20, perBlock: 1 };
  assert.deepEqual(shortfalls([paving], 32), [{ what: 'cobblestone', have: 20, need: 32 }]);
  assert.deepEqual(shortfalls([paving], 20), []);
  const wear = { what: 'pickaxe wear', left: () => 131, perBlock: 2.3, reserve: (away: number) => away + 4 };
  assert.deepEqual(shortfalls([wear], 48, 150), [{ what: 'pickaxe wear', have: 131, need: 265 }]);
});

test('a road runs on the straight line between its ends, steps one block at a time, and cuts through a rise', () => {
  const steps = (g: number[]) => g.slice(1).filter((y, i) => y !== g[i]).length;
  // Bumpy ground that falls two blocks: two steps down, not a step at every bump.
  const gentle = roadGrade([87, 87, 86, 87, 86, 86, 85, 86, 85, 85, 86, 85, 85], 3);
  assert.equal(gentle[0], 87);
  assert.equal(gentle[gentle.length - 1], 85);
  assert.equal(steps(gentle), 2);
  // Level ground stays level.
  assert.deepEqual(roadGrade([80, 80, 81, 80, 80], 3), [80, 80, 80, 80, 80]);
  // A hill between two low ends: the road rises over it no more than it must, one block at a time,
  // and never asks for a bank higher than the reach.
  const hill = [85, 85, 86, 88, 90, 91, 90, 88, 86, 85, 85];
  const over = roadGrade(hill, 3);
  assert.ok(over.every((y, i) => i === 0 || Math.abs(y - over[i - 1]!) <= 1), 'walkable');
  assert.ok(over.every((y, i) => y - hill[i]! <= 3), 'no bank above the reach');
  assert.ok(Math.max(...over) <= 88, 'it cuts into the hill rather than climbing all of it');
});
