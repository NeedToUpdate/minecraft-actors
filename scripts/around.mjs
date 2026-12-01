// Prints the blocks around an actor as small top-down maps, one per height, for diagnosing a stuck bot.
//   node scripts/around.mjs <actor> [radius 3] [below 1] [above 2]
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [actor, radius = '3', below = '1', above = '2'] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', process.env.MC_ROSTER ?? 'config/actors.json'), 'utf8'));
const port = config.actors.find((a) => a.id === actor)?.control_port;
if (!port) { console.error(`unknown actor ${actor}`); process.exit(2); }
const call = async (tool, input) => (await (await fetch(`http://127.0.0.1:${port}/tool/${tool}`, { method: 'POST', body: JSON.stringify(input) })).json()).result;

const me = (await call('observe', {})).pos;
const [bx, by, bz] = [Math.floor(me.x), Math.floor(me.y), Math.floor(me.z)];
const r = Number(radius);
const legend = new Map();
for (let dy = Number(above); dy >= -Number(below); dy--) {
  console.log(`y ${by + dy}${dy === 0 ? ' (feet)' : ''}`);
  for (let dz = -r; dz <= r; dz++) {
    let row = '';
    for (let dx = -r; dx <= r; dx++) {
      const b = await call('block_at', { x: bx + dx, y: by + dy, z: bz + dz });
      const name = b?.block?.name ?? '?';
      const ch = name === 'air' ? '.' : name === 'water' ? '~' : dx === 0 && dz === 0 && dy === 0 ? '@' : name[0].toUpperCase();
      if (!'.~'.includes(ch)) legend.set(`${ch}`, new Set([...(legend.get(ch) ?? []), name]));
      row += ch;
    }
    console.log(`  ${row}`);
  }
}
console.log([...legend].map(([ch, names]) => `${ch}=${[...names].join('/')}`).join('  '));
