// med-4kmt.1, throwaway: every IndexedDB open to logcat, with the loss Chromium reports on it.
(() => {
  const open = IDBFactory.prototype.open;
  let seq = 0;
  IDBFactory.prototype.open = function (...args) {
    const n = ++seq;
    const by = String(new Error().stack).split('\n').slice(2, 6)
      .map((l) => l.trim().replace(/https:\/\/[^/]+/, '')).join(' < ').slice(0, 400);
    const say = (ev, more) => console.log(`dbl open ${JSON.stringify({ n, db: args[0], ev, ...more, by })}`);
    const req = open.apply(this, args);
    req.addEventListener('upgradeneeded', (e) => say('upgrade', { old: e.oldVersion, dataLoss: e.dataLoss, dataLossMessage: e.dataLossMessage }));
    req.addEventListener('success', () => {
      say('success');
      req.result.addEventListener('close', () => say('close'));
      req.result.addEventListener('versionchange', (e) => say('versionchange', { to: e.newVersion }));
    });
    req.addEventListener('error', () => say('error', { error: String(req.error) }));
    return req;
  };
})();
