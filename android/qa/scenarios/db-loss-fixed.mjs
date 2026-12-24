// med-4kmt.13 acceptance 3: real stops on a build that has the throwaway write. Only the two kinds of stop
// that hit the app most: while saving, and Home then stopped while saving. Per run 500 stops; fixed: one run
// on 124, two on 113, where the fault is rarer. It proves something only by the half records it provoked:
// each one led to a loss without the write. `oldLog` says whether the write ran (the old log is gone).
import dbLossRate from './db-loss-rate.mjs';
export const retry = false;
export default (ctx) => { ctx.dbLossPlan = [['app', 'save', 250], ['app', 'home', 250]]; return dbLossRate(ctx); };
