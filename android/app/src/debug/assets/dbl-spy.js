// med-4kmt.1, throwaway: every IndexedDB open to logcat, with the loss Chromium reports on it.
(() => {
  const open = IDBFactory.prototype.open;
  let seq = 0;
  const drop = IDBFactory.prototype.deleteDatabase;
  const scratch = (name, what) => {
    if (name !== 'wg-scratch') return;
    console.log(`dbl scratch ${what}`); // both arms say it, so a stop can aim at the same moment in both
    if (window.__dblNoWrite) throw new DOMException('off for the control', 'NotAllowedError');
  };
  IDBFactory.prototype.deleteDatabase = function (name) {
    scratch(name, 'delete');
    const req = drop.call(this, name);
    if (name === 'wg-scratch') req.addEventListener('success', () => console.log('dbl scratch gone'));
    return req;
  };
  IDBFactory.prototype.open = function (...args) {
    scratch(args[0], 'open');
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
