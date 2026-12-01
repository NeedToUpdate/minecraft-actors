// Runs several actor workers under one process and restarts them on request.
//   node scripts/run-actors.mjs brunhilde tansy
// To restart every worker in turn (after a code change):  node scripts/run-actors.mjs --restart
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const flag = path.join(root, 'data', 'restart-requested');
const actors = process.argv.slice(2);

if (actors[0] === '--restart') {
  mkdirSync(path.dirname(flag), { recursive: true });
  writeFileSync(flag, String(Date.now()));
  console.log('restart requested');
  process.exit(0);
}
if (!actors.length) {
  console.error('usage: node scripts/run-actors.mjs <actor> [actor...]   |   --restart');
  process.exit(2);
}

const children = new Map();
let stopping = false;
const start = (actor) => {
  const child = spawn(process.execPath, [path.join(root, 'src', 'cli.ts'), 'run', actor], { cwd: root, stdio: 'inherit' });
  children.set(actor, child);
  child.on('exit', (code) => {
    if (stopping || children.get(actor) !== child) return;
    console.log(`[run-actors] ${actor} exited with code ${code}; restarting in 3s`);
    setTimeout(() => { if (!stopping) start(actor); }, 3000);
  });
};
actors.forEach(start);

let seen = existsSync(flag) ? statSync(flag).mtimeMs : 0;
setInterval(() => {
  const now = existsSync(flag) ? statSync(flag).mtimeMs : 0;
  if (now === seen) return;
  seen = now;
  // One at a time: the server sleeps when its last player leaves, and throttles a burst of logins.
  console.log('[run-actors] restarting workers one at a time');
  [...children.keys()].forEach((actor, i) => setTimeout(() => {
    // The child as it is when its turn comes: one that ended by itself in the meantime has been replaced,
    // and killing the old one would leave the new one running but forgotten (never restarted again).
    const child = children.get(actor);
    if (stopping || !child) return;
    child.once('exit', () => start(actor));
    children.set(actor, null);
    child.kill();
  }, i * 10_000));
}, 1000);

const stop = () => { stopping = true; for (const child of children.values()) child?.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
