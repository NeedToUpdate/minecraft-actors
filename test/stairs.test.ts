import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oneStaircase } from '../src/stairs.ts';

test('two shafts recorded for one mine become the one staircase that reaches the bottom', () => {
  const real = [[30, 80], [24, 74], [18, 68], [12, 62], [6, 56]].map(([x, y]) => ({ x: x!, y: y!, z: 0 }));
  const other = [[10, 78], [4, 72], [-2, 66]].map(([x, y]) => ({ x: x!, y: y!, z: 5 }));
  const m = oneStaircase({ entrance: { x: 12, y: 82, z: 5 }, bottom: { x: 0, y: 50, z: 0 }, heading: 2, level: 50, branches: 0, by: 'a', ready: true, steps: [...other, ...real] });
  assert.deepEqual(m.steps, real);
  assert.deepEqual(m.entrance, { x: 32, y: 82, z: 0 });
  const plain = { entrance: { x: 32, y: 82, z: 0 }, bottom: { x: 0, y: 50, z: 0 }, heading: 2, level: 50, branches: 0, by: 'a', steps: real };
  assert.deepEqual(oneStaircase(plain), plain);
});

test('words are laid out for a sign, or refused when they do not fit', async () => {
  const { signLines } = await import('../src/routines/signs.ts');
  assert.deepEqual(signLines("Pip's house"), ["Pip's house"]);
  assert.deepEqual(signLines('terminus goods shed shared by all'), ['terminus goods', 'shed shared by', 'all']);
  assert.equal(signLines('one two three four five six seven eight nine ten eleven twelve thirteen fourteen'), null);
});

test('a hole is measured to its lip, and a slope that lets the water out is no hole', async () => {
  const { lips } = await import('../src/routines/land.ts');
  const tops = new Map<string, number>();
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) tops.set(`${x},${z}`, 10);
  tops.set('3,3', 6); tops.set('3,4', 8);
  let level = lips(tops);
  assert.equal(level.get('3,3'), 10);
  assert.equal(level.get('3,4'), 10);
  for (let z = 4; z < 7; z++) tops.set(`3,${z}`, 6);
  level = lips(tops);
  assert.equal(level.get('3,3'), 6);
});
