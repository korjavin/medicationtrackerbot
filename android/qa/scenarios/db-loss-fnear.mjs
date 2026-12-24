// Miles 111281: today's version at 0.2 MB, nothing held back; with the cut, or without it on the base build.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'near', true);
