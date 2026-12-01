# Minecraft Actors

Companion actors for a Minecraft server. Each actor has its own personality, memories and Claude conversation. Claude decides what to do; local routines carry out whole jobs (gather, craft, build) without a model call per step.

**Status: early.** Four actors run on a live Paper 26.3 server. Piloted by hand they built a small town (a well and three huts). They can also run on their own: each has its own Claude conversation that decides what to do and what to say. Each has its own long-term goal, memory notes, and (once it builds one) a house with a private storage chest. There is no persuasion, relationship or mood system yet.

## What works today (verified on the live server)

- **Moving and seeing:** walk anywhere (long trips in legs, through wooden doors), observe, and `survey` what is built around: structures grouped and classified as village, player-made or naturally generated, on the surface and underground
- **Getting things:** `gather`, `craft`, `prepare` (works out prerequisites itself), `hunt`, `explore`
- **Building:** `build` makes the world match a schematic, clearing the site, obtaining materials and verifying every block. Three designs ship in `schematics/`, and `find_site` suggests clear ground
- **Two actors together:** chat with name gating, `give` and `pick_up`, `follow`, and refusing to attack a player below the aggression threshold
- **Staying alive:** eats when hungry, flees threats to dry land, avoids water, and takes shelter at dusk on its own, resuming its task at dawn
- **Respecting what exists:** never harvests, digs through or hunts beside anything placed, unless the character may damage builds (`may_damage_builds` plus aggression of 8 or more)
- **Task control:** idempotent start, interrupt and automatic resume, `macro` for ordered steps, pause, cancel, manual stop and resume

Built but not yet proven live: `smelt`, `strip_mine`, `transfer`, `sleep` in a free bed, sheltering indoors, winning a fight.

Not built yet: persuasion, relationships, moods, goal progress measured from evidence. See `tasklist.md`.

## Setup

Requires Node 24 or newer and Git.

```powershell
npm install
```

The install step also adds Minecraft 26.3 data to the bot libraries (see `docs/backend-decision.md`).

Copy `config/server.example.json` to `config/server.json` (where your server is) and `config/local.example.json` to `config/local.json` (who you are on it). Both stay on your machine.

The characters are in `config/actors.json`. Earlier casts are kept in `config/rosters/`; set `MC_ROSTER=config/rosters/village.json` to run one of those instead.

## Make your own character

The last entry in `config/actors.json` (`"id": "blank"`) is empty for you to fill in:

| Field | What it is |
|---|---|
| `name` | Its Minecraft username: 3 to 16 letters, digits or `_` |
| `aliases` | Shorter names people may call it by in chat |
| `aggression` | -10 (never hits anyone) to 10 (picks fights) |
| `preset` | What work it leans towards: builder, artist, explorer, adventurer, organizer, train_planner, lazy or billionaire |
| `style` | How it talks. Be specific: catchphrases, quirks, whose voice |
| `backstory` | Who it is and how it got here |
| `likes`, `dislikes` | Lists of `{"topic": "...", "strength": 1 to 3, "note": "optional"}` |
| `ambition_hint` | What it is after in life |
| `role`, `duties` | The job it does; copy a miner's or a builder's from another entry |

You may also change its `id` (lower case, used for its data folder). Leave `control_port` as it is. The other eight are parodies; keep yours good-natured.

## Running one actor

Start the worker. It reconnects on its own and keeps running until you stop it:

```powershell
node src/cli.ts run zapp_brannigan
```

To run several at once, with one command to restart them all after a code change:

```powershell
node scripts/run-actors.mjs brunhilde tansy
```

From another terminal, call tools on it:

```powershell
node src/cli.ts status brunhilde
```

```powershell
node src/cli.ts tool brunhilde start_task '{"routine":"gather","params":{"item":"#logs","count":8},"wait_ms":100000}'
```

```powershell
node src/cli.ts stop brunhilde
```

## Letting actors think for themselves

With the workers running, start the harness. Each actor gets its own Claude conversation through the Claude Code CLI (you must be logged in to it), and acts only through its own tools:

```powershell
node src/cli.ts think brunhilde tansy barnaby figgy --model haiku --idle-minutes 5
```

This uses your Claude plan for every turn. `--budget` (default 2, in US dollars as the CLI reports cost) caps the total spend of a run: at the cap the actors stop thinking and keep only their local behaviour. `--max-concurrent` (default 2) limits simultaneous model calls, and `--chat-turns` (default 6 per ten minutes) limits how much two actors can talk. Stop it with Ctrl+C; the actors keep their local survival behaviour.

`node src/cli.ts tools brunhilde` lists the routines and their parameters. Operators named in the config can also type `!stop Brunhilde` and `!resume Brunhilde` in game chat.

Each actor keeps its state and log in `data/actors/<id>/`.

## Documents

- `docs/projectplan.md`: the agreed product design
- `docs/backend-decision.md`: why Mineflayer for now, the pinned 26.3 support and known limits
- `docs/validation.md`: what has been shown to work, and how
- `tasklist.md`: work queue and blockers
- `CLAUDE.md`: engineering standards
