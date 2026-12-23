// med-4kmt.1, throwaway: every IndexedDB open to logcat, with the loss Chromium reports on it.
(() => {
  // What the person sees first: Today, or one of the two storage screens (local-lost.js).
  let last;
  const watch = () => {
    const held = document.querySelector('.wg-held h1')?.textContent;
    const now = held ? (/be opened/.test(held) ? 'unreadable' : 'lost')
      : document.querySelector('.wg-tabbar')?.getClientRects().length && document.querySelector('#today-content')?.childElementCount ? 'today' : null;
    if (now && now !== last) { last = now; console.log(`dbl shown ${now}`); }
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  // Why a write was given up: the engine's own name and message. Listens only.
  const begin = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...a) {
    const tx = begin.apply(this, a);
    if (a[1] === 'readwrite') tx.addEventListener('abort', () => console.log(`dbl abort ${this.name}: ${tx.error?.name}: ${tx.error?.message}`));
    return tx;
  };
  const open = IDBFactory.prototype.open;
  let seq = 0;
  const drop = IDBFactory.prototype.deleteDatabase;
  const scratch = (name, what) => {
    if (name !== 'wg-scratch') return;
    console.log(`dbl scratch ${what}`); // both arms say it, so a stop can aim at the same moment in both
    // sessionStorage: a reload without the write, by the test (full disk).
    if (window.__dblNoWrite || sessionStorage.getItem('dblNoWrite')) throw new DOMException('off for the control', 'NotAllowedError');
  };
  IDBFactory.prototype.deleteDatabase = function (name) {
    scratch(name, 'delete');
    const req = drop.call(this, name);
    if (name === 'wg-scratch') {
      req.addEventListener('success', () => console.log('dbl scratch gone'));
      req.addEventListener('error', () => console.log(`dbl scratch error at delete: ${req.error}`));
    }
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
    if (args[0] === 'wg-scratch') {
      req.addEventListener('error', () => console.log(`dbl scratch error at open: ${req.error}`));
      req.addEventListener('success', () => {
        const db = req.result;
        const begin = db.transaction;
        let i = 0;
        db.addEventListener('close', () => console.log('dbl scratch closed by the engine'));
        db.transaction = function (...a) {
          const tx = begin.apply(db, a); const no = ++i;
          tx.addEventListener('abort', () => console.log(`dbl scratch abort in transaction ${no}: ${tx.error}`));
          return tx;
        };
      });
    }
    req.addEventListener('success', () => {
      say('success');
      req.result.addEventListener('close', () => say('close'));
      req.result.addEventListener('versionchange', (e) => say('versionchange', { to: e.newVersion }));
    });
    req.addEventListener('error', () => say('error', { error: String(req.error) }));
    return req;
  };
})();
