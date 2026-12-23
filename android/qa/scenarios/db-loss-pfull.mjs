// Acceptance 4 on a build with the cut.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'product', true);
