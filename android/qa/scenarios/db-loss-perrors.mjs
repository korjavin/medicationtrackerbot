// Acceptance 11 at the MANIFEST and at CURRENT, on the base build: what does the app show there without the cut?
import { run } from './db-loss-product.mjs';
export const retry = false;
export default (ctx) => run(ctx, { errors: 10 });
