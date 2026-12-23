// Every acceptance script once, on a build with the cut: do the scripts themselves work? No row of it counts.
import { run as product } from './db-loss-product.mjs';
import { run as stops } from './db-loss-stops.mjs';
import { run as full } from './db-loss-full.mjs';
import { run as refused } from './db-loss-refused.mjs';
export const retry = false;
export default async function pilot(ctx) {
  const failed = [];
  for (const [name, fn] of [
    ['product', () => product(ctx, { untouched: 1, exact: 1, forced: 1, kills: 12, time: 1 })],
    ['stops', () => stops(ctx, 'pilot')],
    ['full', () => full(ctx, 'pilot', true)],
    ['refused', () => refused(ctx, 1)],
  ]) {
    try { await fn(); } catch (e) { failed.push(name); ctx.log('PILOT FAILED', name, e?.stack || e); await ctx.shell('rm -f /data/local/tmp/dbl-full'); }
  }
  if (failed.length) throw new Error(`pilot: ${failed.join(', ')}`);
}
