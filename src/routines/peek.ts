// Looking into a chest one passes.
import type { ActorRoutine } from '../env.ts';
import type { Vec } from '../backend/types.ts';
import { MINUTE, Params, approach, blocked, completed, fmt } from './helpers.ts';

export const peekChest: ActorRoutine<{ pos: Vec }> = {
  name: 'peek_chest',
  summary: 'Look into a chest (anyone\'s) without touching what is in it, and remember what you saw. To take something that is not yours, ask its owner first with ask_to_take.',
  params: '{x, y, z}',
  parse(raw) { return { pos: new Params('peek_chest', '{x, y, z}', raw).pos() }; },
  goal: (p) => `looking into the chest at ${fmt(p.pos)}`,
  until: () => 'its contents have been seen',
  deadlineMs: () => 2 * MINUTE,
  async run(ctx, p) {
    const { backend, state, clock } = ctx.env;
    if (!(await approach(backend, p.pos, ctx.signal, MINUTE))) return blocked(`could not reach the chest at ${fmt(p.pos)}`, 'Let it be.', {});
    try {
      const session = await backend.openContainer(p.pos, ctx.signal);
      const contents = session.contents();
      session.close();
      state.set(`peeked:${fmt(p.pos)}`, { contents, at: clock.now() });
      return completed(`looked into the chest at ${fmt(p.pos)}`, { pos: p.pos, contents });
    } catch (err) {
      return blocked(`could not open the chest at ${fmt(p.pos)}`, 'Let it be.', { detail: (err as Error).message });
    }
  },
};
