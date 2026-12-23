// med-4kmt.1, throwaway: the counted round's swipe rows alone, for the runs whose swipes did not register.
import dbLossRate from './db-loss-rate.mjs';
export const retry = false;
export default (ctx) => { ctx.dbLossPlan = [['app', 'swipe', 100], ['bare', 'swipe', 50]]; return dbLossRate(ctx); };
