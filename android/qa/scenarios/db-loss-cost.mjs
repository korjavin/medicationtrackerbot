// med-4kmt.1, throwaway: which start destroys the log, what repair and throwaway write cost, what can go wrong.
import { run } from './db-loss-repair.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'cost');
