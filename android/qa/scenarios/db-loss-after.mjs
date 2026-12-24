// med-4kmt.1, throwaway: a save before the throwaway write, kills during it, a full disk; what is left behind.
import { run } from './db-loss-repair.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'after');
