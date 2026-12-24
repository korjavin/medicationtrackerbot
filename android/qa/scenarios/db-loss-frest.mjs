// med-4kmt.19 / .20 acceptance 3a, 5 (Archie 111255): the app open on a full phone and left alone for 15 minutes.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'rest', true);
