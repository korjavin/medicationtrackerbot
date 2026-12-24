// Acceptance 8.
import { run } from './db-loss-product.mjs';
export const retry = false;
export default (ctx) => run(ctx, { kills: 200 });
