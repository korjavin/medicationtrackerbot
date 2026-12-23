// Acceptance 4 on a build with the cut: the app's own saves use the room up.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'more', true);
