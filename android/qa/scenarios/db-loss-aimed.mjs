// med-4kmt.13, throwaway: a healthy store, two early stops from the span in which the write runs (Archie, Zulip 108374).
import { run } from './db-loss-early.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'aimed');
