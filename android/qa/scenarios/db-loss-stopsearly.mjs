import { run } from './db-loss-stops.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'early');
