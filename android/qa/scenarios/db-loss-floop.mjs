// med-4kmt.19 / .20, throwaway: restart after restart on a phone that stays full, up to "can't be opened"; room; Try again.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'loop', true);
