// The rows with stops, a few tries each: do saving and reading back still work with this page? Counts for nothing.
import { run } from './db-loss-stops.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'pilot');
