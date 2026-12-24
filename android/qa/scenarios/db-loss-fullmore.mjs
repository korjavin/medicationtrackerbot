// med-4kmt.13, throwaway: a full disk with a half record already there, and with the app's own saves filling it.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'more');
