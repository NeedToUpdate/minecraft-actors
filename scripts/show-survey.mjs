// Dev helper: run the survey tool on a running actor and print it compactly.
//   node scripts/show-survey.mjs <actor> [radius]
import { loadActorConfig } from '../src/config.ts';
import { callControl } from '../src/control.ts';

const [actor, radius = '64'] = process.argv.slice(2);
const { control_port } = loadActorConfig(actor);
const started = Date.now();
const out = await callControl(control_port, 'survey', { radius: Number(radius), block_types: 8 });
if (!out.ok) { console.log(JSON.stringify(out.error)); process.exit(1); }
const s = out.result;
console.log(`survey from ${Math.round(s.from.x)},${Math.round(s.from.y)},${Math.round(s.from.z)} radius ${s.radius}: ${Date.now() - started} ms${s.truncated ? ' (TRUNCATED)' : ''}`);
console.log(`SUMMARY: ${s.summary}`);
console.log(`entities: ${JSON.stringify(s.entities)}`);
console.log(`scattered: ${JSON.stringify(s.scattered_placed_blocks)}`);
for (const x of s.structures) {
  const b = x.bounds;
  console.log(`- ${x.kind} | ${x.origin}, ${x.confidence} | ${x.where} | ${x.level} | ${x.placed_blocks} blocks | x ${b.min.x}..${b.max.x}, y ${b.min.y}..${b.max.y}, z ${b.min.z}..${b.max.z}`);
  console.log(`    blocks: ${Object.entries(x.main_blocks).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  for (const e of x.evidence) console.log(`    * ${e}`);
}
