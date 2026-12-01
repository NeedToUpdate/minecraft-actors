// Keeps the world in daylight while a long unattended run is going: sets the time to morning
// every six minutes through the operator account (a full day lasts ten).
//   node scripts/keep-day.mjs <operator name>
// Each pass is one op-command run, so it is skipped while that operator is online.
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const operator = process.argv[2];
if (!operator) {
  console.error('usage: node scripts/keep-day.mjs <operator name>');
  process.exit(2);
}
const script = path.resolve(import.meta.dirname, 'op-command.mjs');
for (;;) {
  const run = spawnSync(process.execPath, [script, operator, 'time set 500'], { encoding: 'utf8', timeout: 60_000 });
  const line = (run.stdout ?? '').trim().split('\n').filter((l) => !/^\s*at /.test(l)).pop() ?? run.error?.message ?? '(no output)';
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
  // A pass that did not run (throttled, timed out, the operator online) is tried again soon: a missed one lets a night through.
  // Done only when the server answered: a command sent with no reply seen did not take.
  const ran = /^ran "/.test(line) && !/no reply seen/.test(line);
  await new Promise((resolve) => setTimeout(resolve, ran ? 6 * 60_000 : 45_000));
}
