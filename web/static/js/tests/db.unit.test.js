import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { JSDOM } from 'jsdom';
import { loadDbEnv } from './helpers/db-harness.js';
import { allowConsoleNoise, getGlobalSpies } from './helpers/setup.js';

describe('db.js store behavior', () => {
  beforeEach(() => {
    allowConsoleNoise();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // bd med-4kmt.20: opened next to the records' database, it can lose them on a
  // full phone. Today and every optimistic save still go through these caches.
  it('without an account every cache works from memory and the database is never touched', async () => {
    const { window, cleanup, touched } = loadDbEnv({ local: true });
    const { ApiCache, MedicationStore, IntakeHistoryStore, WorkoutStore, FoodProductsStore } = window.MedTrackerDB;
    const data = { list: [1] };
    await ApiCache.set('history_a', data);
    data.list.push(2); // the caller's object is not the cache's
    expect(await ApiCache.get('history_a')).toEqual({ list: [1] });
    (await ApiCache.get('history_a')).list.push(3);
    expect(await ApiCache.get('history_a')).toEqual({ list: [1] });
    await ApiCache.setWithMeta('history_b', 'b', 5);
    await ApiCache.set('bp', 'c');
    expect(await ApiCache.getWithMeta('history_b')).toEqual({ data: 'b', timestamp: 5 });
    expect(await ApiCache.get('nothing')).toBeNull();
    expect(await ApiCache.keys('history_')).toEqual(['history_a', 'history_b']);
    expect(await ApiCache.keys()).toEqual(['history_a', 'history_b', 'bp']);
    expect((await ApiCache.findMostRecentByPrefix('history_')).key).toBe('history_a');
    await ApiCache.clear('bp');
    expect(await ApiCache.keys()).toEqual(['history_a', 'history_b']);
    await ApiCache.clear();
    expect(await ApiCache.keys()).toEqual([]);
    await MedicationStore.saveCache([1]);
    expect(await MedicationStore.getCache()).toEqual([1]);
    await IntakeHistoryStore.saveCache('k', [2]);
    expect(await IntakeHistoryStore.getCache('k')).toEqual([2]);
    await WorkoutStore.saveCache('k', [3]);
    expect(await WorkoutStore.getCache('k')).toEqual([3]);
    await FoodProductsStore.saveCache([4]);
    expect(await FoodProductsStore.getCache()).toEqual([4]);
    await FoodProductsStore.clearCache();
    expect(await FoodProductsStore.getCache()).toBeNull();
    expect(touched()).toBe(0);
    cleanup();
  });

  it('with an account the caches stay in the database', async () => {
    const { window, cleanup, touched } = loadDbEnv();
    await window.MedTrackerDB.ApiCache.set('bp', 1);
    expect(await window.MedTrackerDB.ApiCache.get('bp')).toBe(1);
    expect(touched()).toBeGreaterThan(0);
    cleanup();
  });

  it('MedicationStore respects TTL and clears expired cache', async () => {
    const { window, cleanup } = loadDbEnv();

    try {
      const { MedicationStore } = window.MedTrackerDB;
      const nowSpy = vi.spyOn(window.Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00.000Z'));

      await MedicationStore.saveCache([{ id: 1, name: 'Aspirin' }]);
      expect(await MedicationStore.isCacheValid()).toBe(true);
      expect(await MedicationStore.getCache()).toEqual([{ id: 1, name: 'Aspirin' }]);

      nowSpy.mockReturnValue(Date.parse('2026-01-09T00:00:00.000Z'));
      expect(await MedicationStore.getCache()).toBeNull();
      expect(await MedicationStore.isCacheValid()).toBe(false);

      await MedicationStore.saveCache([{ id: 2, name: 'Magnesium' }]);
      await MedicationStore.clearCache();
      expect(await MedicationStore.getCache()).toBeNull();
      nowSpy.mockRestore();
    } finally {
      cleanup();
    }
  });

  it('IntakeHistoryStore and WorkoutStore expire stale cache entries', async () => {
    const { window, cleanup } = loadDbEnv();

    try {
      const { IntakeHistoryStore, WorkoutStore } = window.MedTrackerDB;
      const nowSpy = vi.spyOn(window.Date, 'now').mockReturnValue(Date.parse('2026-01-01T10:00:00.000Z'));

      await IntakeHistoryStore.saveCache('history_week', [{ id: 1 }]);
      await WorkoutStore.saveCache('workouts_week', [{ id: 'w1' }]);

      expect(await IntakeHistoryStore.getCache('history_week')).toEqual([{ id: 1 }]);
      expect(await WorkoutStore.getCache('workouts_week')).toEqual([{ id: 'w1' }]);

      nowSpy.mockReturnValue(Date.parse('2026-01-01T10:31:00.000Z'));
      expect(await IntakeHistoryStore.getCache('history_week')).toBeNull();
      expect(await WorkoutStore.getCache('workouts_week')).toBeNull();

      await IntakeHistoryStore.clearCache();
      await WorkoutStore.clearCache();
      nowSpy.mockRestore();
    } finally {
      cleanup();
    }
  });

  it('FoodProductsStore returns null for expired cache', async () => {
    const { window, cleanup } = loadDbEnv();

    try {
      const { FoodProductsStore } = window.MedTrackerDB;
      const nowSpy = vi.spyOn(window.Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00.000Z'));

      await FoodProductsStore.saveCache([{ id: 7, name: 'Apple' }]);
      expect(await FoodProductsStore.getCache()).toEqual([{ id: 7, name: 'Apple' }]);

      nowSpy.mockReturnValue(Date.parse('2026-01-10T00:00:00.000Z'));
      expect(await FoodProductsStore.getCache()).toBeNull();

      await FoodProductsStore.saveCache([{ id: 8, name: 'Orange' }]);
      await FoodProductsStore.clearCache();
      expect(await FoodProductsStore.getCache()).toBeNull();
      nowSpy.mockRestore();
    } finally {
      cleanup();
    }
  });

  it('ApiCache get/set/clear work and tolerate storage failures', async () => {
    const { window, cleanup } = loadDbEnv();

    try {
      const { ApiCache } = window.MedTrackerDB;

      await ApiCache.set('bp::week', { list: [1, 2] });
      expect(await ApiCache.get('bp::week')).toEqual({ list: [1, 2] });

      await ApiCache.clear('bp::week');
      expect(await ApiCache.get('bp::week')).toBeNull();

      await ApiCache.set('shared::one', { value: 1 });
      await ApiCache.set('shared::two', { value: 2 });
      await ApiCache.clear();
      expect(await ApiCache.get('shared::one')).toBeNull();
      expect(await ApiCache.get('shared::two')).toBeNull();

      const failingStore = {
        async get() { throw new Error('boom-get'); },
        async put() { throw new Error('boom-put'); },
        async delete() { throw new Error('boom-del'); },
        async clear() { throw new Error('boom-clear'); }
      };
      window.MedTrackerDB.db.api_cache = failingStore;

      await expect(ApiCache.get('x')).resolves.toBeNull();
      await expect(ApiCache.set('x', { ok: true })).resolves.toBeUndefined();
      await expect(ApiCache.clear('x')).resolves.toBeUndefined();
      await expect(ApiCache.clear()).resolves.toBeUndefined();
      expect(getGlobalSpies().warnSpy).toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  // DataStore checks a read's order, then writes. That is safe only while two
  // writes land in the order they were asked for (bd med-4g8q). Real Dexie, real files.
  it.each([['still closed', false], ['open', true]])('a newer cache write asked for while an older one runs is the one that stays, database %s', async (_name, open) => {
    const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/', runScripts: 'outside-only' });
    try {
      Object.assign(window, { indexedDB: new IDBFactory(), IDBKeyRange, structuredClone, SyncDebug: { info() {} } });
      for (const f of ['../../vendor/dexie.min.js', '../db.js', '../data-store.js']) {
        window.eval(readFileSync(fileURLToPath(new URL(f, import.meta.url)), 'utf8'));
      }
      const { ApiCache } = window.MedTrackerDB;
      if (open) await ApiCache.set('other', 1);
      const set = ApiCache.set;
      let newer;
      let olderDone = false;
      ApiCache.set = (key, data) => {
        const write = set(key, data);
        // The older write has passed its check and is on its way: now the newer one.
        if (data.length !== 2) newer = window.DataStore.setCachedWithTags(key, ['Toast', 'Soup']).then(() => olderDone);
        return write.then(() => { if (data.length !== 2) olderDone = true; });
      };
      await window.DataStore.fetchFresh('food_x_v2', async () => Array(5000).fill('Toast')); // the larger one is the older
      expect(await newer).toBe(true);
      expect(await ApiCache.get('food_x_v2')).toEqual(['Toast', 'Soup']);
    } finally {
      window.close();
    }
  });
});
