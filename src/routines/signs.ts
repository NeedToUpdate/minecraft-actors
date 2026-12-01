// Signs: what a place is, said where it stands. Actors put them up on what they build and read the ones they pass.
import type { ActorRoutine } from '../env.ts';
import type { Vec } from '../backend/types.ts';
import type { GameData } from '../gamedata.ts';
import { throwIfAborted } from '../core/errors.ts';
import { MINUTE, Params, blocked, completed, fmt, held, topOfColumn } from './helpers.ts';

/** Words laid out for a sign: four lines of fifteen letters. Null when they do not fit. */
export function signLines(text: string): string[] | null {
  const lines: string[] = [];
  for (const word of text.trim().split(/\s+/)) {
    const last = lines.at(-1);
    if (word.length > 15) return null;
    if (last !== undefined && last.length + 1 + word.length <= 15) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines.length && lines.length <= 4 ? lines : null;
}

export function putSignRoutine(game: GameData): ActorRoutine<{ text: string; pos: Vec }> {
  const signs = game.blocksMatching(/^(?!.*(wall|hanging)).*_sign$/);
  return {
    name: 'put_sign',
    summary: 'Put up a standing sign at a place (or write anew on the one that stands within two blocks of it): whose house it is, what a shared place is for. Makes the sign itself. Others read it as they pass.',
    params: '{text: "Pip\'s house. Wipe your feet", x, y, z}. Up to four lines of fifteen letters; x, y, z is where it should stand.',
    parse(raw) {
      const p = new Params('put_sign', '{text, x, y, z}', raw);
      const text = p.string('text');
      if (!signLines(text)) throw p.error('"text" must fit four lines of fifteen letters, with no word longer than fifteen');
      return { text, pos: p.pos() };
    },
    goal: (p) => `putting up a sign: "${p.text}"`,
    until: () => 'the sign stands and carries the words',
    deadlineMs: () => 8 * MINUTE,
    async run(ctx, p) {
      const { backend } = ctx.env;
      const lines = signLines(p.text)!;
      const walk = await backend.goto({ kind: 'near', pos: p.pos, range: 3 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
      if (!walk.arrived) return blocked(`could not reach ${fmt(p.pos)} to put up the sign: ${walk.detail ?? walk.reason}`, 'Name a spot that can be walked to.', { pos: walk.pos });
      const old = backend.findBlocks(signs, { radius: 6, max: 12, exposedOnly: false }).find((s) => Math.abs(s.x - p.pos.x) <= 2 && Math.abs(s.z - p.pos.z) <= 2 && Math.abs(s.y - p.pos.y) <= 2);
      if (old) return (await backend.writeSign(old, lines, ctx.signal)) ? completed(`the sign at ${fmt(old)} says "${p.text}"`, { at: old }) : blocked(`could not write on the sign at ${fmt(old)}`, 'It may be waxed. Put one up a few blocks away.', { at: old });
      if (!held(backend, signs)) {
        // Of the wood that is carried, else whatever can be had.
        const woods = Object.keys(backend.inventory()).map((n) => /^(.+)_(log|planks)$/.exec(n)?.[1]).filter((w): w is string => !!w && signs.includes(`${w}_sign`));
        for (const wood of [...new Set([...woods, 'oak'])].slice(0, 3)) if ((await ctx.child('prepare', { items: { [`${wood}_sign`]: 1 } })).status === 'completed') break;
        await backend.goto({ kind: 'near', pos: p.pos, range: 3 }, { signal: ctx.signal, timeoutMs: 4 * MINUTE });
      }
      const sign = signs.find((n) => held(backend, [n]) > 0);
      if (!sign) return blocked('no sign could be made', 'Six planks of one wood and a stick make three signs.', {});
      const open = (v: Vec) => /^(air|short_grass|fern|dandelion|poppy)$/.test(backend.blockName(v) ?? '');
      for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]] as const) {
        throwIfAborted(ctx.signal);
        const top = topOfColumn(backend, p.pos.x + dx, p.pos.z + dz);
        if (top === null || Math.abs(top + 1 - p.pos.y) > 3) continue;
        const spot = { x: p.pos.x + dx, y: top + 1, z: p.pos.z + dz };
        if (!open(spot) || /_path$|farmland|_door$|water/.test(backend.blockName({ ...spot, y: top }) ?? '')) continue;
        if (backend.blockName(spot) !== 'air') await backend.dig(spot, ctx.signal);
        if (!(await backend.place(sign, spot, ctx.signal)).placed) continue;
        if (await backend.writeSign(spot, lines, ctx.signal)) return completed(`sign up at ${fmt(spot)}: "${p.text}"`, { at: spot });
        return blocked(`the sign stands at ${fmt(spot)} but the words did not take`, 'Run put_sign there again: it writes on the one that stands.', { at: spot });
      }
      return blocked(`no free square for a sign by ${fmt(p.pos)}`, 'Name another spot.', {});
    },
  };
}
