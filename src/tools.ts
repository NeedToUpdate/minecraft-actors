// The actor's tool surface. One registry serves every transport (local control API, CLI, MCP),
// so a human pilot and an actor's Claude conversation call exactly the same code.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { asksForCommonThing, asksToAct } from './chat.ts';
import { MEASURES } from './social.ts';
import type { Measure, RequestAction } from './social.ts';
import type { Vec } from './backend/types.ts';
import { ToolError } from './core/errors.ts';
import type { StartMode, TaskRecord } from './core/tasks.ts';
import { Params, findNatural, fmt, isWet, nearbyBuild, surfaceBlock, findSites, treeCensus } from './routines/helpers.ts';
import { survey } from './survey.ts';
import type { ActorWorker } from './worker.ts';

export interface Tool {
  name: string;
  summary: string;
  params: string;
  run(input: unknown): Promise<unknown> | unknown;
}

const MAX_WAIT_MS = 110_000;
/** Lets the task manager react (start, pause, resume) before a tool reports the resulting state. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const GOAL_HELP = '{goal: one sentence, measure: "placed"|"planted"|"mined"|"crafted"|"stored"|"killed"|"walked"|"gifts_received"|"slept"|"holding", what?: ["poppy", ...] the names it counts (leave out to count everything of that kind; "#flowers" and "#logs" are groups; for kills a mob name or "player"; "holding" counts what you carry plus your own chest), target: number}';
const ROLL_HELP = '{argument: -10..10, how convincing their case is to someone like you (0 neutral, -10 insulting), action: "start"|"stop"|"alter"|"give"|"other", routine?: the job it would mean (a routine name), params?: the parameters that job would be started with (as for start_task), steps?: [{routine, params}, ...] when it takes several jobs one after another, make?: what to build, in a few words, when they want something built that has no design yet (anything at all, "a statue of a film star"; leave routine out),  from?: who asked (default: whoever spoke to you last), target?: who a fight would be against}. For a free-for-all among several, routine: "brawl" (no target). To collect so many of something and put them in a chest, routine: "collect_for" {item, count, x?, y?, z?}. What a person persuades you to is done to the end';

export function buildTools(worker: ActorWorker): Map<string, Tool> {
  const { tasks, events, backend, config } = worker;

  const requireConnected = (operation: string) => {
    if (!backend.connected) {
      throw new ToolError(operation, 'the actor is not connected to the server', 'The worker reconnects on its own; wait for a "connected" event, then retry.', { connected: false });
    }
  };

  const brief = (t: TaskRecord) => {
    const { _active_ms, ...progress } = t.progress;
    return {
      id: t.id, routine: t.routine, goal: t.goal, until: t.until, state: t.state,
      ...(t.pauseReason ? { pause_reason: t.pauseReason } : {}),
      ...(Object.keys(progress).length ? { progress } : {}),
      ...(t.outcome ? { outcome: t.outcome } : {}),
      ...(t.requester ? { requester: t.requester } : {}),
    };
  };
  const withChain = (t: TaskRecord) => {
    const chain = tasks.children(t.id).map(brief);
    return { ...brief(t), ...(chain.length ? { doing_first: chain } : {}) };
  };

  /** One truthful sentence about what the actor is doing right now. */
  const activity = (): string => {
    if (!backend.connected) return 'offline: not connected to the server';
    if (worker.isStopped()) return 'manually stopped by an operator; doing nothing until resumed';
    const holder = worker.body.holder();
    if (holder && holder !== 'task') return { hunger: 'eating', death: 'respawning after dying', threat: 'dealing with a hostile mob (fighting or fleeing)' }[holder] ?? holder;
    const top = tasks.stack()[0];
    if (!top) return 'idle: no current task';
    const innermost = tasks.children(top.id).at(-1);
    if (top.state === 'running') return innermost ? `${innermost.goal} (needed for: ${top.goal})` : top.goal;
    return `idle: task ${top.id} (${top.goal}) is ${top.state}${top.pauseReason ? `, ${top.pauseReason}` : ''}`;
  };

  const list: Tool[] = [
    {
      name: 'status',
      summary: 'What the actor is doing right now: activity, goal stack, stop state.',
      params: '{}',
      run: () => ({
        actor: config.name,
        connected: backend.connected,
        manually_stopped: worker.isStopped(),
        activity: activity(),
        goal_stack: tasks.stack().map(withChain),
        home: worker.home(),
        goal: worker.goalView(),
        mood: worker.social.mood(),
        opinions: worker.social.opinions().map((o) => ({ ...o, why: worker.social.opinionOf(o.name).reasons[0] ?? null })),
        agreed_to: worker.social.commitment(),
        signs_read: worker.signs(),
        farm: worker.farmState(),
        chest_when_last_opened: worker.store.get<{ contents: Record<string, number> } | null>('own_chest', null)?.contents ?? null,
        town_homes: Object.fromEntries(Object.entries(worker.townHomes()).map(([owner, h]) => [owner, h.origin ?? { x: h.x, y: h.y, z: h.z }])),
        town: worker.townView(),
        gear: worker.gearView(),
        last_event_id: events.lastId(),
      }),
    },
    {
      name: 'observe',
      summary: 'Compact view of the actor: position, health, food, inventory, nearby entities, and a line on what is built around it (use survey for detail).',
      params: '{radius?: number} (default 24, max 64)',
      run: (input) => {
        requireConnected('observe');
        const p = new Params('observe', '{radius?: number}', input ?? {}, 'observe');
        return { ...backend.observe(p.number('radius', { min: 1, max: 64, fallback: 24 })), setting: worker.setting(), activity: activity() };
      },
    },
    {
      name: 'survey',
      summary: 'What is built around the actor: structures grouped from placed blocks, each with a kind, likely origin (village, player-made, generated) and position, including underground.',
      params: '{radius?: number (default 64, max 128), block_types?: number (how many block types to list per structure, default 6, max 60)}',
      run: (input) => {
        requireConnected('survey');
        const p = new Params('survey', '{radius?: number, block_types?: number}', input ?? {}, 'survey');
        return survey(backend, p.number('radius', { min: 8, max: 128, fallback: 64 }), p.number('block_types', { min: 1, max: 60, fallback: 6 }));
      },
    },
    {
      name: 'schematics',
      summary: 'The designs this actor can build, with size and the materials each needs.',
      params: '{}',
      run: () => worker.schematics.list(),
    },
    {
      name: 'save_schematic',
      summary: 'Save a design this actor authored. The design is validated and stored exactly as written; nothing is added or changed.',
      params: '{name: "my-tower", design: {name, minecraft, size: {x, y, z}, palette: {"P": "oak_planks", ...}, layers: [[row, ...], ...]}}. Layers run bottom to top; each row is one string along x; "." is air to clear, space leaves the cell alone.',
      run: (input) => {
        const p = new Params('save_schematic', '{name, design}', input, 'save_schematic');
        const name = p.string('name');
        const stock = existsSync(path.resolve(import.meta.dirname, '..', 'schematics', `${name}.json`));
        // Models send the design as JSON text as often as an object, and sometimes lay its fields beside the name: both are taken as meant.
        const given = input as { design?: unknown; size?: unknown; palette?: unknown; layers?: unknown };
        let design: any = given.design ?? (given.size && given.layers ? given : undefined);
        if (typeof design === 'string') {
          try { design = JSON.parse(design); } catch (err) { throw p.error(`"design" is text that is not valid JSON (${(err as Error).message}): send it as an object {name, minecraft, size, palette, layers}`); }
        }
        if (!design || typeof design !== 'object') throw p.error('"design" is required: an object {name, minecraft, size: {x, y, z}, palette, layers}');
        design = { ...design };
        for (const part of ['size', 'palette', 'layers']) {
          if (typeof design[part] === 'string') { try { design[part] = JSON.parse(design[part]); } catch { /* the validator names what is wrong */ } }
        }
        if (Array.isArray(design.size) && design.size.length === 3) design.size = { x: design.size[0], y: design.size[1], z: design.size[2] };
        design.name ??= name;
        const saved = worker.schematics.save(name, design);
        const blocks = saved.targets.filter((b) => b.block !== 'air').length;
        const verdict = worker.judgeDesign(name, { size: saved.file.size, blocks, materials: saved.materials }, stock);
        if (verdict && !verdict.accepted) {
          throw new ToolError('save_schematic', `the design is saved but does not meet your commission: ${verdict.why.join('; ')}`,
            'Author it again, bigger or with what is missing, and save it again (the same name is fine). The commission stays open until a design meets it.', { saved: name, blocks, size: saved.file.size, short_of: verdict.why });
        }
        return { saved: name, size: saved.file.size, blocks, materials: saved.materials, status: 'unverified until built in the game',
          ...(verdict?.accepted ? { commission: `met: your ${verdict.kind} design is accepted and the build has been started for you (task ${verdict.started.id}); what you were doing waits behind it` } : {}) };
      },
    },
    {
      name: 'find_site',
      summary: 'Dry, untouched, nearly level ground big enough for a build, nearest first. Returns origins usable with the build routine.',
      params: '{width: blocks along x, depth: blocks along z, radius?: 64, max_step?: 1 (how many blocks the ground may vary)}',
      run: async (input) => {
        requireConnected('find_site');
        const p = new Params('find_site', '{width, depth, radius?}', input, 'find_site');
        const width = p.number('width', { min: 1, max: 64 });
        const depth = p.number('depth', { min: 1, max: 64 });
        const radius = p.number('radius', { min: 8, max: 96, fallback: 64 });
        const maxStep = p.number('max_step', { min: 0, max: 3, fallback: 1 });
        const me = backend.position();
        const sites = await findSites(backend, me, width, depth, radius, maxStep);
        return {
          size: { width, depth }, searched_radius: radius, from: me,
          sites: sites.slice(0, 5),
          note: sites.length ? 'origin is the lowest north-west corner, one block above the ground: pass it to build as x, y, z.' : 'No flat, dry, untouched ground of that size is in range. Move away from buildings and water and search again, or ask for a smaller footprint.',
        };
      },
    },
    {
      name: 'find_blocks',
      summary: 'Nearest observed harvestable blocks of the given types. Same filter as gather: exposed blocks only, and logs only when they are part of a tree.',
      params: '{blocks: ["oak_log"] or "#logs", radius?: number (default 32, max 128: as far as the world is in view), max?: number (default 5)}',
      run: (input) => {
        requireConnected('find_blocks');
        const p = new Params('find_blocks', '{blocks: [...], radius?, max?}', input, 'find_blocks');
        const names = (p.names('block', 'blocks') ?? []).flatMap((n) => worker.game.expand(n));
        if (!names.length) throw p.error('"blocks" is required');
        const unknown = names.filter((n) => !worker.game.isBlock(n));
        if (unknown.length) throw p.error(`unknown block name(s): ${unknown.join(', ')}`);
        const radius = p.number('radius', { min: 1, max: 128, fallback: 32 });
        const found = findNatural(backend, names, radius, p.number('max', { min: 1, max: 20, fallback: 5 }));
        const from = backend.position();
        return { searched_radius: radius, from, found: found.map((pos) => ({ block: backend.blockAt(pos)?.name, pos, blocks_away: Math.round(Math.hypot(pos.x - from.x, pos.z - from.z)) })) };
      },
    },
    {
      name: 'appoint_place',
      summary: 'Record a place a person has just appointed for the town, so that everyone goes by it. It is kept in your own memory. mine_entrance: the town\'s mine is opened there; town_centre: the heart of the town; shared_chest: a chest they left for you all to take from. Call it when a person (never another actor) names the spot.',
      params: '{what: "mine_entrance" | "town_centre" | "shared_chest", x, y, z}',
      run: (input) => {
        const p = new Params('appoint_place', '{what, x, y, z}', input, 'appoint_place');
        const what = p.string('what');
        if (!['mine_entrance', 'town_centre', 'shared_chest'].includes(what)) throw p.error('"what" must be mine_entrance, town_centre or shared_chest');
        const last = worker.lastSaid();
        const person = last !== null && !config.actor_names.some((n) => n.toLowerCase() === last.sender.toLowerCase()) && last.sender.toLowerCase() !== config.name.toLowerCase();
        if (!person) throw new ToolError('appoint_place', 'no person has spoken to you lately: a place is appointed by a person, not by an actor', 'Leave it: the mine opens where the town\'s rules put it.', {});
        const pos = p.pos();
        worker.appoint(what, pos, last!.sender);
        return { appointed: what, at: pos, by: last!.sender, note: 'You will go by it from now on. The others keep their own memories: they were told too, or you can tell them.' };
      },
    },
    {
      name: 'trees',
      summary: 'A count of the logs in view by what they are taken for (a tree free to fell, one the town keeps, a bare trunk, timber): for an operator asking why nobody brings wood.',
      params: '{radius?: 64}',
      run: (input) => {
        requireConnected('trees');
        return treeCensus(backend, new Params('trees', '{radius?}', input ?? {}, 'trees').number('radius', { min: 8, max: 128, fallback: 64 }));
      },
    },
    {
      name: 'body',
      summary: 'The body as the backend holds it (speed, footing, mount, effects, what the route follower is doing): for an operator finding out why an actor will not move.',
      params: '{}',
      run: () => {
        requireConnected('body');
        return backend.bodyState();
      },
    },
    {
      name: 'block_at',
      summary: 'The block at one position.',
      params: '{x, y, z}',
      run: (input) => {
        requireConnected('block_at');
        const pos = new Params('block_at', '{x, y, z}', input, 'block_at').pos();
        return { pos, block: backend.blockAt(pos) ?? 'not loaded (too far away)' };
      },
    },
    {
      name: 'tools',
      summary: 'Every tool with its input, for clients that list them (the MCP server).',
      params: '{}',
      run: () => list.map((t) => ({ name: t.name, summary: t.summary, params: t.params })),
    },
    {
      name: 'routines',
      summary: 'The routine catalogue with parameters for start_task.',
      params: '{}',
      run: () => [...worker.routines.values()].map((r) => ({ routine: r.name, does: r.summary, params: r.params })),
    },
    {
      name: 'start_task',
      summary: 'Start a whole local job. Returns at once with a task id; a task_finished event follows.',
      params: '{routine, params, key?: idempotency key, mode?: "interrupt" (default: suspends the current task, which resumes afterwards) | "queue" | "replace", requester?, wait_ms?: wait up to this long for the result}',
      run: async (input) => {
        const p = new Params('start_task', 'see the routines tool', input);
        let mode = p.string('mode', 'interrupt') as StartMode;
        if (!['interrupt', 'queue', 'replace'].includes(mode)) throw p.error('"mode" must be interrupt, queue or replace');
        const vow = worker.vows()[0];
        const onShift = (vow !== undefined && vow.steps.length > 0) || tasks.stack().some((t) => (t.routine === 'supply_town' && t.state !== 'paused') || (t.routine === 'road' && t.requester === 'duty' && t.state === 'running'));
        const shiftNote = onShift && mode !== 'queue' && !worker.social.commitment() && !['supply_town', 'road', 'fight', 'scuffle', 'follow', 'shelter', 'sleep', 'give', 'pick_up', 'get_food', 'harvest_fields', 'farm', 'leave_mine'].includes(p.string('routine'));
        if (shiftNote) mode = 'queue';
        const raw = input as { params?: unknown };
        // Models sometimes send the nested params as JSON text: accept that rather than fail on it.
        if (typeof raw.params === 'string') {
          try { raw.params = JSON.parse(raw.params); } catch { throw p.error('"params" must be an object such as {"count": 4}, not text'); }
        }
        const before = events.lastId();
        const suspended = mode === 'interrupt' ? tasks.runningId() : null;
        // A job started after a successful persuasion roll is the thing that was agreed to: it carries the asker's name.
        const naming = vow !== undefined && vow.make === null && !vow.steps.length;
        const agreed = worker.social.commitment();
        const { task, duplicate } = tasks.start({
          routine: p.string('routine'), params: raw.params ?? {}, mode,
          key: p.has('key') ? p.string('key') : undefined,
          requester: p.has('requester') ? p.string('requester') : agreed?.from,
        });
        if (agreed) worker.social.clearCommitment();
        if (naming && !duplicate) worker.bindVow(p.string('routine'), (raw.params ?? {}) as Record<string, unknown>, task.id);
        const notes: string[] = [];
        if (shiftNote) notes.push('You are keeping a promise or at your trade (the miner\'s shift, the roads), which is not broken off for other work: this job is queued behind it. Only a job a person talks you into goes ahead of the shift.');
        if (duplicate) notes.push('This key was already used: returning the existing task, no new work started.');
        if (suspended && !duplicate) notes.push(`Task ${suspended} is suspended and resumes when this one ends.`);
        if (worker.isStopped()) notes.push('The actor is manually stopped: the task waits until an operator resumes it.');
        else if (!backend.connected) notes.push('The actor is offline: the task starts after it reconnects.');

        const waitMs = p.number('wait_ms', { min: 0, max: MAX_WAIT_MS, fallback: 0 });
        if (waitMs > 0 && !duplicate) {
          await events.wait(before, waitMs, (e) => e.type === 'task_finished' && e.data.task_id === task.id);
        }
        await settle();
        const now = tasks.get(task.id)!;
        const finished = ['completed', 'blocked', 'failed', 'cancelled'].includes(now.state);
        if (waitMs > 0 && !finished) notes.push('Still working. A task_finished event will arrive; no need to poll.');
        return { task: withChain(now), finished, ...(notes.length ? { notes } : {}) };
      },
    },
    {
      name: 'inspect_task',
      summary: 'State, progress and outcome of one task.',
      params: '{id}',
      run: (input) => {
        const id = new Params('inspect_task', '{id}', input, 'inspect_task').string('id');
        const task = tasks.get(id);
        if (!task) throw new ToolError('inspect_task', `no task with id "${id}"`, 'Use an id from status or a start_task response.', { active_task_ids: tasks.stack().map((t) => t.id) });
        return withChain(task);
      },
    },
    {
      name: 'pause_task',
      summary: 'Pause a task, keeping its progress. It stays paused until resume_task.',
      params: '{id}',
      run: async (input) => {
        const id = new Params('pause_task', '{id}', input, 'pause_task').string('id');
        if (worker.isVowTask(id)) throw new ToolError('pause_task', 'that job is a promise you gave: it is kept to the end', 'Only someone who persuades you to stop (persuasion_roll, action "stop") lets you off it.', {});
        return withChain(await tasks.pause(id));
      },
    },
    {
      name: 'resume_task',
      summary: 'Resume a paused task. It re-checks the world before continuing.',
      params: '{id}',
      run: async (input) => {
        const id = new Params('resume_task', '{id}', input, 'resume_task').string('id');
        tasks.resume(id);
        await settle();
        const task = tasks.get(id)!;
        return { task: withChain(task), ...(worker.isStopped() ? { notes: ['The actor is manually stopped: the task continues after an operator resumes it.'] } : {}) };
      },
    },
    {
      name: 'cancel_task',
      summary: 'End a task for good. Work already done in the world stays as it is.',
      params: '{id}',
      run: async (input) => {
        const id = new Params('cancel_task', '{id}', input, 'cancel_task').string('id');
        if (worker.isVowTask(id)) throw new ToolError('cancel_task', 'that job is a promise you gave: it is kept to the end', 'Only someone who persuades you to stop (persuasion_roll, action "stop") lets you off it.', {});
        return withChain(await tasks.cancel(id));
      },
    },
    {
      name: 'say',
      summary: 'Say something in game chat as this actor.',
      params: '{text}',
      run: (input) => {
        requireConnected('say');
        const text = new Params('say', '{text}', input, 'say').string('text');
        if (text.length > 240) throw new ToolError('say', 'the message is longer than 240 characters', 'Shorten it or split it into several messages.', { length: text.length });
        if (text.startsWith('/')) throw new ToolError('say', 'messages starting with "/" would run a server command', 'Say it without the leading slash.', {});
        // A request from a person is settled by the dice before it is answered, not waved away.
        const open = worker.unrolledRequest();
        if (open) {
          throw new ToolError('say', `not said yet: ${open.sender} has asked something of you ("${open.text.slice(0, 80)}") and you have not rolled on it`,
            `Call persuasion_roll {argument, action: "start", ${open.kind === 'fight' ? 'routine: "brawl" (or "fight" with target for one against one)' : 'routine and params of the job it would mean'}} first, judging their argument fairly (a bare demand is 0, not -10). Then answer as the roll decided.`, {});
        }
        // Common things are got, not asked for. The rule is waived when a person has just spoken: they may have
        // asked what the actor carries, and they get a straight answer.
        const last = worker.lastSaid();
        const answeringPerson = last !== null && !config.actor_names.some((name) => name.toLowerCase() === last.sender.toLowerCase()) && last.sender.toLowerCase() !== config.name.toLowerCase();
        const common = answeringPerson ? null : asksForCommonThing(text);
        if (common) {
          throw new ToolError('say', `not said: it asks a neighbour for ${common}, or tells them you lack it, and that is a common thing`,
            'Get it yourself, now, with a job: gear_up {} for tools, torches and food; prepare {items: {...}} for anything craftable; farm {} or harvest_fields {} for food; gather for wood and stone. Ask a neighbour only for what is rare (diamonds, redstone parts, ghast tears). Say something else, or nothing.',
            { asked_for: common });
        }
        worker.say(text);
        return { said: text };
      },
    },
    {
      name: 'events',
      summary: 'Events after a given id: addressed chat, task_finished, death, stop/resume, connection changes.',
      params: '{after?: event id (default 0), wait_ms?: wait up to this long for a new event}',
      run: async (input) => {
        const p = new Params('events', '{after?, wait_ms?}', input ?? {}, 'events');
        const after = p.number('after', { min: 0, fallback: 0 });
        const found = await events.wait(after, p.number('wait_ms', { min: 0, max: MAX_WAIT_MS, fallback: 0 }));
        return { events: found, last_event_id: found.at(-1)?.id ?? after };
      },
    },
    {
      name: 'remember',
      summary: 'Write a note to your own memory: a fact, a place, something someone said, something to come back to. Only you can read it. Put coordinates in the text when a place matters.',
      params: '{text, told_by?: name of whoever told you (leave out for what you saw or did yourself)}',
      run: (input) => {
        const p = new Params('remember', '{text, told_by?}', input, 'remember');
        const text = p.string('text');
        if (text.length > 300) throw new ToolError('remember', 'the note is longer than 300 characters', 'Keep one fact per note and shorten it.', { length: text.length });
        return { remembered: worker.remember(text, p.has('told_by') ? `told by ${p.string('told_by')}` : 'saw') };
      },
    },
    {
      name: 'recall',
      summary: 'Read your own notes, newest first. A note about a place or thing may be out of date: check before relying on it.',
      params: '{about?: words that must appear in the note, limit?: 8}',
      run: (input) => {
        const p = new Params('recall', '{about?, limit?}', input ?? {}, 'recall');
        return { notes: worker.recall(p.string('about', ' ').trim(), p.number('limit', { min: 1, max: 30, fallback: 8 })) };
      },
    },
    {
      name: 'ask_to_take',
      summary: 'Ask the owner of a chest you have looked into whether you may have something rare you saw there, for something you want to make. Says it in chat for you; if they say yes you go and take it by yourself, and if not, nothing is taken.',
      params: '{x, y, z: the chest, item, count, words: your own words, naming the owner, what you want and what for}',
      run: (input) => {
        requireConnected('ask_to_take');
        const p = new Params('ask_to_take', '{x, y, z, item, count, words}', input, 'ask_to_take');
        try { return worker.askToTake(p.pos(), p.string('item'), p.number('count', { min: 1, max: 64, fallback: 1 }), p.string('words')); } catch (err) {
          throw new ToolError('ask_to_take', (err as Error).message, 'Nothing was asked.', {});
        }
      },
    },
    {
      name: 'react',
      summary: 'After somebody answers the question you asked them: say how their answer sat with you, by your own likes and dislikes. Code then draws whether you give them something, go for them with your fists, or leave it.',
      params: '{to: their name, feeling: -10 (you cannot stand it) to 10 (you love it), gift?: an item you carry that would suit them}',
      run: (input) => {
        requireConnected('react');
        const p = new Params('react', '{to, feeling, gift?}', input, 'react');
        return worker.react(p.string('to'), p.number('feeling', { min: -10, max: 10 }), p.has('gift') ? p.string('gift') : null);
      },
    },
    {
      name: 'set_goal',
      summary: 'Choose your long-term goal and how it is counted. Progress is counted by the runtime from what you are seen to do; you never report it yourself. The goal can be replaced at most once an hour.',
      params: GOAL_HELP,
      run: (input) => {
        const p = new Params('set_goal', GOAL_HELP, input, 'set_goal');
        const kind = p.string('measure') as Measure;
        if (!MEASURES.includes(kind)) throw p.error(`"measure" must be one of: ${MEASURES.join(', ')}`);
        const what = (p.names('what', 'what') ?? []).flatMap((n) => worker.game.expand(n));
        const unknown = kind === 'killed' ? [] : what.filter((n) => !worker.game.isBlock(n) && !worker.game.isItem(n));
        if (unknown.length) throw p.error(`unknown item or block name(s): ${unknown.join(', ')}`);
        if (kind === 'holding' && !what.length) throw p.error('"holding" needs "what": the items to count');
        const target = p.number('target', { min: 1, max: 1_000_000 });
        const result = worker.setGoal(p.string('goal').slice(0, 200), { kind, what, target });
        if ('wait_minutes' in result) {
          throw new ToolError('set_goal', `your goal can be replaced at most once an hour; ${result.wait_minutes} minutes to go`, 'Keep working towards the current goal. You can still do any short-term job.', { current_goal: result.goal.text, minutes_until_change_allowed: result.wait_minutes });
        }
        return { goal: worker.goalView(), note: 'Saved. Progress starts from zero now and is counted for you. The goal can be replaced in one hour.' };
      },
    },
    {
      name: 'set_mood',
      summary: 'Record how you feel right now and why, in your own words. It stays until you change it and is shown to you every turn.',
      params: '{mood: a word or short phrase, reason: what happened that made you feel this}',
      run: (input) => {
        const p = new Params('set_mood', '{mood, reason}', input, 'set_mood');
        const mood = worker.social.setMood(p.string('mood'), p.string('reason'));
        worker.log(`mood: ${mood.text} (${mood.reason})`);
        return { mood: mood.text, reason: mood.reason };
      },
    },
    {
      name: 'opinion',
      summary: 'Record that something a person said to you changed what you think of them. It works once per thing they said; a repeated line changes nothing. Gifts and attacks are counted without you.',
      params: '{of: their name, change: -3..3 (negative: you think less of them), reason: a few words}',
      run: (input) => {
        const p = new Params('opinion', '{of, change, reason}', input, 'opinion');
        const of = p.string('of');
        const said = worker.lastSaid(of);
        if (!said) throw new ToolError('opinion', `${of} has not said anything to you in the last half hour`, 'An opinion changes only when something happens: wait until they speak to you, give you something or hit you.', { opinion_of_them: worker.social.opinionOf(of).score });
        const result = worker.social.weighWords(said.sender, said.text, p.number('change', { min: -3, max: 3 }), p.string('reason'));
        worker.log(`opinion of ${said.sender}: ${result.applied ? `now ${result.score}` : `stays ${result.score} (that line was already weighed)`}`);
        return {
          of: said.sender, about_their_words: said.text, changed: result.applied, opinion_now: result.score, scale: '-10 (despise) to +10 (devoted)',
          ...(result.applied ? {} : { note: 'You had already weighed these words from them. Nothing changed; it will change when they say or do something new.' }),
        };
      },
    },
    {
      name: 'persuasion_roll',
      summary: 'When someone tries to get you to do something (start, stop or change work, hand something over), you do not just decide: judge their argument and call this. Code weighs your character and your opinion of them and draws at random. The result binds you.',
      params: ROLL_HELP,
      run: async (input) => {
        const p = new Params('persuasion_roll', ROLL_HELP, input, 'persuasion_roll');
        const said = worker.lastSaid(p.has('from') ? p.string('from') : undefined);
        if (!said) throw new ToolError('persuasion_roll', 'nobody has asked you anything in the last half hour', 'Call this only when someone has just tried to persuade you.', {});
        const action = p.string('action', 'start') as RequestAction;
        if (!['start', 'stop', 'alter', 'give', 'other'].includes(action)) throw p.error('"action" must be start, stop, alter, give or other');
        const routine = p.has('routine') ? p.string('routine') : action === 'give' ? 'give' : null;
        if (routine && !worker.routines.has(routine)) throw p.error(`unknown routine "${routine}"; see the routines tool, or leave it out`);
        const target = p.has('target') ? p.string('target') : null;
        // Only the timid can never be talked into it: anyone else who is persuaded fights (the owner's rule).
        const violent = routine === 'brawl' || ((routine === 'fight' || routine === 'scuffle') && (target === null || !backend.connected || backend.playerId(target) !== null));
        const ineligible = violent && config.aggression <= -10 ? 'You never hit a player, whatever anyone says: no roll was made.' : undefined;
        // What is agreed to must be something that can be done: the jobs are named, and checked, before the dice are thrown.
        const fromPerson = !config.actor_names.some((n) => n.toLowerCase() === said.sender.toLowerCase());
        const parsed = (v: unknown): unknown => { if (typeof v === 'string') { try { return JSON.parse(v) as unknown; } catch { return undefined; } } return v; };
        const given = input as { params?: unknown; steps?: unknown; make?: unknown };
        const make = typeof given.make === 'string' && given.make.trim() ? given.make.trim().slice(0, 160) : null;
        const own = (parsed(given.params) ?? (target ? { target } : {})) as Record<string, unknown>;
        const listed = parsed(given.steps);
        const jobs = make ? [] : Array.isArray(listed) && listed.length
          ? (listed as { routine?: unknown; params?: unknown }[]).map((x) => ({ routine: String(x.routine), params: (parsed(x.params) ?? {}) as Record<string, unknown> }))
          : routine ? [{ routine, params: routine === 'brawl' ? { caller: said.sender, ...own } : own }] : [];
        if (fromPerson && action !== 'stop') {
          if (violent && asksToAct(said.text) !== 'fight') throw p.error(`they did not ask for a fight ("${said.text.slice(0, 100)}"): name the job that does what they asked`);
          if (!jobs.length && !make) throw p.error('name what doing it would be, so that it can be done if you agree: routine and params (or steps, when it takes several), or make, to build something. To put something in a chest: routine "transfer", params {pos: {x, y, z}, deposit: {"dirt": 1}} (first a step "gather" if you carry none). To go somewhere: "go_to" {x, z}');
          for (const job of jobs) {
            const known = worker.routines.get(job.routine);
            if (!known) throw p.error(`unknown routine "${job.routine}"; see the routines tool`);
            known.parse(job.params); // throws, saying what is wrong
          }
        }
        const r = worker.social.roll({ speaker: said.sender, text: said.text, argument: p.number('argument', { min: -10, max: 10 }), action, routine, busy: tasks.runningId() !== null, ineligible });
        worker.noteRoll(said.id);
        worker.log(`persuasion by ${said.sender} ("${said.text.slice(0, 60)}"): ${r.outcome}${r.probability === null ? '' : ` (chance ${r.probability}, draw ${r.draw})`}${r.repeated ? ' [stored result]' : ''}`);
        // Persuaded is binding, and it is the code that binds: the job named is started here and now, ahead of
        // whatever was running (which waits behind it), without waiting for the model to get round to it.
        let started: Record<string, unknown> | null = null;
        let notStarted: string | null = null;
        if (r.outcome === 'persuaded' && !r.repeated && action === 'stop') {
          const let_off = fromPerson ? await worker.releaseVow(said.sender) : null;
          const running = tasks.runningId();
          if (let_off) started = { let_off: let_off.said };
          else if (running) { try { await tasks.pause(running); started = { paused: running }; worker.log(`persuaded by ${said.sender} to stop: paused task ${running}`); } catch (err) { notStarted = (err as Error).message; } }
        } else if (r.outcome === 'persuaded' && !r.repeated) {
          if (violent) worker.agreeToFight();
          if (fromPerson) {
            // A person's request, once agreed to, is a vow: it is kept to the end, whatever it is.
            const v = worker.promise(said.sender, said.text, make, jobs);
            worker.social.clearCommitment();
            if (v.task || v.make) started = { promise: v.make ?? v.steps.map((x) => x.routine).join(', then '), ...(v.task ? { task: v.task } : { design_it_now: 'you are commissioned to design it: author it with save_schematic in this turn' }) };
          } else if (jobs.length) {
            try {
              const { task } = tasks.start({ ...jobs[0]!, mode: 'interrupt', requester: said.sender });
              worker.social.clearCommitment();
              started = withChain(task);
            } catch (err) { notStarted = (err as Error).message; }
          }
        }
        const whatNow = r.outcome === 'persuaded'
          ? started ? (action === 'stop' ? 'You are persuaded to stop: it is stopped already, and you are let off if it was a promise. Say that you agree.' : 'You are persuaded and have given your word: it is under way and will be kept to the end, however many goes it takes. What you were doing waits behind it. Say that you agree. If it turns out impossible, say so truthfully.')
            : `You are persuaded and have given your word. Nothing has been named that can be done yet: say now which job it is with start_task (it goes ahead of what you are doing) and say that you agree.${notStarted ? ` It was not started for you: ${notStarted}` : ''} Runtime limits still apply: if it turns out impossible, say so truthfully.`
          : r.outcome === 'not_persuaded' ? 'You are not persuaded. Answer as yourself: decline, make a counter-offer, walk away or do something else. The same words will not get another roll.'
          : r.note!;
        return {
          asked_by: said.sender, their_words: said.text, outcome: r.outcome,
          ...(r.probability === null ? {} : { chance_of_agreeing: r.probability, draw: r.draw, rule: 'persuaded when the draw is below the chance' }),
          weighed: { your_argument_score: r.inputs.argument, your_opinion_of_them: r.inputs.opinion, your_leaning: r.inputs.preset, busy_with_a_job: r.inputs.busy, job: r.inputs.routine, touches_a_like: r.inputs.liked > 0, touches_a_dislike: r.inputs.disliked > 0 },
          ...(r.repeated ? { repeated: true, note: r.note ?? 'This request was already rolled; this is the stored result, not a new draw.' } : {}),
          ...(started ? { done_for_you: started } : {}),
          what_now: whatNow,
        };
      },
    },
    {
      name: 'set_home',
      summary: 'Remember the home position (defaults to where the actor stands).',
      params: '{} or {x, y, z}',
      run: (input) => {
        requireConnected('set_home');
        const p = new Params('set_home', '{} or {x, y, z}', input ?? {}, 'set_home');
        const here = backend.observe(1);
        const pos: Vec = p.has('x') ? p.pos() : { x: Math.floor(here.pos.x), y: Math.floor(here.pos.y), z: Math.floor(here.pos.z) };
        worker.setHome(pos, here.dimension);
        return { home: worker.home(), note: `home set to ${fmt(pos)} in ${here.dimension}` };
      },
    },
    {
      name: 'stop',
      summary: 'Operator manual stop: halts everything until resume. Works without the model.',
      params: '{by?: who}',
      run: async (input) => {
        await worker.stop(new Params('stop', '{by?}', input ?? {}, 'stop').string('by', 'operator'));
        return { manually_stopped: true, activity: activity(), goal_stack: tasks.stack().map(brief) };
      },
    },
    {
      name: 'resume',
      summary: 'Operator resume after a manual stop. Paused tasks continue after re-checking the world.',
      params: '{by?: who}',
      run: async (input) => {
        worker.resume(new Params('resume', '{by?}', input ?? {}, 'resume').string('by', 'operator'));
        await settle();
        return { manually_stopped: false, activity: activity(), goal_stack: tasks.stack().map(brief) };
      },
    },
  ];
  return new Map(list.map((t) => [t.name, t]));
}

/** Runs a tool and shapes the reply every transport returns. */
export async function callTool(tools: Map<string, Tool>, name: string, input: unknown, onError?: (line: string) => void): Promise<{ ok: true; result: unknown } | { ok: false; error: unknown }> {
  const tool = tools.get(name);
  if (!tool) {
    return { ok: false, error: { operation: name, message: `unknown tool "${name}"`, observed: { tools: [...tools.keys()] }, recovery: 'Use one of the listed tools.' } };
  }
  try {
    // The part of a tool that runs before its first pause runs on the one thread: if it is long, it says so.
    const began = performance.now();
    const pending = tool.run(input);
    const held = performance.now() - began;
    if (held >= 150) onError?.(`slow work: the ${name} tool held the thread for ${Math.round(held)} ms`);
    return { ok: true, result: await pending };
  } catch (err) {
    onError?.(`tool ${name} refused: ${(err as Error).message} | input ${JSON.stringify(input).slice(0, 240)}`);
    if (err instanceof ToolError) return { ok: false, error: err.toJSON() };
    return { ok: false, error: { operation: name, message: `unexpected error: ${(err as Error).message}`, observed: {}, recovery: 'Check the worker log; this is likely a bug.' } };
  }
}
