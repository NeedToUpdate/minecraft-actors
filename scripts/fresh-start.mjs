// A fresh start for every actor: everything they have learned and remembered about a world is set
// aside, and (optionally) the place where the town is to grow is written into each actor's own memory.
//   node scripts/fresh-start.mjs                 archive data/ and start with nothing
//   node scripts/fresh-start.mjs -137 81 17      the same, and seed a town centre at that spot
// Use it before a new test run or before moving the actors to another server. Nothing is destroyed:
// the old data is moved to data-archive/<time>/ and can be moved back. Stop every worker first.
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const data = path.join(root, 'data');
const [x, y, z] = process.argv.slice(2).map(Number);
const seeded = [x, y, z].every(Number.isFinite);
if (process.argv.length > 2 && !seeded) {
  console.error('usage: node scripts/fresh-start.mjs [<x> <y> <z> of the town centre]');
  process.exit(2);
}

if (existsSync(data)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const archive = path.join(root, 'data-archive', stamp);
  mkdirSync(path.dirname(archive), { recursive: true });
  renameSync(data, archive);
  console.log(`moved data/ to ${path.relative(root, archive)}`);
}
mkdirSync(path.join(data, 'actors'), { recursive: true });
if (seeded) {
  // The one thing the actors are told about the new world: where to settle. It goes into each one's own memory.
  const { Store } = await import('../src/core/store.ts');
  const roster = JSON.parse(readFileSync(path.resolve(root, process.env.MC_ROSTER ?? 'config/actors.json'), 'utf8'));
  for (const actor of roster.actors) {
    const store = new Store(path.join(data, 'actors', actor.id, 'state.db'));
    store.set('places', { town_centre: { x, y, z, by: 'the owner' } });
    store.db.prepare('INSERT INTO memories (ts, text, source) VALUES (?, ?, ?)').run(Date.now(), `The owner said the heart of our town is to be at ${x}, ${y}, ${z}.`, 'told by the owner');
    store.close();
  }
  console.log(`town centre set at ${x}, ${y}, ${z}`);
}
console.log('fresh start ready: start the workers');
