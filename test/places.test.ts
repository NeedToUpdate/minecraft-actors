// What marks ground as someone's, and what does not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimsGround } from '../src/gamedata.ts';

test('a home claims the ground round it; a miner\'s leavings and the land itself do not', () => {
  for (const made of ['oak_planks', 'oak_door', 'glass', 'red_bed', 'chest', 'rail', 'white_wool', 'hopper']) assert.equal(claimsGround(made), true, made);
  for (const debris of ['torch', 'wall_torch', 'cobblestone', 'cobbled_deepslate', 'crafting_table', 'furnace', 'ladder']) assert.equal(claimsGround(debris), false, debris);
  for (const natural of ['stone', 'dirt', 'grass_block', 'iron_ore', 'oak_log', 'oak_leaves', 'water']) assert.equal(claimsGround(natural), false, natural);
});
