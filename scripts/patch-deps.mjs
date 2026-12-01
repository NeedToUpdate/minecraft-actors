// Small fixes to installed dependencies, applied after "npm install". Each is idempotent.
// Remove an entry once the fix is released upstream.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const patches = [
  {
    // mineflayer-pathfinder 2.4.5: after using a door or gate on a path, the "placing" state is
    // left on with no block to place. If the bot carries a scaffolding block, the next physics
    // tick reads placingBlock.y and throws, every tick, and the bot stops moving.
    file: 'node_modules/mineflayer-pathfinder/index.js',
    find: 'lockUseBlock.release()\n          placingBlock = nextPoint.toPlace.shift()\n        }, err => {',
    replace: 'lockUseBlock.release()\n          placingBlock = nextPoint.toPlace.shift()\n          if (!placingBlock) placing = false // mc-actors patch\n        }, err => {',
  },
];

for (const p of patches) {
  if (!existsSync(p.file)) continue;
  const source = readFileSync(p.file, 'utf8').replace(/\r\n/g, '\n');
  if (source.includes(p.replace)) { console.log(`[patch-deps] already applied: ${p.file}`); continue; }
  if (!source.includes(p.find)) { console.log(`[patch-deps] NOT APPLIED, source has changed: ${p.file}`); continue; }
  writeFileSync(p.file, source.replace(p.find, () => p.replace));
  console.log(`[patch-deps] patched ${p.file}`);
}
