// Does the full-disk script itself work, the filling above all? No row of it counts.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'pilot', true);
