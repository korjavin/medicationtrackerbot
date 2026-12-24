// med-4kmt.16: no room at all, the app's own saves until refused; the cut, the cut with nothing reopened, or neither.
import { run } from './db-loss-full.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'now', true); // this branch only; the counted row is part 'zero'
