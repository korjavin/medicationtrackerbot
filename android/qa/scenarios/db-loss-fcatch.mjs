// med-4kmt.1, throwaway: 124 at 3.5 MB until a loss, with the files as they stood when the restart was asked for.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'catch', true);
