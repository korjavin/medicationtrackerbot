// med-4kmt.13, throwaway: Miles's third case, the only one where the write can do harm.
import { run } from './db-loss-early.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'healthy');
