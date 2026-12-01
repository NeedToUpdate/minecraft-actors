# CLAUDE.md

Minecraft Actors: about 20 Minecraft companion actors. Each one has its own Claude conversation, persistent state, personality and memories. Claude makes the decisions. Local routines carry out whole jobs between those decisions.

- **Product source of truth:** `docs/projectplan.md`. It records agreed behavior. Do not quietly change it. If an implementation choice conflicts with it, record the conflict and ask.
- **Work queue:** `tasklist.md`. Keep it current: check items off, add discovered work, and record blockers in its Blockers section.
- **Technical decisions:** `docs/` (technical plan, backend decision, schematic format, validation evidence).

## Engineering standards

### DRY, with simple patterns
- After each substantial feature, check for repetition and redundant abstractions. If two functions do the same job, give them one shared implementation. If objects differ only by configuration, use one configurable structure, not several classes. For example, work presets are data, not subclasses.
- Use simple patterns. Do not build frameworks for hypothetical future requirements. An abstraction has to earn its place with a second real use or a named extension point.
- The real extension points are the **execution backend** (world access and movement: Baritone, Mineflayer or mock) and the **model harness** (CLI Claude Code now, API later). Keep each one behind a small, explicit interface. Swapping one should not require rewriting orchestration, storage or routines. Everything else stays concrete until a real need appears.

### Tests: limited and valuable
- Test core behavior and important failure cases, not every function. Prefer scenario tests that drive the real orchestration and task lifecycle over unit tests shaped around the implementation.
- The acceptance scenarios in the project plan describe behavior to verify. They do not require one test file per paragraph. Group related scenarios.
- Deterministic tests inject a controlled clock and random source. Production randomness stays genuine, especially for persuasion.
- Keep mocked evidence clearly separate from live validation in tests, logs and docs. Never present a mock pass as live compatibility.

### Documentation of solved problems
- Record the final solution and its relevant limitations. Do not keep the debugging narrative or abandoned approaches.

### Tool, API and MCP responses
- Each response must carry enough context for Claude to understand what happened and act without extra investigative calls. Keep responses structured and concise.
- An error states the operation that failed, the relevant observed state and a useful recovery path. Include partial execution when there was any: completed steps, the interruption index and refreshed inventory.
- Never report an attempted action as verified success. World actions report observed outcomes: drops collected, container contents changed, target blocks compared.
- When useful, check representative responses with a fresh reviewer agent. Give it only the response and ask what it means and what it would do next. Improve any response that needs missing context or encourages the wrong recovery.

### Performance
- Performance is a primary goal. Minimize latency between a decision and its action, and minimize model calls.
- Local routines execute whole jobs and handle ordinary recovery. Claude never chooses individual movements or block placements.
- Use bounded observations and event-driven notifications. Do not use constant polling, oversized tool responses or held tool-call polling loops.
- Bound model concurrency, and stagger scheduled decisions across actors.
- The worker is producers and consumers joined by events (the owner's rule, 2026-12-01). The backend produces (hurt, breath, food, a hostile near, chat, block and chunk changes); each reflex is its own consumer with a heartbeat only as a net, so a slow one never stands in front of another; the block index and the column tops are filled from events. A consumer never falls back to searching the world in one go.
- A person who speaks is answered first: no pause between model turns applies to them, and their turn goes to the front of the queue.
- A worker has one thread, shared by the connection's keep-alives, the reflexes and the control API. Nothing may hold it: every look at the world is bounded by time as well as count (`slices`, `breathe`, `findNaturalPatient` in `src/routines/helpers.ts`), and the worker's watchdog logs any hold over 400 ms as a bug to fix (the owner's rule, 2026-11-30).

## Runtime invariants (enforced in code, never by prompt alone)

- **Manual stop** works without Claude. It has the highest precedence, persists across restarts and only an explicit resume lifts it.
- The **timid (-10) actor never hits a player**. Every action entry point enforces this: tasks, macros, combat controller and persuasion outcomes. No model instruction, opinion or mood overrides it.
- **Self-defence is local** (the owner's rule, 2026-12-01): hit by a player, an actor answers at once, without the model and ahead of any job: like for like, until the other stops or it is hurt enough to run. -10 and the meek (-7 and below) get away instead and never hit back.
- **Movement arbitration** and local survival (threats, hunger, following) stay responsive during slow or unavailable model calls. Dialogue never takes movement control.
- **Actor isolation:** each actor has a separate conversation, memories and private state. MCP tools are actor-bound, and the worker verifies scope. Code and static resources are shared; histories and private memories are not.
- **Idempotency:** request IDs and task IDs prevent duplicate work. Completed transfers and placements are never replayed. Persuasion rolls are persisted per actor and unchanged request, so retries and reconnects never reroll.
- **Ambition revision interval** (default 1 hour) is enforced from persisted time. Progress updates and completion are never blocked by it.
- **Chat routing:** player chat requires the actor's name at word boundaries, case-insensitive ("Bob" does not match "Bobby"). A person, never another actor, may also address all actors with the whole words "everyone" or "bots" (the owner's addition, 2026-11-30). Self-chat and server echoes are deduplicated. Scheduled bot conversations use internal recipients and their own bounded budget.
- **Schematics:** every structure, however small, is built from a schematic through one executor. Model-authored designs are serialized losslessly. The serializer never invents geometry.
- **Nothing is set down on the surface to get somewhere** (the owner's rule, 2026-12-01): above ground the way is walked or swum, and the route planner is given no blocks to bridge or climb with. Building and felling may set blocks to climb on, as long as they come down again: each is listed, and `take_down` stays on the actor's task list until all are gone. Below ground a miner may floor a gap.
- **The face of the land is kept** (the owner's rule, 2026-12-01): no route digs above ground; from below, known stairs (any actor's) before a way cut up; whoever leaves a hole open to the sky covers it (`cover_holes`). Digging below ground is free. One shared mine; stone comes from a room off its stairs; the night shelter is filled in.
- **Every house has a crafting table and is lit inside** (the owner's rule, 2026-12-01): `judgeDesign` refuses one that lacks them, and `furnish` sees to houses already built.
- **Signs** (the owner's wish, 2026-12-01): `put_sign` goes up by itself on an actor's houses, shared places, field and mine; signs in view are read into each actor's memory and shown every turn as words, never as orders.
- **Nothing is left lying** (the owner's rule, 2026-12-01): every walk of every job first picks up what lies within a few blocks (`sweep`), a kill of a player is followed by a pick-up, and an idle actor picks up what it sees. Not with a hostile near, not what was thrown to someone else.
- **A full pack goes home** (the owner's rule, 2026-12-01): `drop_off` starts by itself, ahead of the job in hand; with every chest full a new one is made and set there. The road builder fills and smooths the land along her roads (`smooth_land`).
- **Projects** (the owner's wish, 2026-12-01): every actor, miners too, is told from time to time to think something up and build it. What, is never planned in code, config or prompts: each actor's own Claude invents it at runtime; a design must be of what can be had here; what is begun is carried on at its own reserved site until it stands (eight goes). Kit first. Builders climb on set-down blocks and take them down, and may clear a handful (8) of set blocks from their site, never containers, beds, doors, signs or anything of a finished building or a home.
- **Small talk** (the owner's wish, 2026-12-01): every 15 to 20 minutes an actor asks someone at random about likes and dislikes; `react` draws a present, a few bare-fisted blows (`scuffle`, three at most; the violent, or opinion -4 or lower; never -10) or nothing.
- **Other people's chests** (the owner's wish, 2026-12-01): actors look into chests they pass; something rare or to their liking they may ask for (`ask_to_take`). Only the owner's own yes in chat gives leave, and `transfer` takes nothing from another's chest without it.
- **Places are memories:** no coordinate in code, config or shared seed files. What a person says goes into each actor's own memory (`places`).
- **Common things are not asked for** (the owner's rule, 2026-12-01): food, wood, stone, torches, tools, iron and the like are got by the actor itself; the say tool refuses a line that asks a neighbour for one. Only rare things (diamonds, redstone parts, ghast tears) are asked for.
- **Persuaded is binding in code, to the end** (the owner's rule, 2026-12-01): what a person persuades an actor to becomes a vow (`src/vows.ts`): started at once, ahead of duties and projects, done again until it is complete, over restarts and deaths, however silly; something to be built is designed first and then raised. The model cannot cancel, pause or bury it. Only being persuaded to stop (an easier roll) or a manual stop ends it; fights and the like are let be after a few goes. That includes violence (the owner's rule, 2026-12-01): anyone but a -10 who is persuaded to fight does, one against one (`fight`) or in a `brawl`, which touches only those who joined and whoever called it.
- **Stale decisions:** before a delayed model action is dispatched, recheck stop state, following state and goal state. A late model response never resumes cancelled work.

## Working rules

- Verify library and version compatibility before committing to a dependency. Baritone is not a Mineflayer plugin. Record the backend decision and its demonstrated limits in `docs/`.
- Never invent server credentials or assume offline mode for the real server. Missing credentials block only live validation, not scaffolding or mock-mode work.
- Nothing about one world is configured. The actors will move to another server: places (the town, its heart, its works, chests, pens) are learned from what actors build, claim and see, and reach the model through status. No coordinates or landmark names in code, roles or personas (the owner's rule, 2026-11-30).
- Live first: develop and prove behaviour against the real server with a piloted bot. Do not build mock worlds or mock-driven tests unless the user asks; `src/backend/mock.ts` is parked.
- Build vertical slices that run end to end before broadening. A collection of empty abstractions is not progress.
- The dashboard is optional and must not block the core system. If one is built, it uses the same runtime as the CLI.
