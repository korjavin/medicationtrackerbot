import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const DB_JS = path.join(REPO_ROOT, 'web/static/js/db.js');

function deepClone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  return a > b ? 1 : -1;
}

class FakeCollection {
  constructor(items, { table = null, sourceIds = null } = {}) {
    this.items = items;
    this._reversed = false;
    this._limit = null;
    this._table = table;
    this._sourceIds = sourceIds;
    this._filters = [];
  }

  reverse() {
    this._reversed = !this._reversed;
    return this;
  }

  limit(value) {
    this._limit = value;
    return this;
  }

  filter(predicate) {
    this._filters.push(predicate);
    return this;
  }

  _materialize() {
    let items = this.items;
    for (const pred of this._filters) {
      items = items.filter(pred);
    }
    return items;
  }

  async toArray() {
    let results = this._materialize().map((item) => deepClone(item));
    if (this._reversed) {
      results = results.reverse();
    }
    if (typeof this._limit === 'number') {
      results = results.slice(0, this._limit);
    }
    return results;
  }

  async count() {
    return this._materialize().length;
  }

  // Mutate matching rows. Accepts either a function (called with the
  // record so the caller can assign fields in place) or an object whose
  // keys are merged into each record. Mirrors the subset of Dexie's
  // Collection.modify we use.
  async modify(changesOrFn) {
    if (!this._table) {
      throw new Error('FakeCollection.modify requires a backing table');
    }
    const matching = this._materialize();
    for (const item of matching) {
      const key = item[this._table.primaryKey];
      const stored = this._table.rows.get(key);
      if (!stored) continue;
      if (typeof changesOrFn === 'function') {
        const draft = { ...stored };
        changesOrFn(draft);
        this._table.rows.set(key, draft);
      } else {
        this._table.rows.set(key, { ...stored, ...deepClone(changesOrFn) });
      }
    }
    return matching.length;
  }
}

class FakeWhereClause {
  constructor(table, field) {
    this.table = table;
    this.field = field;
  }

  equals(value) {
    const matched = this.table._values().filter((item) => item[this.field] === value);
    return new FakeCollection(matched, { table: this.table });
  }

  anyOf(values) {
    const set = new Set(values);
    const matched = this.table._values().filter((item) => set.has(item[this.field]));
    return new FakeCollection(matched, { table: this.table });
  }

  between(start, end) {
    const matched = this.table._values().filter((item) => item[this.field] >= start && item[this.field] <= end);
    return new FakeCollection(matched, { table: this.table });
  }
}

class FakeTable {
  constructor(primaryKey, autoIncrement) {
    this.primaryKey = primaryKey;
    this.autoIncrement = autoIncrement;
    this.rows = new Map();
    this.nextId = 1;
  }

  _values() {
    return [...this.rows.values()];
  }

  _assignPrimaryKey(record) {
    let key = record[this.primaryKey];
    if ((key === undefined || key === null) && this.autoIncrement) {
      key = this.nextId;
      this.nextId += 1;
      record[this.primaryKey] = key;
      return key;
    }

    if (this.autoIncrement && Number.isFinite(Number(key))) {
      this.nextId = Math.max(this.nextId, Number(key) + 1);
    }

    if (key === undefined || key === null) {
      throw new Error(`Missing primary key: ${this.primaryKey}`);
    }

    return key;
  }

  async add(record) {
    const cloned = deepClone(record);
    const key = this._assignPrimaryKey(cloned);
    this.rows.set(key, cloned);
    return key;
  }

  async put(record) {
    const cloned = deepClone(record);
    const key = this._assignPrimaryKey(cloned);
    this.rows.set(key, cloned);
    return key;
  }

  async get(key) {
    const value = this.rows.get(key);
    return value ? deepClone(value) : undefined;
  }

  async update(key, changes) {
    const existing = this.rows.get(key);
    if (!existing) return 0;
    this.rows.set(key, { ...existing, ...deepClone(changes) });
    return 1;
  }

  async delete(key) {
    this.rows.delete(key);
  }

  async clear() {
    this.rows.clear();
  }

  where(field) {
    return new FakeWhereClause(this, field);
  }

  orderBy(field) {
    const sorted = this._values().slice().sort((a, b) => compareValues(a[field], b[field]));
    return new FakeCollection(sorted);
  }

  async toArray() {
    return this._values().map((item) => deepClone(item));
  }
}

class FakeDexie {
  constructor(name) {
    this.name = name;
    this.tables = {};
  }

  version() {
    return {
      stores: (schema) => {
        for (const [tableName, schemaText] of Object.entries(schema)) {
          // Dexie drops a table when its schema entry is null (db.js v7
          // drops the bot-mode offline write queues).
          if (schemaText === null) {
            delete this.tables[tableName];
            delete this[tableName];
            continue;
          }
          const firstToken = schemaText.split(',')[0].trim();
          const autoIncrement = firstToken.startsWith('++');
          const primaryKey = firstToken
            .replace(/^\+\+/, '')
            .replace(/[&*]/g, '')
            .trim();

          if (!this.tables[tableName]) {
            this.tables[tableName] = new FakeTable(primaryKey, autoIncrement);
          }
          this[tableName] = this.tables[tableName];
        }
      }
    };
  }

  // Minimal Dexie transaction shim. The fake tables are already
  // synchronous in-memory mutations, so a transaction is just running
  // the callback. Mode and table arguments are accepted but unused.
  async transaction(_mode, _table, cb) {
    return await cb();
  }
}

function evalWithSourceURL(window, source, scriptPath) {
  window.eval(`${source}\n//# sourceURL=file://${scriptPath}`);
}

export function loadDbEnv({ local = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html${local ? ' class="wg-local-vault"' : ''}><body></body></html>`, {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });

  const { window } = dom;
  // A table of the database read at all: what makes the real Dexie open it.
  let touches = 0;
  window.Dexie = class extends FakeDexie {
    constructor(name) {
      super(name);
      return new Proxy(this, { get: (db, key) => { if (Object.hasOwn(db.tables, key)) touches += 1; return Reflect.get(db, key); } });
    }
  };
  window.SyncDebug = { info() {} };

  const source = fs.readFileSync(DB_JS, 'utf8');
  evalWithSourceURL(window, source, DB_JS);

  return {
    window,
    touched: () => touches,
    cleanup: () => dom.window.close()
  };
}
