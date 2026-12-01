// Where the town stands against its plan, read from the running workers and the shared registers.
//   node scripts/town-report.mjs [actor ...]      (default: every actor that answers)
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (file, fallback) => { try { return JSON.parse(readFileSync(path.join(root, 'data', file), 'utf8')); } catch { return fallback; } };
const config = JSON.parse(readFileSync(path.resolve(root, process.env.MC_ROSTER ?? 'config/actors.json'), 'utf8'));
const wanted = process.argv.slice(2);
const call = async (port, tool) => (await (await fetch(`http://127.0.0.1:${port}/tool/${tool}`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(8000) })).json()).result;

const rows = (await Promise.all(config.actors.filter((a) => !wanted.length || wanted.includes(a.id)).map(async (a) => {
  try {
    const [status, view] = await Promise.all([call(a.control_port, 'status'), call(a.control_port, 'observe')]);
    return { a, status, view };
  } catch { return null; }
}))).filter(Boolean);

const heart = rows[0]?.status.town?.heart;
const stock = (inv) => Object.entries(inv).filter(([k]) => /iron|diamond|coal$|bread|carrot|potato|beef/.test(k)).map(([k, n]) => `${k.replace('raw_', 'r.').replace('_ingot', '')}:${n}`).join(' ');
console.log(`== actors (${rows.length} answering)`);
for (const { a, status, view } of rows) {
  if (!view?.pos) { console.log(a.name.padEnd(9) + ' not connected'); continue; }
  const g = status.gear;
  const worn = g ? Object.values(g.worn).filter(Boolean).map((n) => n.split('_')[0][0].toUpperCase()).join('') : '';
  const far = heart ? Math.round(Math.hypot(view.pos.x - heart.x, view.pos.z - heart.z)) : 0;
  const doing = status.goal_stack.filter((t) => t.state === 'running').map((t) => t.routine).join('>') || 'idle';
  console.log(`${a.name.padEnd(9)} ${String(far).padStart(4)}m y${String(Math.round(view.pos.y)).padStart(4)} hp${String(Math.round(view.health)).padStart(3)} f${String(view.food).padStart(3)} | A${String(g?.armour_points ?? 0).padStart(2)} ${worn.padEnd(4)} | ${(g?.weapon ?? 'no sword').padEnd(14)} ${(g?.tools.pickaxe ?? 'no pick').padEnd(15)} | ${doing.slice(0, 30).padEnd(30)} | ${stock(view.inventory)}`);
}
const progress = rows[0]?.status.town?.progress;
if (progress) {
  console.log('== plan');
  console.log(`in iron: ${progress.in_iron.length} (${progress.in_iron.join(', ') || '-'}); not yet: ${progress.not_in_iron.join(', ') || '-'}`);
  console.log(`with diamond: ${progress.with_diamond.join(', ') || '-'}`);
  console.log(`mines: ${progress.mines.map((m) => `y ${m.level} in at ${m.entrance.x},${m.entrance.y},${m.entrance.z}, ${m.branches_worked} branches`).join('; ') || 'none'}`);
  console.log(`wall: ${progress.wall ? 'recorded' : 'no'}; roads: ${progress.roads}; plots: ${progress.plots}; homes: ${progress.homes}`);
}
const built = read('town-buildings.json', []);
const counts = built.reduce((n, b) => ({ ...n, [b.design]: (n[b.design] ?? 0) + 1 }), {});
console.log(`== standing: ${Object.entries(counts).map(([d, n]) => `${n} ${d}`).join(', ')}`);
// Deaths in the last half hour, from the workers' own logs.
const since = Date.now() - 30 * 60_000;
let deaths = 0;
for (const id of readdirSync(path.join(root, 'data', 'actors'))) {
  try {
    const lines = readFileSync(path.join(root, 'data', 'actors', id, 'worker.log'), 'utf8').split('\n').slice(-4000);
    const today = new Date();
    for (const line of lines) {
      if (!/ died$/.test(line)) continue;
      const [h, m, s] = line.slice(0, 8).split(':').map(Number);
      const at = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), h, m, s);
      const when = at > Date.now() + 60_000 ? at - 86_400_000 : at;
      if (when >= since) deaths += 1;
    }
  } catch { /* no log yet */ }
}
console.log(`== deaths in the last 30 minutes: ${deaths}`);
