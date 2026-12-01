# Execution backend: current choice and limits

Status on 2026-11-30: **Mineflayer is the working backend. The Baritone navigation experiment from the project plan has not been run.** The choice is provisional until that comparison happens.

## Server facts (verified by probing)

- Paper **26.3**, protocol 777, reached at `the server` behind a sleep proxy that answers "Server is waking up" until the first login attempt wakes it. A cold start takes 2 to 3 minutes; the worker retries until it joins.
- **Offline mode.** The online player's UUID equals the offline UUID for the name, so a bot joins with a username and no credentials.
- No ViaBackwards: a 26.1 client is refused with "Outdated client! Please use 26.3".
- The whitelist was on (left in `server.properties` on the data volume) and has been turned off by the owner.
- `max-players` is 20. Twenty actors plus one human will not fit until that is raised.

## Why Mineflayer first

The owner asked for one bot piloted through real tools before any autonomous bot, without changing the server. Mineflayer is headless and gives the needed primitives (inventory, crafting, digging, containers) directly. A Baritone actor needs a full game client per bot plus a custom Fabric bridge mod for everything that is not navigation.

Baritone v1.20.0 does support Minecraft 26.3 (Fabric, Forge, NeoForge), so the plan's navigation experiment is possible. It needs a Minecraft client, the Fabric loader and the Baritone jar to be downloaded.

## How 26.3 support is obtained

Released Mineflayer (4.39) supports up to 26.1. Support for 26.3 exists only in open upstream pull requests, so the project pins exact commits. Each diff was read before use; the runtime changes are protocol logic only.

| Package | Pinned to | Upstream PR |
| --- | --- | --- |
| mineflayer | `suisarbre/mineflayer#ad4af126` | PrismarineJS/mineflayer #4206 |
| minecraft-protocol | `suisarbre/node-minecraft-protocol#3473413d` | PrismarineJS/node-minecraft-protocol #1553 |
| prismarine-chunk | `suisarbre/prismarine-chunk#a96fd705` | PrismarineJS/prismarine-chunk #347 |
| prismarine-physics | `Pix3lPirat3/prismarine-physics#a69fc2a1` | PrismarineJS/prismarine-physics #157 |
| minecraft-data (26.2 and 26.3 data only) | `suisarbre/minecraft-data#312f3cad` | PrismarineJS/minecraft-data #1345 |

`scripts/setup-mcdata-26.3.mjs` runs after `npm install`. It fetches only the 26.2/26.3 data files and adds them to the installed `minecraft-data` package. Remove the pins and the script once these changes are released on npm.

## Demonstrated limits

- **Inventory resync after crafting.** On 26.3 the server answers each craft with a full inventory resync. Starting another craft before it arrives gets the clicks rejected and can lose an item. The backend waits for the resync after every craft, and crafts one unit per call.
- **Idle actors sink.** Mineflayer does not swim when no path is active. The backend holds jump while the actor is in water and not travelling.
- **Drops appear late.** A broken block's item appears a few ticks later and cannot be picked up for half a second. Collection waits for both.
- **Pathfinding digs.** Digging is limited to natural terrain, and neither digging nor scaffold placing happens beside a placed block. Elsewhere it still leaves scaffold blocks (dirt, cobblestone) behind.
- **Water is deadly here.** The sea around the village holds drowned. Swimming is given a high path cost, and an idle actor in water floats.
- **Naive melee.** The fighter walks up and swings: no shield, no dodging. It only fights one enemy at a time, on land, above half health.
- **Doors.** mineflayer-pathfinder only opens fence gates, and it throws on every tick after using one while the bot carries scaffold blocks. The backend teaches it wooden doors, and `scripts/patch-deps.mjs` fixes the crash in the installed library.
- **Orientation.** A placed block faces according to where the bot stands. The builder controls and verifies this for doors only.
- **Long paths time out.** Trips are walked in 40-block legs.
- **Built or natural is a heuristic.** A block counts as placed if it never occurs in an untouched overworld. A build made only of natural-looking blocks (a dirt wall) is not recognised.
- Pre-release code: other protocol gaps are likely. Entities, chunks, digging, placing blocks, crafting, block scanning and chat send have worked so far. Containers, doors, sleeping, smelting and receiving chat have not been exercised yet.

## The boundary

Routines, controllers and tools use only `ExecutionBackend` (`src/backend/types.ts`). A Baritone bridge would be a second implementation of that interface.
