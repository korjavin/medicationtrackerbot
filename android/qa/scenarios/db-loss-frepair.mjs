// med-4kmt.1, throwaway: the short trial of the long rows for a repair (med-4kmt.24), and for a moment without adb.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'repair', true);
