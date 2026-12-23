// med-4kmt.13, throwaway: two tries of every full-disk case, for a quick first answer.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'first');
