// med-4kmt.1, throwaway: the short trial of the long rows on fix A (med-4kmt.22), with one log per level damaged by hand.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'aside', true);
