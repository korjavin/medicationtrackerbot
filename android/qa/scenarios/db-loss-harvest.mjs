// med-4kmt.1, throwaway: real half records from stops on this WebView, through the arms of db-loss-repair.
import { run } from './db-loss-repair.mjs';
export const retry = false;
export default (ctx) => run(ctx, 'harvest');
