# Minecraft Actors: Implementation Handoff for Claude

Date: November 29, 2026

Status: Agreed product design, consolidated for implementation. No project implementation or game-version compatibility has been verified yet. This document is the handoff to a separate Claude development session.

## Product and agreed boundaries

Build a group of Minecraft companion actors with distinct personalities and persistent memories. Target approximately 20 actors connected at the same time. Each actor has its own Claude conversation and local execution runtime. Claude orchestrates decisions; programmatic routines perform whole jobs and ordinary recovery between decisions.

All actors share the same routines. Personality changes the likelihood of entering a routine or agreeing to a request, rather than gating capabilities by profession. Every structure, including a tiny shelter, is built from a schematic. Builders are more likely to initiate construction or take on complex projects, but an explorer can build the same house when persuaded. Aggressiveness is an independent numeric trait from -10 to +10. There is no separate alignment persona.

Actors have a remembered favorite place that normally serves as home and personal storage. Participation in an adventure is a personality-dependent choice: a lazy actor can stay home while an adventurer prefers going out. While an actor is accompanying the configured player group, the companion rule keeps it nearby and interrupts incompatible work. Home stays and intentional returns are explicit activities, rather than broken following. Manual stop suspends execution until explicitly resumed. All in-world actions use normal player capabilities and available materials; importing a schematic does not paste a building or grant items.

Java Edition and survival are the working assumptions. Confirm the edition and exact server version before selecting dependencies or claiming live compatibility. The project has not yet selected its final execution backend. Baritone is the agreed first prototype for return-home navigation. Do not assume it can be loaded as a Mineflayer plugin.

## Runtime and deployment

Use a self-contained runtime per actor, launched as a process or Docker container. Its persistent directory survives restart and contains its memory and schematic collection. A Node.js worker is appropriate if Mineflayer is selected. A Baritone-backed worker needs a Minecraft client and Java integration; containerization does not make that a Node-only implementation. A supervisor may manage the actors and coordinate budgets without merging their conversations.

Keep one separate Claude conversation per actor. Do not implement a shared conversation in which one session plays all 20 actors, or a cross-actor decision batch, as the default design. Use a configurable concurrency limit and stagger scheduled decision opportunities. Idle actors continue local routines while another actor awaits Claude. Common static prompts can be arranged for cache reuse when the actual harness configuration supports it; measure cache usage rather than assuming shared processes make calls free. This optimization must preserve separate actor histories.

The Claude harness connects to the worker through a custom MCP interface. Backend-specific adapters own world access and execution. Keep personality and memory independent of those adapters. Candidate libraries provide components, not proof that the complete jobs already exist. Prototype whole-job behavior before choosing the final backend, and measure actual CPU, memory, and server load before claiming 20 actors fit a given host. Each account must be able to join under the server's authentication rules; do not assume one authenticated account can supply every simultaneous actor.

| Component | Responsibility |
| --- | --- |
| Actor harness | Its own Claude conversation, relevant-memory retrieval, planning and dialogue |
| Actor worker | Server/client connection, observations, task execution and local recovery |
| Movement arbiter | Exclusive ownership of movement and conflicting world/inventory actions |
| Local controllers | Following, hunger, and combat or retreat without waiting for Claude |
| Supervisor and scheduler | Lifecycle, bounded model concurrency, event routing and shared conversation budgets |
| Actor storage | Ordinary durable memory, runtime checkpoints and schematic files |
| Schematic adapter | Exact import/export, validation, materials accounting and placement target comparison |

Dialogue does not acquire movement control. A bot can keep mining while Claude formulates a reply. World-changing controllers must not issue competing commands. Manual stop has highest precedence. Following and urgent threat responses must be coordinated by the arbiter, respecting the boundary of the actor's current activity. The group boundary applies while accompanying the group; a declared home stay is not forcibly interrupted by the players departing. When rules leave no feasible action, pause and report the actual obstruction instead of looping or silently teleporting.

## Goals and programmatic execution

Every actor has a recorded current goal, a completion condition and resumable progress. Keep parent goals when temporary needs interrupt work. For example, building a house can pause for wood; hunger can then pause wood collection. Eating resolves hunger, then wood collection resumes before the house. Update the runtime goal before dispatching its actions. If the actor is resting, say that honestly when asked what it is doing.

### Long-term ambition and short-term tasks

Give each actor a persistent long-term goal in addition to the current routine and its immediate until condition. This overarching ambition guides decisions across many jobs and ordinary interruptions. It is distinct from the stack of temporarily suspended tasks. Claude chooses or proposes an ambition consistent with the actor's personality and remembers it between sessions. Include a compact statement and current verified progress in subsequent decision prompts, so new subroutines can serve that ambition rather than choosing work without continuity.

Example ambitions are a billionaire accumulating 1,000 diamonds, a highly aggressive actor reaching 10 player kills, or an artist planting 200 flowers. An adventurer can pursue a particular hard-to-get item; the exact item for the user's shell example still needs selection rather than assuming a new item type. These are character-specific examples, not mandatory objectives for every actor or an additional alignment persona. Ambitions remain subject to all existing execution rules, including the timid actor's prohibition on hitting players.

Store the ambition's description and measurable target, its progress evidence, and when the ambition was selected or last replaced. The runtime permits the actor to replace its long-term goal at most once per hour by default. Enforce that interval in code and persist it across reconnects; the model must not evade it by starting a new conversation or rewriting the memory note. A proposed early replacement can be rejected with the current ambition and next eligible revision time. Checking whether a goal is still appropriate does not require changing it at every eligible time.

Progress can update immediately without replacing the ambition or resetting its revision timer. The local routines supply observed outcomes; Claude can reflect on them and update ordinary memories at the next decision opportunity. Do not call the model for every increment or let it invent a count from dialogue. Record a fulfilled target as completed even if the revision interval has not expired, and let the actor perform other appropriate short-term work until another ambition can be selected. If progress is temporarily blocked, choose a prerequisite or another feasible task without silently discarding the ambition. An impossible or disallowed goal is reported accurately rather than forcing forbidden behavior.

Define each ambition's measurement explicitly. A hoard target counts actual retained diamonds in carried inventory and remembered owned storage when verified; transfers between them do not create new diamonds. A kill target counts confirmed qualifying kills attributable to that actor. A flower target counts verified qualifying planting outcomes, with a policy that prevents repeated placement at one spot from falsely manufacturing progress. Pick the appropriate measurement when the goal is created; do not switch between current holdings and lifetime acquisitions midway through the same goal. No permanent world-location matrix is needed for these counters and their concise evidence.

The 'what are you doing?' reply still reports the actual short-term task. When useful, the actor can connect it to its ambition, such as gathering supplies for its flower-planting goal. A question about its larger objective can report the saved long-term goal and progress. Mood may respond to success or setbacks, but a mood change does not reset the ambition or bypass its one-hour revision limit.

### Routine lifecycle

A routine is a complete local job, such as strip mining until an inventory target is met. It is not merely one block action. Claude selects the method and job parameters. The routine handles supported prerequisites and ordinary failures without model calls between steps. An exception outside its recovery scope returns useful evidence for a new decision. Work must not be abandoned at each checkpoint merely because another activity has a higher personality preference.

Every job has an explicit until condition and configurable observation checkpoints. A checkpoint checks surroundings in code and continues if nothing meaningful changed. Keep a hard deadline and a no-progress limit separate from that interval. The previously discussed 15-second checkpoint was an example, not an agreed universal default. Urgent threats and stop events must be processed promptly through local observations, not wait for a periodic checkpoint or an LLM response.

A repeated job-start delivery must not create duplicate work. Track request identity and a task ID. Preserve partial progress on interruption. Check the world and inventory again on resumption, because another player may have changed the target or the actor may have died. Do not blindly replay completed transfers or placements.

An accepted player request that interrupts a project normally suspends that project and records the new temporary task. Discard or replace the parent objective only through the configured owner/goal-change policy or an explicit intentional actor decision. A casual addressed request must not silently erase unfinished work. Administrative stop and resume are operator controls, separate from character persuasion.

| Task state | Meaning |
| --- | --- |
| queued | Validated and waiting for execution ownership |
| running | Actively pursuing the recorded goal |
| paused | Progress retained for an explicit interruption, including manual stop |
| blocked | Cannot proceed within its current policy or prerequisites |
| completed | Completion condition verified against observed results |
| failed | Recovery or execution limits exhausted |
| cancelled | Intentionally ended; requires a new explicit instruction to replace it |

## Shared routine catalogue

These names describe the intended interface, not already implemented APIs. All work presets can use the routines, subject to actual prerequisites and the same runtime rules.

| Routine | Parameters and behavior | Completion and return |
| --- | --- | --- |
| Exploration | Group-relative travel area, staple targets, optional resource needs, detour limits | Until condition or interruption; discoveries and actual inventory changes |
| Strip mining | Resource target, permitted region, mining pattern and return limits | Verified collected quantity or explicit bounded failure |
| Caving / spelunking | Cave entry, travel limits, resource targets, lighting and return reserves | Bounded cave exploration or return trigger, with resumable route/progress |
| Go home | Remembered home destination and navigation limits | Verified arrival or unresolved route obstruction |
| Prepare inventory | Target items and quantities, acquisition policy, effort limits | Required usable inventory actually held, or remaining deficits |
| Build | Schematic reference, origin and orientation, accepted design version | Target structure verified, or compact missing-material/placement obstruction |
| Decorate | Area, style/design references, target palette, effort or coverage limits | Completed improvements and covered locations, or need to prepare again |
| Talk | Addressed message or scheduled opportunity, current actor context | Grounded dialogue or silence; may request a goal change through orchestration |
| Inventory operation | Container/item reference, direction and quantity | Verified transfer and remaining inventory |
| Macro | Ordered supported operations, request identity and limits | Per-step outcomes; first failure or interruption and known partial execution |

Crafting, smelting and tool upgrades support these jobs. Organizer storage work and rail projects can compose the same routines. Rest or going to bed is a valid selected behavior for a lazy actor; do not force every idle character into productive construction.

### Exploration

Travel with the configured group using random-walk exploration biased toward reachable unvisited ground. Boid-style steering considers group movement and keeps actors from crowding one another. Select local destinations and use terrain-aware pathfinding to reach them. Avoid continually circling the same ground. Follow only configured group members, not arbitrary nearby strangers.

Maintain staple inventory targets while traveling. Wood and charcoal are examples. Obtain resources from passive animals when consistent with the actor's configured behavior, and use supported crafting prerequisites to improve tools when appropriate. A particular need, such as a flower for red dye, can be an additional target. Stop collecting at the target and reserve inventory capacity.

Observed points of interest can trigger bounded detours. Inspect a ruined portal or shipwreck, acquire reachable loot and mine useful valuables with the correct equipment, then resume group travel. Do not assume that a structure contains a chest or that unobserved inventories are known. Surface exploration remains shallow; it must not silently become deep caving. A group departure can interrupt a detour.

Resource decisions must use observed or remembered evidence. Do not give the actor a seed map or direct targets for unobserved underground ore. Configure the selected backend's search behavior to respect that boundary; collision/pathfinding data does not authorize omniscient resource acquisition. A bounded unsuccessful search should update what is known and return a useful obstacle.

### Strip mining and caving

Strip mining manages a whole pattern and its progress in code, including ordinary equipment and inventory handling. Storage trips may be composed into the job when the group rule permits. Claude need not select each tunnel branch. Baritone has relevant mining and tunneling processes; the exact branch pattern and preparation/return orchestration still need implementation and validation.

Caving follows reachable passages, including downward branches within its limits. Prefer unvisited passages. Darkness is a useful hint, not proof of an unvisited location; a visited dark passage and a new player-lit passage must both be handled correctly. Place torches as illumination becomes insufficient, mine useful resources and preserve a viable route back. The movement backend can keep the spatial working state it needs. Do not require a separate permanent world-location matrix in the actor's memory system.

Continuously apply the local combat or retreat policy. Keep usable inventory space for finds and essential supplies. Deposit or discard configured low-value surplus where supported, rather than dropping needed equipment to make room. Return before torch supply is exhausted, reserving enough for the actual journey. Apply appropriate return limits for other essential supplies and tool durability. Until conditions, maximum travel and no-progress limits must bound the job.

### Shared go-home navigation

Any job can invoke go-home. Store home as an ordinary remembered location with exact block coordinates. Include the world/server and dimension where needed to disambiguate it. Home and the group anchor are distinct. Previously traversed passages or useful waypoints can guide navigation; they are not immutable routes that must remain open.

Prototype Baritone's modified A* first. Navigation evaluates feasible actions and costs in full 3D, including block breaking with available tools and permitted placement. Prefer a usable passage when appropriate, but allow mining an ascending staircase if feasible. Plan long travel in segments and revalidate upcoming actions when terrain changes. A blocked cave exit must trigger replanning, not blind replay of a trail.

Exclude known lava and unsafe actions under the chosen movement policy. Avoid mining that exposes known adjacent liquids or unstable falling blocks. Hidden lava remains uncertain; reveal terrain gradually and reassess. Do not assume coordinates alone guarantee a route, unlimited tool durability or building blocks. If bounded replanning cannot find a feasible route, report that failure.

D* Lite is an alternative for a custom planner if the prototype shows an unmet need. It reuses search information when graph costs change, but still requires Minecraft-specific movement and digging rules. Baritone does not use D* Lite. Neither alternative has been validated in this project.

Go-home respects the actor's current participation mode. If it is committed to accompanying the group, explicitly change the activity to an intentional return before leaving that boundary, or regroup/report the supply problem when that change is not allowed. Once returning home is the active activity, the follow controller must not repeatedly pull it back toward departing players. Returning does not automatically restart the suspended cave job. Manual stop and local threat handling remain effective throughout navigation.

### Preparing and resource prerequisites

Prepare inventory is a reusable subroutine for every caller. Accept a target inventory, subtract usable items already held, and obtain only the remaining deficits. Handle tool and workstation requirements recursively using version-specific recipes. Needing redstone can require an iron pickaxe first, including collecting and smelting iron. A build's material demand is calculated from unfinished work, not the original full schematic after every interruption.

Choose acquisition methods consistent with the actor's aggressiveness and the orchestrator's plan. A timid actor gathers or crafts; a highly aggressive actor can threaten or attack for observed useful drops where game rules permit. Acquiring the target ends that acquisition behavior. Seeing a held tool is evidence; hidden player inventory is not. An unsuitable tool, unavailable resource, unreachable workstation or bounded failed search returns a precise deficit instead of an endless retry.

When preparation finishes, resume the caller with refreshed inventory. Construction can request preparation for missing materials. Decorating can request a palette and restock when necessary. Preparation does not bypass group following or the -10 no-player-attack rule.

### Decorating and other work

Decorating wanders within its permitted area looking for opportunities to improve it. It prepares materials, then places decorations and executes accepted decorative schematics. Flowers and blocks are supported targets; paintings require suitable entity-placement handling in the selected backend. Do not silently treat an unsupported painting as an ordinary solid block.

Claude can choose the style and create designs at meaningful decision opportunities. Code performs travel and supported placement, with no LLM call required for each flower. Retain completed improvements so the actor does not endlessly redo the same spot. Preserve existing builds and exact accepted schematic targets; decorative revisions are separate jobs or occur in an explicitly editable area. The artist is more likely to enter this routine, but every actor can use it.

Organizers remember category/container assignments and inspected storage. Repair an observed problem rather than repeatedly undoing a stable organization. Rail planners remember prospective station/build locations and an unfinished route, building reachable sections while accompanying the group. A billionaire's shelter and private storage support its hoard; it need not donate supplies or undertake communal work. These roles remain preferences over shared capabilities.

### Inventory macros

Support a single request such as depositing selected items and withdrawing supplies. Validate the action array before execution and execute its steps sequentially using the standalone handlers. Verify results locally. Stop at the first failed or interrupted step, return completed steps and the interruption index, and discard unexecuted work when stopped. Earlier actions are not rolled back. Do not rerun earlier successful transfers after partial failure.

## Schematics: unrestricted authoring and execution

All structure construction uses a schematic, regardless of actor role or structure size. Imported files and model-generated designs reach the same executor. Store the accepted design version, origin and orientation with the build job. Compare the world with that target, preserve progress and report actual missing materials or unreachable placements. Verify completed work instead of claiming success from a sequence of attempted placements.

Start by evaluating Sponge `.schem` import/export. Confirm which format versions the selected library actually supports before choosing the authoring version. Preserve exact block coordinates and block states, including orientation and component settings. Support the block-entity and entity data required by a design or explicitly report unsupported content. `.litematic` is an optional later import, not an initial requirement.

Claude must be able to author the complete schematic content. Use a lossless text representation of the supported schematic schema, serialized by code into the actual file. The serializer encodes the model's exact design; it does not invent geometry. Do not limit creation to a fixed menu of rooms and roofs or substitute a restricted building-operations language for full schematic authoring. Optional reusable examples must not limit arbitrary layouts.

The main generated workload is ordinary architecture and decoration, including houses or bridges and statues. Extremely complicated circuits will usually come from player-imported schematics. Still preserve sufficient fidelity for redstone mechanisms rather than hardcoding a decorative-only format. A syntactically valid file is not proof that a circuit works.

Create a schematic-authoring skill during implementation. It should explain the exact chosen schema and provide worked full-format examples with base schematic references. Load only relevant examples when designing, instead of putting the complete collection in every prompt. This handoff specifies that future skill; it does not claim the skill or example files already exist. Record Minecraft version and demonstrated behavior for references. Keep generated/unverified designs distinct from ones tested in-game.

Each actor can save its own generated schematics and favorite references. Permit player imports and an optional shared collection, with provenance and stable versions. Importing a design does not make another actor know who built it in-world. Reuse, export and sharing must retain the intended layout rather than regenerating it from a description.

Validate dimensions, palette/state references and the required data before starting a job. Keep malformed or unsupported designs out of execution and report useful errors. Survival execution must obtain materials and configure devices through player actions. Inventory contents in a file do not conjure items into a chest; required filter stacks in an item sorter need supported inventory operations. Preserve source data, while distinguishing transient simulation state from the structural target during verification. Never silently alter a circuit merely to make a placement comparison pass.

The construction backend must address support blocks and attachment dependencies. Required entity placement and container setup are additional execution obligations, not assumptions that a block-placement plugin handles everything. Begin with solid-block buildings, then prove additional block types and imported mechanisms against the chosen server version.

## Actor personality, relationships and interests

Store work preferences separately from aggressiveness and social memory. Work tendencies bias Claude's decisions at genuine opportunities. They do not remove access to any shared routine or reroll a committed job every checkpoint.

| Work preset | Typical preference |
| --- | --- |
| Builder | More likely to initiate a suitable schematic or accept complex construction; returns to unfinished projects |
| Explorer | Favors group exploration and points of interest, but can help build |
| Adventurer | Favors cave exploration and encounters, but can use the same construction tools |
| Organizer | Stable storage organization and repairs grounded in observed problems |
| Lazy | Comfort and minimal effort; rest is valid, and may ask others to do work |
| Artist | Decoration and visual improvements, with persistent covered-area memory |
| Train network planner | Connections between remembered builds and a resumable rail project |
| Billionaire | Hoards prized items, particularly diamonds, and favors its own stash over communal contribution |

Every preset can be timid or aggressive. At -10 the actor generally flees mobs and never hits a player. Enforce that prohibition in the worker for all action entry points, including macros. A persuasion success, player dislike or model instruction cannot override it. At +10 the actor can threaten or attack players for useful drops, subject to observed circumstances and server rules. Intermediate thresholds are configurable; aggression is not a universal bonus to obedience.

Mob-threat handling runs continuously in code during every routine. Appropriate actors engage nearby hostile threats; timid actors generally evade. Distinguish hostile mobs from passive resource animals. A chase ends when its purpose is met or its limits require stopping. If the needed item is dropped voluntarily, acquire it and end the resource confrontation. Recognize an opponent that the actor cannot handle. Avoid retreat/resume oscillations and endless pursuit. PvP and death-drop behavior depend on server configuration.

Each actor maintains its own bounded opinion of known players and other bots, keyed by stable identity rather than mutable display name. The same player can be liked by one actor and disliked by another. Opinions persist across reconnects and carry short reasons and remembered supporting events. Attribute events only when observed or clearly sourced. Deduplicate gifts and attacks so repeated observations do not repeatedly change a score.

Interpret events through personality. Builders value help with a project and resent sabotage. Organizers appreciate correctly sorted storage. Lazy actors value spared effort. Artists respond to care for their improvements. Rail planners value intact connections. Billionaires value diamond gifts and resent taking from their hoard. These are tunable examples, not identical weights for every actor.

Low opinion can trigger on-sight hostility for an actor whose aggression policy permits it, without a name mention. Use entry/exit thresholds and encounter cooldowns. Low opinion does not make every character violent. Preserve interrupted goals and the group boundary during hostility.

Give every actor individual likes and dislikes, saved when created rather than rerolled on every call. Examples include cheese, astronomy or Kyle MacLachlan. Interests can be nerdy or political and include a stance or a biographical anecdote such as a vacation in Sicily. Keep their strength and conversational style editable by the owner. Interests add flair without replacing actual task state.

Addressed conversation can change opinion. Shared enthusiasm can earn goodwill, while insults can cause resentment. Some actors enjoy disagreement. Interpret meaning rather than rewarding a topic keyword; repeating a flattering line must not farm goodwill. Apply bounded updates once per event. A bot can remember another actor's likes and dislikes and deliberately adopt an interest it learns from them. Record that change and its source; do not automatically synchronize taste profiles or overwrite an identity during retrieval.

## Favorite places, personal storage and temporary moods

Every actor can remember a favorite place, normally its home, and its private storage there. A lazy actor is more inclined to stay at that place and can decline an adventure. An adventurer is more inclined to be out exploring and returns to its favorite place when it wants to store its inventory or attend to its own base. These are preferences over activities, not separate capabilities. An explicit decision to stay home or return home takes precedence over the earlier assumption that every actor must always follow the players.

By default, deposits of items the actor intends to keep go only to its own remembered chest or chests at its favorite place. Do not silently choose an arbitrary nearby or communal chest as an overflow stash. If private storage is missing, inaccessible or full, preserve what is known and resolve that problem through an applicable task. Shared-project deliveries and organizer transfers must be intentional task actions, not accidental disclosure or relocation of the actor's personal hoard. Remember the actual chest coordinates in ordinary memory and recheck the world before using them.

Small repeated habits can grow from these remembered preferences, such as returning to a particular resting spot. Do not require another large personality matrix. Let the work preset and ordinary remembered preferences guide the choice, and retain commitments instead of rerolling participation at each movement tick.

Mood is a free-text string chosen by Claude, with a short reason tied to relevant remembered events. It is temporary emotional context, separate from the stable work preference and numeric aggressiveness. Persist the current mood and reason, and include them in the actor's prompt on subsequent decision turns. Do not constrain moods to an enum or add a numeric emotion meter as a prerequisite.

At a meaningful event or scheduled decision opportunity, Claude can retain or revise the mood using actual memories. An actor that has just died might become angry and remember its own death as the reason; finding diamonds might make it happy. Distinguish the actor's death from a player's death. It can then answer a named question such as 'how are you?' with its current mood and a grounded reason. Store the new mood and generate any dialogue in the same decision turn where practical, rather than calling the model again just to reread the mood.

Interpret mood through the individual personality. Happiness may make one actor less inclined to attack, while a highly aggressive actor may be happy because it killed a player. Do not hardcode 'happy means peaceful' or 'high aggression always means angry.' Mood can shape Claude's discretionary action choices and its interpretation of an argument, while the existing persuasion tool still owns its random draw. No additional LLM call is needed solely to turn an arbitrary mood word into a numeric modifier.

Mood does not alter the saved aggressiveness score or bypass runtime constraints. A -10 actor must still never hit a player. Ordinary mob survival responses remain local and must not wait for an emotional update. Carry mood across encounters and reconnects, but let later events and decisions change it; do not reset it on every message or assume a single bad event dictates the character forever.

## Ordinary per-actor memory

Use an ordinary persistent memory system for Claude, with concise notes and reliable retrieval. Do not build a permanent world-location matrix or an exhaustive voxel database as a prerequisite for character memory. A note containing exact coordinates is sufficient to remember a chest or house. The navigation backend can separately maintain its own working terrain map and route information; that is not the actor's semantic memory.

An actor remembers what it likes about others and what they said. It can remember a home or hidden stash, an interesting discovery and work it wants to return to. Remember the location of a billionaire's hidden diamond chest, not merely that it owns diamonds. Include world/server and dimension alongside coordinates where needed to distinguish identical positions. Revalidate the location or contents before acting on stale memories.

Separate firsthand observations from statements by a player or another bot. For example, remember that a player claimed a resource exists at some coordinates without reporting that claim as personally verified. An actor can record an unfinished intention such as returning to a ruined portal when it has the tool needed to harvest observed obsidian. Store the actual coordinates with that memory, rather than inventing them at recall time.

Persistent actor memory includes relationships and conversation recollections, past work and personal schematic favorites. Recent relevant notes are retrieved for Claude on demand. Remembered activity can prompt spontaneous self-talk: it may comment on an odd conversation or mention an earlier discovery with real coordinates. Recalling an event does not prove that its current world state is unchanged. Keep recent remark history and cooldowns to prevent endlessly retelling the same incident.

Memories are actor-local. Another actor does not automatically know a hidden stash, a private conversation or another bot's discoveries. Knowledge can spread through observed conversation or intentional sharing. A character can reveal something through its own dialogue, but the runtime must not silently distribute the owner's whole memory store to every other actor.

Machine-critical state still needs deterministic persistence outside free-form recollection. Use local SQLite or an equivalent simple store for task identity, checkpoints and persuasion outcomes. This does not require an elaborate memory engine. One persistent actor directory can hold ordinary memory notes, a small state database and exact schematic files. The final implementation may select the simplest storage mechanism that preserves these contracts.

| Stored record | Required information |
| --- | --- |
| Actor configuration | Stable identity, unique name, work tendencies, aggression, interests, style, group settings |
| Current mood | Free-text mood and reason, grounded in remembered events and available to future Claude prompts |
| Home preference | Favorite place and private chest coordinates, remembered habits and current home/group participation activity |
| Relationship | Other actor/player identity, score, event reasons and deduplication information |
| Ordinary memory | Content, source and useful retrieval context; coordinates when the remembered fact needs them |
| Goal and task | Current and suspended goals, completion conditions, status, progress, requester and design version |
| Long-term ambition | Description, measurement/target, verified progress, selected/last-replaced time and next permitted revision |
| Persuasion attempt | Actor/request identity, argument score, authoritative context, probability, draw and outcome |
| Schematic reference | File/version, creator, compatibility metadata, favorite flag and verification status |
| Routine state | Required preparation, useful checkpoints, route/visited information and covered decoration work |
| Dialogue state | Bounded conversational context, recent remarks, conversation identity and cooldowns |

Reconcile stored state with observed inventory and world state after restart. Refresh visible players before following. A lost tool is not still available because old state expected it. Persist stop state so restart does not bypass a manual stop. Do not replay completed macro steps, reroll persuasion or reset relationships on reconnect.

## Following the group

The companion controller runs independently of Claude while the actor is participating in the group's outing. Persist an explicit activity distinction between staying at home, accompanying the group and returning home. Claude chooses participation at appropriate decision opportunities; work presets bias that choice. A lazy actor staying home must not be treated as a failed companion when players leave. Track configured group members, with a designated anchor to resolve splits and an explicit way to reassign it. Boid-style exploration steering can use observed group positions and heading; it does not replace the anchor rule or follow strangers.

Use configurable inner and outer distance thresholds. Begin catching up outside the outer boundary and stop inside the inner boundary to avoid thrashing. Check task destinations as well as current distance, so ordinary jobs cannot deliberately travel outside their permitted area. Follow has priority over distant work and pursuit; preserve progress before handing movement ownership to it.

When the group settles near an interrupted job, revalidate it and resume if applicable. While accompanying the group, do not return to a distant building without an intentional activity change. If the anchor disconnects or becomes unreachable, try bounded recovery using the last known position, then wait and report. Do not invent current coordinates or teleport. Cross-dimension following requires explicit support and separate tests; it is not assumed for the initial release. Manual stop prevents following until resumed.

## Claude wakeups, dialogue and token use

Claude receives decision opportunities during normal play as well as exceptions. Use a configurable, staggered schedule for autonomous thinking, independent of more frequent local surroundings checks. The actor can mutter, select another goal or remain silent. A meaningful event can wake it sooner. Local routine execution continues while the model reasons unless an actual interruption requires pausing.

| Trigger | Treatment |
| --- | --- |
| Local checkpoint or routine step | Code checks and continues; no automatic model request |
| Addressed player message | Queue promptly for that actor, including during work or a confrontation |
| Whole-job completion | Verify outcome, emit one completion event, let Claude acknowledge and select the next goal |
| Exception requiring a new plan | Compact blocked-state evidence and relevant observations |
| Scheduled character opportunity | Bounded chance to think or mutter; silence is valid |
| Eligible bot conversation | Programmatic selection and addressing before any model call |
| Urgent mob threat or group movement | Local controllers act immediately; group catching-up applies to actors currently accompanying the group |

Provide the current short-term goal and relevant observations, together with a compact personality profile and retrieved relevant memories. Include the long-term ambition and verified progress, the saved mood and its reason, plus the opinion of the person involved. Do not stream the entire server log, schematic collection or raw world into every turn. Dialogue and its bounded relationship or mood update can be returned together. Retain enough recent context to converse without preserving an unbounded transcript in every prompt.

Require the actor's name in every player message that triggers a conversational reply, including direct messages and follow-ups. (Owner's addition, 2026-11-30: a person may also address every actor at once with the whole words "everyone" or "bots"; chat from another actor never counts as such a call.) No @ prefix is necessary. Match case-insensitively at name boundaries: Bob must not match Bobby. Give bots distinct names. A message naming several actors can reach those actors; ordinary unaddressed chat produces no replies or conversational model calls. The owner stop path is a separate runtime control.

Queue messages while actions run. Preserve sender and recipient identity, and deliver negotiation promptly enough to affect an ongoing confrontation. Ignore self-generated chat and deduplicate server echoes. Ordinary conversational messages from other bots follow name routing too; explicitly scheduled bot conversations use internal recipients instead. The name gate governs conversational processing, not observed world events or on-sight hostility.

Self-talk is occasional character dialogue, not a log of every block placed. Ground it in actual activity, a saved interest or an accurately remembered event. A stone shortage can provoke a complaint; a recalled conversation can inspire a remark. Let interests appear naturally without forcing a reference into every sentence. Dialogue must not fabricate a finished building or acquired diamonds. Remember recent remarks and apply varied cooldowns. Named player conversation takes priority over idle remarks.

For random bot conversations, a shared code scheduler checks available nearby pairs at configurable intervals. Only a successful probability check queues model work. Apply per-actor limits, pair cooldowns and an overall group budget so 20 bots do not create quadratic chatter. Skip actors in urgent danger, combat or manual pause. They need not stop work or move toward each other to chat.

Give each selected actor its own turn and relevant observations of the other; one LLM must not author both characters' responses in a single actor turn. Use a conversation ID and explicit recipient for scheduled turns, with no repeated name required in each sentence. Public dialogue echoes must not trigger another delivery or recruit uninvolved bots. Bound turns and duration; an actor may decline to reply. End on separation, an urgent need or an addressed player request, retaining only useful bounded context. Following continues throughout.

### Example actor loop

An actor explores, collects staples and upgrades a tool through local routines. An occasional Claude opportunity can produce a Sicily anecdote from its interests. A player then addresses it by name and requests a Sicilian-style house. The persuasion tool resolves acceptance. Any work preset can agree; a builder is more inclined toward the project, and a relevant interest can help.

On acceptance, Claude authors an exact small schematic and starts the shared builder. Preparation and construction proceed locally. After a verified completion event, Claude can tell the requester it is finished, then choose whether to explore again. If persuasion fails, Claude expresses an appropriate reaction. A highly aggressive actor that dislikes the topic may respond with hostility; a -10 actor can object but never hit the player. Accepted design and actual task state remain authoritative throughout.

## Persuasion: real randomness outside Claude

Expose a persuasion-roll tool for requests that try to persuade the actor to do something. Claude evaluates the argument and supplies only its argument-strength score from -10 to +10 as the persuasion decision input. A compelling appeal can score +10, neutral 0, and a counterproductive or insulting appeal -10. An ordinary question such as 'what are you doing?' is not automatically a task-acceptance roll.

Bind the call to the current recorded request and speaker through the harness. Preserve what was actually requested, including whether it is to start, stop or alter work. Code loads the actor's stored personality and relationship state and computes the acceptance probability. Do not accept model-authored personality coefficients, a probability, random seed or claimed outcome. The model's argument score is not the random draw.

The code calculation considers request effort and the current goal alongside work preference and actual relationship context. Interest alignment can contribute where represented in the understood request, without double counting the same affinity through the argument score. Interpret aggressiveness relative to the requested action; it is not a blanket obedience bonus. Implement the formula as a configurable pure policy function with bounded outputs. No numeric weights or exact probability formula were agreed in the design conversation; the implementing Claude may choose documented prototype weights and test their direction and limits.

Use a genuine programmatic random draw. Return the calculated probability, draw and unambiguous success or failure, and persist the inputs with request identity. A success binds acceptance: Claude proceeds with the recorded request and expresses agreement. It cannot disregard a successful result because it prefers to refuse. Runtime constraints and actual executability still apply. Manual stop or a -10 no-player-attack rule is not overridden by persuasion; record an ineligible request accurately instead of claiming a forbidden action succeeded.

Failure means the actor was not persuaded. Claude chooses its response in character. An aggressive actor may threaten or attack when permitted. A passive actor may leave; a neutral one can decline and choose something else. A lazy actor might go to bed. A billionaire can demand diamonds as a counteroffer. Failure neither forces a generic refusal nor automatically causes violence. Update the current goal if the actor actually starts another activity.

Use one stored roll per actor and unchanged request. Duplicate delivery, tool retries and reconnects return that outcome rather than drawing again. A materially changed argument or offer can create a distinct attempt; repeating the same words cannot farm rerolls. Remember pending counteroffers. A claimed diamond payment requires an observed inventory transfer; it cannot be manufactured by dialogue.

## Proposed interface and persistence contracts

Finalize concrete types during implementation, keeping these semantics. MCP tools operate in an actor-bound context; a session must not accidentally issue another actor's actions or read its private memories. A supervisor can route using stable IDs, but every worker verifies its own scope.

| Interface | Contract |
| --- | --- |
| Observe | Compact current inventory and relevant visible world state, with observation time and dimension |
| Read current goal | Current goal and suspended parents, with truthful activity descriptions |
| Read / propose ambition | Saved long-term goal and verified progress; actor-proposed replacement subject to the persisted one-hour minimum interval |
| Start task | Routine, validated parameters, until condition, execution limits and idempotency key; returns a task ID |
| Inspect task | State, useful progress, obstruction and completion evidence; available without requiring continuous polling |
| Pause / resume / cancel | Explicit state transitions preserving known partial progress and stop policy |
| Execute macro | Validated action array through the same handlers, with per-step evidence and interruption index |
| Persuasion roll | Strength score; request identity and personality resolved from runtime context; stable recorded result |
| Reply / self-talk | Recipient/context and text tied to the actor; normal echo deduplication |
| Retrieve / store memory | Actor-local ordinary recollections, with useful source information and exact coordinates when relevant |
| Import / save / inspect schematic | Stable reference and version, exact content and compatibility/verification metadata |
| Manual stop / resume control | Reliable operator path independent of a pending model response or long routine |

World actions return observed results. A mining action succeeds when the target drops are collected, not merely when the actor reaches the ore. A container transfer succeeds when contents show the change. Build completion requires checking the target rather than trusting attempted placements. Report unsupported content or missing prerequisites compactly.

Events need stable identity and intended recipient, with task or request correlation where applicable. Suppress duplicate completion notices, duplicate social updates and chat echoes. Handle conflicting stale decisions: before dispatching a delayed Claude action, recheck whether the actor is stopped, following or already completing a changed goal. A model response must not silently resume cancelled work.

MCP exposes tools but is not by itself the background event loop. The harness service must actually consume queued events and initiate or continue the correct Claude conversation. Prove that an addressed message reaches Claude while a long local job runs. Long jobs should not hold a model in a tool-call polling loop merely to remain active.

Persist critical state before reporting an acknowledged transition where losing it would duplicate work. Store accepted schematic versions and requester identity with build jobs. Save meaningful routine progress rather than every physics tick. On startup load configuration and stop state, reconnect, refresh observations, then reconcile resumable work. Runtime memory must remain usable even after Claude conversation compaction or reset.

## Implementation sequence and acceptance

The following phases are an implementation order, not a claim of completed software. Keep working autonomously on scaffolding and deterministic tests while live server details are pending. Ask the user only for information genuinely required for the next dependent live step.

| Phase | Build and prove |
| --- | --- |
| Foundation | Actor-bound configuration and persistent directory; worker lifecycle, manual stop, events and task state; join the chosen server and report inventory |
| Navigation experiment | Baritone go-home prototype against changed 3D terrain; record compatibility and client resource cost; compare Mineflayer execution before fixing the backend |
| Local execution | Movement arbitration and following; preparation, crafting prerequisites and inventory macros; resumable exploration/mining with no per-step model calls |
| Schematic execution | Import a small solid-block schematic and build with supplied materials; verify orientation, pause/resume and target comparison; then remove materials and prove preparation |
| Character orchestration | Separate Claude conversations, proper event delivery, name gating, truthful goals, personality profiles and genuine persuasion rolls |
| Full behaviors | Caving and go-home, decoration, ordinary persistent memory and recall-driven dialogue; authoring skill and exact model-generated schematics |
| Multi-actor scale | Scheduled conversations and budgets; isolation and restart behavior; measure approximately 20 actors and tune concurrent model calls |

The first navigation experiment must start below home elevation, block the original exit and demonstrate a feasible alternate return where mining an ascending staircase may be required. Change terrain during execution and introduce visible lava near a planned route. Confirm revalidation before entering known danger, segmented travel beyond the loaded area, and bounded failure when supplies or terrain make return infeasible. Report measurements and limitations; do not claim guaranteed escape.

Prove nested goals with house construction interrupted for wood and then hunger. Ask the actor by name what it is doing at each stage. Verify correct resumption after eating and truthful replies. Compare acquisition under different aggression values, including visible useful items held by another player or bot. Stop resource combat when items become obtainable or the purpose is met.

Build the same valid schematic with a builder and non-builder. Both imported and exact generated designs must work through the common executor, even for a tiny house. Compare activity preferences across decision opportunities without excluding anyone from construction. Verify current schema fidelity with direction-sensitive blocks. Test imported redstone and necessary inventory/entity setup separately from simple solid structures; generated validity alone must not be presented as functional circuit verification.

Explore with stocks below and above target; prove collection stops at target. Inspect a bounded ruined-portal or shipwreck detour and resume travel. Confirm surface exploration never silently enters a deep cave job. During caving, test a revisited dark passage and an unvisited lit passage, torch placement and useful inventory space. Low supplies must trigger a shared return before exhaustion. Test the same go-home routine from more than one caller and explicitly exercise a conflict with the group boundary.

Prepare the specified inventory without reacquiring what is already held. Exercise the redstone/iron-pickaxe prerequisite, including smelting. Interrupt a multi-step inventory macro and verify the reported completed steps, refreshed contents and no replay after restart. Test success and failure at the level of actual outcomes rather than attempted API calls.

For decoration, prepare a palette, apply a generated decorative schematic and supported individual decorations, then restock and resume without rearranging completed work. Preserve an existing exact build. Exercise paintings through the actual selected backend or clearly report them as unsupported until implemented. Confirm the artist chooses decoration more often while other roles remain able to do it.

Test name routing with Bob and Bobby, mixed case and several bots in the same chat. Unaddressed chat must create no conversational requests. Each follow-up still requires the name. Named negotiations must arrive during construction and combat. Self-talk must not trigger a self-reply loop or a chorus. A response to 'what are you doing?' must match runtime state.

Use controlled random draws for persuasion tests, leaving production randomness in code. Check score bounds, authoritative trait loading, probability bounds and intended effects of opinion and request context. Verify binding success, character-dependent failure and a billionaire counteroffer with an actual observed payment. Repeated calls and reconnects must preserve the roll. A -10 actor must never hit a player after either result, including on a direct attack instruction or strongly negative opinion.

Prove independent relationships by giving different actors the same event. Persist opinions and tastes across restart, including a deliberately adopted interest. Repeated observations and flattery must not generate unlimited opinion gains. On-sight hostility must respect aggression thresholds and cooldowns without requiring a conversational name mention.

Remember a hidden chest at real coordinates, restart the owner and retrieve it. Also test a changed chest location or contents, and distinguish an observed portal from a player's claim about one. Retrieve a past conversation for optional muttering without inventing its wording or coordinates. Another actor must not gain the owner's stash memory until it learns it through an actual interaction. Resetting a Claude session must not erase these memories or critical task state.

Test a lazy actor choosing to stay home as players leave and an adventurer choosing to accompany them. Verify that the local follow controller activates only for the participating actor and that an intentional return home is not cancelled by catch-up logic. With inventory nearly full, offer a nearer communal chest and confirm that personal-stash logic uses the remembered favorite-place storage instead. Exercise missing or full private storage without silently moving the hoard elsewhere.

Test Claude choosing an anger mood after its actor's recorded death and a happy mood after finding diamonds. The next named 'how are you?' exchange must receive that saved mood and reason, including after reconnect. Also test a highly aggressive actor happy after a permitted player kill: happiness must not force a peaceful interpretation. Verify mood can change on later decisions without changing the underlying aggression score, bypassing the timid endpoint or requiring model calls at every local checkpoint.

Test a long-term ambition across several different routines and a restart. Progress must reflect verified outcomes without a model call for every increment. Move diamonds between owned containers and inventory and confirm the hoard count is not duplicated; check confirmed-kill attribution and duplicate planting outcomes under their declared measurements. Attempt to replace the ambition before one hour has elapsed, reconnect and retry, then advance the test clock past eligibility. The revision guard must remain effective without blocking progress updates, completion or ordinary short-term task changes. A complete or blocked ambition must not cause an infinite work loop or bypass an execution restriction.

For the interest-driven house example, let an actor remark about Sicily, receive an addressed relevant request, resolve persuasion and author a full small schematic. Complete preparation and building in code, then deliver exactly one verified completion event and a requester-aware reply. Both a builder and a willing explorer can perform the job. Compare reactions to a disliked topic without violating the timid endpoint.

For scheduled bot conversations, only the eligible selected pair participates. Failed probability checks create no conversational calls. Verify per-pair cooldowns, global budgets and bounded turns. Public echoes must not create extra turns, and a player request or urgent need must interrupt casual conversation without disabling following.

With character wakeups disabled for execution tests, whole local jobs must run without repeated model requests; completion can still emit a queued event. With normal wakeups enabled, prove scheduled character opportunities and whole-job completion both reach the correct actor. Measure input/output tokens and cache behavior, along with chat latency and backlog, at the 20-actor target. Keep model dispatch bounded when many completions arrive together. Manual stop must work while Claude is slow or unavailable, and restart must not silently unlock it.

## Decisions for the implementing Claude

The following distinguishes missing user/environment facts from reversible engineering choices. Do not treat every tunable value as requiring another product-design conversation.

| Decision | How to proceed |
| --- | --- |
| Edition, exact server version and mods | Confirm before dependency pinning and live validation; keep the agreed Java/survival assumption explicit |
| Server address and actor authentication | Obtain the required real configuration; never invent credentials or assume offline mode |
| PvP and death drops | Detect or confirm the relevant rules before validating aggressive acquisition |
| Execution backend | Prototype Baritone navigation first and evaluate whole jobs; document the final choice and actual limitations |
| Schematic version and serializer | Select a version supported by the chosen library; verify full-format round trips and preserve source data |
| Ordinary memory storage | Use a simple persistent per-actor system; no permanent world-location matrix; keep deterministic checkpoints separately |
| Activity and timing parameters | Supply documented configurable prototype defaults; tune with controlled tests and 20-actor measurements |
| Long-term ambition | Use the agreed default minimum of one hour between actor-initiated replacements; define each selected target's measurement and update progress from evidence |
| Persuasion formula and social weights | Implement a bounded configurable policy, label prototype weights and test behavior; no exact formula was approved |
| Group settings and home | Configure group members, anchor reassignment, favorite/home storage and distance thresholds; distinguish home stays from active group participation |
| Build fixtures and authoring examples | Start with a small imported solid structure, then exact generated designs and version-matched reference fixtures |
| Voice, dashboard and cross-dimension travel | In-game text and readable logs are initial scope; these extensions need separate support and should not block core implementation |

Keep runtime configuration readable. Document the chosen defaults and distinguish tuning from user-agreed invariants. Provide startup instructions for one actor and a multi-actor example after implementation. Include reproducible validation evidence and a candid account of unsupported content. This handoff authorizes the development work; it does not claim accounts, fixtures or a running game server have been supplied.

## Primary references and candidate libraries

[Claude Code MCP documentation](https://code.claude.com/docs/en/mcp) explains the harness/tool connection. [Claude Agent SDK sessions](https://code.claude.com/docs/en/agent-sdk/sessions) describes separate conversation persistence. [System-prompt configuration](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts) documents common-prompt cache reuse, and [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) explains exact-prefix requirements. Caching is an optimization to measure, not a substitute for bounded context.

[Mineflayer](https://github.com/PrismarineJS/mineflayer) is the headless JavaScript bot candidate. [Pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder), [CollectBlock](https://github.com/PrismarineJS/mineflayer-collectblock) and [StateMachine](https://github.com/PrismarineJS/mineflayer-statemachine) provide navigation, collection and behavior-composition components. CollectBlock is not a complete strip-mining expedition; project-level job controllers remain necessary.

[Baritone](https://github.com/cabaletta/baritone) exposes client-side automation and a Java API. Its [usage guide](https://github.com/cabaletta/baritone/blob/1.21.4/USAGE.md) describes mining and tunneling. Its [pathfinding features](https://github.com/cabaletta/baritone/blob/1.21.4/FEATURES.md) describe modified A* and segmented calculation; the [settings source](https://github.com/cabaletta/baritone/blob/1.21.4/src/api/java/baritone/api/Settings.java) documents movement-cost verification and replanning. The cited branch is research context, not the selected project Minecraft version.

[D* Lite, Koenig and Likhachev](https://idm-lab.org/bib/abstracts/papers/aaai02b.pdf) is the primary alternative-planning reference. [AltoClef](https://github.com/gaucho-matrero/altoclef) demonstrates resource prerequisite resolution and autonomous task chains; its original repository is archived and targets an older version. Study or evaluate it deliberately rather than assuming modern compatibility.

[Sponge Schematic Specification](https://github.com/SpongePowered/Schematic-Specification) defines the full format; its [version 3 specification](https://github.com/SpongePowered/Schematic-Specification/blob/master/versions/schematic-3.md) documents block/state and additional data. [Prismarine Schematic](https://github.com/PrismarineJS/prismarine-schematic) is a reader/writer candidate. [Mineflayer Schem](https://github.com/AnonymoDGH/mineflayer-schem) is a construction-plugin candidate requiring version tests. [Mineflayer Builder](https://github.com/PrismarineJS/mineflayer-builder) describes itself as unfinished and must not be treated as a ready-made solution.
