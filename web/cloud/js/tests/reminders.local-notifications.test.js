// bd med-w6gx.5 — inside the iOS app shell the reminder horizon is also handed
// to window.LocalNotifications (replace-all, iOS's 64 cap, a lapse notice
// last). On the web LocalNotifications is unsupported or absent and nothing
// changes; the relay upload is the same either way.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pushSchedule } from '../push.js';
import { requestFreshDrain, localRecordsPort, ORIGIN_UI } from '../sync.js';
import { recomputeAndPush, recomputeOnArrival, recomputeOnReturn, localNotificationItems, scheduleReminderRecompute, cancelReminderRecompute, gateLocalSchedule, onLocalScheduleResult, remindersDomain } from '../reminders.js';
import { createApiRouter } from '../apishim.js';
import { refuseReason } from '../notification-actions.js';
import { createIntakeDomain, foldAdherence } from '../../../domain/medintake.js';
import { computeReminderHorizon, computeReminderRepeats } from '../../../domain/reminders.js';
import { createInMemoryRecordsPort } from '../../../static/js/tests/helpers/cloud-shim-harness.js';

vi.mock('../push.js', () => ({ pushSchedule: vi.fn(async () => {}), sendTestPush: vi.fn() }));
// The rebuild's drain (sync.js requestFreshDrain: one drain through the single
// slot, onSettled fired in its finally, resolves true when it reached the
// tail) is network; the 409 test below scripts what each drain brought.
// recordsPort: the account's sync port (sync.js recordsPort, IndexedDB-backed);
// a ctx carrying testPort gets that in-memory port instead, so an account
// press replay (which writes through recordsPort(ctx)) runs here.
// localRecordsPort(origin): local mode's port (sync.js localRecordsPort, the
// same IndexedDB store whatever the origin; only the origin decides whether a
// write repaints); a test that sets localStore.port gets that in-memory store.
// So the app's log is not checked here (helpers/shell-log.js): no store.
// localStore.token stands in for the write journal's position (changesSince).
const localStore = vi.hoisted(() => ({ port: null, token: null }));
vi.mock('../sync.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    requestFreshDrain: vi.fn(async () => true),
    changesSince: (...a) => (localStore.token ? { token: localStore.token, ids: null } : real.changesSince(...a)),
    recordsPort: (c) => (c && c.testPort) || real.recordsPort(c),
    localRecordsPort: vi.fn((origin) => localStore.port || real.localRecordsPort(origin)),
  };
});

const NOW_UNIX = 1767225600; // 2026-01-01T00:00:00Z
const NOW_MS = NOW_UNIX * 1000;

function fakeRecords(seed = {}) {
  const store = JSON.parse(JSON.stringify(seed));
  return {
    list: async (type) => (store[type] || []).map((r) => ({ ...r })),
    listRaw: async (type) => (store[type] || []).map((r) => ({ ...r })),
    put: async (type, record) => record,
    del: async () => {},
    listRange: async () => [],
  };
}

// The relay upload (push.js pushSchedule) is mocked: what it sends is pinned by
// the push.* suites; here it only has to keep being called.
const seed = (delivery, verbosity = 'detailed') => ({
  medication: [
    { recordId: 2, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["09:00","21:00"]}' },
  ],
  reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery, verbosity }],
});

describe('recomputeAndPush hands the horizon to LocalNotifications in the iOS app', () => {
  const ctx = { accountId: 'acct-1' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });

  // The return upload refills Telegram text an unlink erased: a push-only
  // account has none, so its web page uploads nothing extra.
  it('recomputeOnReturn uploads for telegram and both, never for webpush', async () => {
    for (const [delivery, puts] of [['webpush', 0], ['telegram', 1], ['both', 1]]) {
      pushSchedule.mockClear();
      await recomputeOnReturn({ accountId: `acct-return-${delivery}` }, { records: fakeRecords(seed(delivery)), timeZone: 'UTC' });
      expect(pushSchedule, delivery).toHaveBeenCalledTimes(puts);
    }
  });

  it('recomputeOnReturn: returns during one slow upload share it', async () => {
    const web = { accountId: 'acct-return-burst' };
    const back = () => recomputeOnReturn(web, { records: fakeRecords(seed('telegram')), timeZone: 'UTC' });
    let done;
    pushSchedule.mockReturnValueOnce(new Promise((resolve) => { done = resolve; }));
    const burst = [back(), back(), back()];
    await vi.waitFor(() => expect(pushSchedule).toHaveBeenCalledTimes(1));
    burst.push(back());
    done();
    await Promise.all(burst);
    await back();
    expect(pushSchedule).toHaveBeenCalledTimes(1);
  });

  // med-w6gx.58: a web page back in front uploads, except within 10 minutes of
  // its last accepted upload with nothing written since.
  it('recomputeOnReturn: once per 10 minutes, a write or a failed upload lifts the limit', async () => {
    const web = { accountId: 'acct-return' };
    const back = () => recomputeOnReturn(web, { records: fakeRecords(seed('telegram')), timeZone: 'UTC' });
    pushSchedule.mockRejectedValueOnce(new Error('offline'));
    await expect(back()).rejects.toThrow('offline');
    await back();
    await back();
    expect(pushSchedule).toHaveBeenCalledTimes(2);

    localStore.token = 'written';
    await back();
    await back();
    expect(pushSchedule).toHaveBeenCalledTimes(3);

    vi.setSystemTime(NOW_MS + 10 * 60_000);
    await back();
    await back();
    expect(pushSchedule).toHaveBeenCalledTimes(4);
    localStore.token = null;
  });

  it('web (no LocalNotifications, or unsupported): relay upload only', async () => {
    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram')), timeZone: 'UTC' });
    const schedule = vi.fn();
    globalThis.LocalNotifications = { isSupported: () => false, schedule };
    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram')), timeZone: 'UTC' });
    expect(schedule).not.toHaveBeenCalled();
    expect(pushSchedule).toHaveBeenCalledTimes(2);
  });

  it('ios: schedules the med slots, opening Meds, still uploads, and survives an offline PUT', async () => {
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    pushSchedule.mockRejectedValue(new TypeError('offline'));
    // The device schedules first; only the relay PUT fails offline.
    const records = fakeRecords(seed('both'));
    await expect(recomputeAndPush(ctx, { records, timeZone: 'UTC' })).rejects.toThrow('offline');
    expect(schedule).toHaveBeenCalledTimes(1);
    const items = schedule.mock.calls[0][0];
    const meds = items.filter((i) => i.section === 'meds');
    expect(meds.length).toBeGreaterThan(0);
    for (const i of meds) {
      expect(i.fireAtUnix).toBeGreaterThan(NOW_UNIX);
      expect(i.body).not.toContain('**');
      // bd med-w6gx.20: the tap opens the take sheet for that slot (ids only, no names).
      const q = new URLSearchParams(i.url.slice(2));
      expect(i.url.startsWith('/?')).toBe(true);
      expect(q.get('action')).toBe('medication_confirm');
      expect(q.get('ids')).toBe('2');
      expect(q.get('scheduled')).toBe(new Date(i.fireAtUnix * 1000).toISOString());
    }
    expect(items[items.length - 1].body).toBe('Open the app to keep reminders running');
  });

  it('ios: Telegram-only delivery clears the device schedule', async () => {
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram')), timeZone: 'UTC' });
    expect(schedule).toHaveBeenCalledWith([]);
    expect(pushSchedule).toHaveBeenCalledTimes(1);
  });

  it('ios: a hung bridge call neither delays the relay upload nor wedges later schedules', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const schedule = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    let done = false;
    const run = recomputeAndPush(ctx, { records: fakeRecords(seed('both')), timeZone: 'UTC' }).then(() => { done = true; });
    await vi.waitFor(() => expect(pushSchedule).toHaveBeenCalledTimes(1));
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10000); // the bridge call times out
    await run;
    await recomputeAndPush(ctx, { records: fakeRecords(seed('both')), timeZone: 'UTC' });
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(pushSchedule).toHaveBeenCalledTimes(2);
  });

  // bd med-o7zq.3 — local-only mode: no relay, the device is the only channel,
  // and the lock-screen body follows the verbosity pref.
  it('relay: false (local mode): never uploads, ignores Telegram-only, generic bodies carry no names', async () => {
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram', 'generic')), timeZone: 'UTC', relay: false });
    expect(pushSchedule).not.toHaveBeenCalled();
    const meds = schedule.mock.calls[0][0].filter((i) => i.section === 'meds');
    expect(meds.length).toBeGreaterThan(0);
    for (const i of meds) {
      expect(i.body).toContain('Medication time');
      expect(i.body).not.toContain('A');
    }

    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram', 'detailed')), timeZone: 'UTC', relay: false });
    expect(schedule.mock.calls[1][0].find((i) => i.section === 'meds').body).toContain('Time to take: A');
    expect(pushSchedule).not.toHaveBeenCalled();
  });
});

// med-5vy0 — account mode honours the lock-screen pref on the shell rows and
// hands it to the relay upload (push.weigh-in.test.js pins the sealed body).
// An account with medications and no stored pref is floored to Detailed:
// putIfAbsent at clientTs 0, so any real choice wins and a stored value stays.
describe('account mode: lock-screen pref, floored Detailed default', () => {
  const ctx = { accountId: 'acct-pref' };
  const MED = { recordId: 2, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["09:00","21:00"]}' };

  // Stores writes; putIfAbsent mirrors sync.js recordsPort (raw slot decides).
  function storingRecords(seedRows = {}) {
    const store = JSON.parse(JSON.stringify(seedRows));
    const put = async (type, record) => {
      store[type] = (store[type] || []).filter((r) => r.recordId !== record.recordId).concat([{ ...record }]);
      return record;
    };
    return {
      store,
      list: async (type) => (store[type] || []).filter((r) => !r.deleted).map((r) => ({ ...r })),
      listRaw: async (type) => (store[type] || []).map((r) => ({ ...r })),
      put,
      putIfAbsent: async (type, record) => (store[type] || []).find((r) => r.recordId === record.recordId) || put(type, record),
      del: async () => {},
      listRange: async () => [],
    };
  }
  const medBodies = (schedule, call = 0) => schedule.mock.calls[call][0].filter((i) => i.section === 'meds').map((i) => i.body);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });

  it('stored generic: shell rows say "Medication time" and the upload gets generic; detailed names the med', async () => {
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    const generic = storingRecords(seed('webpush', 'generic'));
    await recomputeAndPush(ctx, { records: generic, timeZone: 'UTC' });
    expect(medBodies(schedule).length).toBeGreaterThan(0);
    for (const b of medBodies(schedule)) expect(b).toBe('\u{1F48A} Medication time');
    expect(pushSchedule.mock.calls[0][2]).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'generic' });
    // A stored generic is never rewritten by the floor.
    expect(generic.store.reminderdeliverypref).toEqual(seed('webpush', 'generic').reminderdeliverypref);

    await recomputeAndPush(ctx, { records: storingRecords(seed('webpush', 'detailed')), timeZone: 'UTC' });
    for (const b of medBodies(schedule, 1)) expect(b).toContain('Time to take: A');
    expect(pushSchedule.mock.calls[1][2]).toEqual({ delivery: 'webpush', verbosity: 'detailed', lockscreen: 'detailed' });
  });

  it('meds and no stored pref: floored Detailed record; a later explicit choice wins and stays', async () => {
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    const records = storingRecords({ medication: [MED] });
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    expect(records.store.reminderdeliverypref).toEqual([
      { recordId: 'reminderdeliverypref', deleted: false, clientTs: 0, delivery: 'webpush', lockscreen_default: 'detailed' },
    ]);
    for (const b of medBodies(schedule)) expect(b).toContain('Time to take: A');
    // Lock screen Detailed; Telegram text (verbosity) stays generic.
    expect(pushSchedule.mock.calls[0][2]).toEqual({ delivery: 'webpush', verbosity: 'generic', lockscreen: 'detailed' });

    await remindersDomain(ctx, { records }).setDeliveryPref({ verbosity: 'generic' });
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    const [rec] = records.store.reminderdeliverypref;
    expect(rec.verbosity).toBe('generic');
    expect(rec.clientTs).toBeGreaterThan(0);
    for (const b of medBodies(schedule, 1)) expect(b).toBe('\u{1F48A} Medication time');
  });

  it('no medications, or local mode: nothing is floored', async () => {
    const empty = storingRecords({});
    await recomputeAndPush(ctx, { records: empty, timeZone: 'UTC' });
    expect(empty.store.reminderdeliverypref).toBeUndefined();

    const local = storingRecords({ medication: [MED] });
    await recomputeAndPush(ctx, { records: local, timeZone: 'UTC', relay: false });
    expect(local.store.reminderdeliverypref).toBeUndefined();
  });
});

// bd med-ckm5.4 (kit O3): a write-triggered schedule that would notify this
// device asks for the permission (features/notify-permission.js decides
// whether a sheet actually shows); boot recomputes never ask.
describe('recomputeAndPush asks for notification permission in context', () => {
  const ctx = { accountId: 'acct-ask' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    delete globalThis.NotifyPermission;
    vi.restoreAllMocks();
  });

  it('boot (no askPermission) never asks; a UI write\'s debounced recompute does', async () => {
    const maybeAsk = vi.fn(async () => false);
    globalThis.NotifyPermission = { maybeAsk };
    globalThis.LocalNotifications = { isSupported: () => true, schedule: vi.fn(async () => 0) };
    const records = fakeRecords(seed('both'));
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC' }, 10);
    await vi.advanceTimersByTimeAsync(20);
    expect(maybeAsk).not.toHaveBeenCalled();

    // apishim's UI-origin router adds the flag (cloud.shim-contract.reminders).
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC', askPermission: true }, 10);
    await vi.advanceTimersByTimeAsync(20);
    expect(maybeAsk).toHaveBeenCalledTimes(1);
  });

  it('a UI save followed within the debounce by a non-UI recompute still asks once', async () => {
    const maybeAsk = vi.fn(async () => false);
    globalThis.NotifyPermission = { maybeAsk };
    globalThis.LocalNotifications = { isSupported: () => true, schedule: vi.fn(async () => 0) };
    const records = fakeRecords(seed('both'));
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC', askPermission: true }, 10);
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC' }, 10); // agent/inbox write
    await vi.advanceTimersByTimeAsync(20);
    expect(maybeAsk).toHaveBeenCalledTimes(1);

    // A cancelled UI ask must not leak into the next non-UI recompute.
    maybeAsk.mockClear();
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC', askPermission: true }, 10);
    cancelReminderRecompute(ctx);
    scheduleReminderRecompute(ctx, { records, timeZone: 'UTC' }, 10);
    await vi.advanceTimersByTimeAsync(20);
    expect(maybeAsk).not.toHaveBeenCalled();
  });

  it('no ask when nothing would notify this device (Telegram-only, or local mode on the web)', async () => {
    const maybeAsk = vi.fn(async () => false);
    globalThis.NotifyPermission = { maybeAsk };
    await recomputeAndPush(ctx, { records: fakeRecords(seed('telegram')), timeZone: 'UTC', askPermission: true });
    await recomputeAndPush(ctx, { records: fakeRecords(seed('both')), timeZone: 'UTC', relay: false, askPermission: true });
    expect(maybeAsk).not.toHaveBeenCalled();
    // The web with Web Push delivery does ask.
    await recomputeAndPush(ctx, { records: fakeRecords(seed('both')), timeZone: 'UTC', askPermission: true });
    expect(maybeAsk).toHaveBeenCalledTimes(1);
  });

  // Kit RB1 (bd med-nt9p.78.1). The fake mirrors window.NotifyPermission
  // (web/static/js/features/notify-permission.js): maybeAsk() → Promise<boolean>,
  // restrictionHint() → Promise<void>.
  it.each([['account', {}], ['local', { relay: false }]])('%s mode: the restriction hint runs only after a UI write, once the ask is settled', async (_mode, mode) => {
    let answer;
    const maybeAsk = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    const restrictionHint = vi.fn(async () => {});
    globalThis.NotifyPermission = { maybeAsk, restrictionHint };
    globalThis.LocalNotifications = { isSupported: () => true, schedule: vi.fn(async () => 0) };
    const opts = { records: fakeRecords(seed('both')), timeZone: 'UTC', ...mode };
    await recomputeAndPush(ctx, opts); // boot
    await recomputeAndPush(ctx, { ...opts, records: fakeRecords({}), askPermission: true }); // nothing to remind of
    expect(maybeAsk).not.toHaveBeenCalled();
    await recomputeAndPush(ctx, { ...opts, askPermission: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(maybeAsk).toHaveBeenCalledTimes(1);
    expect(restrictionHint).not.toHaveBeenCalled(); // the question is still open
    answer(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(restrictionHint).toHaveBeenCalledTimes(1);
  });

  it('a new grant reschedules the device right away', async () => {
    const maybeAsk = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    globalThis.NotifyPermission = { maybeAsk };
    const schedule = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule };
    await recomputeAndPush(ctx, { records: fakeRecords(seed('both')), timeZone: 'UTC', relay: false, askPermission: true });
    expect(schedule).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledTimes(2));
    expect(pushSchedule).not.toHaveBeenCalled(); // the reschedule kept local mode's relay: false
  });
});

// bd med-inf4.1 — device repeat rows. A fixture vault with every reminder kind:
// two meds at 08:00 (one strict), a snoozed dose, BP + daily weigh-in, a
// recurring and an ad-hoc workout.
const REPEAT_NOW = Date.UTC(2026, 0, 1, 8, 10); // Thu 2026-01-01 08:10 UTC
const SLOT_0800 = Date.UTC(2026, 0, 1, 8, 0) / 1000;
const repeatVault = (delivery = 'webpush') => ({
  medication: [
    { recordId: 1, deleted: false, name: 'Strict', dosage: '1', tz_shift_policy: 'strict', schedule: '{"type":"daily","times":["08:00","20:00"]}', created_at: '2025-12-01T00:00:00Z' },
    { recordId: 2, deleted: false, name: 'Flex', dosage: '2', tz_shift_policy: 'flexible', schedule: '{"type":"daily","times":["08:00"]}', created_at: '2025-12-01T00:00:00Z' },
  ],
  reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery, verbosity: 'detailed' }],
  bpreminderpref: [{ recordId: 'bpreminderpref', deleted: false, enabled: true, preferred_reminder_hour: 20 }],
  weightreminderpref: [{ recordId: 'weightreminderpref', deleted: false, enabled: true, preferred_reminder_hour: 9, cadence: 'daily' }],
  settings: [{ recordId: 'settings', deleted: false, features: { workout: true } }],
  workoutgroup: [{ recordId: 'g1', id: 1, deleted: false, name: 'Push', active: true, is_rotating: false, days_of_week: '[0,1,2,3,4,5,6]', scheduled_time: '18:00', notification_advance_minutes: 15 }],
  workoutvariant: [{ recordId: 'v10', id: 10, deleted: false, group_id: 1, name: 'A', rotation_order: 0 }],
  workoutsession: [{ recordId: 'adhoc-7', id: 7, deleted: false, group_id: -1, status: 'pending', scheduled_date: '2026-01-01T00:00:00Z', scheduled_time: '12:00' }],
});

// Mirrors the shell impl object of web/static/js/native/local-notifications.js:51-67
// (isSupported, cap, supportsActions = foundation.has('notifications.actions'),
// schedule(items, openTags?)); `actions` is what shell.ops would answer.
const shellFake = (actions, cap = 200) => ({
  isSupported: () => true, cap, supportsActions: async () => actions, schedule: vi.fn(async () => 0),
});
const slotTagged = (items) => items.filter((i) => i.tag === `s:${SLOT_0800}`);

describe('pushSchedule is unchanged by device repeats (med-inf4.1)', () => {
  const ctx = { accountId: 'acct-pin' };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });

  it('the relay gets the same entries array as on master, shell gate on or off', async () => {
    // Flex's 08:00 dose snoozed to 08:40: a snooze-end entry rides the pin too.
    const vault = {
      ...repeatVault(),
      intake: [{ recordId: `intake-2-${SLOT_0800}`, deleted: false, medication_id: 2, scheduled_at: new Date(SLOT_0800 * 1000).toISOString(), status: 'PENDING', source: 'schedule', snoozed_until: new Date(REPEAT_NOW + 30 * 60_000).toISOString() }],
    };
    await recomputeAndPush(ctx, { records: fakeRecords(vault), timeZone: 'UTC' });
    globalThis.LocalNotifications = shellFake(true);
    await recomputeAndPush(ctx, { records: fakeRecords(vault), timeZone: 'UTC' });
    expect(globalThis.LocalNotifications.schedule.mock.calls[0][0].some((i) => i.tag === `s:${SLOT_0800}`)).toBe(true);
    expect(pushSchedule.mock.calls[1][1]).toEqual(pushSchedule.mock.calls[0][1]);
    const master = pushSchedule.mock.calls[0][1];
    expect(master).toMatchInlineSnapshot(`
      [
        {
          "callback": "s:1767254400",
          "fireAtUnix": 1767256800,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767254400,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767258000",
          "fireAtUnix": 1767258000,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "fireAtUnix": 1767268800,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting now**",
        },
        {
          "callback": "w:1:20260101",
          "fireAtUnix": 1767289500,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767297600",
          "fireAtUnix": 1767297600,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767297600,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767297600",
          "fireAtUnix": 1767297600,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767340800",
          "fireAtUnix": 1767340800,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767340800,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767344400",
          "fireAtUnix": 1767344400,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260102",
          "fireAtUnix": 1767375900,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767384000",
          "fireAtUnix": 1767384000,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767384000,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767384000",
          "fireAtUnix": 1767384000,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767427200",
          "fireAtUnix": 1767427200,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767427200,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767430800",
          "fireAtUnix": 1767430800,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260103",
          "fireAtUnix": 1767462300,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767470400",
          "fireAtUnix": 1767470400,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767470400,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767470400",
          "fireAtUnix": 1767470400,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767513600",
          "fireAtUnix": 1767513600,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767513600,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767517200",
          "fireAtUnix": 1767517200,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260104",
          "fireAtUnix": 1767548700,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767556800",
          "fireAtUnix": 1767556800,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767556800,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767556800",
          "fireAtUnix": 1767556800,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767600000",
          "fireAtUnix": 1767600000,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767600000,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767603600",
          "fireAtUnix": 1767603600,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260105",
          "fireAtUnix": 1767635100,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767643200",
          "fireAtUnix": 1767643200,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767643200,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767643200",
          "fireAtUnix": 1767643200,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767686400",
          "fireAtUnix": 1767686400,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767686400,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767690000",
          "fireAtUnix": 1767690000,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260106",
          "fireAtUnix": 1767721500,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767729600",
          "fireAtUnix": 1767729600,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767729600,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767729600",
          "fireAtUnix": 1767729600,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767772800",
          "fireAtUnix": 1767772800,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767772800,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "wt:1767776400",
          "fireAtUnix": 1767776400,
          "genericText": "⚖️ Time for a scheduled measurement",
          "kind": "weight",
          "text": "⚖️ **Time to weigh in**

      A quick daily weigh-in keeps your trend current.",
        },
        {
          "callback": "w:1:20260107",
          "fireAtUnix": 1767807900,
          "genericText": "🏋️ Time for your workout",
          "kind": "workout",
          "text": "🏋️ **Workout starting in 15 minutes**

      **Push - A**",
        },
        {
          "callback": "s:1767816000",
          "fireAtUnix": 1767816000,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767816000,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "bp:1767816000",
          "fireAtUnix": 1767816000,
          "genericText": "📊 Time for a scheduled measurement",
          "kind": "bp",
          "text": "📊 **Time to measure your blood pressure**

      Please take a moment to measure and record your BP.",
        },
        {
          "callback": "s:1767859200",
          "fireAtUnix": 1767859200,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767859200,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
        {
          "callback": "s:1767902400",
          "fireAtUnix": 1767902400,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
          ],
          "slotUnix": 1767902400,
          "text": "💊 Time to take: Strict (1)",
        },
        {
          "callback": "s:1767945600",
          "fireAtUnix": 1767945600,
          "genericText": "💊 Medication time",
          "kind": "medication",
          "medicationIds": [
            1,
            2,
          ],
          "slotUnix": 1767945600,
          "text": "💊 Time to take (2 medications): Strict (1), Flex (2)",
        },
      ]
    `);
  });
});

describe('device repeats: shell gate and delivery rule H (med-inf4.1)', () => {
  const ctx = { accountId: 'acct-repeat' };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });
  const scheduleWith = async (shell, delivery, opts = {}) => {
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records: fakeRecords(repeatVault(delivery)), timeZone: 'UTC', ...opts });
    return shell.schedule.mock.calls[0];
  };

  // bd med-pr8w: the repeat pref is read inside the queue of schedules.
  describe('a record read that is slow or never answers', () => {
    afterEach(() => cancelReminderRecompute(ctx));
    // records whose first read of `type` waits for `answer`; later reads answer.
    const slowOnce = (type, answer, vault = repeatVault()) => {
      const records = fakeRecords(vault);
      const { list } = records;
      let first = true;
      records.list = async (t) => {
        if (t === type && first) { first = false; await answer; }
        return list(t);
      };
      return records;
    };
    const start = (records) => recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    const withButtons = (items) => items.filter((i) => i.actions);

    const vaultWithPref = (med) => ({ ...repeatVault(), reminderrepeatpref: [{ recordId: 'reminderrepeatpref', deleted: false, med }] });

    // REPEAT_NOW is ten minutes after the 08:00 doses: open, and on the screen.
    it.each([
      ['never answers', () => new Promise(() => {}), 10000],
      ['fails', () => Promise.reject(new Error('closed')), 0],
    ])('the repeat pref %s: the open dose keeps its open tag, its repeats and its buttons, and the next run is not held up', async (_, answer, ms) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const [whole, openTags] = await scheduleWith(shellFake(true), 'webpush'); // the page has read the default
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const stuck = start(slowOnce('reminderrepeatpref', answer()));
      if (ms) {
        await vi.advanceTimersByTimeAsync(100); // it is in the queue first
        const next = start(fakeRecords(repeatVault()));
        await vi.advanceTimersByTimeAsync(ms - 200);
        expect(shell.schedule).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        await next;
        expect(shell.schedule).toHaveBeenCalledTimes(2);
      }
      await stuck;
      expect(shell.schedule.mock.calls[0]).toEqual([whole, openTags]);
      expect(openTags).toContain(`s:${SLOT_0800}`);
      expect(slotTagged(whole)).toHaveLength(8);
      expect(slotTagged(whole).every((i) => i.actions.includes('take'))).toBe(true);
    });

    // Rule K7 (bd med-9chj): the items are cut by a clock read before the wait, openTags by one after it.
    it.each([['webpush', 'off'], ['webpush', 'default'], ['both', 'default']])('a dose that comes due while the read hangs is an item and named open, also for the run waiting behind it (%s, repeats %s)', async (delivery, med) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const vault = { ...vaultWithPref(med), reminderdeliverypref: repeatVault(delivery).reminderdeliverypref };
      await start(fakeRecords(vault)); // the page has read the pref
      vi.setSystemTime(SLOT_0800 * 1000 - 5000);
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const stuck = start(slowOnce('reminderrepeatpref', new Promise(() => {}), vault));
      await vi.advanceTimersByTimeAsync(100);
      const next = start(fakeRecords(vault)); // planned before the dose, sent after it
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all([stuck, next]);
      const [first, second] = shell.schedule.mock.calls;
      expect(slotTagged(first[0])[0].fireAtUnix).toBe(SLOT_0800);
      expect(first[1]).toContain(`s:${SLOT_0800}`);
      expect(second[1]).toContain(`s:${SLOT_0800}`);
    });

    it('repeats turned off, and the next read hangs: they stay off, the open tag stays', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      await start(fakeRecords(vaultWithPref('off')));
      const run = start(slowOnce('reminderrepeatpref', new Promise(() => {})));
      await vi.advanceTimersByTimeAsync(10100);
      await run;
      const [items, openTags] = shell.schedule.mock.calls[1];
      expect(slotTagged(items)).toEqual([]);
      expect(openTags).toContain(`s:${SLOT_0800}`);
    });

    // The page has never read the pref: a fresh module, as after opening the app.
    const freshStart = async (records) => {
      vi.resetModules();
      const fresh = await import('../reminders.js');
      return fresh.recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    };
    const taken = [1, 2].map((id) => ({
      recordId: `intake-${id}-${SLOT_0800}`, deleted: false, medication_id: id, status: id === 1 ? 'TAKEN' : 'SKIPPED',
      scheduled_at: new Date(SLOT_0800 * 1000).toISOString(), taken_at: new Date(REPEAT_NOW).toISOString(), source: 'schedule',
    }));

    it('never read and the read fails: repeats are on, but a dose taken or skipped stays quiet', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const failing = (vault) => slowOnce('reminderrepeatpref', Promise.reject(new Error('closed')), vault);
      await freshStart(failing(vaultWithPref('off')));
      await freshStart(failing({ ...vaultWithPref('off'), intake: taken }));
      const [open, done] = shell.schedule.mock.calls;
      expect(slotTagged(open[0])).toHaveLength(8);
      expect(slotTagged(done[0])).toEqual([]);
      expect(done[1]).not.toContain(`s:${SLOT_0800}`);
    });

    it('repeats are off, the first read answers late: one new run takes the repeats away, and no further one', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const late = new Promise((done) => { setTimeout(done, 30_000); });
      const run = freshStart(slowOnce('reminderrepeatpref', late, vaultWithPref('off')));
      await vi.advanceTimersByTimeAsync(11_000);
      await run;
      expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);
      await vi.advanceTimersByTimeAsync(18_000);
      expect(shell.schedule).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(shell.schedule).toHaveBeenCalledTimes(2);
      expect(slotTagged(shell.schedule.mock.calls[1][0])).toEqual([]);
      expect((await import('../push.js')).pushSchedule).toHaveBeenCalledTimes(1); // the device's schedule only
    });

    it('repeats are off, the first read fails: one more try after a minute takes the repeats away', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      await freshStart(slowOnce('reminderrepeatpref', Promise.reject(new Error('closed')), vaultWithPref('off')));
      expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(shell.schedule).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(shell.schedule).toHaveBeenCalledTimes(2);
      expect(slotTagged(shell.schedule.mock.calls[1][0])).toEqual([]);
    });

    it.each([
      ['fails', () => Promise.reject(new Error('closed'))],
      ['takes 15 s', () => new Promise((done) => { setTimeout(done, 15_000); })],
    ])('every read of the pref %s: one more run, no loop', async (_, answer) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const records = fakeRecords(vaultWithPref('off'));
      const { list } = records;
      records.list = async (type) => {
        if (type === 'reminderrepeatpref') await answer();
        return list(type);
      };
      const run = freshStart(records);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await run;
      expect(shell.schedule).toHaveBeenCalledTimes(2);
    });

    it('the repeats share the reads of the schedule: no shell, or one without buttons, waits for no read of theirs', async () => {
      const readsWith = async (shell) => {
        globalThis.LocalNotifications = shell;
        const records = fakeRecords(repeatVault());
        const list = vi.spyOn(records, 'list');
        await start(records);
        return list.mock.calls.map(([type]) => type).sort();
      };
      const web = await readsWith(undefined);
      expect(web.filter((t) => t === 'medsched')).toHaveLength(1);
      expect(web).not.toContain('reminderrepeatpref');
      expect(await readsWith(shellFake(false))).toEqual(web);
      expect(await readsWith(shellFake(true))).toEqual([...web, 'reminderrepeatpref'].sort());
    });

    it('an older read that answers late does not replace a newer setting', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const late = new Promise((done) => { setTimeout(done, 20_000); });
      const old = start(slowOnce('reminderrepeatpref', late, vaultWithPref('default')));
      await vi.advanceTimersByTimeAsync(10_100);
      await old;
      await start(fakeRecords(vaultWithPref('off')));
      await vi.advanceTimersByTimeAsync(15_000); // the old read has answered
      await start(slowOnce('reminderrepeatpref', Promise.reject(new Error('closed')), vaultWithPref('off')));
      expect(shell.schedule.mock.calls.map(([items]) => slotTagged(items).length)).toEqual([8, 0, 0]);
    });

    it.each([['off', 'default', 0], ['default', 'off', 8]])('Settings turns repeats to %s and the next read hangs: the new choice counts', async (med, before, rows) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const records = createInMemoryRecordsPort(vaultWithPref(before));
      await start(records); // the page has read the old choice
      await createApiRouter(ctx, { records, timeZone: 'UTC' })('/api/reminders/repeat', 'POST', { med });
      const { list } = records;
      records.list = (type) => (type === 'reminderrepeatpref' ? new Promise(() => {}) : list(type));
      await vi.advanceTimersByTimeAsync(10_500);
      expect(shell.schedule.mock.calls.map(([items]) => slotTagged(items).length)).toEqual([8 - rows, rows]);
    });

    it.each([['off', 'default', 0], ['default', 'off', 8]])('Settings turns repeats to %s while an older read is still open: its late answer does not bring the old choice back', async (med, before, rows) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const records = createInMemoryRecordsPort(vaultWithPref(before));
      const { list } = records;
      const late = new Promise((done) => { setTimeout(done, 5000); });
      records.list = async (type) => {
        const read = await list(type); // the old choice, read before the save
        if (type === 'reminderrepeatpref') await late;
        return read;
      };
      const old = start(records);
      await vi.advanceTimersByTimeAsync(100); // its read is open
      records.list = list;
      await createApiRouter(ctx, { records, timeZone: 'UTC' })('/api/reminders/repeat', 'POST', { med });
      records.list = (type) => (type === 'reminderrepeatpref' ? new Promise(() => {}) : list(type)); // no newer read answers
      await vi.advanceTimersByTimeAsync(16_000);
      await old;
      expect(shell.schedule.mock.calls.map(([items]) => slotTagged(items).length)).toEqual([rows, rows]);
    });

    it('an answer after 9 s loses nothing', async () => {
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      const run = start(slowOnce('reminderrepeatpref', new Promise((done) => { setTimeout(done, 9000); })));
      await vi.advanceTimersByTimeAsync(9100);
      await run;
      expect(shell.schedule).toHaveBeenCalledTimes(1);
      const [items, openTags] = shell.schedule.mock.calls[0];
      expect(slotTagged(items)).toHaveLength(8);
      expect(withButtons(items).length).toBeGreaterThan(8);
      expect(openTags).toContain(`s:${SLOT_0800}`);
    });

    it('a run whose planning read never answers does not hold up the next one', async () => {
      const shell = shellFake(true);
      globalThis.LocalNotifications = shell;
      start(slowOnce('medication', new Promise(() => {}))); // never settles
      await start(fakeRecords(repeatVault()));
      expect(shell.schedule).toHaveBeenCalledTimes(1);
      expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);
    });
  });

  it('gate off (no actions op, or a shell without supportsActions): today\'s call exactly, cap 64, no tags', async () => {
    const legacy = await scheduleWith({ isSupported: () => true, schedule: vi.fn(async () => 0) }, 'webpush');
    const gateOff = await scheduleWith(shellFake(false), 'webpush');
    expect(gateOff).toEqual(legacy);
    expect(gateOff).toHaveLength(1);
    expect(gateOff[0].some((i) => 'tag' in i)).toBe(false);
  });

  // The real native/index.js and native/local-notifications.js over a bridge
  // that refuses every op while `locked`, as both shells do behind the app lock.
  const realShell = (locked) => {
    const page = { locked, asked: [], schedules: [] };
    const postMessage = async ({ op, args }) => {
      page.asked.push(op);
      if (page.locked) throw new Error('locked');
      if (op === 'shell.ops') return ['shell.ops', 'notifications.schedule', 'notifications.actions', 'notifications.ackActions'];
      if (op === 'notifications.actions') return [];
      if (op === 'notifications.schedule') { page.schedules.push(args); return args.items.length; }
      throw new Error('unknown op');
    };
    const window = { webkit: { messageHandlers: { wgNative: { postMessage } } } };
    for (const file of ['index.js', 'local-notifications.js']) {
      new Function('window', readFileSync(new URL(`../../../static/js/native/${file}`, import.meta.url), 'utf8'))(window);
    }
    page.recompute = () => {
      globalThis.LocalNotifications = window.LocalNotifications;
      vi.setSystemTime(REPEAT_NOW);
      return recomputeAndPush(ctx, { records: fakeRecords(repeatVault('webpush')), timeZone: 'UTC' });
    };
    return page;
  };
  const refusedThenUnlocked = async () => {
    const page = realShell(true);
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    await page.recompute();
    expect(failed).toHaveBeenCalledWith('[reminders] local notification schedule failed', expect.objectContaining({ message: 'locked' }));
    page.locked = false;
    await page.recompute();
    return page;
  };

  it('shell.ops refused once ("locked"), then answered: the next schedule in the same page has tags, buttons and openTags (med-mzcr)', async () => {
    const { schedules } = await refusedThenUnlocked();
    expect(schedules).toHaveLength(1);
    const [{ items, openTags }] = schedules;
    expect(openTags).toContain(`s:${SLOT_0800}`);
    expect(slotTagged(items).length).toBeGreaterThan(0);
    expect(slotTagged(items).every((i) => i.actions.join() === 'take,snooze')).toBe(true);
  });

  it('without an app lock: the same list as after a refusal and the unlock, and shell.ops is asked once for two schedules (med-mzcr)', async () => {
    const page = realShell(false);
    await page.recompute();
    await page.recompute();
    expect(page.schedules).toHaveLength(2);
    expect(page.asked.filter((op) => op === 'shell.ops')).toHaveLength(1);
    const { schedules: [unlocked] } = await refusedThenUnlocked();
    expect(unlocked.items.length).toBeGreaterThan(0);
    expect(page.schedules).toEqual([unlocked, unlocked]);
  });

  it('webpush: tagged primaries, repeats for the open 08:00 slot, openTags beside the items', async () => {
    const [items, openTags] = await scheduleWith(shellFake(true), 'webpush');
    expect(slotTagged(items).map((i) => i.fireAtUnix - SLOT_0800)).toEqual([30, 60, 90, 120, 150, 180, 210, 240].map((m) => m * 60));
    expect(openTags).toContain(`s:${SLOT_0800}`);
    expect(items.find((i) => i.section === 'workouts' && i.fireAtUnix === Date.UTC(2026, 0, 1, 12) / 1000).tag).toBe('w:adhoc:adhoc-7');
    expect(items[items.length - 1]).toEqual(expect.objectContaining({ body: 'Open the app to keep reminders running' }));
    expect(items[items.length - 1].tag).toBeUndefined();
  });

  it('local mode\'s gate: a dose that falls due during its wait is an item and named open, and the gate may still refuse the list', async () => {
    const shell = shellFake(true);
    let refuse = false;
    vi.setSystemTime(SLOT_0800 * 1000 - 60_000);
    gateLocalSchedule(async () => {
      vi.setSystemTime(REPEAT_NOW);
      return (items) => { expect(items.length).toBeGreaterThan(0); return !refuse; };
    });
    try {
      const [items, openTags] = await scheduleWith(shell, 'webpush');
      expect(slotTagged(items)[0].fireAtUnix).toBe(SLOT_0800);
      expect(openTags).toContain(`s:${SLOT_0800}`);
      refuse = true;
      await scheduleWith(shell, 'webpush');
      expect(shell.schedule).toHaveBeenCalledTimes(1);
    } finally {
      gateLocalSchedule(null);
    }
  });

  // The shell's half is Notifications.kt schedule (bd med-9chj): a stored row that came due in the last
  // 300 s stays while the page names its tag, among the items or in openTags; a past item is no new row.
  it('local mode\'s gate: a dose falls due while a second run queues behind the first: both lists name it, and the shell keeps its row', async () => {
    const tag = `s:${SLOT_0800}`;
    let rows = [{ tag, fireAtUnix: SLOT_0800 }]; // set by an earlier start, not rung yet
    const shell = shellFake(true);
    shell.schedule = vi.fn(async (items, openTags) => {
      const now = Date.now() / 1000;
      const named = new Set([...openTags, ...items.map((i) => i.tag)]);
      rows = [...items.filter((i) => i.fireAtUnix > now), ...rows.filter((r) => r.fireAtUnix <= now && r.fireAtUnix >= now - 300 && named.has(r.tag))];
      return rows.length;
    });
    globalThis.LocalNotifications = shell;
    vi.setSystemTime(SLOT_0800 * 1000 - 5_000);
    let open;
    const waits = new Promise((resolve) => { open = resolve; });
    const gate = vi.fn(async () => { await waits; return () => true; });
    gateLocalSchedule(gate);
    try {
      const run = () => recomputeAndPush(ctx, { records: fakeRecords(repeatVault()), timeZone: 'UTC', relay: false });
      const runs = [run(), run()];
      await vi.waitFor(() => expect(gate).toHaveBeenCalled());
      vi.setSystemTime(SLOT_0800 * 1000 + 25_000);
      open();
      await Promise.all(runs);
      expect(shell.schedule).toHaveBeenCalledTimes(2);
      const [[first], [second, openTags]] = shell.schedule.mock.calls;
      expect(first.map((i) => i.tag)).toContain(tag); // cut with the clock from before the wait
      expect(second.filter((i) => i.fireAtUnix === SLOT_0800)).toEqual([]);
      expect(openTags).toContain(tag);
      expect(rows.filter((r) => r.fireAtUnix === SLOT_0800)).toHaveLength(1);
    } finally {
      gateLocalSchedule(null);
    }
  });

  it("'both': tags + openTags, no repeat rows; 'telegram': nothing; local mode: repeats whatever the channel", async () => {
    const [both, openTags] = await scheduleWith(shellFake(true), 'both');
    expect(slotTagged(both)).toEqual([]);
    expect(openTags).toContain(`s:${SLOT_0800}`);
    expect(both.filter((i) => i.tag).length).toBeGreaterThan(0);
    expect((await scheduleWith(shellFake(true), 'telegram'))[0]).toEqual([]);
    const [local] = await scheduleWith(shellFake(true), 'telegram', { relay: false });
    expect(slotTagged(local)).toHaveLength(8);
  });

  // bd med-9chj: the Android shell keeps a due dose that has not rung only when the list names its tag.
  it.each([['webpush', 'off'], ['both', 'default']])('a dose that falls due while the list is built is still named (%s, repeats %s)', async (delivery, med) => {
    const vault = { ...repeatVault(delivery), reminderrepeatpref: [{ recordId: 'reminderrepeatpref', deleted: false, med }] };
    const list = async (before, after) => {
      vi.setSystemTime(SLOT_0800 * 1000 + before);
      const shell = shellFake(true);
      // Read right after openTags was built: the clock moves on there.
      Object.defineProperty(shell, 'cap', { get() { vi.setSystemTime(SLOT_0800 * 1000 + after); return 200; } });
      globalThis.LocalNotifications = shell;
      await recomputeAndPush(ctx, { records: fakeRecords(vault), timeZone: 'UTC' });
      const [items, openTags] = shell.schedule.mock.calls[0];
      return { items: slotTagged(items).map((i) => i.fireAtUnix), open: openTags.includes(`s:${SLOT_0800}`) };
    };
    expect(await list(-50, 50)).toEqual({ items: [SLOT_0800], open: false });
    expect(await list(0, 0), 'at the exact second').toEqual({ items: [], open: true });
  });

  // The debounced recompute after an in-app take (apishim doseAct) is what
  // removes the slot's repeats from the device.
  it('a take through /api/doses/act drops the slot\'s repeats and its open tag on the next schedule', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);

    // effects: the relay chain calls are network-only (reminders.js postRefire); the recompute stays real.
    const router = createApiRouter(ctx, {
      records, timeZone: 'UTC', effects: { cancelMedRefire: vi.fn(), cancelReminderRefire: vi.fn(), rearmMedRefire: vi.fn() },
    });
    await router('/api/doses/act', 'POST', { occ_ids: [`intake-1-${SLOT_0800}`], action: 'take' });
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(2));
    // Flex alone is flexible: hourly.
    expect(slotTagged(shell.schedule.mock.calls[1][0]).map((i) => i.fireAtUnix - SLOT_0800)).toEqual([60, 120, 180, 240].map((m) => m * 60));

    await router('/api/doses/act', 'POST', { occ_ids: [`intake-2-${SLOT_0800}`], action: 'skip' });
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(3));
    const [items, openTags] = shell.schedule.mock.calls[2];
    expect(slotTagged(items)).toEqual([]);
    expect(openTags).not.toContain(`s:${SLOT_0800}`);
  });

  // med-inf4.2: the stored pref reaches computeReminderRepeats through the
  // recompute the POST schedules. Med off drops the slot's repeat rows but
  // keeps its open tag (the dose is still due); the other kinds still repeat.
  it('POST /api/reminders/repeat { med: off } drops the med repeat rows on the next schedule', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);

    const router = createApiRouter(ctx, { records, timeZone: 'UTC' });
    await router('/api/reminders/repeat', 'POST', { med: 'off' });
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(2));
    const [items, openTags] = shell.schedule.mock.calls[1];
    expect(slotTagged(items)).toEqual([]);
    expect(openTags).toContain(`s:${SLOT_0800}`);
    expect(items.filter((i) => i.tag === 'w:adhoc:adhoc-7').length).toBeGreaterThan(1);
  });
});

// bd med-25pa — an extra dose (POST log-past, id intake-manual-…) set to "Not
// taken" is stored UNTAKEN and has no plan: no reader may call it due. The
// planned dose next to it, same medicine and second included, still rings.
describe('an extra dose set to "Not taken" is never due (med-25pa)', () => {
  const H = 3600_000;
  const SLOT_MS = SLOT_0800 * 1000;
  const at = (ms) => new Date(ms).toISOString();
  const planned = (medId) => `intake-${medId}-${SLOT_0800}`;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });

  // `cut`: the ledger cut (ledgercut record); doses are regenerated from its day on.
  function open(intake = [], cut = SLOT_MS - 24 * H) {
    const vault = repeatVault();
    vault.medication.push({ recordId: 3, deleted: false, name: 'Prn', dosage: '3', schedule: '{"type":"as_needed"}', created_at: '2025-12-01T00:00:00Z' });
    for (const m of vault.medication) m.inventory_count = 10;
    const records = createInMemoryRecordsPort({ ...vault, intake, ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: at(cut) }] });
    // sync.js horizonBasis: nothing pending → a fenced PUT, which carries dueSlots.
    records.horizonBasis = async () => ({ seq: 1, pending: 0, skewMs: 0 });
    const effects = { cancelMedRefire: vi.fn(), cancelReminderRefire: vi.fn(), rearmMedRefire: vi.fn() };
    const api = createApiRouter({ accountId: 'acct-extra' }, { records, timeZone: 'UTC', effects });
    const act = (id, action, extra) => api('/api/doses/act', 'POST', { occ_ids: [id], action, ...extra });
    return {
      records, effects, api, act,
      stock: async (medId) => (await api('/api/medications')).find((m) => m.id === medId).inventory_count,
      logExtra: async (medId, ms) => (await api('/api/medications/log-past', 'POST', { medication_id: medId, taken_at: at(ms) })).id,
      due: async () => (await api(`/api/doses?status=due,snoozed&from=${at(SLOT_MS)}`)).map((r) => r.occId),
      // What every channel gets from the next recompute: `slot` = medicines per
      // slot the phone repeats, its openTags, the relay's horizon and dueSlots.
      async sent() {
        const schedule = vi.fn(async () => 0);
        globalThis.LocalNotifications = { ...shellFake(true), schedule };
        pushSchedule.mockClear();
        await recomputeAndPush({ accountId: 'acct-extra' }, { records, timeZone: 'UTC' });
        const [items, openTags] = schedule.mock.calls[0];
        const [, entries, , , dueSlots] = pushSchedule.mock.calls[0];
        return {
          openTags,
          tags: [...items.map((i) => i.tag), ...entries.map((e) => e.callback)],
          text: (tag) => items.filter((i) => i.tag === tag).map((i) => i.body).join(),
          relay: (tag) => entries.filter((e) => e.callback === tag).map((e) => e.medicationIds),
          dueSlots: Object.fromEntries(dueSlots.map((s) => [s.slotMs, s.medicationIds])),
        };
      },
    };
  }
  const expectGone = async (v, id, ms) => {
    const tag = `s:${ms / 1000}`;
    expect(await v.due()).not.toContain(id);
    const sent = await v.sent();
    expect(sent.tags).not.toContain(tag);
    expect(sent.openTags).not.toContain(tag);
    expect(Object.keys(sent.dueSlots)).not.toContain(String(ms));
    return sent;
  };

  it.each([
    ['scheduled', 1, 0], ['scheduled', 1, 5 * H], ['scheduled', 1, 7 * H], ['scheduled', 1, 24 * H],
    ['as-needed', 3, 0], ['as-needed', 3, 5 * H], ['as-needed', 3, 7 * H], ['as-needed', 3, 24 * H],
  ])('%s medicine %i, undone %i ms later: no channel asks for it, the planned doses ring on, stock moves once each way', async (_kind, medId, later) => {
    const v = open();
    const ms = SLOT_MS + 5 * 60_000;
    const id = await v.logExtra(medId, ms);
    expect(await v.stock(medId)).toBe(9);
    vi.setSystemTime(REPEAT_NOW + later);
    await v.act(id, 'undo');

    const sent = await expectGone(v, id, ms);
    expect(v.effects.cancelMedRefire).toHaveBeenCalledWith(ms); // ends a chain already running
    expect(v.effects.rearmMedRefire).not.toHaveBeenCalled();
    expect(await v.due()).toEqual(expect.arrayContaining([planned(1), planned(2)]));
    if (later < 6 * H) expect(sent.dueSlots[SLOT_MS]).toEqual([1, 2]);

    // Stored as before, still listed, and "Taken" again counts it once.
    expect((await v.records.list('intake')).find((r) => r.recordId === id).status).toBe('UNTAKEN');
    expect((await v.api(`/api/doses?from=${at(ms)}&to=${at(ms)}`)).find((r) => r.occId === id)).toMatchObject({ state: 'skipped', source: 'manual' });
    expect(await v.stock(medId)).toBe(10);
    await v.act(id, 'take');
    await v.act(id, 'take');
    expect(await v.stock(medId)).toBe(9);
  });

  // A row the older app already left open: snoozed, its reminder 5 s away or just rung.
  it.each([['snoozed', 5000], ['just rung', -5000]])('a row stored open before the fix (%s) leaves the next list', async (_k, snooze) => {
    const id = 'intake-manual-1767254700000-1';
    const ms = SLOT_MS + 5 * 60_000;
    const v = open([{
      recordId: id, clientTs: 1, deleted: false, medication_id: 1, scheduled_at: at(ms), taken_at: null, status: 'UNTAKEN',
      snoozed_until: at(REPEAT_NOW + snooze), source: 'schedule', rev: 2, via: 'app', acted_at: at(REPEAT_NOW - 60_000),
    }]);
    const sent = await expectGone(v, id, ms);
    expect(sent.openTags).toContain(`s:${SLOT_0800}`);
  });

  // Also the planned dose an older backup file brought back under a manual id
  // (vault.js: no record_id, taken_at equal to scheduled_at).
  it.each([['before', -24 * H], ['later on', 10 * 60_000]])('an extra dose at the planned second: only the planned one rings, alone and in a group (ledger cut %s the day of the dose)', async (_k, cut) => {
    const v = open([], SLOT_MS + cut);
    const id = await v.logExtra(1, SLOT_MS);
    expect(await v.due()).toEqual([planned(2)]); // taken, it covers the planned dose as before
    await v.act(id, 'undo');

    expect((await v.due()).sort()).toEqual([planned(1), planned(2)]);
    expect(v.effects.rearmMedRefire).toHaveBeenLastCalledWith(SLOT_MS, [1, 2], expect.anything());
    let sent = await v.sent();
    expect(sent.text(`s:${SLOT_0800}`)).toContain('Strict');
    expect(sent.openTags).toContain(`s:${SLOT_0800}`);
    expect(sent.dueSlots[SLOT_MS]).toEqual([1, 2]);
    // app.js slotDoses and inbox-apply.js read a reminder's dose as the med's first row.
    const first = (await v.api(`/api/doses?at=${at(SLOT_MS)}`)).find((r) => r.medId === 1);
    expect(first).toMatchObject({ occId: planned(1), state: 'due' });

    // Alone in its slot, and acted on by its own id: the extra row stays as it was.
    await v.act(planned(2), 'take');
    expect(v.effects.rearmMedRefire).toHaveBeenLastCalledWith(SLOT_MS, [1], expect.anything());
    await v.act(planned(1), 'snooze', { minutes: 20 });
    const rows = await v.records.list('intake');
    expect(rows.find((r) => r.recordId === planned(1)).snoozed_until).toBe(at(REPEAT_NOW + 20 * 60_000));
    expect(rows.find((r) => r.recordId === id).snoozed_until).toBeNull();
    sent = await v.sent();
    expect(sent.tags).toContain(`s:${SLOT_0800}`);
  });

  // The other writers that look a dose up by medicine and time (POST
  // confirm-schedule, Telegram's "took my meds"): the planned
  // dose gets the evidence, the extra row stays untaken, stock moves once.
  it.each([
    ['confirm-schedule', (v) => v.api('/api/medications/confirm-schedule', 'POST', { scheduled_at: at(SLOT_MS), medication_ids: [1] })],
    ['took my meds', async (v) => {
      // An old client's PENDING undo of the same row.
      const row = (await v.records.list('intake')).find((r) => r.recordId.startsWith('intake-manual-'));
      await v.records.put('intake', { ...row, status: 'PENDING' });
      const intake = createIntakeDomain({ records: v.records, now: () => Date.now(), timeZone: 'UTC' });
      for (const i of await intake.dueToday(REPEAT_NOW)) await intake.confirm(i.recordId, REPEAT_NOW);
    }],
  ])('%s at the planned second takes the planned dose, not the undone extra one', async (_k, take) => {
    const v = open();
    const id = await v.logExtra(1, SLOT_MS);
    await v.act(id, 'undo');
    await take(v);
    const rows = await v.records.list('intake');
    expect(rows.find((r) => r.recordId === planned(1)).status).toBe('TAKEN');
    expect(rows.find((r) => r.recordId === id).status).not.toBe('TAKEN');
    expect(await v.stock(1)).toBe(9);
    expect(await v.due()).not.toContain(planned(1));
  });

  it.each([['today', 0], ['yesterday', 24 * H]])('a planned dose of %s logged by hand at its time, set to "Not taken", then taken: it asks once, then every channel is quiet', async (_k, ago) => {
    const v = open([], SLOT_MS - 48 * H);
    const ms = SLOT_MS - ago;
    const id = `intake-1-${ms / 1000}`;
    const due = async () => (await v.api(`/api/doses?status=due,snoozed&from=${at(ms)}&to=${at(ms)}`)).map((r) => r.occId);
    await v.act(`intake-2-${ms / 1000}`, 'take'); // the dose is alone in its slot
    const extra = await v.logExtra(1, ms);
    await v.act(extra, 'undo');
    expect(await v.stock(1)).toBe(10);
    expect(await due()).toEqual([id]);
    expect((await v.sent()).openTags).toContain(`s:${ms / 1000}`);
    expect(v.effects.rearmMedRefire).toHaveBeenLastCalledWith(ms, [1], expect.anything());

    v.effects.rearmMedRefire.mockClear();
    v.effects.cancelMedRefire.mockClear();
    await v.act(id, 'take');
    await expectGone(v, id, ms);
    expect(await due()).toEqual([]);
    expect(v.effects.cancelMedRefire).toHaveBeenCalledWith(ms);
    expect(v.effects.rearmMedRefire).not.toHaveBeenCalled();
    expect(await v.stock(1)).toBe(9);
  });

  it('a planned dose set to "Not taken" is due and rings exactly as if never taken', async () => {
    const v = open();
    const before = await v.sent();
    await v.act(planned(1), 'take');
    await v.act(planned(1), 'undo');
    expect(await v.due()).toContain(planned(1));
    const after = await v.sent();
    expect([after.tags, after.openTags, after.dueSlots]).toEqual([before.tags, before.openTags, before.dueSlots]);
  });

  // bd med-8mv2 — an extra dose told to the assistant used up a later planned one.
  it('planned doses still ahead, taken and set to "Not taken" before their time: every channel asks for them again', async () => {
    const v = open();
    const ms = SLOT_MS + 24 * H;
    const ids = [1, 2].map((medId) => `intake-${medId}-${ms / 1000}`);
    const row = async (id) => (await v.api(`/api/doses?from=${at(ms)}&to=${at(ms)}`)).find((r) => r.occId === id);
    const tag = `s:${ms / 1000}`;
    const rings = (sent) => { // both medicines, on the phone and at the relay
      expect(sent.text(tag)).toMatch(/Strict.*Flex/s);
      expect(sent.relay(tag)).toEqual([[1, 2]]);
    };
    const before = await v.sent();
    rings(before);
    for (const id of ids) await v.act(id, 'take');
    const taken = await v.sent();
    expect([taken.text(tag), taken.relay(tag)]).toEqual(['', []]);

    v.effects.cancelMedRefire.mockClear();
    for (const id of ids) await v.act(id, 'undo');
    const after = await v.sent();
    rings(after);
    expect([after.tags, after.openTags, after.dueSlots]).toEqual([before.tags, before.openTags, before.dueSlots]);
    expect(v.effects.cancelMedRefire).not.toHaveBeenCalled(); // the relay's chain for that slot lives on
    for (const id of ids) expect((await row(id)).state).toBe('upcoming');
    expect(await v.stock(1)).toBe(10);

    vi.setSystemTime(ms + 60_000);
    expect(await v.due()).toEqual(expect.arrayContaining(ids));
    const atTime = await v.sent();
    expect(atTime.openTags).toContain(tag);
    expect(atTime.text(tag)).toMatch(/Strict.*Flex/s);
    expect(atTime.dueSlots[ms]).toEqual([1, 2]);
  });

  it.each([['after the planned dose', 5 * 60_000], ['at the planned second', 0]])('%s it is no missed or skipped dose in the brief or the gamification input', async (_k, offset) => {
    const v = open();
    const read = async () => {
      const intake = createIntakeDomain({ records: v.records, now: () => Date.now(), timeZone: 'UTC' });
      return [
        foldAdherence({ log: await intake.listWindow({ fromMs: SLOT_MS - H, toMs: REPEAT_NOW }), meds: (await v.records.list('medication')), nowMs: REPEAT_NOW }),
        await intake.doseLog({ fromMs: SLOT_MS - H, toMs: REPEAT_NOW }),
      ];
    };
    const before = await read();
    await v.act(await v.logExtra(1, SLOT_MS + offset), 'undo');
    expect(await read()).toEqual(before);
  });
});

// bd med-inf4.5 — Take / Snooze on dose rows, and the queued presses replayed
// at the top of every recompute.
describe('notification actions: rows and the replay before the schedule (med-inf4.5)', () => {
  it('accepts and refuses the same queued Takes as the Android shell (TodayWidgetTest reads this file too, med-3p2h.3)', () => {
    const takes = JSON.parse(readFileSync(new URL('./fixtures/queued-takes.json', import.meta.url), 'utf8'));
    for (const { why, press } of takes.accepted) expect(refuseReason(press), why).toBe('');
    for (const { why, press } of takes.refused) expect(refuseReason(press), why).not.toBe('');
  });

  const ctx = { accountId: 'acct-actions' };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    localStore.port = null;
    vi.restoreAllMocks();
  });
  // shellFake plus the queue ops of the same shell impl
  // (web/static/js/native/local-notifications.js:77-78): actions() is the
  // open vault's queue, ackActions(ids) removes those.
  const withQueue = (actions, queue = []) => {
    let q = [...queue];
    return {
      ...shellFake(actions),
      actions: vi.fn(async () => q),
      ackActions: vi.fn(async (ids) => { q = q.filter((a) => !ids.includes(a.id)); }),
    };
  };

  it('gate off: actions() is never called and no row carries actions', async () => {
    const shell = withQueue(false, [{ id: 'p1', action: 'take', slotUnix: SLOT_0800, medIds: ['1'], atUnix: SLOT_0800 }]);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records: fakeRecords(repeatVault()), timeZone: 'UTC' });
    expect(shell.actions).not.toHaveBeenCalled();
    expect(shell.schedule.mock.calls[0][0].some((i) => 'actions' in i || 'medIds' in i)).toBe(false);
  });

  it('gate on: every dose row (first and repeat) carries slotUnix, string medIds and Take / Snooze; no other kind but BP / weight has actions', async () => {
    const shell = withQueue(true);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records: fakeRecords(repeatVault()), timeZone: 'UTC' });
    const items = shell.schedule.mock.calls[0][0];
    const doses = items.filter((i) => i.tag && i.tag.startsWith('s:'));
    expect(doses.length).toBeGreaterThan(1);
    for (const i of doses) {
      expect(i.actions).toEqual(['take', 'snooze']);
      expect(i.slotUnix).toBe(Number(i.tag.slice(2)));
      expect(i.medIds.every((m) => typeof m === 'string')).toBe(true);
    }
    expect(slotTagged(items)[0].medIds).toEqual(['1', '2']);
    expect(items.filter((i) => !(i.tag && /^(s|bp|wt):/.test(i.tag))).some((i) => 'actions' in i || 'medIds' in i)).toBe(false);
    expect(shell.actions).toHaveBeenCalledTimes(1);
  });

  // bd med-inf4.18: the BP / weight rows of the same schedule.
  it('gate on: every BP / weight row (first and repeat) carries slotUnix from its tag and Snooze / Skip, no medIds', async () => {
    const shell = withQueue(true);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records: fakeRecords(repeatVault()), timeZone: 'UTC' });
    const measure = shell.schedule.mock.calls[0][0].filter((i) => i.tag && /^(bp|wt):/.test(i.tag));
    expect(measure.some((i) => i.tag.startsWith('bp:'))).toBe(true);
    expect(measure.some((i) => i.tag.startsWith('wt:'))).toBe(true);
    for (const i of measure) {
      expect(i.actions).toEqual(['snooze', 'skip']);
      expect(i.slotUnix).toBe(Number(i.tag.split(':')[1]));
      expect('medIds' in i).toBe(false);
    }
  });

  it('a Take queued on the phone is replayed first: the schedule after it has no repeats or open tag for the slot', async () => {
    const vault = repeatVault();
    vault.settings = [{ ...vault.settings[0], timezone: 'UTC' }];
    const records = createInMemoryRecordsPort(vault);
    localStore.port = records;
    // The caller's port is the UI router's (apishim portFactory(ORIGIN_UI),
    // forwarded by LOCAL_EFFECTS.scheduleReminderRecompute): same store, but a
    // write through it never repaints. The replay must not use it (med-inf4.13).
    const uiPort = { ...records, put: vi.fn(records.put) };
    localRecordsPort.mockClear();
    const shell = withQueue(true, [{ id: 'p1', action: 'take', slotUnix: SLOT_0800, medIds: ['1', '2'], atUnix: SLOT_0800 + 5 * 60 }]);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, { records: uiPort, timeZone: 'UTC', relay: false });

    expect(uiPort.put.mock.calls.filter(([type]) => type === 'intake')).toEqual([]);
    expect(localRecordsPort).toHaveBeenCalled();
    expect(localRecordsPort.mock.calls.some(([origin]) => origin === ORIGIN_UI)).toBe(false);
    expect(shell.ackActions).toHaveBeenCalledWith(['p1']);
    const [items, openTags] = shell.schedule.mock.calls[0];
    expect(slotTagged(items)).toEqual([]);
    expect(openTags).not.toContain(`s:${SLOT_0800}`);
    const taken = (await records.list('intake')).filter((i) => i.scheduled_at === new Date(SLOT_0800 * 1000).toISOString());
    expect(taken.map((i) => [i.status, Date.parse(i.taken_at)])).toEqual([['TAKEN', (SLOT_0800 + 300) * 1000], ['TAKEN', (SLOT_0800 + 300) * 1000]]);
  });

  // bd med-4kmt.19: after a restart on a full phone the shell may show a reminder again whose doses are already
  // recorded (the phone was off when it was due). A Take on it is a new press with a new id and a later time.
  describe('Take on a reminder shown a second time: one dose each, the stock down once', () => {
    const ids = ['1', '2'].map((m) => `intake-${m}-${SLOT_0800}`);
    const T = (min) => SLOT_0800 + min * 60;
    const iso = (unix) => new Date(unix * 1000).toISOString();
    const inApp = (body) => ({ route }) => route('/api/doses/act', 'POST', body);
    const fromReminder = async ({ press, collect }) => { press('p1'); await collect(); };
    it.each([
      ['taken from the reminder', fromReminder, [T(10), T(10)]],
      ['taken from the reminder, not collected before the second press', async ({ press }) => press('p1'), [T(10), T(10)]],
      ['taken from the reminder, the time corrected in the app', async (o) => {
        await fromReminder(o);
        await inApp({ occ_ids: ids, action: 'edit_time', taken_at: iso(T(-25)) })(o);
      }, [T(-25), T(-25)]],
      ['taken in the app', inApp({ occ_ids: ids, action: 'take' }), [T(10), T(10)]],
      ['taken in the app at another time than planned', inApp({ occ_ids: ids, action: 'take', taken_at: iso(T(-25)) }), [T(-25), T(-25)]],
      ['only one of the two taken in the app: the press takes the other', inApp({ occ_ids: [ids[0]], action: 'take', taken_at: iso(T(-25)) }), [T(-25), T(30)]],
      // Android's Today widget still showed the dose open: an older list, or the clock set back since, so the
      // press reads earlier than the take (bd med-3p2h.3).
      ['taken in the app, then on the widget with the clock set back 5 minutes', inApp({ occ_ids: ids, action: 'take' }), [T(10), T(10)], T(5)],
      ['one of the two taken in the app, then both on the widget with the clock set back', inApp({ occ_ids: [ids[0]], action: 'take' }), [T(10), T(5)], T(5)],
    ])('%s', async (_, first, takenAt, second = T(30)) => {
      const vault = repeatVault();
      vault.settings = [{ ...vault.settings[0], timezone: 'UTC' }];
      vault.medication = vault.medication.map((m) => ({ ...m, inventory_count: 30 }));
      const records = createInMemoryRecordsPort(vault);
      localStore.port = records;
      const shell = withQueue(true);
      globalThis.LocalNotifications = shell;
      const collect = () => recomputeAndPush(ctx, { records, timeZone: 'UTC', relay: false });
      const route = createApiRouter(ctx, {
        records, timeZone: 'UTC', effects: { cancelMedRefire: vi.fn(), cancelReminderRefire: vi.fn(), rearmMedRefire: vi.fn(), scheduleReminderRecompute: vi.fn() },
      });
      await collect();
      // The row the phone shows, and shows again: the press carries its slot and medications.
      const [{ slotUnix, medIds }] = slotTagged(shell.schedule.mock.calls[0][0]);
      expect(medIds).toEqual(['1', '2']);
      const queue = [];
      shell.actions.mockImplementation(async () => [...queue]);
      shell.ackActions.mockImplementation(async (acked) => { for (const id of acked) queue.splice(queue.findIndex((a) => a.id === id), 1); });
      const press = (id, atUnix = Math.floor(Date.now() / 1000)) => queue.push({ id, action: 'take', slotUnix, medIds, atUnix });

      await first({ press, collect, route });
      vi.setSystemTime(T(30) * 1000);
      press('p2', second);
      await collect();

      expect(queue).toEqual([]);
      const doses = (await records.list('intake')).filter((i) => i.status === 'TAKEN').sort((a, b) => a.medication_id - b.medication_id);
      expect(doses.map((i) => [i.recordId, Date.parse(i.taken_at) / 1000])).toEqual(ids.map((id, n) => [id, takenAt[n]]));
      const meds = await route('/api/medications', 'GET');
      expect(meds.map((m) => m.inventory_count)).toEqual([29, 29]);
    });
  });
});

// bd med-inf4.18 — a BP Snooze 30 min / Skip pressed on the phone, replayed by
// the recompute, and what the schedule after it holds.
describe('BP / weight presses: replay, snooze end and skip (med-inf4.18)', () => {
  const BP_SLOT = Date.UTC(2026, 0, 1, 20) / 1000; // today's 20:00 BP slot
  const ctx = { accountId: 'acct-measure' };
  let fetch;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime((BP_SLOT + 10 * 60) * 1000); // 20:10
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
    // Mirrors the relay's 204 to reminders.js postRefire, which only checks res.ok.
    fetch = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal('fetch', fetch);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });
  // shellFake plus the queue ops (web/static/js/native/local-notifications.js
  // actions() / ackActions(ids)); a press is the shape the med-inf4.19/.20
  // shells queue: { id, action, tag, slotUnix, medIds ([] on a measure row), atUnix }.
  const withQueue = (queue) => {
    let q = [...queue];
    return { ...shellFake(true), actions: vi.fn(async () => q), ackActions: vi.fn(async (ids) => { q = q.filter((a) => !ids.includes(a.id)); }) };
  };
  const press = (action) => ({ id: 'p1', action, tag: `bp:${BP_SLOT}`, slotUnix: BP_SLOT, medIds: [], atUnix: BP_SLOT + 5 * 60 });
  const bpRows = (items) => items.filter((i) => i.tag === `bp:${BP_SLOT}`).map((i) => [i.fireAtUnix - BP_SLOT, i.actions]);
  const run = async (records, action) => {
    const shell = withQueue([press(action)]);
    globalThis.LocalNotifications = shell;
    await recomputeAndPush({ ...ctx, testPort: records }, { records, timeZone: 'UTC' });
    expect(shell.ackActions).toHaveBeenCalledWith(['p1']);
    return shell.schedule.mock.calls[0];
  };
  const cancels = () => fetch.mock.calls.filter(([url]) => url === '/api/telegram/cancel-refire').map(([, init]) => JSON.parse(init.body));

  it.each(['webpush', 'both'])('%s, repeats off: a Snooze at 20:05 comes back once at 20:35 with both buttons', async (delivery) => {
    const records = createInMemoryRecordsPort({
      ...repeatVault(delivery),
      reminderrepeatpref: [{ recordId: 'reminderrepeatpref', deleted: false, bp: 'off', clientTs: 1 }],
    });
    const [items, openTags] = await run(records, 'snooze');
    expect((await records.list('bpreminderpref'))[0].snoozed_until).toBe((BP_SLOT + 35 * 60) * 1000);
    expect(bpRows(items)).toEqual([[35 * 60, ['snooze', 'skip']]]);
    expect(openTags).toContain(`bp:${BP_SLOT}`);
    expect(cancels()).toEqual([]);
  });

  it('a Skip: muted until slot + 12 h, the slot\'s rows and open tag go, one cancel-refire; tomorrow\'s stays', async () => {
    const records = createInMemoryRecordsPort(repeatVault('webpush'));
    const [items, openTags] = await run(records, 'skip');
    expect((await records.list('bpreminderpref'))[0].dont_remind_until).toBe((BP_SLOT + 12 * 3600) * 1000);
    expect(bpRows(items)).toEqual([]);
    expect(openTags).not.toContain(`bp:${BP_SLOT}`);
    expect(items.some((i) => i.tag === `bp:${BP_SLOT + 86400}`)).toBe(true);
    expect(cancels()).toEqual([{ callback: `bp:${BP_SLOT}` }]);
  });
});

// bd med-inf4.11 — records a drain brought from another device (cloud-boot
// onSettled's { arrived }) reschedule the phone within the debounce. A record
// put straight into the port is a pulled one: no apishim write, so no
// recompute of its own.
describe('a pull that brought records reschedules the device (med-inf4.11)', () => {
  const ctx = { accountId: 'acct-arrival' };
  const opts = (records) => ({ records, timeZone: 'UTC' });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
    requestFreshDrain.mockReset();
    requestFreshDrain.mockResolvedValue(true);
  });
  afterEach(() => {
    cancelReminderRecompute(ctx);
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    vi.restoreAllMocks();
  });
  const scheduledOnce = async (records, shell) => {
    globalThis.LocalNotifications = shell;
    await recomputeAndPush(ctx, opts(records));
    expect(slotTagged(shell.schedule.mock.calls[0][0])).toHaveLength(8);
  };

  it('repeats turned off on the tablet: the next schedule has no med repeat rows', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    await scheduledOnce(records, shell);
    await records.put('reminderrepeatpref', { recordId: 'reminderrepeatpref', deleted: false, med: 'off', clientTs: REPEAT_NOW });
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(2));
    expect(slotTagged(shell.schedule.mock.calls[1][0])).toEqual([]);
  });

  it('the due dose taken on the tablet: no repeat rows and no open tag for its slot', async () => {
    const tablet = createInMemoryRecordsPort(repeatVault());
    const tabletCtx = { accountId: 'acct-arrival-tablet' };
    // effects: the relay chain calls are network-only (reminders.js postRefire).
    const router = createApiRouter(tabletCtx, {
      records: tablet, timeZone: 'UTC', effects: { cancelMedRefire: vi.fn(), cancelReminderRefire: vi.fn(), rearmMedRefire: vi.fn() },
    });
    await router('/api/doses/act', 'POST', { occ_ids: [`intake-1-${SLOT_0800}`, `intake-2-${SLOT_0800}`], action: 'take' });
    cancelReminderRecompute(tabletCtx); // the tablet's own schedule is not under test

    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    await scheduledOnce(records, shell);
    for (const r of await tablet.listRaw('intake')) await records.put('intake', r);
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(2));
    const [items, openTags] = shell.schedule.mock.calls[1];
    expect(slotTagged(items)).toEqual([]);
    expect(openTags).not.toContain(`s:${SLOT_0800}`);
  });

  it('a drain with nothing arrived schedules nothing; on the web an arrival recomputes nothing', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    await scheduledOnce(records, shell);
    const puts = pushSchedule.mock.calls.length;
    recomputeOnArrival(ctx, { arrived: false, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(2500);
    expect(shell.schedule).toHaveBeenCalledTimes(1);

    globalThis.LocalNotifications = { isSupported: () => false };
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    delete globalThis.LocalNotifications;
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(2500);
    expect(pushSchedule.mock.calls.length).toBe(puts);
  });

  // The writing device PUTs its horizon; every accepted PUT replaces the
  // account's whole one (internal/cloudstore/push.go ReplaceScheduleFenced), so
  // an arrival must never PUT — and so never reaches rebuildAfterPull's drain.
  it('an arrival sends no PUT /api/push/schedule', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    await scheduledOnce(records, shell);
    pushSchedule.mockClear();
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(2));
    expect(pushSchedule).not.toHaveBeenCalled();
    expect(requestFreshDrain).not.toHaveBeenCalled();
  });

  // The loop: full recompute → 409 → rebuildAfterPull → requestFreshDrain →
  // onSettled → recomputeOnArrival. Even with every drain bringing records and
  // the relay answering stale every time, it ends: the arrival's run is
  // device-only, so it neither PUTs nor drains.
  it('a 409-stale rebuild ends after a bounded number of recomputes', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    globalThis.LocalNotifications = shell;
    pushSchedule.mockResolvedValue({ stale: true });
    requestFreshDrain.mockImplementation(async () => {
      recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records)); // cloud-boot onSettled, in the drain's finally
      return true;
    });
    await recomputeAndPush(ctx, opts(records));
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(3));
    await vi.advanceTimersByTimeAsync(10000);
    // The first run, its afterPull rebuild, the arrival's device-only run.
    expect(shell.schedule).toHaveBeenCalledTimes(3);
    expect(pushSchedule).toHaveBeenCalledTimes(2);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
  });

  // A queued phone press the arrival's run replays: a write is this device's
  // own and goes to the relay (through the deferred rebuild when writes are
  // still pending); a replay that wrote nothing stays device-only.
  describe('with a queued notification press', () => {
    const vault = () => {
      const v = repeatVault();
      v.settings = [{ ...v.settings[0], timezone: 'UTC' }];
      return v;
    };
    // shellFake plus the queue ops of web/static/js/native/local-notifications.js:77-78.
    const withQueue = (queue) => {
      let q = [...queue];
      return { ...shellFake(true), actions: vi.fn(async () => q), ackActions: vi.fn(async (ids) => { q = q.filter((a) => !ids.includes(a.id)); }) };
    };
    const take = { id: 'p1', action: 'take', slotUnix: SLOT_0800, medIds: ['1', '2'], atUnix: SLOT_0800 + 5 * 60 };
    beforeEach(() => {
      // The relay's 204 to reminders.js postRefire (cancel-refire after the take).
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 204 })));
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('a take replayed with writes still pending PUTs through the rebuild, not device-only', async () => {
      const records = createInMemoryRecordsPort(vault());
      // sync.js recordsPort.horizonBasis: the pulled cursor and the unflushed write count.
      records.horizonBasis = async () => ({ seq: 5, pending: 1 });
      const pctx = { accountId: 'acct-arrival-press', testPort: records };
      const shell = withQueue([take]);
      globalThis.LocalNotifications = shell;
      recomputeOnArrival(pctx, { arrived: true, tail: true }, opts(records));
      await vi.advanceTimersByTimeAsync(2500);
      await vi.waitFor(() => expect(pushSchedule).toHaveBeenCalledTimes(1));
      expect(shell.ackActions).toHaveBeenCalledWith(['p1']);
      expect(requestFreshDrain).toHaveBeenCalledTimes(2); // the press's pull gate, then the rebuild's drain
    });

    it('a replay that wrote nothing (the doses were already taken) sends no PUT', async () => {
      const v = vault();
      const at = new Date((SLOT_0800 + 5 * 60) * 1000).toISOString();
      const iso = new Date(SLOT_0800 * 1000).toISOString();
      v.intake = ['1', '2'].map((m) => ({ recordId: `intake-${m}-${SLOT_0800}`, deleted: false, medication_id: Number(m), scheduled_at: iso, status: 'TAKEN', taken_at: at }));
      const records = createInMemoryRecordsPort(v);
      const pctx = { accountId: 'acct-arrival-noop', testPort: records };
      const shell = withQueue([take]);
      globalThis.LocalNotifications = shell;
      recomputeOnArrival(pctx, { arrived: true, tail: true }, opts(records));
      await vi.advanceTimersByTimeAsync(2500);
      await vi.waitFor(() => expect(shell.schedule).toHaveBeenCalledTimes(1));
      expect(shell.ackActions).toHaveBeenCalledWith(['p1']);
      expect(pushSchedule).not.toHaveBeenCalled();
    });
  });

  it('an arrival while a UI recompute is pending: exactly one full recompute, with the UI opts', async () => {
    const maybeAsk = vi.fn(async () => false);
    globalThis.NotifyPermission = { maybeAsk };
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    globalThis.LocalNotifications = shell;
    scheduleReminderRecompute(ctx, { ...opts(records), askPermission: true }); // apishim's UI-origin write
    await vi.advanceTimersByTimeAsync(1000);
    recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(pushSchedule).toHaveBeenCalledTimes(1));
    expect(shell.schedule).toHaveBeenCalledTimes(1);
    expect(maybeAsk).toHaveBeenCalledTimes(1);
    delete globalThis.NotifyPermission;
  });

  it('10 arrivals 1 s apart after a take: the take\'s recompute runs within the debounce', async () => {
    const records = createInMemoryRecordsPort(repeatVault());
    const shell = shellFake(true);
    await scheduledOnce(records, shell);
    pushSchedule.mockClear();
    // effects: the relay chain calls are network-only (reminders.js postRefire).
    const router = createApiRouter(ctx, {
      records, timeZone: 'UTC', effects: { cancelMedRefire: vi.fn(), cancelReminderRefire: vi.fn(), rearmMedRefire: vi.fn() },
    });
    await router('/api/doses/act', 'POST', { occ_ids: [`intake-1-${SLOT_0800}`, `intake-2-${SLOT_0800}`], action: 'take' });
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    }
    // 2 s after the take: its full recompute ran, the slot is done on the device.
    await vi.waitFor(() => expect(pushSchedule).toHaveBeenCalledTimes(1));
    const [items, openTags] = shell.schedule.mock.calls[1];
    expect(slotTagged(items)).toEqual([]);
    expect(openTags).not.toContain(`s:${SLOT_0800}`);
    for (let i = 2; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      recomputeOnArrival(ctx, { arrived: true, tail: true }, opts(records));
    }
    await vi.advanceTimersByTimeAsync(2500);
    expect(pushSchedule).toHaveBeenCalledTimes(1); // the arrivals' runs were device-only
  });
});

// bd med-3p2h.1 — the home-screen widget's list goes to the shell after each
// device schedule. The shell's half is mirrored from WidgetList.kt parse, commit
// 5339faa83 (PR #1789): any breach refuses the whole list.
function widgetShellRefuses(list) {
  const unix = (v) => Number.isInteger(v) && v >= 0 && v <= 253402300799;
  const text = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;
  const dose = (d) => text(d.medId, 64) && text(d.name, 120) && ['open', 'taken', 'skipped'].includes(d.state);
  const item = (i) => text(i.kind, 64) && (i.kind !== 'dose' || (unix(i.slotUnix) && i.doses.length >= 1 && i.doses.length <= 20 && i.doses.every(dose)));
  const day = (d) => /^\d{4}-\d\d-\d\d$/.test(d.date) && d.items.length <= 64 && d.items.every(item);
  return !(list.v === 1 && (!('fixedZone' in list) || typeof list.fixedZone === 'boolean') && unix(list.generatedAtUnix) && text(list.timeZone, 64)
    && ['showBeforeSec', 'missedAfterSec', 'logAfterSec', 'keepAfterSec'].every((k) => unix(list.rules[k]))
    && list.days.length <= 8 && list.days.every(day));
}

describe('the widget list follows each device schedule (med-3p2h.1)', () => {
  const ctx = { accountId: 'acct-widget' };
  let order;
  let lists;
  const widgetFake = (set = async () => ({ stored: true })) => ({
    isSupported: vi.fn(async () => true),
    set: vi.fn((list) => {
      expect(widgetShellRefuses(list)).toBe(false);
      order.push('widget');
      lists.push(JSON.parse(JSON.stringify(list)));
      return set(list);
    }),
  });
  const run = (opts = {}, vault = repeatVault()) => recomputeAndPush(ctx, { records: fakeRecords(vault), timeZone: 'UTC', ...opts });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  beforeEach(() => {
    order = [];
    lists = [];
    vi.useFakeTimers();
    vi.setSystemTime(REPEAT_NOW);
    pushSchedule.mockReset();
    pushSchedule.mockResolvedValue(undefined);
    requestFreshDrain.mockReset();
    requestFreshDrain.mockResolvedValue(true);
    globalThis.LocalNotifications = shellFake(true);
    globalThis.LocalNotifications.schedule.mockImplementation(async () => { order.push('schedule'); return 0; });
    globalThis.HomeWidget = widgetFake();
  });
  afterEach(() => {
    cancelReminderRecompute(ctx);
    vi.useRealTimers();
    delete globalThis.LocalNotifications;
    delete globalThis.HomeWidget;
    vi.restoreAllMocks();
  });

  it('account, local mode, deviceOnly and a deferred relay PUT: once per run, right after the schedule', async () => {
    for (const opts of [{}, { relay: false }, { deviceOnly: true }]) {
      order.length = 0;
      await run(opts);
      await settle();
      expect(order).toEqual(['schedule', 'widget']);
    }
    // Writes not flushed yet: this run leaves early, its rebuild is a second run.
    order.length = 0;
    const records = { ...fakeRecords(repeatVault()), horizonBasis: async () => ({ seq: 5, pending: 1 }) };
    await run({ records });
    await settle();
    expect(order).toEqual(['schedule', 'widget', 'schedule', 'widget']);
  });

  it('account mode: no list before the first pull is through; the pull that completes it sends one, even if it brought nothing', async () => {
    let basis = { seq: null, pending: 0, skewMs: 0, caughtUp: false };
    let store = fakeRecords();
    // An empty store: offline at the first start, and the rebuild's pull fails too.
    const records = { listRange: async () => [], put: async (t, r) => r, del: async () => {}, horizonBasis: async () => basis };
    for (const read of ['list', 'listRaw']) records[read] = (type) => store[read](type);
    await run({ records });
    await settle();
    expect(order).toEqual(['schedule', 'schedule']);
    // The snapshot is in, the tail is not.
    store = fakeRecords(repeatVault());
    basis = { ...basis, seq: 4 };
    await run({ records });
    // The last page lands while a run reads: that run still read before it.
    const { listRaw } = records;
    records.listRaw = async (type) => { basis = { ...basis, caughtUp: true }; return listRaw(type); };
    await run({ records });
    await settle();
    expect(lists).toEqual([]);

    const arrive = async (info) => {
      recomputeOnArrival(ctx, info, { records, timeZone: 'UTC' });
      await vi.advanceTimersByTimeAsync(5000);
    };
    await arrive({ arrived: false, tail: false });
    expect(lists).toEqual([]);
    await arrive({ arrived: false, tail: true });
    expect(lists).toHaveLength(1);
    expect(lists[0].days[0].items).toHaveLength(2);
    order.length = 0;
    await arrive({ arrived: false, tail: true }); // nothing held any more
    expect(order).toEqual([]);
  });

  it('account mode: a pull that ends while a run asks for it is not missed; a store reset during a run sends no list', async () => {
    const records = fakeRecords(repeatVault());
    const { listRaw } = records;
    let caughtUp = false;
    records.horizonBasis = async () => {
      const basis = { seq: 4, pending: 0, skewMs: 0, caughtUp };
      if (!caughtUp) {
        caughtUp = true;
        recomputeOnArrival(ctx, { arrived: false, tail: true }, { records, timeZone: 'UTC' });
      }
      return basis;
    };
    await run({ records });
    await settle();
    expect(lists).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(lists).toHaveLength(1);

    records.horizonBasis = async () => ({ seq: 4, pending: 0, skewMs: 0, caughtUp });
    records.listRaw = async (type) => { caughtUp = false; return listRaw(type); };
    await run({ records });
    await settle();
    expect(lists).toHaveLength(1);

    // The pull that fills it again sends the list held back at the last moment.
    records.listRaw = listRaw;
    caughtUp = true;
    recomputeOnArrival(ctx, { arrived: false, tail: true }, { records, timeZone: 'UTC' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(lists).toHaveLength(2);
  });

  it('the list: contract v1, the vault\'s zone over the caller\'s, the reminder\'s own take-sheet link', async () => {
    const vault = repeatVault();
    vault.settings[0].timezone = 'Europe/Berlin';
    await run({}, vault);
    await settle();
    const [list] = lists;
    expect(list).toMatchObject({
      v: 1, generatedAtUnix: REPEAT_NOW / 1000, timeZone: 'Europe/Berlin',
      rules: { showBeforeSec: 7200, missedAfterSec: 300, logAfterSec: 14400, keepAfterSec: 7200 },
    });
    expect(list.days).toHaveLength(7);
    const slotUnix = SLOT_0800 - 3600; // 08:00 in Berlin
    expect(list.days[0]).toMatchObject({ date: '2026-01-01', items: [{ kind: 'dose', slotUnix }, { kind: 'dose' }] });
    const [{ url, doses }] = list.days[0].items;
    expect(doses).toEqual([{ medId: '1', name: 'Strict (1)', state: 'open' }, { medId: '2', name: 'Flex (2)', state: 'open' }]);
    const q = new URLSearchParams(url.slice(2));
    expect([url.slice(0, 2), q.get('action'), q.get('ids'), q.get('scheduled')])
      .toEqual(['/?', 'medication_confirm', '1,2', new Date(slotUnix * 1000).toISOString()]);
  });

  it('fixedZone: true for a zone the vault holds (a pick or the stored first zone), left out when the page fell back to the phone\'s', async () => {
    const zoned = async (general, floor) => {
      const vault = repeatVault();
      Object.assign(vault.settings[0], general);
      if (floor) vault.tzfloor = [{ recordId: 'tzfloor', deleted: false, timezone: floor }];
      await run({}, vault);
      await settle();
      const { timeZone, fixedZone } = lists.at(-1);
      return [timeZone, fixedZone];
    };
    expect(await zoned({ timezone: 'Europe/Berlin' })).toEqual(['Europe/Berlin', true]);
    expect(await zoned({ timezone: 'UTC' })).toEqual(['UTC', true]); // also where it is the phone's own
    expect(await zoned({}, 'Asia/Tokyo')).toEqual(['Asia/Tokyo', true]);
    expect(await zoned({ timezone: 'No/Such' }, 'Asia/Tokyo')).toEqual(['Asia/Tokyo', true]);
    for (const general of [{}, { timezone: 'No/Such' }]) {
      expect(await zoned(general)).toEqual(['UTC', undefined]);
      expect('fixedZone' in lists.at(-1)).toBe(false);
    }
  });

  it('days are dates of the list\'s zone, not the phone\'s: Honolulu in the vault is still a day behind the phone', async () => {
    const vault = repeatVault();
    vault.settings[0].timezone = 'Pacific/Honolulu'; // 2025-12-31 22:10 there
    await run({ timeZone: 'Pacific/Kiritimati' }, vault); // 2026-01-01 22:10
    await run({ timeZone: 'Pacific/Kiritimati' });
    await settle();
    const dateIn = (timeZone, unix) => new Date(unix * 1000).toLocaleDateString('en-CA', { timeZone });
    expect(lists.map((l) => [l.timeZone, l.days[0].date, l.days.length]))
      .toEqual([['Pacific/Honolulu', '2025-12-31', 7], ['Pacific/Kiritimati', '2026-01-01', 7]]);
    for (const { timeZone, days } of lists) {
      for (const { date, items } of days) {
        expect(items.length).toBeGreaterThan(0);
        for (const i of items) expect(dateIn(timeZone, i.slotUnix)).toBe(date);
      }
    }
  });

  it('the same list with med reminders off, any delivery and generic text', async () => {
    await run();
    for (const vault of [
      { ...repeatVault(), medreminderpref: [{ recordId: 'medreminderpref', deleted: false, enabled: false }] },
      repeatVault('telegram'), repeatVault('both'),
      { ...repeatVault(), reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'webpush', verbosity: 'generic', lockscreen: 'generic' }] },
    ]) await run({}, vault);
    await settle();
    expect(lists).toHaveLength(5);
    for (const list of lists) expect(list).toEqual(lists[0]);
  });

  it('generatedAtUnix is from before the records were read', async () => {
    const records = fakeRecords(repeatVault());
    const { listRaw } = records;
    records.listRaw = async (type) => {
      if (type === 'intake') vi.setSystemTime(REPEAT_NOW + 5000);
      return listRaw(type);
    };
    await run({ records });
    await settle();
    expect(lists[0].generatedAtUnix).toBe(REPEAT_NOW / 1000);
  });

  // bd med-3p2h.12: the shell shows "No doses on this phone" for a list without a day.
  describe('no medicines: a list without a day', () => {
    const [med] = repeatVault().medication;
    const days = async (medication, opts) => {
      await run(opts, { ...repeatVault(), medication });
      await settle();
      return lists.at(-1)?.days.map((d) => d.items.length);
    };

    it('none at all, or only deleted ones, in an account and in local mode', async () => {
      const caughtUp = { ...fakeRecords(), horizonBasis: async () => ({ seq: 4, pending: 0, skewMs: 0, caughtUp: true, unread: false }) };
      expect(await days([], { records: caughtUp })).toEqual([]);
      expect(await days([], { relay: false })).toEqual([]);
      expect(await days([{ ...med, deleted: true }], { relay: false })).toEqual([]);
      expect(lists).toHaveLength(3);
      expect(lists[0]).toMatchObject({ v: 1, generatedAtUnix: REPEAT_NOW / 1000, timeZone: 'UTC' });
    });

    it.each([
      ['only as-needed', { schedule: '{"type":"as_needed"}' }],
      ['a course that starts later', { start_date: '2026-06-01T00:00:00Z' }],
      ['only archived: My meds lists it', { archived: true }],
    ])('%s: a medicine, its seven days are empty', async (_what, change) => {
      expect(await days([{ ...med, ...change }], { relay: false })).toEqual([0, 0, 0, 0, 0, 0, 0]);
    });

    it('medicines that could not be read, or not all: never "none"', async () => {
      const failing = fakeRecords();
      for (const read of ['list', 'listRaw']) {
        const real = failing[read];
        failing[read] = async (type) => { if (type === 'medication') throw new Error('closed'); return real(type); };
      }
      await expect(run({ records: failing, relay: false })).rejects.toThrow('closed');
      await settle();
      // An account still at its first pull, over its still empty store.
      const basis = { seq: null, pending: 0, skewMs: 0, caughtUp: false, unread: false };
      await run({ records: { ...fakeRecords(), horizonBasis: async () => basis } });
      await settle();
      expect(lists).toEqual([]);
      // A later saved state this device cannot read may hold one: as before, empty days.
      await run({ records: { ...fakeRecords(), horizonBasis: async () => ({ ...basis, seq: 4, caughtUp: true, unread: true }) } });
      await settle();
      expect(lists.map((l) => l.days.length)).toEqual([7]);
    });

    it.each([
      ['turns unreadable', [false, true], 7],
      ['turned readable: the records are from before', [true, false], 7],
      ['stays readable', [false, false], 0],
    ])('a saved state that %s while the list is built', async (_what, [before, after], sent) => {
      const records = fakeRecords();
      const { listRaw } = records;
      let unread = before;
      records.horizonBasis = async () => ({ seq: 4, pending: 0, skewMs: 0, caughtUp: true, unread });
      records.listRaw = async (type) => { unread = after; return listRaw(type); };
      await run({ records });
      await settle();
      expect(unread).toBe(after);
      expect(lists.map((l) => l.days.length)).toEqual([sent]);
    });
  });

  it('a run that read first and ends last, in the same second, does not replace the newer list', async () => {
    const slow = fakeRecords(repeatVault());
    const { listRaw } = slow;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    slow.listRaw = async (type) => {
      const rows = await listRaw(type);
      if (type === 'intake') await held;
      return rows;
    };
    const older = run({ records: slow });
    await settle();
    await run({}, { ...repeatVault(), medication: [] });
    await settle();
    release();
    await older;
    await settle();
    expect(order).toEqual(['schedule', 'widget', 'schedule']);
    expect(lists).toHaveLength(1);
    expect(lists[0].days.every((d) => d.items.length === 0)).toBe(true);
  });

  it('the schedule call and the relay PUT are the same with and without a widget op; without it nothing is handed over', async () => {
    const calls = () => [globalThis.LocalNotifications.schedule.mock.calls.at(-1), pushSchedule.mock.calls.at(-1)];
    await run();
    await settle();
    const withOp = calls();
    globalThis.HomeWidget.isSupported.mockResolvedValue(false);
    await run();
    await settle();
    expect(calls()).toEqual(withOp);
    expect(globalThis.HomeWidget.set).toHaveBeenCalledTimes(1);
    delete globalThis.HomeWidget; // a page without native/widget.js
    await run();
    await settle();
    expect(calls()).toEqual(withOp);
    expect(JSON.stringify(withOp)).not.toContain('generatedAtUnix');
  });

  it('a refused or hanging widget.set, and a hanging op list: the schedule result and the caller are as without it, the next schedule still runs', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const results = [];
    onLocalScheduleResult(({ at, ...r }) => results.push(r));
    try {
      const { schedule } = globalThis.LocalNotifications;
      globalThis.HomeWidget = widgetFake(async () => { throw new Error('refused'); });
      await run();
      await settle();
      expect(logged).toHaveBeenCalledWith('[reminders] widget list not handed over', expect.objectContaining({ message: 'refused' }));

      globalThis.HomeWidget = widgetFake(() => new Promise(() => {}));
      await run(); // resolves although the call never answers
      await run(); // nor does the next schedule wait for it
      expect(schedule).toHaveBeenCalledTimes(3);
      expect(globalThis.HomeWidget.set).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20000);
      expect(globalThis.HomeWidget.set).toHaveBeenCalledTimes(2);

      globalThis.HomeWidget = { isSupported: () => new Promise(() => {}), set: vi.fn() };
      await run();
      await vi.advanceTimersByTimeAsync(3000);
      expect(globalThis.HomeWidget.set).not.toHaveBeenCalled();
      expect(results).toHaveLength(4);
      for (const r of results) expect(r).toEqual({ ok: true, items: expect.any(Number), scheduled: 0 });
      expect(new Set(results.map((r) => r.items)).size).toBe(1);
    } finally {
      onLocalScheduleResult(null);
    }
  });

  it('no reminder to set: the empty schedule still goes first, then the list', async () => {
    await run({}, repeatVault('telegram'));
    await settle();
    expect(globalThis.LocalNotifications.schedule.mock.calls[0][0]).toEqual([]);
    expect(order).toEqual(['schedule', 'widget']);
  });

  it('a failed schedule is still followed by the list; one that local mode\'s gate refuses (a store that may be lost) is not', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.LocalNotifications.schedule.mockRejectedValueOnce(new Error('permission'));
    await run({ relay: false });
    await settle();
    expect(lists).toHaveLength(1);
    gateLocalSchedule(async () => () => false);
    try {
      await run({ relay: false });
      await settle();
      expect(lists).toHaveLength(1);
    } finally {
      gateLocalSchedule(null);
    }
  });
});

describe('localNotificationItems', () => {
  it('keeps the earliest 63 future reminders plus a lapse notice a minute after the last', () => {
    const entries = [];
    for (let i = 100; i >= -5; i -= 1) entries.push({ fireAtUnix: NOW_UNIX + i * 60, kind: i % 2 ? 'bp' : 'workout', text: `r${i}` });
    const items = localNotificationItems(entries, { delivery: 'webpush' }, NOW_UNIX);
    expect(items).toHaveLength(64);
    expect(items[0]).toEqual({ fireAtUnix: NOW_UNIX + 60, title: 'Med Tracker', body: 'r1', section: 'bp', url: '/?tab=bp' });
    expect(items[62].fireAtUnix).toBe(NOW_UNIX + 63 * 60);
    expect(items[63]).toMatchObject({ fireAtUnix: NOW_UNIX + 64 * 60, section: 'today', url: '/?tab=today' });
    expect(items.find((i) => i.body === 'r2')).toMatchObject({ section: 'workouts', url: '/?tab=workouts' });
  });

  it('device budget: primaries fill cap − 1 first, repeats take the room left nearest first, lapse notice last', () => {
    const primaries = (n) => Array.from({ length: n }, (_, i) => ({ fireAtUnix: NOW_UNIX + (i + 1) * 3600, kind: 'bp', text: `p${i}`, callback: `bp:${i}` }));
    const repeats = Array.from({ length: 30 }, (_, i) => ({ fireAtUnix: NOW_UNIX + 1800 + i * 3600, kind: 'bp', text: `r${i}`, tag: `bp:r${i}` }));
    const device = { cap: 64, repeats, adhocTags: {} };

    const full = localNotificationItems(primaries(63), { delivery: 'webpush' }, NOW_UNIX, { device });
    expect(full).toHaveLength(64);
    expect(full.filter((i) => i.body.startsWith('r'))).toEqual([]);
    expect(full.slice(0, 63).map((i) => i.body)).toEqual(primaries(63).map((p) => p.text));

    const some = localNotificationItems(primaries(40), { delivery: 'webpush' }, NOW_UNIX, { device });
    expect(some).toHaveLength(64);
    expect(some.filter((i) => i.body.startsWith('r')).map((i) => i.body)).toEqual(repeats.slice(0, 23).map((r) => r.text));
    expect(some.filter((i) => i.body.startsWith('p'))).toHaveLength(40);
    const times = some.map((i) => i.fireAtUnix);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(some[63]).toMatchObject({ body: 'Open the app to keep reminders running', fireAtUnix: Math.max(...times.slice(0, 63)) + 60 });
    expect(some[0]).toMatchObject({ tag: 'bp:r0' });
    expect(some[1]).toMatchObject({ tag: 'bp:0' });
  });

  // bd med-qlvo: doses are planned 8 days ahead. The phone's room is short with
  // many daily medicines, so the 8th day only gets what the rest leaves: what the
  // phone held with a 7-day plan (before, as built then) it still holds.
  const DAY7 = 7 * 86400;
  const before = (entries, { snoozeEnds, repeats }, now) => {
    const future = (list) => list.filter((e) => e.fireAtUnix > now).sort((a, b) => a.fireAtUnix - b.fireAtUnix);
    const first = future(entries.filter((e) => !(e.kind === 'medication' && e.slotUnix > now + DAY7))).slice(0, 63);
    return [...first, ...[...future(snoozeEnds), ...future(repeats)].slice(0, 63 - first.length)];
  };
  const rows = (list) => list.map((e) => `${e.fireAtUnix} ${(e.pushText || e.text || e.body).replace(/\*\*/g, '')}`).sort();
  const split = (items) => [items.slice(0, -1).filter((i) => !(i.section === 'meds' && i.fireAtUnix > NOW_UNIX + 600 + DAY7)), items.at(-1)];

  it.each([1, 5, 7, 8, 9, 10, 12])('iPhone limit of 64, %i dose times a day: the 8th day pushes out nothing the phone held before', (times) => {
    const now = NOW_UNIX + 600; // the 00:00 dose is due and open: it repeats
    const slot = NOW_UNIX - 86400;
    const input = {
      medications: [...Array.from({ length: times }, (_, i) => ({
        recordId: i + 1, name: `M${i}`, inventory_count: 1000, schedule: JSON.stringify({ type: 'daily', times: [`${String(i * 2).padStart(2, '0')}:00`] }),
      })), { recordId: 99, name: 'Late', inventory_count: 1000, schedule: JSON.stringify({ type: 'as_needed' }) }],
      // Yesterday's dose, snoozed for almost 7 days: its slot is in the past.
      intakes: [{
        recordId: `intake-99-${slot}`, deleted: false, medication_id: 99, scheduled_at: new Date(slot * 1000).toISOString(),
        status: 'PENDING', taken_at: null, source: 'schedule', snoozed_until: new Date((now + DAY7 - 60) * 1000).toISOString(),
      }],
      timeZone: 'UTC', now: now * 1000,
    };
    const workout = { fireAtUnix: now + 9 * 86400, kind: 'workout', text: 'Planned workout' };
    const entries = [...computeReminderHorizon(input), workout];
    expect(entries).toHaveLength(8 * times + 2);
    const { repeats, adhocTags } = computeReminderRepeats(input);
    expect(repeats.length).toBeGreaterThan(0);
    const snoozeEnds = [{ fireAtUnix: now + 900, kind: 'bp', text: 'Snoozed reading', tag: `bp:${slot}` }];
    for (const device of [null, { cap: 64, repeats, snoozeEnds, adhocTags }]) {
      const held = before(entries, device || { repeats: [], snoozeEnds: [] }, now);
      const items = localNotificationItems(entries, { delivery: 'webpush' }, now, { device });
      const [kept, lapse] = split(items);
      expect(rows(kept)).toEqual(rows(held));
      expect(items).toHaveLength(Math.min(64, held.length + times + 1));
      expect(lapse).toMatchObject({ body: 'Open the app to keep reminders running', fireAtUnix: items.at(-2).fireAtUnix + 60 });
    }
  });

  it('a full phone keeps a workout planned beyond 7 days before a repeat', () => {
    const near = Array.from({ length: 62 }, (_, i) => ({ fireAtUnix: NOW_UNIX + (i + 1) * 3600, kind: 'bp', text: `p${i}` }));
    const workout = { fireAtUnix: NOW_UNIX + 8 * 86400, kind: 'workout', text: 'w' };
    const device = { cap: 64, repeats: [{ fireAtUnix: NOW_UNIX + 60, kind: 'bp', text: 'r', tag: 'bp:1' }], adhocTags: {} };
    const bodies = localNotificationItems([...near, workout], { delivery: 'webpush' }, NOW_UNIX, { device }).map((i) => i.body);
    expect(bodies).toHaveLength(64);
    expect(bodies).toContain('w');
    expect(bodies).not.toContain('r');
  });

  it('two ad-hoc workouts at the same minute keep one session tag each', () => {
    const at = NOW_UNIX + 600;
    const entries = [{ fireAtUnix: at, kind: 'workout', text: 'w' }, { fireAtUnix: at, kind: 'workout', text: 'w' }];
    const items = localNotificationItems(entries, { delivery: 'webpush' }, NOW_UNIX, {
      device: { cap: 64, repeats: [], adhocTags: { [at]: ['w:adhoc:a', 'w:adhoc:b'] } },
    });
    expect(items.slice(0, 2).map((i) => i.tag)).toEqual(['w:adhoc:a', 'w:adhoc:b']);
  });

  it('a full phone that has no room for the notice of med-37tf adds its own after the last reminder', () => {
    const near = Array.from({ length: 63 }, (_, i) => ({ fireAtUnix: NOW_UNIX + (i + 1) * 3600, kind: 'bp', text: `p${i}` }));
    const notice = { fireAtUnix: NOW_UNIX + DAY7 + 36000, kind: 'open_app', text: 'Open the app to keep reminders running' };
    const at = (n) => localNotificationItems([...near.slice(0, n), notice], {}, NOW_UNIX).filter((i) => i.body === notice.text).map((i) => i.fireAtUnix);
    expect(at(62)).toEqual([notice.fireAtUnix]);
    expect(at(63)).toEqual([NOW_UNIX + 63 * 3600 + 60]);
  });

  it('nothing due: nothing scheduled, no lapse notice', () => {
    expect(localNotificationItems([{ fireAtUnix: NOW_UNIX - 1, kind: 'bp', text: 'x' }], {}, NOW_UNIX)).toEqual([]);
  });
});
