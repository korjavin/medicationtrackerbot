// med-4kmt.13, throwaway: a half record, then two early stops from the span in which the write runs.
import { run } from './db-loss-early.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'badaimed');
