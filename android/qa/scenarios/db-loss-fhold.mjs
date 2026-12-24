// med-4kmt.16 / .19: nothing reopens after the engine's close, at 0.2 MB (and on Android 14 also with no room at all).
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'hold', true);
