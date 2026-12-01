// Dev helper: the blocks in a small box, listed by column. node scripts/column.mjs <actor> <x> <z> <yFrom> <yTo> [radius]
import { loadActorConfig } from '../src/config.ts';
import { callControl } from '../src/control.ts';
const [actor, x, z, y0, y1, r = '2'] = process.argv.slice(2);
const { control_port } = loadActorConfig(actor);
for (let dx = -Number(r); dx <= Number(r); dx++) for (let dz = -Number(r); dz <= Number(r); dz++) {
  const names = [];
  for (let y = Number(y0); y <= Number(y1); y++) {
    const out = await callControl(control_port, 'block_at', { x: Number(x) + dx, y, z: Number(z) + dz });
    names.push(out.ok ? (out.result.block?.name ?? 'null').replace('minecraft:', '') : '?');
  }
  if (names.some((n) => /_log$/.test(n))) console.log(`${Number(x) + dx},${Number(z) + dz}: ${names.join(' ')}`);
}
