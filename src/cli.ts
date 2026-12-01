#!/usr/bin/env node
// mc-actors CLI.
//   run <actor>                     start the actor worker (stays in the foreground)
//   tool <actor> <tool> [json]      call one tool on a running worker
//   status|stop|resume <actor>      shortcuts for the matching tools
//   tools <actor>                   list tools and routines
//   think <actor...> [--model m] [--max-concurrent n] [--idle-minutes n]
//                                   give running actors their own Claude conversations
import { MineflayerBackend } from './backend/mineflayer.ts';
import { actorDataDir, loadActorConfig } from './config.ts';
import { callControl, startControlServer } from './control.ts';
import { runBrains } from './harness.ts';
import { buildTools } from './tools.ts';
import { ActorWorker } from './worker.ts';

const USAGE = `usage:
  mc-actors run <actor>
  mc-actors tool <actor> <tool> [json-input]
  mc-actors status|stop|resume <actor>
  mc-actors tools <actor>
  mc-actors think <actor...> [--model sonnet] [--max-concurrent 2] [--min-seconds 5] [--max-seconds 120] [--idle-seconds 30] [--idle-minutes 5] [--budget 2]`;

async function run(actorId: string): Promise<void> {
  const config = loadActorConfig(actorId);
  const dataDir = actorDataDir(actorId);
  const logs: string[] = [];
  const backend = new MineflayerBackend({ ...config.server, username: config.name, log: (l) => worker?.log(l) ?? logs.push(l) });
  const worker: ActorWorker = new ActorWorker({ config, dataDir, backend });
  const tools = buildTools(worker);
  await startControlServer(tools, config.control_port, (line) => worker.log(line));
  worker.log(`control API on 127.0.0.1:${config.control_port}; state in ${dataDir}`);
  const quit = async () => { worker.log('shutting down'); await worker.shutdown(); process.exit(0); };
  process.on('SIGINT', () => void quit());
  process.on('SIGTERM', () => void quit());
  // A protocol error inside the bot library must not take the whole worker down.
  process.on('uncaughtException', (err) => worker.log(`uncaught error: ${err.stack ?? err}`));
  process.on('unhandledRejection', (err) => worker.log(`unhandled rejection: ${(err as Error)?.stack ?? err}`));
  await worker.start();
}

async function tool(actorId: string, name: string, json: string | undefined): Promise<void> {
  const config = loadActorConfig(actorId);
  let input: unknown = {};
  if (json) {
    try {
      input = JSON.parse(json);
    } catch (err) {
      console.error(`input is not valid JSON: ${(err as Error).message}`);
      process.exit(2);
    }
  }
  try {
    const out = (await callControl(config.control_port, name, input)) as { ok: boolean };
    console.log(JSON.stringify(out, null, 1));
    process.exit(out.ok ? 0 : 1);
  } catch {
    console.error(`no worker for "${actorId}" is answering on port ${config.control_port}. Start it with: mc-actors run ${actorId}`);
    process.exit(3);
  }
}

const flag = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const [command, actor, ...rest] = process.argv.slice(2);
if (command === 'think' && actor) {
  const actors = process.argv.slice(3).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
  await runBrains({
    actors,
    model: flag('model', 'sonnet'),
    designModel: flag('design-model', '') || undefined,
    maxConcurrent: Number(flag('max-concurrent', '2')),
    idleMinutes: Number(flag('idle-minutes', '5')),
    minSecondsBetweenTurns: Number(flag('min-seconds', '5')),
    maxSecondsBetweenTurns: Number(flag('max-seconds', '120')),
    idleSeconds: Number(flag('idle-seconds', '30')),
    maxChatTurnsPer10Min: Number(flag('chat-turns', '6')),
    budgetUsd: Number(flag('budget', '2')),
  });
} else if (!command || !actor) {
  console.error(USAGE);
  process.exit(2);
} else if (command === 'run') {
  await run(actor);
} else if (command === 'tool' && rest[0]) {
  await tool(actor, rest[0], rest[1]);
} else if (command === 'status' || command === 'stop' || command === 'resume') {
  await tool(actor, command, rest[0]);
} else if (command === 'tools') {
  const config = loadActorConfig(actor);
  console.log(JSON.stringify(await callControl(config.control_port, 'routines', {}), null, 1));
} else {
  console.error(USAGE);
  process.exit(2);
}
