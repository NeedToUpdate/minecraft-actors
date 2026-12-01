// Schematics: the text format designs are authored in, and its validation.
//
// A design is a JSON file listing every block, layer by layer. Nothing is generated or filled in:
// what the file says is exactly what gets built.
//
//   {
//     "name": "tiny hut", "minecraft": "26.3", "size": {"x": 5, "y": 4, "z": 5},
//     "palette": {"P": "oak_planks", "L": "oak_log[axis=y]", "D": "oak_door"},
//     "layers": [                      // bottom layer first
//       ["PPPPP",                      // each layer: one string per z row (north to south);
//        "P...P",                      // each character is one block along x (west to east)
//        ...]]
//   }
//
// Two characters are reserved: "." means air (the builder clears natural blocks found there) and
// " " (space) means "leave whatever is there".
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Vec } from './backend/types.ts';
import { ToolError } from './core/errors.ts';
import type { GameData } from './gamedata.ts';

export interface SchematicFile {
  name: string;
  description?: string;
  minecraft: string;
  author?: string;
  /** "unverified" until the design has actually been built in the game. */
  status?: 'unverified' | 'built in game';
  size: { x: number; y: number; z: number };
  palette: Record<string, string>;
  layers: string[][];
}

export interface TargetBlock {
  /** Position relative to the design's minimum corner. */
  offset: Vec;
  /** Block name, or "air" for a cell that must be empty. */
  block: string;
  /** Block state from the palette entry, such as {axis: "y"}. Recorded exactly; see the build routine for what it can reproduce. */
  state: Record<string, string>;
}

export interface Schematic {
  file: SchematicFile;
  targets: TargetBlock[];
  materials: Record<string, number>;
}

const fail = (name: string, message: string) =>
  new ToolError('schematic', `schematic "${name}": ${message}`, 'Fix the design file and try again. See the header of src/schematic.ts for the format.', {});

/** Parses "oak_log[axis=y]" into a name and its state. */
function parseBlock(spec: string): { block: string; state: Record<string, string> } {
  const m = /^(?:minecraft:)?([a-z0-9_]+)(?:\[([^\]]*)\])?$/.exec(spec.trim());
  if (!m) throw new Error(`"${spec}" is not a block like "oak_planks" or "oak_log[axis=y]"`);
  const state: Record<string, string> = {};
  for (const pair of (m[2] ?? '').split(',').filter(Boolean)) {
    const [key, value] = pair.split('=').map((part) => part.trim());
    if (!key || !value) throw new Error(`bad block state "${pair}" in "${spec}"`);
    state[key] = value;
  }
  return { block: m[1]!, state };
}

/** Validates a design and expands it into the exact list of blocks. Throws a ToolError naming the first problem. */
export function parseSchematic(file: SchematicFile, game: GameData): Schematic {
  const name = file?.name ?? '(unnamed)';
  if (!file || typeof file !== 'object') throw fail(name, 'the file is not a JSON object');
  const { size, palette, layers } = file;
  if (!size || ![size.x, size.y, size.z].every((n) => Number.isInteger(n) && n >= 1 && n <= 48)) throw fail(name, '"size" needs whole numbers x, y and z between 1 and 48');
  if (!palette || typeof palette !== 'object') throw fail(name, '"palette" is missing');
  if (!Array.isArray(layers) || layers.length !== size.y) throw fail(name, `"layers" must hold ${size.y} layers (size.y), found ${Array.isArray(layers) ? layers.length : 'none'}`);

  const blocks = new Map<string, { block: string; state: Record<string, string> }>();
  for (const [key, spec] of Object.entries(palette)) {
    if (key.length !== 1 || key === '.' || key === ' ') throw fail(name, `palette key "${key}" must be a single character other than "." and space`);
    let parsed;
    try { parsed = parseBlock(spec); } catch (err) { throw fail(name, `palette "${key}": ${(err as Error).message}`); }
    if (!game.isBlock(parsed.block)) throw fail(name, `palette "${key}": "${parsed.block}" is not a block in Minecraft ${game.version}`);
    if (!game.isItem(parsed.block)) throw fail(name, `palette "${key}": "${parsed.block}" has no item form, so it cannot be placed from the inventory yet`);
    blocks.set(key, parsed);
  }

  const targets: TargetBlock[] = [];
  const materials: Record<string, number> = {};
  for (let y = 0; y < size.y; y++) {
    const rows = layers[y];
    if (!Array.isArray(rows) || rows.length !== size.z) throw fail(name, `layer ${y} must hold ${size.z} rows (size.z), found ${Array.isArray(rows) ? rows.length : 'none'}`);
    for (let z = 0; z < size.z; z++) {
      const row = rows[z];
      if (typeof row !== 'string' || row.length !== size.x) throw fail(name, `layer ${y}, row ${z} must be ${size.x} characters (size.x), found ${typeof row === 'string' ? row.length : 'a non-string'}`);
      for (let x = 0; x < size.x; x++) {
        const ch = row[x]!;
        if (ch === ' ') continue;
        if (ch === '.') { targets.push({ offset: { x, y, z }, block: 'air', state: {} }); continue; }
        const entry = blocks.get(ch);
        if (!entry) throw fail(name, `layer ${y}, row ${z}, column ${x}: "${ch}" is not in the palette`);
        targets.push({ offset: { x, y, z }, ...entry });
        // A door is one item for its two halves; the upper half comes with the lower.
        if (!(entry.block.endsWith('_door') && entry.state.half === 'upper')) materials[entry.block] = (materials[entry.block] ?? 0) + 1;
      }
    }
  }
  if (!targets.some((t) => t.block !== 'air')) throw fail(name, 'the design contains no blocks');
  return { file, targets, materials };
}

// ---- storage: shared designs in <project>/schematics, an actor's own in <data>/schematics

export class SchematicStore {
  private dirs: string[];
  private game: GameData;

  constructor(dirs: string[], game: GameData) {
    this.dirs = dirs;
    this.game = game;
  }

  list(): { name: string; size: SchematicFile['size']; status: string; description: string; materials: Record<string, number> }[] {
    const out = [];
    for (const dir of this.dirs) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        try {
          const s = this.load(f.replace(/\.json$/, ''));
          out.push({ name: f.replace(/\.json$/, ''), size: s.file.size, status: s.file.status ?? 'unverified', description: s.file.description ?? '', materials: s.materials });
        } catch { /* invalid designs are reported when someone tries to use them */ }
      }
    }
    return out;
  }

  /** Validates an authored design and stores it, exactly as written, in the first (the actor's own) directory. */
  save(name: string, file: SchematicFile): Schematic {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new ToolError('schematic', `"${name}" is not a valid schematic name`, 'Use lowercase letters, digits, "-" and "_".', {});
    const parsed = parseSchematic({ ...file, status: 'unverified' }, this.game);
    mkdirSync(this.dirs[0]!, { recursive: true });
    writeFileSync(path.join(this.dirs[0]!, `${name}.json`), `${JSON.stringify(parsed.file, null, 2)}\n`);
    return parsed;
  }

  load(name: string): Schematic {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new ToolError('schematic', `"${name}" is not a valid schematic name`, 'Use lowercase letters, digits, "-" and "_".', {});
    for (const dir of this.dirs) {
      const file = path.join(dir, `${name}.json`);
      if (!existsSync(file)) continue;
      let json: SchematicFile;
      try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { throw fail(name, `the file is not valid JSON: ${(err as Error).message}`); }
      return parseSchematic(json, this.game);
    }
    throw new ToolError('schematic', `no schematic named "${name}"`, 'Use a name from the schematics list.', { available: this.list().map((s) => s.name) });
  }
}
