// med-4kmt.13, throwaway: the app's own scratch write on a full disk. Only on a build that has the write.
import { run } from './db-loss-repair.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'full');
