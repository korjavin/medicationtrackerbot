// med-4kmt.1, throwaway: the short row on the 1.0 commit, 12 tries per WebView, with the gate of the long rows.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'short', true);
