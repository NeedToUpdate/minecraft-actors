# Validation evidence

Only live results are recorded here. All runs were on the owner's Paper 26.3 server, with the actors Brunhilde, Tansy, Barnaby, Figgy, Pemberton and Odalys, first piloted by hand and later running on their own through `node scripts/pilot.mjs ...`. There are no automated tests.

## Shown to work live (2026-11-29 to 30)

| Behaviour | Evidence |
| --- | --- |
| Join in offline mode on 26.3, rejoin after restarts | Both actors |
| Observe, with a setting line from the survey | "You are inside: village…", "You are inside: abandoned mineshaft…" |
| Walk; long trips in legs | 62 blocks in 16 s; Tansy crossed about 250 blocks; Brunhilde reached the plateau in one task |
| Doors | Tansy walked into two village houses and reached four beds; walked out of a closed doorway |
| Gather logs and buried stone | 9 logs in 25 s; 12 cobblestone in 76 s; 30 cherry logs in about 3 min |
| Prepare through prerequisites | Wooden pickaxe from logs in 7 s; stone sword; all materials for a 71-block hut |
| Build from a schematic | Three structures complete and verified block by block: the well (25 blocks, at -275,88,-5), Tansy's cherry hut (73 blocks, at -270,88,-8) and Brunhilde's stone hut (73 blocks, at -287,88,-6). A fourth, Tansy's own patchwork hut design (73 blocks, at -263,90,10), is complete and verified too |
| Door facing | A door placed sideways was detected, removed and placed again facing north; the build then verified it |
| Authoring a design | `save_schematic` stored "stone-hut" (Brunhilde) and "patchwork-hut" (Tansy); a malformed design was rejected with "layer 0, row 1 must be 3 characters (size.x), found 2" |
| Macro | Ran walk, gather, walk, build as one job; stopped at the failed gather step and listed the finished step |
| Giving items | Brunhilde threw porkchops and later chickens to Tansy, who picked them up and ate. The second time Tansy was at food 0 |
| Follow | Tansy stayed with Brunhilde over about 25 blocks and finished 4.3 blocks away |
| Refusing to attack a player | Tansy (aggression -10) and Brunhilde (aggression 2) each refused; neither lost health |
| Hunting when starving | At food 2 Brunhilde logged "starving: going hunting", killed 8 animals and resumed her task |
| Shelter indoors | Barnaby and Brunhilde: "sheltered indoors at -268,88,-5, door at -268,88,-4 closed", inside the hut the actors built |
| Autonomous actors | Each of the four ran its own Claude conversation (CLI harness, small model) through its MCP tool server. Unprompted, Tansy said she was hungry, Brunhilde and Barnaby offered her meat and walked towards her, and Figgy went hunting. A turn takes 4 to 12 s. The conversation budget cut Brunhilde off after six chat turns in ten minutes |
| Events reaching the model while jobs run | Chat addressed to an actor and `task_finished` events woke its conversation while its walk or hunt kept running |
| Operator time command | `scripts/op-command.mjs` logged in under the owner's name (offline mode), ran `/time set 500`, and the actors observed time 601 |
| Memory | Notes are stored with their source and where the actor stood; `recall` finds them by keyword. Running on their own, Brunhilde noted where she found stone and Tansy noted where she saw sheep |
| Long-term goal and its limit | Each actor chose its own (Pemberton: "Claim a house in Wellside and hoard 1,000 diamonds in my own chest, keeping every one of them to myself"). A second `set_goal` within the hour was refused with "60 minutes to go" |
| Homes with storage | `claim_home` recorded Tansy's cherry hut (chest at -269,88,-7) and Brunhilde's stone hut (chest at -286,88,-5), crafting and placing the chests. Both are in the shared town register |
| Personal storage | `stash` put twelve kinds of items in Tansy's own chest, verified against the chest contents; `fetch` took two back. This is also the first live run of container `transfer` |
| A community of six | Six actors ran their own conversations at once, with goals, notes, homes and the town in their context. Within minutes two newcomers had set goals and started towards houses of their own |
| Six homes, each with its owner's chest | The town register lists Tansy (cherry hut, -270,88,-8), Brunhilde (stone hut, -287,88,-6), Pemberton (patchwork hut, -263,90,10), Barnaby (stone hut, -251,89,4), Figgy (stone hut, -247,87,-16) and Odalys (stone hut, -239,87,-12). Each claim ended with the build verified block by block and the chest position recorded |
| Farming | Each of the six laid out its own 15-cell plot, made a hoe, took seeds from grass, tilled and sowed. Checked in the world: farmland with wheat at age 0 on Tansy's plot at -274,88,5. The survey calls it a "crop field". Half an hour later Tansy's hunger controller sent her to the plot by itself ("starving: going to the crop plot"); she harvested the first ripe wheat and re-sowed ("harvested 1 wheat, sowed 3, 8 of 15 cells growing"). Pemberton then harvested two wheat, baked a loaf at a crafting table and ate it ("crafted 1 bread", "ate bread; food now 20"); Tansy did the same a few minutes later |
| Respawn point at a bed | By day Figgy clicked a village bed and the game answered "Respawn point set"; the routine reports success only on that message |
| Going home at dusk | Tansy walked home at dusk and sheltered behind her own door; Figgy, with no home then, used the same hut |
| Travel across the map | Brunhilde and Pemberton each walked the 290 blocks from the first village to the town in one task, in daylight, without dying |
| Honest failed walk | A walk from the bottom of a pit used to report "arrived"; it now reports blocked with "no way to take even one step" |
| Handing over materials | Figgy threw logs to Pemberton, Tansy to Barnaby and Brunhilde, and Odalys a spare door to Figgy; each then finished a house or a hoe with them |
| Four actors at once | All four joined and worked at the same time; simultaneous logins were throttled by the server and retried |
| Hunt and eat | Brunhilde killed cows and chickens; the hunger controller paused the hunt, ate, and resumed it. Health went from 0.5 to 18 |
| Explore | Found wild animals after 86 blocks; found cherry logs after 28 |
| Survey | From the village centre, radius 128, about 4 s. See below |
| Build protection and its refusal | Village timber refused; `gather` with `include_built` refused for Brunhilde (aggression 2) |
| Chat between actors, with name gating | Tansy received "Tansy, good evening…" from Brunhilde and not the line containing only "Tansys"; Brunhilde received the reply |
| Sleep routine reporting | Four beds reached and correctly reported as occupied by villagers |
| Flee to dry land | Fled a drowned twice and took no further damage |
| Dig-in shelter, sealed, and climbing out at dawn | Several actors, several nights |
| Going indoors for a real night | With the daylight script paused (the owner was online), Figgy, Pemberton and Odalys each logged "sheltered indoors at …, door at … closed" at dusk and came out at dawn; Barnaby and Brunhilde did the same the next night after walking home |
| Finding trees from afar | Brunhilde: "found oak_log at 19,74,-176, 8 blocks from where you now stand" after 238 blocks; Barnaby found oak at -44,80,-113. Each came home with logs and saplings (4 acacia, 2 oak) |
| Looking in one's own chest | `fetch {}`: "your chest holds: … 2 acacia_sapling, … 1 oak_sapling, 1 cherry_sapling …" (Tansy); `plant_trees` then took them out and planted them |
| Tree nursery | Ten saplings planted around x -300, z 28 by three actors |
| A bed in town | Three white wool handed to Barnaby by Odalys and Tansy, `prepare` crafted a white bed, `sleep` logged "set down white_bed at -249,89,6" and the game answered "Respawn point set" |
| Gifts seen and weighed | "gift from Odalys: 2 white_wool; opinion of them now 1" (the thrower is identified from where the item appeared) |
| Persuasion roll | Odalys, asked by Tansy to gather cobblestone: chance 0.58, draw 0.64, not persuaded; a second call with a different argument score returned the same stored draw |
| Opinion from words, once per line | Odalys's opinion of Tansy went to 2 on the first call and stayed there on the second ("already weighed") |
| Baking at a distant table | Figgy walked to a crafting table about 60 blocks off and baked two loaves |
| A shared building from a new design | Brunhilde built "workshop" at -256, 87, -45 (crafting table, two furnaces, chest): the build routine verified every block and the town record lists it |
| Persuasion between actors | "persuasion by Brunhilde (…): persuaded (chance 0.53, draw 0.242)", after which Tansy sent her planks; her opinion of Brunhilde rose to 1 |
| Water in a plot | Barnaby, with a bucket made from iron the owner gave him: first pour landed on top of the wheat and ran over the plot; after the fix he scooped it up ("scooped up 1 spilt water block") and poured again: one still water block at -230, 93, 17, nothing else wet |
| A pool that refills itself | "water poured into the pool corner at -287,88,-15", "…at -286,88,-14", "pool finished": four squares of still water, both buckets filled in one trip |
| Iron by tunnel | Brunhilde: "holding 6 raw_iron; back at the starting point" in under a minute from y 27 (she was killed by a skeleton 25 seconds later and the ore was lost) |
| A deep mine | Thrupp: down from y 89 to y -56, "crafted 1 stone_pickaxe" twice on the way, "crafted 1 iron_pickaxe" at the bottom, 64 blocks of tunnel; came up with 2 diamond, 1 raw_gold, 23 raw_copper and put them in the workshop chest. No redstone on that line |
| Smelting | Tansy: "holding 2 charcoal" from logs at the workshop furnace |
| A footpath | Orsolya: "road laid from -274, -4 to -270, -8: 2 squares laid, 2 already there, 6 left as they were" (before levelling was added) |
| Town lighting sweep | Thrupp: 79 dark spots found; charcoal baked, 4 torches made and set; "75 dark spots are still left in the town" |
| Planting flowers | Tansy: "planted 1 flower" by the well |
| A level road | Thrupp, well to workshop: "23 squares laid, 37 already there", levelled with 1 block cut and 4 filled, rising or falling one block eight times over 34 blocks |
| Letting itself out | Bixby, Yarrow, Gusto and Thrupp each logged "shut in: opened 2 doors or gates by hand and set off again"; Ignatz logged "sheltered indoors at -3,71,15, door at -4,71,15 closed" in a village house, which the porch-roof rule used to reject |
| Fresh start at a village | sixteen renamed actors joined as new players (health 20, food 20, empty packs) and were teleported by the operator account: "Teleported Solveig to -136.500000, 81.000000, 17.500000" and fifteen more |
| Duties without a model call | "nothing to do: starting standing duty tidy" (Tansy, 20 s after going idle); "nothing to do and the basic kit is short (a sword, a pickaxe, an axe, a shovel, torches (0 of 8), food): getting it first" (eight actors) |
| A frozen worker found and fixed | before: a local request to one worker took 69188 ms and every actor was dropped about a minute after joining; after: no drop in the first minutes, and the watchdog named the next offender ("MAIN THREAD HELD for 1467 ms (while: shelter)") |
| Searches answered from an index | four actors, checked against the world search on their own connection: "block index check (oak_log… within 32): index 316, world search 282; 0 index entries not really there, 0 of 252 interior blocks missing from the index: sound and complete" |
| Kit from nothing | forty minutes after joining with empty packs: thirteen of sixteen actors carry a sword and tools they made (for example "wooden sword, stone pickaxe, wooden axe, wooden shovel") |
| The town's mine | Rocco: "opened the town's mine for y 16: in at -151,92,103, stairs end at -149,17,184"; within the hour 22 branch tunnels claimed, for example "mined 55 blocks of tunnel and hold 4 of 26 raw_iron; also found: 32 raw_copper; stopped: the tunnel reached an open cave" |
| Causes of death, from the server | "Paisley drowned", "Linden froze to death", "Linden hit the ground too hard", "Margaux was slain by Zombie", "Paisley was blown up by Creeper", "Linden was shot by Skeleton" |
| Escapes | "boxed in: took up 1 work block left in the way and set off again" (Solveig, shut in a house by a crafting table); after the wall fix she left a flower bed she had stood in for over an hour |
| A calf born | Barnaby, feeding over the wall: "a young cow was born: 3 in the pen now" (fed 2, in_the_pen_before 2, in_the_pen_now 3, gate_shut true) |
| Kit made and worn | Barnaby: "now diamond sword; armour 2 of 20 (copper helmet); made copper_helmet" (put_on copper_helmet, worn.head read back from the armour slot); copper chestplate and leggings refused for want of furnace fuel, with the reason given |
| A cow penned | Barnaby: "1 cow is in the pen at -235,85,-65 and the gate is shut" (in_the_pen 1, gate_shut true), 24 seconds after starting 16 blocks away |
| Town animals spared | Wendeline, Pemberton, Brunhilde and Barnaby, each starving: "no wild cow/pig/sheep/... within 64 blocks: the 5 in sight are in the town, where animals are livestock and are not hunted" |
| An animal pen | Thrupp: "animal-pen is complete at -235,85,-65: all 24 blocks verified in place" |
| Answering a person | The owner's "Hey Odalys how are you?" was answered once the thinking loop was running again |
| Automatic night routine | At dusk both logged "taking shelter; the current task resumes at dawn"; at dawn the build and the walk resumed unprompted |
| Manual stop | Returned in 14 ms; held across two worker restarts |
| Task control | Duplicate start, interrupt and resume, pause, cancel, restart with a task in progress, death and respawn |

### Survey result at the village centre

"You are inside: village. Player-made: lit tunnel or mine (93 blocks below); automatic sugar cane farm (53 blocks north); bee farm; item sorter and storage (underground, 93 blocks north-east); crop field (110 blocks north). Naturally generated: abandoned mineshaft (directly below)."

It reported 28 villagers, 4 iron golems and 1 bell; 84 pistons, 39 observers, 116 hoppers and 127 sugar cane in the farm; and 177 standing torches in the mineshaft, which mineshafts never generate, so a player has lit it.

## Damage done to the owner's world

- **Sugar cane farm:** three deepslate blocks dug from the cover over its water channel, at x 27, y 72, z -67, -66 and -65, and one grass block at x 24, y 71, z -67. Not replaced; the owner said on 2026-11-30 to leave it. Cause: the first protection rule only recognised building timber.
- **Village wheat:** Tansy picked up 3 wheat seeds, so she trampled or broke crops while walking through a village field. Travel now avoids farmland.
- **Scaffold litter:** the pathfinder left dirt and a few cobblestone blocks where it bridged or climbed, away from builds.

## Problems found by piloting, and the fixes

- **Builds were harvested.** Nothing within four blocks of a placed block is harvested; travel does not dig or scaffold beside placed blocks; animals beside builds are not hunted.
- **Drops were missed.** Collection waits for the drop to appear and for the pickup delay.
- **A cut tree stopped counting as a tree.** The tree test accepts air between trunk and soil.
- **Crafting lost or skipped items.** The server resyncs the inventory after each craft. The backend waits for it, and the craft routine retries a round that silently made nothing.
- **Stone under grass was not found.** Common terrain may be dug for when buried; ores must be visible.
- **A task resumed before the world loaded.** The backend waits for chunks before reporting connected.
- **Three deaths to drowned.** Travel avoids water; exploring refuses legs that end in water; fights are broken off when hurt, in water or outnumbered; fleeing prefers dry land.
- **Doors were not supported by the pathfinder** (only fence gates). Closed wooden doors are now opened, open ones walked through, and a door is never closed on the actor.
- **Long walks timed out.** Trips over 48 blocks are walked in 40-block legs.
- **Building materials were used as scaffolding** while fleeing. Only dirt and netherrack are scaffold now.
- **Shelter at dusk said "already day".** Night now starts at dusk (12000 ticks).
- **A sideways door trapped an actor.** Doors are placed from the correct side, verified, and replaced if wrong.
- **The pathfinder crashed every tick after using a door** while the actor carried scaffold blocks. Fixed in the installed library by `scripts/patch-deps.mjs`.
- **A block above a door could not be placed**, because clicking the door used it. The builder attaches to plain blocks first and sneaks when it must click a usable one.
- **Branching trees were not recognised**, and logs wrapped in leaves counted as hidden. Both fixed.
- **Actors starved.** A hungry actor with no food now hunts on its own; gentle characters (aggression below -5) do not, and depend on being given food.
- **Actors could not walk out through an open door.** The open panel leaves a gap about 1 cm wider than the actor. The backend now eases the actor onto the centre of the gap while it passes a door.
- **The model sent parameters as text.** `"wait_ms":"5000"` and nested params as a JSON string were refused. Numbers and params sent as text are now accepted, `start_task` has a real input shape, and every refused tool call is logged with its input.
- **A short walk through a wall looped forever.** The leg-walking helper now trusts the backend when it reports arrival on the last leg.
- **An actor was kicked for attacking dropped meat.** Raw rabbit and chicken are items named like the animal, so the hunt took them for prey. Only living animals are prey now, and the attack action refuses items, orbs and arrows.
- **A builder far from its site thought nothing was built**, because unloaded blocks looked missing, and went to gather a whole house's materials. It now walks to the site first.
- **Lists sent as text.** A list or object arriving as JSON text is now read as intended.
- **The night routine interrupted mining.** It leaves an actor alone when solid ground is overhead.
- **A walk that never started was reported as arrived.** The pathfinding library resolves its promise when it finds no first step. The backend now confirms the goal is met before saying so.
- **An actor was trapped in its own shelter pit.** The pit was dug in gravel, which the pathfinder will not dig back out through, and stone needs a pickaxe. Shelters are no longer dug in gravel or sand, and gravel and sand count as scaffold so an actor can tower out.
- **Arriving in a cave under the town counted as arriving.** A walk to an x/z now ends on that place's surface when the actor is far beneath it.
- **Actors with homes dug holes at night, or found no ground to dig.** At dusk an actor within 220 blocks of its home walks there and shuts the door.
- **Everyone starved once the animals were gone.** The `farm` routine grows wheat on the actor's own plot; a hungry actor with a plot goes to it before it thinks of hunting, whatever its temperament.
- **The wood ran out.** Actors had felled every tree within reach and replanted none. A felled trunk's stump now gets a sapling as soon as one is carried; a gather that finds no wood of the kind asked for names the other wood nearby; the farm makes a stone hoe when stone is carried. Wood is still scarce around the town.
- **Seeds took about 19 seconds per tuft of grass.** Plants have no solid face to sight along, so the approach always timed out first. Plants are now simply walked up to.
- **Two actors digging side by side "failed".** Each picked up the other's drops, so the count seemed stuck. A dig with another player within 8 blocks no longer counts as fruitless.
- **Restarting every worker at once put the server to sleep.** The server sleeps when its last player leaves and took about six minutes to wake. The launcher now restarts workers one at a time.
- **Three actors laid out the same wheat plot** in the same minute, before any soil was turned. Plots are now recorded in a shared register (`data/town-plots.json`) and a new plot keeps three blocks clear of every other.
- **Starving actors left town to look for animals** hundreds of blocks away, and three died there. Each turn now states what hunger does on the server's difficulty (on easy it stops at health 10) and how the actor's own wheat stands. A hunt that found nothing is retried after fifteen minutes, not four.
- **The difficulty was unknown.** The library drops the value when the server sends a name. The backend reads the packet itself.
- **Walks went through caves, where monsters wait at any hour.** One actor met a warden while "walking home". A step where no daylight reaches now costs nine times a step in the open, so routes keep to the surface unless the goal itself is underground. The light data this client holds is right for natural terrain and stale where blocks have been placed, which is enough for this purpose. Not yet shown to reduce deaths over a long run.
- **"No reachable natural poplar_log".** With no wood anywhere, `prepare` picked the first recipe and named a wood nobody has. It now says the item can be made from several materials and none is to hand.

## Built but not yet shown to work live

Sleeping in a free bed, smelting, operator chat commands, winning a fight, attacking when aggression allows it, the harness spending cap, and the twelve-turn conversation restart.

Waiting under a felled tree for saplings, replanting its stump, and climbing a dirt pillar to the top logs are built and unseen. `spelunk` and `light_up` have not completed a run. `water_plot` (iron, smelting, bucket, pouring) has never run. Attack attribution and on-sight hostility are covered by tests only.

Later the same day, also found and fixed: a mine carried on bare-handed after its pickaxe wore out (it now replaces it, and plans the trip by wear); a mine would not start near the town (it walks clear first); the climb out had no pickaxe; a bucket aimed past a crop poured its water on top of the ground; nine workers reconnecting in the same second were all refused by the server's throttle.

A fault of my own making, found within the hour: the code that shuts doors and gates behind an actor hooked the library before it had loaded, so the connection attempt threw, lingered, and was then kicked as a duplicate login on every retry. Only one actor had been restarted onto it. The hook now goes on after spawn, and a half-made connection is ended before the next attempt.

Found while piloting on 2026-11-30 and fixed: a block that was already in place was reported as placed by the caller (two actors both "planted" the same sapling); a bed could not be crafted because its tableless re-dye recipe hid the ordinary one; a log three blocks overhead was skipped as unreachable when the dig itself would have worked; shelter at a village failed because every door had a roofed porch; the thinking loop went silent at its spending cap, so a person's greeting went unanswered.

`scripts/keep-day.mjs` holds the world in daylight during unattended runs (it sets the time to morning every eight minutes through the operator account). Runs made with it say nothing about surviving a night.

`strip_mine` ran once and did not reach ore: Brunhilde dug from y 116 down to about y 74, her wooden pickaxe wore out, and a replacement could not be crafted in the shaft. Table placement in tight spaces has since been changed and not retried.

## The village run, night of 2026-12-01 (nine actors, live)

What the owner asked for: a working town at the village with roads, farms, a wall, every actor in iron armour or better, some diamond, a large mine, and the actors working together.

Where it stood at the end of the run:

- The mine: one shared mine at y 16, stairs from -151, 92, 103, 58 branch tunnels worked by seven actors. Its mouth is a crater with a ten-block pillar on it (see below).
- Farms: fifteen plots recorded, tended and re-sown; one cattle pen.
- Roads: three recorded.
- The wall: started. Two actors laid about a hundred pieces along the north and west edges before both died with their stock. The stone for the rest (about 2,500 cobblestone) is in the storehouse chests.
- Iron: nobody finished a set. The most any actor wore was three iron pieces (Tobble, Vesper, Juniper at different times); each lost them to a death. No diamond; the deep level was never opened. At the end nobody wore any armour at all.
- Working together: a shared mine, shared chests, a roster and a plan line, a learned list of woods and of fall sites. One actor brought seventeen logs back from the woods and put the spare ones in the storehouse.

Why it fell short, in order of cost:

1. Deaths: fifteen to twenty an hour among nine actors for most of the night, about four an hour by the end. Every death loses the whole kit, and iron worn is iron lost. Causes, from the server's own messages: falls into one ravine south-west of the storehouse (sixteen), mobs in caves and under the trees of the nearest woods, a few drownings.
2. Wood: the town keeps its own trees, and there is no other tree within about 150 blocks. Every kit starts with a walk to the woods, bare-handed, past the ravine.
3. Food: too little for anyone to regenerate; most actors worked at half health or less.
4. Faults of the program found that night and fixed (listed in the task list): the route planner's time limit, the dark stairs, the pillar on the mine's mouth that every arrival climbed, the wall's idea of where the ground is, the storehouse door, the search for wood that never used the known woods, a route follower that freezes until its process is restarted (now restarted automatically).

Not shown to work: `leave_mine` from the gallery (it ran once from a pit that is not on the stairs and rightly failed), the gap the wall leaves at a ravine, a wall brought to completion, any diamond trip. The frozen-worker restart fired three times (Linden, Margaux, Tobble); in each case the route planner had a destination and no route, so the restart was harmless but is not proven to be the cure.

A fault of my own making that night: the first version of the walled-up cave opening set its blocks where the actor stood when the step back had failed, and Vesper suffocated at the end of a branch (-130, 16, 273), losing the last armour anyone wore. It now seals only from a square away; that version has not been seen to run.

Deaths by hour, from the workers' logs (UTC): 17 between 07:00 and 08:00, then 13, 6, 4, and 8 between 11:00 and 11:50, against 26 in the worst hour of the night (04:00, when a night got through). Lower, not solved.

The chain the fixes were for was seen once from end to end, in the last half hour: Solveig walked to the woods, brought logs back, put the spare ones in the storehouse, made a stone kit from the store's stone, crafted 132 wall pieces and began laying them. The server then dropped every connection (11:49), as it had once before that night (08:56).

The operator account was used for `time set 500` every six minutes and for four teleports of actors that were trapped underground with no way out (Vesper, Grizzle, Linden, Tobble). Nothing was given to anyone.
