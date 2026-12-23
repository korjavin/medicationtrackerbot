// med-4kmt.13, throwaway: an app that dies at the same moment at every start (Archie, Zulip 108353).
import { run } from './db-loss-early.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'loop');
