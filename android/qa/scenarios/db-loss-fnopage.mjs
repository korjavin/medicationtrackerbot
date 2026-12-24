// med-4kmt.1, throwaway: proves the count from the files before the long rows (Miles 116277), and what a "no page" try does.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'nopage', true);
