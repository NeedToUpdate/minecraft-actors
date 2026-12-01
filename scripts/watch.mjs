// Dev helper: print one status line per actor every few seconds.
//   node scripts/watch.mjs <seconds> <actor> [actor...]
import { loadActorConfig } from '../src/config.ts';
import { callControl } from '../src/control.ts';

const [seconds, ...actors] = process.argv.slice(2);
const end = Date.now() + Number(seconds) * 1000;
const last = new Map();
for (;;) {
  for (const actor of actors) {
    try {
      const s = (await callControl(loadActorConfig(actor).control_port, 'status', {})).result;
      const top = s.goal_stack[0];
      const inner = top?.doing_first?.at(-1);
      const line = `${s.activity}${inner?.progress ? ` ${JSON.stringify(inner.progress).slice(0, 90)}` : top?.progress ? ` ${JSON.stringify(top.progress).slice(0, 90)}` : ''}`;
      if (last.get(actor) !== line) { console.log(`${new Date().toISOString().slice(14, 19)} [${actor}] ${line.slice(0, 210)}`); last.set(actor, line); }
    } catch { /* worker restarting */ }
  }
  if (Date.now() > end) break;
  await new Promise((r) => setTimeout(r, 15000));
}
