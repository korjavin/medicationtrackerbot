// Rule K8: only the rows in which another process holds the lock while the app starts.
import { run } from './db-loss-lock.mjs';
export const retry = false;
export default (ctx) => run(ctx, true);
