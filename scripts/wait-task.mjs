// Waits for tasks to finish and prints each outcome on one line.
//   node scripts/wait-task.mjs <max seconds> <actor>:<task id> [<actor>:<task id> ...]
// With "<actor>:" and no id, waits for that actor to have no task at all.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [maxSeconds, ...targets] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', process.env.MC_ROSTER ?? 'config/actors.json'), 'utf8'));
const call = async (actor, tool, input) => {
  const port = config.actors.find((a) => a.id === actor)?.control_port;
  return (await (await fetch(`http://127.0.0.1:${port}/tool/${tool}`, { method: 'POST', body: JSON.stringify(input) })).json()).result;
};
const pending = new Set(targets);
const deadline = Date.now() + Number(maxSeconds) * 1000;
while (pending.size && Date.now() < deadline) {
  for (const target of [...pending]) {
    const [actor, id] = target.split(':');
    try {
      if (!id) {
        const status = await call(actor, 'status', {});
        if (!status.goal_stack.length) { console.log(`${actor}: idle`); pending.delete(target); }
        continue;
      }
      const task = await call(actor, 'inspect_task', { id });
      if (!task || ['running', 'queued', 'paused'].includes(task.state)) continue;
      console.log(`${actor} ${id} ${task.routine}: ${task.state} | ${task.outcome?.summary ?? ''}`.slice(0, 400));
      if (task.state !== 'completed' && task.outcome?.recovery) console.log(`    recovery: ${task.outcome.recovery}`.slice(0, 300));
      pending.delete(target);
    } catch { /* the worker is restarting: try again */ }
  }
  if (pending.size) await new Promise((resolve) => setTimeout(resolve, 5000));
}
for (const target of pending) console.log(`${target}: still running after ${maxSeconds}s`);
