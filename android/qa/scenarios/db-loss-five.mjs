// med-4kmt.13, throwaway: a healthy store, five starts in a row cut short early (Miles, Zulip 108355; for information).
import { run } from './db-loss-early.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'five');
