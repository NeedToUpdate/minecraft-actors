---
name: schematic-authoring
description: Author a Minecraft structure as a schematic this project's build routine can construct. Use when an actor is asked to design a building, statue, bridge, wall or any other structure, or to change an existing design.
---

# Authoring a schematic

Every structure in this project, even a tiny shelter, is built from a schematic. You write the design in full: every block, layer by layer. The serializer stores exactly what you write. It never adds, fills in or tidies geometry, and you are not limited to a menu of building parts.

Save a design with the `save_schematic` tool, then build it with the `build` routine. Use `find_site` to get an origin on clear ground.

## The format

A design is a JSON object:

```json
{
  "name": "tiny hut",
  "description": "One-room oak hut with a door in the south wall.",
  "minecraft": "26.3",
  "size": { "x": 5, "y": 4, "z": 5 },
  "palette": {
    "L": "oak_log[axis=y]",
    "P": "oak_planks",
    "D": "oak_door[half=lower]",
    "U": "oak_door[half=upper]"
  },
  "layers": [
    ["LPPPL", "P...P", "P...P", "P...P", "LPDPL"],
    ["LPPPL", "P...P", "P...P", "P...P", "LPUPL"],
    ["LPPPL", "P...P", "P...P", "P...P", "LPPPL"],
    ["PPPPP", "PPPPP", "PPPPP", "PPPPP", "PPPPP"]
  ]
}
```

- **size**: `x` is west to east, `y` is bottom to top, `z` is north to south. Each is 1 to 48.
- **layers**: one entry per `y`, bottom layer first. Each layer has `size.z` rows, north row first. Each row is a string of exactly `size.x` characters, west to east.
- **palette**: maps one character to one block state, written as `name` or `name[key=value,key=value]`. Use the real block names for the Minecraft version in use.
- **Reserved characters:** `.` means air: the builder clears natural blocks it finds there (grass, flowers, a dirt bump). A space means "leave whatever is there".

Count your rows and characters. The design is rejected, with the layer, row and column of the first problem, if a row is the wrong length, a character is not in the palette, or a block does not exist.

## What the builder can and cannot do yet

- **Verified:** the block type at every position. A build is complete only when every block is observed in place.
- **Not yet set or checked:** facing and other block states (`facing`, `half`, `axis`, `open`). Write them anyway, because the design is the record of intent, but expect doors, stairs and similar blocks to face whichever way the builder happened to stand. Avoid designs whose function depends on orientation until this is supported.
- **Not supported:** blocks without an item form, block entities with contents (a chest is placed empty), entities (paintings, item frames), water and lava.
- **Reach:** the builder works from the ground and from inside the structure. Keep designs to about five blocks tall unless there is a way to stand higher, such as a floor or stairs inside the design.
- **Support:** each block needs an existing neighbour to attach to. Floating parts must connect to the rest of the structure.
- Doors take two cells: `half=lower` below and `half=upper` above. One door item covers both.

The builder gathers and crafts what the design needs, counting only what is still missing. Prefer materials that are available where the actor is; `schematics` lists the materials of every stored design.

## Worked examples

Read only the example closest to what you are designing. Each is a complete file in `schematics/`:

| File | Shows |
| --- | --- |
| `schematics/tiny-hut.json` | Walls, corner posts, a door, a flat roof, an interior cleared with `.` |
| `schematics/lodge.json` | A longer footprint and a stone footing course under timber walls |
| `schematics/well.json` | Open sides: fence posts carrying a roof, with air between them |

All three are marked `unverified` until they have been built in the game. A new design is saved as `unverified` too; a valid file is not proof that it looks or works as intended.

## Changing a design

Load the nearest example, edit the rows, and save it under a new name. Never change a design that a build in progress is using: the builder compares the world with the stored design on every pass.
