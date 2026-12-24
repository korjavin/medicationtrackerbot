// med-4kmt.19 / .20, Miles 111167: the finished restart on a full phone (no room, 0.2 MB), nothing held back by the test.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'done', true);
