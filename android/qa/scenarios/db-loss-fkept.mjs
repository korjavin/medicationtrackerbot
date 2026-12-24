// med-4kmt.1, throwaway: the three kept databases on a phone that stays full after the repair (Miles 112606, condition 3).
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'kept', true);
