// Collect so many of something and put them in a chest, however many trips it takes.
import type { ActorRoutine } from '../env.ts';
import type { Vec } from '../backend/types.ts';
import type { GameData } from '../gamedata.ts';
import { throwIfAborted } from '../core/errors.ts';
import { MINUTE, Params, blocked, completed, fmt, held } from './helpers.ts';
import { chestsIn, isShared } from './home.ts';

const MINED = new Set(['coal', 'raw_copper', 'raw_iron', 'raw_gold', 'redstone', 'lapis_lazuli', 'diamond']);
const LOAD = 128; // as much as is carried home in one go

export function collectForRoutine(game: GameData): ActorRoutine<{ item: string; count: number; chest: Vec | null; done: number }> {
  return {
    name: 'collect_for',
    summary: 'Collect a number of some item from the land or the mine (smelting or crafting it if need be) and put them in a chest, over as many trips as it takes. Counts what has really gone into the chest; nothing is taken from the shared chests to do it.',
    params: '{item: "iron_ingot", count: 64, x?, y?, z? (the chest; default: your own, or the nearest shared one), done?: 0 (already put in)}',
    parse(raw) {
      const p = new Params('collect_for', '{item, count, x?, y?, z?, done?}', raw);
      const item = p.string('item');
      if (!game.isItem(item)) throw p.error(`unknown item "${item}"`);
      return { item, count: p.number('count', { min: 1, max: 4096 }), chest: p.has('x') ? p.pos() : null, done: p.number('done', { min: 0, max: 4096, fallback: 0 }) };
    },
    goal: (p) => `collecting ${p.count} ${p.item} for a chest`,
    until: (p) => `${p.count} ${p.item} have been put in`,
    deadlineMs: () => 300 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      let delivered = Math.max(p.done, Number(ctx.progress.delivered ?? 0));
      const raw = game.smeltInputs(p.item).find((r) => MINED.has(r)) ?? null;
      const ore = MINED.has(p.item) ? p.item : raw;
      const natural = game.naturalSource(p.item);
      let barren = 0;
      let why = '';
      const evidence = () => ({ delivered, target: p.count, carried: held(backend, [p.item]), ...(raw ? { [`${raw}_carried`]: held(backend, [raw]) } : {}) });
      const handsOff = (ms: number) => ctx.env.state.set('hands_off_store_until', ms ? ctx.env.clock.now() + ms : 0);
      try {
      while (delivered < p.count) {
        throwIfAborted(ctx.signal);
        handsOff(20 * MINUTE);
        const want = Math.min(p.count - delivered, LOAD);
        const before = held(backend, [p.item]) + (raw ? held(backend, [raw]) : 0);
        if (held(backend, [p.item]) < want) {
          if (ore) {
            const short = want - before;
            if (short > 0) why = (await ctx.child('strip_mine', { item: ore, count: held(backend, [ore]) + Math.min(short, 48), shared: true, length: 64 })).summary;
            if (raw && held(backend, [raw]) > 0) why = (await ctx.child('smelt', { item: p.item, count: held(backend, [p.item]) + held(backend, [raw]) })).summary;
          } else if (natural) why = (await ctx.child('gather', { blocks: natural, items: [p.item], count: Math.min(want, 64) })).summary;
          else why = (await ctx.child('prepare', { items: { [p.item]: Math.min(want, 64) } })).summary;
        }
        const have = held(backend, [p.item]);
        const gained = have + (raw ? held(backend, [raw]) : 0) - before;
        if (have > 0) {
          const me = backend.position();
          const stores = ctx.env.townBuildings().filter((b) => isShared(b) && b.take_only !== true).sort((a, b) => Math.hypot(a.origin.x - me.x, a.origin.z - me.z) - Math.hypot(b.origin.x - me.x, b.origin.z - me.z));
          const chests: Vec[] = p.chest ? [p.chest] : ctx.env.home()?.chest ? [ctx.env.home()!.chest!] : [];
          if (!p.chest) for (const store of stores) {
            if (chests.length >= 4) break;
            await backend.goto({ kind: 'near', pos: store.origin, range: 6 }, { signal: ctx.signal, timeoutMs: 5 * MINUTE });
            chests.push(...chestsIn((pos) => backend.blockName(pos), store.origin, store.size));
          }
          if (!chests.length) return blocked('there is no chest to put them in', 'Give the chest with x, y, z, or set one up.', evidence());
          for (const chest of chests) {
            const n = held(backend, [p.item]);
            const put = Math.min(n, p.count - delivered);
            if (put <= 0) break;
            await ctx.child('transfer', { pos: chest, deposit: { [p.item]: put } });
            const went = n - held(backend, [p.item]);
            if (went > 0) { delivered += went; ctx.save({ delivered }); ctx.env.log(`${delivered} of ${p.count} ${p.item} in the chest at ${fmt(chest)}`); }
          }
        }
        barren = gained <= 0 && held(backend, [p.item]) >= have ? barren + 1 : 0;
        if (barren >= 3) return blocked(`${delivered} of ${p.count} ${p.item} put in; the last tries brought nothing: ${why}`, 'Done again later it carries on from what is already in the chest.', evidence());
      }
      return completed(`all ${p.count} ${p.item} are in the chest`, evidence());
      } finally { handsOff(0); }
    },
  };
}
