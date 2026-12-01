# Task list

Work this list from top to bottom. Check items off when they are verified on the live server, not when they are attempted. Product behavior comes from `docs/projectplan.md`, engineering standards from `CLAUDE.md`, and evidence goes in `docs/validation.md`.

**Order agreed with the owner (2026-11-29):** build the tools and routines, pilot one live bot by hand until they work, and only then build the autonomous bot. No mock worlds unless asked.

Legend: `[ ]` open · `[x]` done and verified live · `[~]` built, not yet verified live · `[!]` blocked

## 0. Setup
- [x] Git repository, `.gitignore`, `docs/projectplan.md`, README
- [x] Probe the server: Paper 26.3, offline mode, sleep proxy
- [x] 26.3 support through pinned upstream PR commits (`docs/backend-decision.md`)
- [x] Roster of 20 characters with backstories, likes and dislikes (`config/actors.json`)

## 1. Runtime core
- [x] Per-actor config, persistent directory and SQLite state
- [x] Task lifecycle with goal stack: idempotent start, interrupt and automatic resume, child tasks for prerequisites
- [x] Manual stop and resume through the CLI, independent of any model; persisted
- [x] Movement arbiter (one owner of the body, priority preemption)
- [x] Tool registry behind a local control API and CLI
- [~] Event log with deduplication; name-gated chat routing; operator chat commands (`!stop Name`)
- [~] Hunger controller (eats when food is low; needs food in the inventory to verify)
- [x] Death handling (pause, respawn, revalidate)
- [x] Reconnect with backoff; tasks pause on disconnect and resume after
- [x] Pause and cancel tools; restart with a task in progress

## 2. Routines and tools piloted live
- [x] `go_to` (position, x/z, player, home), long trips in legs, wooden doors
- [x] `gather` (natural blocks only, buried common terrain, branching trees, drop collection)
- [x] `craft` and `prepare` (recursive prerequisites: ingredients, table, the tool a block needs)
- [x] `hunt` and the hunger controller (kills wild animals, eats, health regenerates)
- [x] `explore` (legs, avoids water, stops when it sees its target)
- [x] `shelter` by digging in and sealing; automatic at dusk, with the interrupted task resuming at dawn
- [x] `build` from a schematic: site clearing, materials from what is still missing, door facing set and verified, completion verified block by block
- [x] `give`, `pick_up`, `follow`, and `fight` refusals between two actors
- [x] `macro` (stops at the first failed step and reports finished steps)
- [x] `survey`, `find_site`, `schematics` tools; a setting line in every observation
- [x] Build protection, and the per-character rule for who may damage builds
- [x] Chat between actors with name gating
- [x] `shelter` indoors behind a closed door (two actors, in a hut the actors built)
- [x] `save_schematic`: two actor-authored designs saved, one built; a malformed design rejected
- [~] `sleep` (reaches beds; every bed tried was occupied by a villager)
- [~] `smelt`, `transfer`: built, never run live. `strip_mine`: ran once, did not reach ore
- [~] Threat controller: fleeing verified; winning a fight unverified
- [~] Operator chat commands (`!stop Name`): built, never run live

## 3. Still to build
- [x] The town of Wellside, about x -288..-235, z -16..17 (y 87 to 90): a well, six houses (one cherry, one patchwork, four stone), each claimed by one actor with a storage chest inside, and six wheat plots
- [x] Food that does not need killing: `farm` lays out, tills and sows a wheat plot (verified live for six actors); harvest, re-sowing and bread verified (Tansy, Pemberton)
- [~] Travel keeps out of caves (daylight-weighted steps): built, effect on deaths not yet measured
- [ ] Fleeing from archers: an actor shot by a skeleton in the open took five hits while "fleeing"; it needs to break line of sight or close in
- [~] Replanting a felled trunk: built; `gather` now fells the whole tree and waits under the leaves for saplings (the wait has not yet been seen to run: the trees cut so far had no trunk on soil)
- [x] Finding trees: `explore` with find spots them up to 128 blocks off, by their foliage when house timber is nearer, and walks to them (verified: oak and acacia about 190 blocks north of the first village)
- [~] Wood supply near the town: a nursery of ten saplings (acacia, oak, cherry) planted around x -300, z 28 on 2026-11-30; not yet grown or cut
- [x] Respawn in the town: wool pooled from three actors, a bed crafted, set down inside Barnaby's hut by `sleep` and claimed ("Respawn point set"). The other five have no bed yet
- [x] Jobs look in the actor's own chest before gathering or crafting; `fetch {}` looks inside (verified: four saplings found in Tansy's chest)
- [x] Water for wheat: `water_plot` pours a bucketful into a one-square hole in the plot's walking strip (verified: still water at -230, 93, 17 in Barnaby's plot, 15 of 15 cells in reach). It pours from the strip, in line with the hole, and scoops up anything spilt on top
- [x] `water_pool`: a two-by-two pool that refills itself, two bucketfuls on opposite corners (verified: Barnaby's pool at -287, 88, -15, both buckets filled in one trip). `water_plot` makes one first only when no lake, pond or pool is within 40 blocks
- [x] Mining that survives its tools: `strip_mine` plans the trip by pickaxe wear (`src/routines/supplies.ts`), makes replacement stone pickaxes underground, makes the iron pickaxe at the bottom for deep ores, takes every ore the tunnel uncovers, turns back with the way out in reserve, and walks clear of buildings before it opens a shaft. Verified: 6 raw iron from y 16 (Brunhilde); y -56 reached with two pickaxes replaced on the way and an iron one made at the bottom, 2 diamonds, 1 raw gold and 23 raw copper brought up and put in the workshop chest (Thrupp)
- [~] Torches in the mine, the take-every-ore rule and the wear plan went in after Thrupp's run and have not been seen on a full trip. Redstone and coal have not been brought up by `strip_mine` yet (coal has been gathered from the surface)
- [~] `spelunk`: plans by torches (one every eight blocks, none means no trip). Its one live run ended in 20 seconds with a creeper killing a timid actor; the sprint-away added since is untested
- [~] Roads (`road`), flowers (`plant_flowers`), and the rail station, flower bed, bench and gate designs: built, not yet seen to complete. Orsolya (road and rail planner) and the artists Wendeline and Mirabel joined on 2026-11-30; Tansy has the artist's job too
- [x] Level roads: `road` works out a smooth line (the middle height of each stretch, at most one block up or down per square), cuts bumps and fills dips of up to three blocks, then surfaces it. Verified from the well to the workshop: 23 squares laid on top of 37 already there, 1 block cut, 4 filled, eight single steps from y 87 to y 85
- [x] Town pantry: a starving actor first takes food from the shared chests (`get_food`), and jobs take materials from them too (coal for torches, iron for a bucket). Built; nothing edible has been put in the chest yet, so it has not been seen to feed anyone
- [x] Cattle: the pen is at -235, 85, -65 (`animal-pen`, 24 blocks verified). `lead_animals` baits the animals with wheat, walks them in legs, goes back for strays, gathers them in front of the gate, walks straight in to the far end, then leaves empty-handed and shuts the gate. Verified three times by Barnaby, the last "2 cows are in the pen at -235,85,-65 and the gate is shut". `breed` feeds the pair over the wall from outside, so the gate stays shut: "a young cow was born: 3 in the pen now" (fed 2, five seconds). `from_pen: true` opens the gates of an enclosure the animals are kept in: Yarrow drew two cows out of the first village's pen with no server trouble, then died to a drowned at the river
- [~] `cull_pen` counts from outside and opens the gate only when there is a surplus to take (an earlier version walked in to find nothing to do, and both cows slipped out). It has not yet run with a surplus
- [x] Fighting kit (`src/gear.ts`): every actor is told each turn what it wields and wears, what it can make right now and what the next step up needs, counted against its pack and the chests it has looked in. Ladder: sword of wood, stone, copper, iron, diamond; armour of leather, copper, iron, diamond. `gear_up` makes whatever the materials allow and puts it on; armour that comes into the pack is put on by a local reflex; better kit gives more nerve in the threat reflex (flee at health 10, 8 or 6 by armour; a pair is faced only with a real sword and ten armour points). Verified: Barnaby made a diamond sword from the shared chest, then smelted five copper, made a copper helmet and wore it ("now diamond sword; armour 2 of 20 (copper helmet)")
- [x] Swords are drawn in a fight. The pattern that ranked weapons never matched, so until 2026-11-30 every actor fought with whatever was in its hand
- [x] Smelting uses a short fuel supply for part of the batch rather than refusing it all, the planner gathers enough logs for the whole batch, and a furnace holding someone else's fuel or input is cleared first (it used to refuse with "destination full")
- [ ] Fighting kit still to do: netherite (smithing table, template, ingot) and enchanting are named to the actors but are not jobs; shields are not used; nothing shares scarce materials out, so the first actor to run `gear_up` takes the diamonds; no trees stand within 48 blocks of the workshop, so furnace fuel has to come from coal or from farther off
- [x] Livestock: `hunt` leaves alone any animal in or within 32 blocks of the town (worked out from homes, works and plots), any animal walking beside someone, and any beside a build; a starving actor that is leading or breeding animals does not break off to hunt or fetch food. Seen in four actors' logs: "the 5 in sight are in the town, where animals are livestock and are not hunted". Added after one actor ate three cows the owner had brought to town
- [x] Nothing about this world is configured: the town's extent, its heart (the middle of the homes and main works) and the positions of its workshop, pool, pen and shared chest are learned from what actors build and claim, and given to each actor every turn. Roles and personas name places, never coordinates; `config/actors.json` keeps only the town's name
- [x] Fresh start and moving servers: `scripts/fresh-start.mjs [x y z]` moves everything the actors learned about a world to `data-archive/<time>/` and can seed where the town is to grow. Used on 2026-11-30: the sixteen running actors were given new names (new players, empty pockets), the old data archived, and a town centre seeded at the village at -137, 81, 17; the operator account teleported all sixteen there ("Teleported Solveig to -136.5, 81, 17.5" and fifteen more)
- [x] Standing duties: each actor has a short list of jobs in `config/actors.json` that it starts by itself, in turn, whenever it has had nothing to do for twenty seconds; a duty is rested eight minutes after it is done and fifteen after it blocks. Before any duty an actor short of the basics gets them, and one outside the town walks home. Seen: "nothing to do: starting standing duty tidy", "nothing to do and the basic kit is short (...): getting it first", "nothing to do and 151 blocks from the town: walking home"
- [x] The basics: a sword, a pickaxe, an axe, a shovel, eight torches and food. `gear_up` makes them (stone where there is stone, wood otherwise) and goes to find trees when no wood is to hand. Seen: Pemberton went from nothing to "stone sword, stone pickaxe, no axe, stone shovel" with torches in two runs
- [x] Walking is the normal pace. Sprinting and the jumps that go with it took Barnaby from 17 food to 0 in under four minutes of ordinary work; sprinting is kept for running from danger
- [~] `tidy`: clears small clumps of loose cobblestone, deepslate and earth, bare trunks, and stone set into soil, and fills pits up to two deep, on ground open to the sky inside the town; leaves kept ground, roads, big walls and anything touching something made. A first run found 26 loose blocks and 93 pits within 40 blocks; Barnaby cleared the earth (20 dirt collected) but had no pickaxe for the stone. Not yet seen to finish a part of the town
- [x] The town's ground and living trees are left alone: the route planner digs or bridges inside the town only as a last resort, gathering takes earth, stone and wood outside it, and only bare leftover trunks are cut inside. A torch no longer makes the ground round it count as a build (that had ruled out nearly every tree)
- [~] Roads: the grade follows the straight line between the ends, steps one block at a time and cuts up to six deep through a rise (tested); `road {relay: true}` lays every recorded road again; roads record where they end. Not yet run live
- [~] `town_build`: builds the next thing the town lacks on level free ground near its heart. Not yet seen to finish a build
- [x] A voice per actor (`style` in `config/actors.json`): reviewer, pirate, wrestler, radio operator, Gen Z and so on. Seen in chat on the first turn after the change
- [x] Self-sufficiency: actors are told never to ask for food, wood, stone or tools, only for what is rare; every actor tends a crop plot as its first duty
- [x] Nothing holds a worker's one thread: looks at the world are remembered, bounded by a 25 ms slice per turn of the event loop, and handed back between slices where a job needs the full answer; a watchdog logs "MAIN THREAD HELD for N ms (while: job)" for any hold over 400 ms. Before this, planning a craft in a village froze each worker for up to 69 seconds and the server dropped it about once a minute
- [x] A block index fed by events (`src/backend/block-index.ts`): chunk columns are read a few milliseconds at a time as they load, block changes keep the index current, and a search reads it instead of scanning the world. Bulk terrain and the first seconds after joining still use the world search. Each connection checks the index once against the world search: four actors logged "0 index entries not really there, 0 of N interior blocks missing from the index: sound and complete"
- [x] What is protected: the town, as a place the actors know (its learned bounds), and anywhere else the ground within four blocks of something that is plainly someone's (`claimsGround` in `src/gamedata.ts`: planks, doors, glass, beds, chests and the like). Torches, loose cobblestone, ladders, furnaces and crafting tables claim nothing. Before this any placed block did, and ten mine jobs were refused with "found no untouched ground within 60 blocks to open a mine on" beside the miners' own torches
- [x] The town's shared mine (`strip_mine {shared: true}`, register `data/town-mines.json`): the first actor cuts walkable stairs (one down per step forward, bridging caves with its own rubble, turning aside from water) and records them; unfinished stairs are carried on by whoever comes next; everyone after walks down a stretch at a time and takes the next branch tunnel off the gallery. Opened on 2026-12-01 at -151, 92, 103 down to y 16 ("opened the town's mine for y 16"), 22 branches worked in the first hour, yielding iron, copper, coal and lapis
- [x] `armour_up`: iron put by, then trips to the shared mine, each ending with smelting, `gear_up` (armour before a better sword; copper where iron is short) and a delivery of spares. Seen: first iron helmets and full copper sets within an hour of the mine opening
- [x] `deliver`, the lumber duty and the tool stock: spare wood, stone, ores and second-best tools go to the storehouse chest; an actor that woke with nothing took a stone pickaxe from it
- [x] Reflex loops are guarded: an exception in one pass used to end hunger, duties and the answer to danger for the rest of the run, silently
- [x] The server's own account of each death is logged ("cause of death: X drowned", "froze to death", "hit the ground too hard", "was slain by Zombie", "was blown up by Creeper"), and reflexes answer the causes found: swim up when short of breath, never route through water over the head or onto powder snow, drops of four at most, no fighting without a weapon, go back for what was dropped
- [x] Ways out of traps actors had sat in for an hour or more: take up a work block left in a doorway, lift and replace one piece of low wall or fence, dig down through one's own pillar, cut steps up to daylight when buried; a job the model paused and forgot is resumed; work blocks are never set down beside a door
- [x] `harvest_fields`, `settle`, `road {join: true}`, in-town siting of small pieces, hay bales for bread, a roster of who is in iron and a plan line every turn
- [x] Daylight: a pass of the keep-day script counts only when the server answered, and a missed one is retried within a minute
- [x] Night of 2026-12-01, nine actors at the village. What was found to hold them back, and what now stands in the code:
  - The route planner's limit is clock time, and at a fifth of each tick four seconds was under one second of search: walks gave up with "took too long to decide". Now twelve seconds; standing still while a route is worked out is no longer taken for a stall
  - On the mine's stairs the dark is the way: the stairs switch off the planner's dislike of dark steps as they are stepped onto (most descents had been failing)
  - A walk that stalls resets the route follower (it can wait for ever on a dig the server never answered), and the stall report says what the follower was doing. `body` is an operator tool for an actor that will not move
  - Deaths: no jumps across gaps; a leap off a height only under open sky and in good health; long walks and exploring legs steer round a sheer drop on the line ahead (one ravine on the way to the woods had killed six times in an hour); someone on the surface does not go down a cave for what shows in its walls; lost below ground is acted on within ninety seconds; no going back for drops to a place that killed by itself; a branch that breaks into a cave is walled up
  - The woods are a learned place (`data/town-woods.json`): trees found outside the town are noted and an actor that needs wood walks there first. A stand where an actor died is shunned
  - The kit comes before the walk home, a pickaxe the pack can make is made on the spot, a carried log makes the planks for a crafting table, and what the store holds counts as within reach when a recipe is chosen
  - Iron is kept for the armour until every piece is iron (ingots were going on swords, shovels and axes)
  - Town workers take iron from the store (`armour_up {mine: false}`); one actor is the woodcutter and toolmaker; the model is told to leave standing duties to run
  - The wall goes round what lies together (a plot dug far out does not stretch the town), follows the true top of each column, starts by the builder and makes more wall pieces as it runs out. Seen laying: about a hundred pieces by two actors in forty minutes
- [x] After the owner's review on 2026-12-01: reflexes are separate event-fed consumers; block searches answer from the index and never fall back to a world search in one go (log searches had held the thread for ten minutes in an afternoon and made the tree test give up, so actors saw no trees among trees); column tops are remembered and dropped on block events; surveys read the index; a person's chat ends the pause between turns and goes first; slow work names itself in the log. Measured live with nine actors: the worst hold fell from 28 to 57 seconds to under one second
- [x] The owner's rules of 2026-12-01 in code: nothing set down on the surface to get somewhere and deep water swum; common things not asked for (the say tool refuses); persuasion easier (an even request succeeds seven times in ten) and binding (the roll starts the job); the cobblestone square house removed; homes are wooden and `settle` is first in every actor's duties; the town keeps the trees within twelve blocks of its works, not every tree for 48 blocks (526 logs of living trees stood around the storehouse and none could be felled)
- [ ] Still holding the thread, 150 to 950 ms at a time: the town view (read by `status` and the duty reflex), the survey behind `observe`, bulk-terrain searches within 32 blocks, and joining the server. Not yet seen live: a reply to a person within seconds, a persuasion that starts its job, the say tool refusing an ask, a home built by `settle`
- [ ] The designs are small flat-roofed boxes: the builder cannot place a block facing a given way (stairs, doors on any side, trapdoors), which is what better-looking houses need
- [ ] Still wrong after that night: deaths (about fifteen an hour among nine actors; every one loses the kit, and iron worn is iron lost), food (most actors cannot regenerate), wood near the village (the town keeps its trees and the nearest stands are dangerous), and the storehouse chest, which some actors cannot reach. Nobody finished a set of iron; no diamond
- [ ] The machine is the limit at sixteen actors: on 2026-11-30 the CPU sat at 100% of 12 threads with 0.5 GB of 16 GB free, each worker taking a third to half a core. With the index, the planner memo, a third of each tick for the route planner and five chunks of view, a three-minute reading showed no disconnects, 49 holds of the thread (median 562 ms, worst 3.8 s) and 8 slow searches of bulk terrain. Fewer actors or a bigger machine would remove the rest; so would finding what each worker spends its CPU on (not profiled yet)
- [~] First forty minutes of the fresh town: thirteen of sixteen actors made themselves a sword and tools from nothing, one lamp-post was built by `town_build` ("lamp-post is complete at -207,93,10: all 4 blocks verified in place", 70 blocks from the centre, which is farther than intended), nobody has a home or a bed yet, and several died and walked back from the world spawn
- [ ] Still to prove on the fresh town: tidy to a clean result, a road relay, a town_build, a calf, and that the watchdog stays quiet. The server also dropped every connection several times on 2026-11-30 for reasons not established; some of those may have been frozen workers
- [ ] Larger designs (automated farms and the like): the build executor cannot yet place a block facing a given way, which hoppers, observers, pistons and stairs need. Designs fetched from elsewhere would have to be converted to the project's format
- [ ] An actor standing on a composter beside a chest and crafting table could not walk anywhere until its worker restarted (Yarrow at -44, 73, -102). Not reproduced; `lead_animals` now reports "could not get any nearer the pen" after six tries without moving instead of waiting it out
- [x] Four more actors with town jobs joined on 2026-11-30: Bixby (farmer and cook), Yarrow (hunter and herdsman), Gusto (builder), Ignatz (second miner). Sixteen in all
- [~] Town safety, the road planner's job: `light_up {town: true}` finds every spot with no light within reach and sets a torch there (seen: 79 dark spots found, 4 torches set, 75 left for want of torches); `town_wall` rings the town with wall and a gate in each side (not yet run)
- [x] Doors and gates: an open gate is walked through, a walk that fails with a closed door or gate within arm's reach opens it by hand and tries again, and whatever the actor opened is shut once it is through. Seen in the logs of four actors: "shut in: opened 2 doors or gates by hand and set off again". Shutting behind has not been checked block by block
- [x] A bot waking on a village roof could not get down: drops of up to five blocks are now ordinary, and a longer one is taken when it is the only way and health allows
- [x] Six chunks of view per actor (was twelve). The server went down three times on 2026-11-30 (14:44 with nine actors, 16:00 with twelve, 16:58 with sixteen; the last as a freeze, every client timing out together). The cause is not known from this side; the owner has said it is acceptable
- [x] Flowers: `plant_flowers` seen once ("planted 1 flower", Tansy, by the well)
- [ ] Food remains the weak point: most actors sit at health 10 or less with food 0, which is what turns one skeleton into a death. Only one plot is watered so far
- [ ] An operator-piloted task is cancelled by the actor's own model within seconds; piloting needs the actor left out of the thinking loop. A "hands off" flag would be cleaner
- [x] Shelter in any building: a room is told from a porch by how far the roof runs (built after two actors died at the first village with houses all round; four actors seen going indoors in town the same night; not yet seen at a village house)
- [x] Town buildings: seven more designs (workshop, storehouse, round hut, long house, courtyard house, lamp post, watch cairn), a shared record of what stands, and the missing ones listed to every actor each turn
- [x] The workshop (crafting table, two furnaces, shared chest at -252, 87, -44) at -256, 87, -45: built by Brunhilde on 2026-11-30, every block verified
- [~] Felling whole trees: a log above arm's reach is taken from a pillar of carried dirt, which is dug away again; a half-felled trunk now counts as a tree (the leftover tops near town are found again). The climb itself has not been seen to run
- [~] Kit: a carried crafting table is set down for a craft and taken along again; with none in reach one is made from four carried planks; torches fall back to charcoal. `light_up` sets torches around the actor. Built; the torch chain has not completed live (first try: no stone in view at the well; second: the workshop furnace could not be reached, since fixed)
- [~] `spelunk`: takes ore in plain view in caves and cliffs, sets torches, returns to its start. Built, never run
- [~] Town jobs (`role` in the roster): Hobnail is the miner, Quillon and Thrupp the cave explorers. All three joined on 2026-11-30 and were sent to Wellside; no ore brought back yet
- [ ] The storehouse, the watch cairn and six lamp posts (listed to every actor as lacking); houses of the new designs
- [ ] `give` throws where the receiver stood when the walk began; a receiver who keeps walking leaves the items behind
- [x] One wheat plot per actor: shared plot register
- [ ] Recover dropped items after a death
- [x] Restart workers one at a time (the server sleeps when empty and throttles joins)
- [ ] Stagger first logins when many actors start together
- [ ] Facing for stairs and other oriented blocks; chest contents; rotation of a design
- [ ] Real Sponge `.schem` import and export (designs are stored as the JSON text format for now)
- [ ] Follow as a standing controller with home stay, accompanying and returning home
- [ ] Personal storage rules; `set_home` use from other routines
- [ ] Caving, decorating, farming, armour

## 4. Autonomous actor
- [x] Per-actor MCP server over the same tool registry (operator controls hidden)
- [x] Harness: an event loop that wakes an actor's own Claude conversation on addressed chat, finished jobs, death, threats, hunger and a scheduled quiet moment, while jobs keep running. Claude Code CLI behind a `ModelHarness` interface
- [x] Bounded model concurrency, staggered scheduled turns, a per-actor conversation budget
- [x] Persona from the roster: backstory, style, likes and dislikes, aggression, ambition hint
- [x] Memory notes (`remember`, `recall`), shown to the actor each turn
- [x] Long-term goal chosen by the actor, with the persisted one-hour change limit
- [x] Homes with a storage chest (`claim_home`, `stash`, `fetch`) and a shared town register
- [~] Bounded conversation history: a conversation restarts every 12 turns and notes carry continuity (built, not yet observed over a long run)
- [x] Goal progress measured from evidence: `set_goal` takes a measure and a target; a ledger counts observed outcomes (placed, planted, mined, crafted, stored, killed, walked, gifts received, slept, holding). Tested in `test/social.test.ts`; one actor has restated its goal with a measure live
- [x] Persuasion roll: `persuasion_roll`, drawn in code, one stored result per speaker and unchanged request, forbidden requests recorded without a draw (tested; used live by Odalys to decline a request)
- [x] Opinions of others (`opinion` once per line said; gifts and attacks observed by the backend), free-text mood (`set_mood`), on-sight hostility with thresholds and a cooldown (tested; gifts and words verified live, hostility and attack attribution not: no active actor has the aggression for it)
- [ ] Self-talk cooldowns; pending counter-offers as stored records (they live in ordinary notes for now)
- [x] A person can call on all actors with the whole words "everyone" or "bots" (never another actor's chat). Built, not yet seen answered in game
- [x] Logins are queued six seconds apart across all workers (the server throttles one address); verified after the server restart at 14:44 on 2026-11-30
- [x] A person's chat is always answered: it is exempt from the actor-chat budget and has a reserve past the spending cap
- [ ] Review representative tool responses with a fresh reviewer agent

## 5. Many actors
- [ ] Supervisor: bounded model concurrency, staggered wakeups
- [ ] Scheduled bot conversations with budgets
- [ ] Measure tokens, latency and host load at about 20 actors

## 6. Deferred
- Baritone go-home navigation experiment from the project plan (needs a Minecraft client, Fabric and Baritone 1.20.0 downloaded)
- Mock mode and scenario tests (`src/backend/mock.ts` and `VirtualClock` exist but are parked)
- Dashboard

## Blockers and open questions
- `max-players` is 20: twenty actors plus one human do not fit
- PvP and death-drop rules on the server are unknown (matter for aggressive actors)
- Whether a Claude subscription or API budget covers 20 actors running at once
- The adventurer's hard-to-get ambition item is still open in the plan
