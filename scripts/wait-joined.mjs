// Dev helper: waits until an actor's worker reports it is connected.
import { loadActorConfig } from '../src/config.ts';
import { callControl } from '../src/control.ts';
const actor = process.argv[2];
const { control_port } = loadActorConfig(actor);
const end = Date.now() + 120_000;
for (;;) {
  try {
    const out = await callControl(control_port, 'status', {});
    if (out.result?.connected) { console.log(`${actor} connected`); break; }
  } catch { /* worker still starting */ }
  if (Date.now() > end) { console.log(`${actor} not connected after 120s`); process.exit(1); }
  await new Promise((r) => setTimeout(r, 1500));
}
