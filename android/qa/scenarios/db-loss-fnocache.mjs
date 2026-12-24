// med-4kmt.20, Webb's trial: nothing reopens and no MedTrackerDB, 0.2 MB. Ends early if MedTrackerDB is opened at all.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'nocache', true);
