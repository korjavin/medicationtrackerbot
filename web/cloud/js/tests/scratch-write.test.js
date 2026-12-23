// bd med-4kmt.13 — the throwaway write at each Android page load. That it keeps
// the engine from deleting the database is proven on devices (android/qa); here:
// where it runs, what it writes, and that it leaves nothing and throws nothing.
// The boot entries that call it: the last block, over the real scripts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { needsScratchWrite, scratchWrite, SCRATCH_DB } from '../scratch-write.js';
import { clearLocalVault } from '../account-delete.js';

const wv = (version) => `Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${version} Mobile Safari/537.36`;
const AFFECTED = wv('124.0.6367.219');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const names = async () => (await indexedDB.databases()).map((d) => d.name);
let lines;

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  lines = [];
  vi.stubGlobal('window', {
    wgNative: { addEventListener() {}, postMessage: (m) => lines.push(JSON.parse(JSON.parse(m).args.entry).line) },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Every value put into the scratch store, by key.
function spyPuts() {
  const put = IDBObjectStore.prototype.put;
  const seen = [];
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function spied(value, key) {
    seen.push({ db: this.transaction.db.name, tx: this.transaction, key, size: value.length });
    return put.call(this, value, key);
  });
  return seen;
}

describe('the gate', () => {
  it.each([
    ['WebView 113', wv('113.0.5672.136'), true],
    ['WebView 124', AFFECTED, true],
    ['99, fewer digits', wv('99.0.4844.88'), true],
    ['the last affected build', wv('160.0.8195.59'), true],
    ['the fixed build', wv('160.0.8195.60'), false],
    ['a later build of 160', wv('160.0.8200.1'), false],
    ['shortened 159', wv('159.0.0.0'), true],
    ['shortened 160: the build is unknown', wv('160.0.0.0'), true],
    ['shortened 161', wv('161.0.0.0'), false],
    ['161', wv('161.0.8300.10'), false],
    ['iPhone', IPHONE, false],
    ['desktop', DESKTOP, false],
    ['Firefox on Android', 'Mozilla/5.0 (Android 14; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', false],
    ['no user agent', undefined, false],
  ])('%s', (_, ua, runs) => {
    expect(needsScratchWrite(ua)).toBe(runs);
  });

  it('where it does not run, no database is opened, named or deleted', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    const del = vi.spyOn(indexedDB, 'deleteDatabase');
    for (const ua of [wv('160.0.8195.60'), wv('161.0.0.0'), IPHONE, DESKTOP]) await scratchWrite(ua);
    expect(open).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});

describe('the write', () => {
  it('writes what was measured: 90 values of 60,000 characters, 18 a transaction, then deletes it', async () => {
    const puts = spyPuts();
    await scratchWrite(AFFECTED);
    expect(puts.map((p) => p.key)).toEqual([...Array(90).keys()]);
    expect(new Set(puts.map((p) => p.size))).toEqual(new Set([60000]));
    expect(new Set(puts.map((p) => p.db))).toEqual(new Set([SCRATCH_DB]));
    expect(new Set(puts.map((p) => p.tx)).size).toBe(5);
    expect(await names()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('two loads at once both finish and leave nothing', async () => {
    await Promise.all([scratchWrite(AFFECTED), scratchWrite(AFFECTED)]);
    expect(await names()).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('what a killed load left is overwritten and deleted by the next', async () => {
    const db = await new Promise((res) => {
      const q = indexedDB.open(SCRATCH_DB, 1);
      q.onupgradeneeded = () => q.result.createObjectStore('s');
      q.onsuccess = () => res(q.result);
    });
    await new Promise((res) => {
      const tx = db.transaction('s', 'readwrite');
      for (let k = 0; k < 30; k++) tx.objectStore('s').put('x', k);
      tx.oncomplete = res;
    });
    db.close();
    expect(await names()).toEqual([SCRATCH_DB]);
    await scratchWrite(AFFECTED);
    expect(await names()).toEqual([]);
    expect(lines).toEqual([]);
  });
});

describe('a failure never reaches the start: nothing left, one line in the log', () => {
  const settled = () => vi.waitFor(() => expect(lines).toHaveLength(1));

  it('no room, in the middle of the write', async () => {
    const put = IDBObjectStore.prototype.put;
    let n = 0;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function full(value, key) {
      if (++n > 40) throw new DOMException('full', 'QuotaExceededError');
      return put.call(this, value, key);
    });
    await scratchWrite(AFFECTED);
    await settled();
    expect(lines).toEqual(['scratch write failed: QuotaExceededError']);
    expect(await names()).toEqual([]);
  });

  it('an aborted transaction', async () => {
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function abort(value, key) {
      const req = put.call(this, value, key);
      if (key === 20) this.transaction.abort();
      return req;
    });
    await scratchWrite(AFFECTED);
    await settled();
    expect(await names()).toEqual([]);
  });

  it('the database does not open, and the delete fails too', async () => {
    const fails = (name) => () => {
      const q = { error: new DOMException('x', name) };
      queueMicrotask(() => q.onerror());
      return q;
    };
    vi.spyOn(indexedDB, 'open').mockImplementation(fails('UnknownError'));
    const del = vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation(fails('AbortError'));
    await scratchWrite(AFFECTED);
    await settled();
    expect(lines).toEqual(['scratch write failed: UnknownError']);
    expect(del).toHaveBeenCalledExactlyOnceWith(SCRATCH_DB);
  });

  it('the first delete fails: tried once more', async () => {
    const real = indexedDB.deleteDatabase.bind(indexedDB);
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError'); }).mockImplementation(real);
    await scratchWrite(AFFECTED);
    await settled();
    expect(await names()).toEqual([]);
  });

  it('no indexedDB at all', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(scratchWrite(AFFECTED)).resolves.toBeUndefined();
    await settled();
  });
});

describe('an erase', () => {
  const leave = () => new Promise((res) => {
    const q = indexedDB.open(SCRATCH_DB, 1);
    q.onsuccess = () => res(q.result);
  });

  it('deletes what a killed load left', async () => {
    (await leave()).close();
    await clearLocalVault();
    expect(await names()).toEqual([]);
  });

  it('is not refused by another tab that is just writing it', async () => {
    const other = await leave();
    await clearLocalVault();
    other.close();
    await vi.waitFor(async () => expect(await names()).toEqual([]));
  });
});

// app.js, cloud-boot.js and local-boot.js run on load, so their real text runs
// here with import() caught. The rest of each boot has its own suites.
describe('the page entries', () => {
  const run = (file, ua, scratch) => {
    const src = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')
      .replace(/^import .*$/gm, '').replace(/\bimport\(/g, '__imp(');
    const imports = [];
    const imp = (spec) => {
      imports.push(spec.split('/').at(-1));
      if (spec.endsWith('/scratch-write.js')) return scratch();
      return new Promise(() => {}); // the boot itself stays open
    };
    const document = {
      documentElement: { classList: { add() {} } }, querySelector: () => null, readyState: 'complete', addEventListener() {},
    };
    const location = { hash: '', search: '', pathname: '/unlock', href: 'https://a.example/', origin: 'https://a.example' };
    const navigator = { userAgent: ua };
    const win = { document, location, navigator };
    const AsyncFunction = (async () => {}).constructor;
    new AsyncFunction('window', 'document', 'location', 'navigator', 'console', 'mountExitBar', '__imp', src)(
      win, document, location, navigator, { error() {}, warn() {} }, () => {}, imp,
    );
    return imports;
  };

  describe('local-boot.js starts it first, and waits for nothing', () => {
    const file = 'local-boot.js';

    it('Android: the first import, with the page\'s user agent, and the boot goes on beside it', async () => {
      const write = vi.fn(() => new Promise(() => {}));
      const imports = run(file, AFFECTED, () => Promise.resolve({ scratchWrite: write }));
      expect(imports[0]).toBe('scratch-write.js');
      expect(imports.length).toBeGreaterThan(1);
      await vi.waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(AFFECTED));
    });

    it('a module that does not load is swallowed (an unhandled rejection would fail this run)', async () => {
      expect(run(file, AFFECTED, () => Promise.reject(new Error('404'))).length).toBeGreaterThan(1);
      await new Promise((r) => { setTimeout(r, 0); });
    });

    it('elsewhere the module is not even loaded', () => {
      expect(run(file, IPHONE, () => Promise.reject(new Error('no')))).not.toContain('scratch-write.js');
      expect(run(file, DESKTOP, () => Promise.reject(new Error('no')))).not.toContain('scratch-write.js');
    });
  });

  // With an account the server has a copy, and a change there reaches everyone
  // at the deploy (Miles, bd med-4kmt.13): the app page and /unlock, /claim,
  // /recover never run it.
  it.each(['cloud-boot.js', 'app.js'])('account page %s: never loaded, on an affected Android either', (file) => {
    const imports = run(file, AFFECTED, () => Promise.reject(new Error('no')));
    expect(imports).not.toHaveLength(0); // the script did run
    expect(imports).not.toContain('scratch-write.js');
  });

  it('nothing but local-boot.js calls it, so no other account module does', () => {
    const dir = fileURLToPath(new URL('../', import.meta.url));
    const callers = readdirSync(dir).filter((f) => f.endsWith('.js') && /\bscratchWrite\b/.test(readFileSync(dir + f, 'utf8')));
    expect(callers.sort()).toEqual(['local-boot.js', 'scratch-write.js']);
  });
});
