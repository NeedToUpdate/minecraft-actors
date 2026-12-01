// Dev helper for piloting: call one tool on a running actor and print a compact result.
//   node scripts/pilot.mjs <actor> <tool> ['<json input>'] [max characters]
//   node scripts/pilot.mjs <actor> task <routine> ['<json params>'] [wait seconds]   (start_task shortcut)
import { loadActorConfig } from '../src/config.ts';
import { callControl } from '../src/control.ts';

const [actor, tool, a, b, c] = process.argv.slice(2);
const { control_port } = loadActorConfig(actor);
const clip = (value, max) => { const s = JSON.stringify(value); return s.length > max ? `${s.slice(0, max)}…` : s; };

if (tool === 'task') {
  const waitMs = Math.min(Number(c ?? b ?? 100) || 100, 110) * 1000;
  const params = b && b.trim().startsWith('{') ? JSON.parse(b) : {};
  const out = await callControl(control_port, 'start_task', { routine: a, params, wait_ms: waitMs });
  if (!out.ok) { console.log(`[${actor}] ERROR ${clip(out.error, 500)}`); process.exit(1); }
  const t = out.result.task;
  console.log(`[${actor}] ${t.id} ${t.routine}: ${t.state}${t.pause_reason ? ` (${t.pause_reason})` : ''} | ${t.outcome?.summary ?? clip(t.progress ?? {}, 200)}`);
  if (t.outcome?.evidence) console.log(`    evidence: ${clip(t.outcome.evidence, 600)}`);
  if (t.outcome?.recovery && t.state !== 'completed') console.log(`    recovery: ${t.outcome.recovery}`);
} else {
  const out = await callControl(control_port, tool, a ? JSON.parse(a) : {});
  console.log(`[${actor}] ${clip(out.ok ? out.result : out.error, Number(b) || 700)}`);
}
