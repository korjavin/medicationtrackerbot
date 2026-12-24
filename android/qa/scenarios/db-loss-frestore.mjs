// Throwaway (med-4kmt.28, Miles 119469): a 3 MB backup restored through Settings, and the phone fills up during the save.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'restore', true);
