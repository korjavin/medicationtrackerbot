// med-4kmt.1, throwaway: every IndexedDB open to logcat, with the loss Chromium reports on it.
(() => {
  // What the person sees first: Today, or one of the two storage screens (local-lost.js).
  let last; let tab;
  const watch = () => {
    const held = document.querySelector('.wg-held h1')?.textContent;
    const now = held ? (/be opened/.test(held) ? 'unreadable' : 'lost')
      : document.querySelector('.wg-tabbar')?.getClientRects().length && (document.querySelector('#today-content')?.childElementCount || document.querySelector('#settings-view')?.getClientRects().length) ? 'today' : null; // after a restore the app opens in Settings
    if (now && now !== last) { last = now; console.log(`dbl shown ${now}`); }
    const on = document.querySelector('.wg-tabbar .wg-tab[aria-current="page"]')?.dataset.navId;
    if (on && on !== tab) { tab = on; console.log(`dbl tab ${on}`); } // does the page still answer a tap?
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  // Why a write was given up: the engine's own name and message. Listens only.
  const begin = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...a) {
    const tx = begin.apply(this, a);
    if (a[1] === 'readwrite') tx.addEventListener('abort', () => console.log(`dbl abort ${this.name}: ${tx.error?.name}: ${tx.error?.message}`));
    if (a[1] === 'readwrite' && window.__dblWrites) {
      ops.set(tx, []);
      for (const ev of ['complete', 'abort']) tx.addEventListener(ev, () => console.log(`dbl write ${ev} ${this.name}: ${ops.get(tx).slice(0, 12).join(', ') || 'nothing asked'} (${ops.get(tx).length})`));
    }
    return tx;
  };
  // Every write asked for, with its store and key (med-4kmt.19 acceptance 3a, 5): does the untouched app write by itself?
  const ops = new WeakMap();
  if (window.__dblWrites) {
    for (const op of ['put', 'add', 'delete', 'clear']) {
      const real = IDBObjectStore.prototype[op];
      IDBObjectStore.prototype[op] = function (...a) {
        const v = a[0];
        ops.get(this.transaction)?.push(`${op} ${this.name} ${op === 'clear' ? '' : String(a[1] ?? (op === 'delete' ? v : v?.recordId ?? v?.key ?? v?.id ?? '?')).slice(0, 60)}`.trim());
        return real.apply(this, a);
      };
    }
    for (const op of ['setItem', 'removeItem']) {
      const real = Storage.prototype[op];
      Storage.prototype[op] = function (...a) { console.log(`dbl write ${this === window.localStorage ? 'localStorage' : 'sessionStorage'} ${op} ${a[0]}`); return real.apply(this, a); };
    }
  }
  // The moment the page asks for the restart (native/index.js call() builds the message right before sending). Listens only.
  const text = JSON.stringify;
  JSON.stringify = function (v, ...a) {
    if (v && v.op === 'app.restart') console.log(`dbl restart asked ${text(v.args)}`);
    if (v && v.id && ASKS.includes(v.op)) { asks.set(v.id, v.op); console.log(`dbl shell asked ${v.op} ${v.id}`); }
    return text.call(this, v, ...a);
  };
  // How long the shell takes to answer the start's two questions (Archie 111417, L10). Listens only.
  const ASKS = ['shell.ops', 'local.state']; const asks = new Map();
  try {
    window.wgNative?.addEventListener('message', (e) => {
      let id; let result; try { ({ id, result } = JSON.parse(e.data)); } catch { return; }
      // This process's own cut line, from its memory: on a full phone the disk may refuse it.
      if (id === 'dbl-cut') { for (const l of String(result).split('\n').filter((x) => /shell (log|manifest) cut /.test(x)).slice(-6)) console.log(`dbl cutline ${l}`); return; }
      if (!asks.has(id)) return;
      console.log(`dbl shell answered ${asks.get(id)} ${id}`);
      if (asks.get(id) === 'shell.ops') window.wgNative.postMessage('{"op":"diag.read","args":{},"id":"dbl-cut"}');
      asks.delete(id);
    });
  } catch (e) { console.log(`dbl shell not heard ${e}`); }
  // Reads the files like an opening does (Archie 111293): none may come in a start.
  const list = IDBFactory.prototype.databases;
  if (list) IDBFactory.prototype.databases = function (...a) { console.log('dbl other databases'); return list.apply(this, a); };
  const open = IDBFactory.prototype.open;
  // `--es dblHold <token>` (med-4kmt.16, "nothing reopens"): from the engine's first close on, no open and no delete
  // of this process reaches the engine. sessionStorage carries it over the page's own reload.
  const hold = window.__dblHold;
  let shut = false;
  // `once`: one opening per page, every later one is held (W15 of med-4kmt.20); the test's own reading passes.
  const isShut = () => !window.__dblTest && (shut || (hold && sessionStorage.getItem('dblHold') === hold));
  let seq = 0;
  const drop = IDBFactory.prototype.deleteDatabase;
  const scratch = (name, what) => {
    if (name !== 'wg-scratch') return;
    console.log(`dbl scratch ${what}`); // both arms say it, so a stop can aim at the same moment in both
    // sessionStorage: a reload without the write, by the test (full disk).
    if (window.__dblNoWrite || sessionStorage.getItem('dblNoWrite')) throw new DOMException('off for the control', 'NotAllowedError');
  };
  IDBFactory.prototype.deleteDatabase = function (name) {
    if (isShut()) { console.log(`dbl open ${JSON.stringify({ db: name, ev: 'held delete' })}`); return new EventTarget(); }
    console.log(`dbl other delete ${name}`);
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
    const by = String(new Error().stack).split('\n').slice(2, 12)
      .map((l) => l.trim().replace(/https:\/\/[^/]+/, '')).join(' < ').slice(0, 1200);
    const say = (ev, more) => console.log(`dbl open ${JSON.stringify({ n, db: args[0], ev, ...more, by })}`);
    if (isShut()) { say('held'); return new EventTarget(); }
    say('asked');
    if (hold?.startsWith('once')) shut = true;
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
      req.result.addEventListener('close', () => { say('close'); if (hold) { shut = true; sessionStorage.setItem('dblHold', hold); } });
      req.result.addEventListener('versionchange', (e) => say('versionchange', { to: e.newVersion }));
    });
    req.addEventListener('error', () => say('error', { error: String(req.error) }));
    return req;
  };
})();
