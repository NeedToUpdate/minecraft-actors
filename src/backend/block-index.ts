// An index of the blocks actors look for, kept current by the world's own events.
//
// Producer: every chunk column the server sends is queued and read a few milliseconds at a time, and
// every block change the server reports updates the entry for that block. Consumer: a search for
// blocks reads the index, so its cost follows the number of matches, not the size of the world in
// view. Searching the world directly held the worker's one thread for 150 to 470 ms a time round a
// village, and several seconds when a planner asked many questions in a row.
//
// Bulk terrain (air, stone, earth, water and the like) is not indexed: it is everywhere, and a search
// for it finds its fill within a few blocks anyway. Such searches, and any search made before the
// columns in range have been read, are answered by the world search as before (find returns null).
import type { Bot } from 'mineflayer';
import vec3pkg from 'vec3';
import type { Vec3 } from 'vec3';

const vec3 = vec3pkg as unknown as (x: number, y: number, z: number) => Vec3;

const BULK = /^(air|cave_air|void_air|stone|deepslate|dirt|grass_block|bedrock|water|lava|sand|red_sand|gravel|andesite|diorite|granite|tuff|calcite|netherrack|sandstone|short_grass|tall_grass|fern|seagrass|tall_seagrass|kelp|kelp_plant|bubble_column|snow|ice|packed_ice|clay|dripstone_block|smooth_basalt|end_stone|basalt|blackstone|soul_sand|soul_soil)$/;
const SLICE_MS = 6;     // how long one turn of reading may hold the thread
const PAUSE_MS = 8;     // and how long it then leaves it alone
const SECTION = 4096;

type Column = Map<string, Set<number>>; // block name → positions packed as ((y - minY) << 8) | (z << 4) | x

export class BlockIndex {
  private bot: Bot;
  private columns = new Map<string, Column>();
  private waiting: string[] = [];
  private queued = new Set<string>();
  /** The column being read and the section it has reached, so a slice can stop anywhere. */
  private reading: { key: string; section: number; into: Column } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private names: (string | null)[] = []; // by state id: the name when indexed, null for bulk terrain
  private stopped = false;

  constructor(bot: Bot) {
    this.bot = bot;
    bot.on('chunkColumnLoad', (at: Vec3) => this.enqueue(at.x >> 4, at.z >> 4));
    bot.on('chunkColumnUnload', (at: Vec3) => this.forget(at.x >> 4, at.z >> 4));
    bot.on('blockUpdate', (was: { name?: string; position?: Vec3 } | null, now: { name?: string; position?: Vec3 } | null) => {
      const at = now?.position ?? was?.position;
      if (at) this.changed(at, was?.name ?? null, now?.name ?? null);
    });
    bot.once('end', () => this.stop());
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.columns.clear();
    this.waiting = [];
    this.queued.clear();
  }

  /** How much is indexed and how much is still to be read: for logs and checks. */
  state(): { columns: number; waiting: number } {
    return { columns: this.columns.size, waiting: this.waiting.length + (this.reading ? 1 : 0) };
  }

  static indexed(name: string): boolean {
    return !BULK.test(name);
  }

  /**
   * The nearest blocks of the given kinds within radius, nearest first, at most count of them, from
   * the columns read so far. Null only for a bulk kind, which the index does not keep. Columns still
   * waiting to be read are simply not in the answer yet: settled() says whether any were, and an asker
   * that needs the whole answer asks again a moment later. It is never sent to search the world itself,
   * which holds the thread for seconds.
   */
  find(names: string[], centre: Vec3, radius: number, count: number): Vec3[] | null {
    if (this.stopped || !names.every((n) => BlockIndex.indexed(n))) return null;
    const minY = (this.bot.game as any).minY ?? -64;
    const hits: { d: number; x: number; y: number; z: number }[] = [];
    const r2 = radius * radius;
    for (let cx = Math.floor((centre.x - radius) / 16); cx <= Math.floor((centre.x + radius) / 16); cx++) {
      for (let cz = Math.floor((centre.z - radius) / 16); cz <= Math.floor((centre.z + radius) / 16); cz++) {
        const key = `${cx},${cz}`;
        const column = this.columns.get(key);
        if (!column) continue; // not loaded: the world search would not see it either
        for (const name of names) {
          const set = column.get(name);
          if (!set) continue;
          for (const packed of set) {
            const x = cx * 16 + (packed & 15);
            const z = cz * 16 + ((packed >> 4) & 15);
            const y = (packed >> 8) + minY;
            const d = (x + 0.5 - centre.x) ** 2 + (y + 0.5 - centre.y) ** 2 + (z + 0.5 - centre.z) ** 2;
            if (d <= r2) hits.push({ d, x, y, z });
          }
        }
      }
    }
    hits.sort((a, b) => a.d - b.d);
    return hits.slice(0, count).map((h) => vec3(h.x, h.y, h.z));
  }

  /**
   * Every indexed block within radius whose name passes the test, up to max, in no particular order. This
   * is what a survey of what is built asks for: the names it wants (planks, cobblestone, torches, crops)
   * are all kept here, so the world itself need not be searched. Bulk terrain is not seen.
   */
  scan(match: (name: string) => boolean, centre: Vec3, radius: number, max: number): { pos: Vec3; name: string }[] {
    const out: { pos: Vec3; name: string }[] = [];
    if (this.stopped) return out;
    const minY = (this.bot.game as any).minY ?? -64;
    const r2 = radius * radius;
    const wanted = new Map<string, boolean>();
    for (let cx = Math.floor((centre.x - radius) / 16); cx <= Math.floor((centre.x + radius) / 16); cx++) {
      for (let cz = Math.floor((centre.z - radius) / 16); cz <= Math.floor((centre.z + radius) / 16); cz++) {
        const column = this.columns.get(`${cx},${cz}`);
        if (!column) continue;
        for (const [name, set] of column) {
          let want = wanted.get(name);
          if (want === undefined) { want = match(name); wanted.set(name, want); }
          if (!want) continue;
          for (const packed of set) {
            const x = cx * 16 + (packed & 15);
            const z = cz * 16 + ((packed >> 4) & 15);
            const y = (packed >> 8) + minY;
            if ((x + 0.5 - centre.x) ** 2 + (y + 0.5 - centre.y) ** 2 + (z + 0.5 - centre.z) ** 2 > r2) continue;
            out.push({ pos: vec3(x, y, z), name });
            if (out.length >= max) return out;
          }
        }
      }
    }
    return out;
  }

  /** True when every loaded column within radius has been read: an answer from find() is then the whole answer. */
  settled(centre: Vec3, radius: number): boolean {
    for (let cx = Math.floor((centre.x - radius) / 16); cx <= Math.floor((centre.x + radius) / 16); cx++) {
      for (let cz = Math.floor((centre.z - radius) / 16); cz <= Math.floor((centre.z + radius) / 16); cz++) {
        const key = `${cx},${cz}`;
        if (this.queued.has(key) || this.reading?.key === key) return false;
      }
    }
    return true;
  }

  // ---- producer

  private enqueue(cx: number, cz: number): void {
    if (this.stopped) return;
    const key = `${cx},${cz}`;
    if (this.reading?.key === key) this.reading = null; // sent again while being read: start over
    if (!this.queued.has(key)) { this.queued.add(key); this.waiting.push(key); }
    if (!this.timer) this.timer = setTimeout(() => this.pump(), PAUSE_MS);
  }

  private forget(cx: number, cz: number): void {
    const key = `${cx},${cz}`;
    this.columns.delete(key);
    this.queued.delete(key);
    if (this.reading?.key === key) this.reading = null;
  }

  private nameOf(stateId: number): string | null {
    let name = this.names[stateId];
    if (name === undefined) {
      const known = (this.bot.registry as any).blocksByStateId[stateId]?.name as string | undefined;
      name = known && BlockIndex.indexed(known) ? known : null;
      this.names[stateId] = name;
    }
    return name;
  }

  /** Reads queued columns for one slice, then hands the thread back. */
  private pump(): void {
    this.timer = null;
    if (this.stopped) return;
    const until = performance.now() + SLICE_MS;
    while (performance.now() < until) {
      if (!this.reading) {
        const key = this.waiting.shift();
        if (key === undefined) break;
        if (!this.queued.has(key)) continue; // unloaded while it waited
        this.reading = { key, section: 0, into: new Map() };
      }
      const job = this.reading;
      const [cx, cz] = job.key.split(',').map(Number) as [number, number];
      const column: any = (this.bot.world as any).getColumn(cx, cz);
      if (!column) { this.queued.delete(job.key); this.reading = null; continue; }
      const sections: any[] = column.sections ?? [];
      if (job.section >= sections.length) {
        this.columns.set(job.key, job.into);
        this.queued.delete(job.key);
        this.reading = null;
        continue;
      }
      this.readSection(sections[job.section], job.section, job.into);
      job.section += 1;
    }
    if (this.waiting.length || this.reading) this.timer = setTimeout(() => this.pump(), PAUSE_MS);
  }

  private readSection(section: any, index: number, into: Column): void {
    const data = section?.data;
    if (!data || section.solidBlockCount === 0) return;
    // A section whose palette holds nothing of interest is skipped without looking at its blocks.
    const palette: number[] | undefined = data.palette;
    if (palette) { if (!palette.some((id) => this.nameOf(id) !== null)) return; }
    else if (typeof data.value === 'number' && this.nameOf(data.value) === null) return;
    const base = index << 12; // sixteen levels of y, each 256 positions
    for (let i = 0; i < SECTION; i++) {
      const name = this.nameOf(data.get(i));
      if (name === null) continue;
      let set = into.get(name);
      if (!set) { set = new Set(); into.set(name, set); }
      set.add(base | i); // i is (y << 8) | (z << 4) | x within the section
    }
  }

  private changed(at: Vec3, was: string | null, now: string | null): void {
    const column = this.columns.get(`${at.x >> 4},${at.z >> 4}`);
    if (!column) return; // not read yet: it will be read as it now stands
    const minY = (this.bot.game as any).minY ?? -64;
    const packed = ((at.y - minY) << 8) | ((at.z & 15) << 4) | (at.x & 15);
    if (was && BlockIndex.indexed(was)) column.get(was)?.delete(packed);
    if (now && BlockIndex.indexed(now)) {
      let set = column.get(now);
      if (!set) { set = new Set(); column.set(now, set); }
      set.add(packed);
    }
  }
}
