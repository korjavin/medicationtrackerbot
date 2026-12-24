// Acceptance 5, on the build with the cut and on its base.
import { run } from './db-loss-product.mjs';
export const retry = false;
export default (ctx) => run(ctx, { time: 50, extreme: 15 });
