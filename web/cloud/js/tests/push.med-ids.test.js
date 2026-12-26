// bd med-kbpf — the reminder ROW carries the identity of the meds its message
// names (`tg_med_ids`), so a Telegram Confirm tap seals that identity and the
// drain confirms exactly those doses. This replaces the `slotmeds` vault
// side-table (med-eas.65/med-onzf), whose every reconstruction failure — a lost
// record, a legacy record, an IndexedDB throw — degraded to "never cancel the
// relay's chain" and nagged the user hourly for 6h for doses already taken.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recomputeAndPush, cancelMedRefire, rearmMedRefire } from '../reminders.js';
import { requestFreshDrain, markUpdateRequired } from '../sync.js';
import { createApiRouter } from '../apishim.js';
import { createInMemoryRecordsPort } from '../../../static/js/tests/helpers/cloud-shim-harness.js';

// Only the drain is stubbed (relay fencing, bd med-wi09.14): a test drives what
// "the pull landed" means for its fake records port. The NK too, so a webpush
// upload builds without IndexedDB (sync.js getOrCreateNK returns the key the
// ciphertext is sealed under; the identity seal below never reads it).
vi.mock('../sync.js', async (importOriginal) => ({
  ...(await importOriginal()),
  requestFreshDrain: vi.fn(async () => {}),
  markUpdateRequired: vi.fn(),
  getOrCreateNK: vi.fn(async () => 'nk'),
}));
// Identity seal (crypto.js encryptPushPayload returns the ciphertext bytes;
// here the plaintext bytes), as push.weigh-in.test.js does.
vi.mock('../crypto.js', async (importOriginal) => ({
  ...(await importOriginal()),
  encryptPushPayload: vi.fn(async (_nk, plaintext) => plaintext),
}));

const NOW_UNIX = 1767225600; // 2026-01-01T00:00:00Z
const NOW_MS = NOW_UNIX * 1000;

// Records port over an in-memory map, keyed by recordId within each type —
// same shape as sync.js's recordsPort, matching inbox-apply.test.js's fake.
function fakeRecords(seed = {}) {
  const store = JSON.parse(JSON.stringify(seed));
  return {
    dump: () => store,
    list: async (type) => (store[type] || []).map((r) => ({ ...r })),
    // Tombstones included, like sync.js recordsPort.listRaw (bd med-w0fe).
    listRaw: async (type) => (store[type] || []).map((r) => ({ ...r })),
    put: async (type, record) => {
      store[type] = (store[type] || []).filter((r) => r.recordId !== record.recordId);
      store[type].push({ ...record });
      return record;
    },
    del: async (type, id) => {
      store[type] = (store[type] || []).filter((r) => r.recordId !== id);
      store[type].push({ recordId: id, clientTs: NOW_MS, deleted: true });
    },
    listRange: async (type, fromId, toId) => (store[type] || [])
      .filter((r) => !r.deleted && r.recordId >= fromId && r.recordId <= toId)
      .map((r) => ({ ...r })),
  };
}

describe('pushSchedule carries the named med ids on the reminder row (med-kbpf)', () => {
  const ctx = { accountId: 'acct-1' };
  // Telegram-only delivery: needsCT is false, so pushSchedule never touches the
  // NK / crypto path. Numeric recordIds, as the real vault mints them.
  const seed = (verbosity = 'detailed') => ({
    medication: [
      { recordId: 2, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["09:00"]}' },
      { recordId: 9, deleted: false, name: 'B', dosage: '5mg', schedule: '{"type":"daily","times":["09:00"]}' },
    ],
    reminderdeliverypref: [
      { recordId: 'reminderdeliverypref', deleted: false, delivery: 'telegram', verbosity },
    ],
  });

  let entries;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    entries = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      entries = JSON.parse(init.body).entries;
      return { ok: true };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.fetch;
    vi.restoreAllMocks();
  });

  const medEntries = () => entries.filter((e) => (e.tg_callback || '').startsWith('s:'));

  it('sends every med slot with its named ids, and nothing else with any', async () => {
    await recomputeAndPush(ctx, { records: fakeRecords(seed()), timeZone: 'UTC' });

    expect(medEntries().length).toBeGreaterThan(0);
    for (const e of medEntries()) expect(e.tg_med_ids).toBe('2,9');
    // BP/weight reminders name no medication and carry no stem — nothing to seal.
    for (const e of entries.filter((x) => !(x.tg_callback || '').startsWith('s:'))) {
      expect(e.tg_med_ids).toBeUndefined();
    }
  });

  it('still sends the ids at generic verbosity — the tap must resolve either way', async () => {
    await recomputeAndPush(ctx, { records: fakeRecords(seed('generic')), timeZone: 'UTC' });

    expect(medEntries().length).toBeGreaterThan(0);
    for (const e of medEntries()) {
      expect(e.tg_med_ids).toBe('2,9');
      expect(e.tg_text).not.toContain('A'); // generic text: no medication names
    }
  });

  // The server rejects a non-numeric id list, and a rejected PUT is a whole
  // horizon not scheduled. A vault with an odd id must lose identity, not
  // reminders — and lose it for the WHOLE slot: a partial list would let one
  // tap confirm some named meds and still cancel the chain for the rest
  // (codex review, 2026-08-29).
  it('omits the whole id list when one id is non-numeric, never a partial one', async () => {
    const records = fakeRecords(seed());
    records.dump().medication.push({ recordId: 'med-x', deleted: false, name: 'X', schedule: '{"type":"daily","times":["09:00"]}' });
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });

    const entries = medEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(e.tg_med_ids).toBeUndefined();
  });

  it('omits the id list when it would exceed the relay cap, keeping the entry', async () => {
    const records = fakeRecords(seed());
    for (let i = 0; i < 130; i++) {
      records.dump().medication.push({ recordId: 1787000000000000 + i, deleted: false, name: `M${i}`, schedule: '{"type":"daily","times":["09:00"]}' });
    }
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });

    const entries = medEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(e.tg_med_ids).toBeUndefined();
  });
});

// A swallowed cancel is not one stray nag: the relay re-fires hourly to its 6h
// cap, so a lost cancel on an evening slot is a night of Telegram nags for
// doses already taken. The old code only caught a REJECTED fetch, so a 5xx
// resolved and vanished (codex review, 2026-08-28, bd med-om6l).
describe('the re-fire controls check the response and retry once', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries the cancel once when the relay answers non-2xx', async () => {
    const calls = [];
    const fetchImpl = vi.fn((url, init) => {
      calls.push([url, JSON.parse(init.body).callback]);
      return Promise.resolve({ ok: calls.length > 1, status: calls.length > 1 ? 204 : 502 });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    cancelMedRefire(NOW_MS, { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    expect(calls).toEqual([
      ['/api/telegram/cancel-refire', `s:${NOW_UNIX}`],
      ['/api/telegram/cancel-refire', `s:${NOW_UNIX}`],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once when both cancel attempts fail, and never throws', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve({ ok: false, status: 500 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => cancelMedRefire(NOW_MS, { fetchImpl })).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // The re-arm is the ONLY thing that turns nagging back on after a tap, so it
  // gets the same treatment — and it names the still-due meds so a tap on the
  // re-fired message resolves by identity.
  it('posts the still-due med ids on a re-arm, with the same one retry', async () => {
    const bodies = [];
    const fetchImpl = vi.fn((url, init) => {
      bodies.push([url, JSON.parse(init.body)]);
      return Promise.resolve({ ok: bodies.length > 1, status: bodies.length > 1 ? 204 : 503 });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    rearmMedRefire(NOW_MS, [2, 9], { fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    expect(bodies[0]).toEqual(['/api/telegram/rearm-refire', { callback: `s:${NOW_UNIX}`, med_ids: '2,9' }]);
    expect(warn).not.toHaveBeenCalled();
  });
});

// bd med-wi09.14 — relay fencing. The horizon PUT carries the pulled cursor it
// was built from and the ledger generation; a device with unflushed writes
// defers the PUT until a pull has flushed them, and a 409 (the relay holds a
// horizon from a newer seq) leads to one pull + rebuild + PUT, never a loop.
describe('relay fencing: the schedule PUT is built from acknowledged state', () => {
  const ctx = { accountId: 'acct-1' };
  const seed = {
    medication: [{ recordId: 2, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["09:00"]}' }],
    reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'telegram', verbosity: 'detailed' }],
  };
  let puts;
  let basis;
  const records = () => ({ ...fakeRecords(seed), horizonBasis: async () => ({ ...basis }) });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    puts = [];
    requestFreshDrain.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.fetch;
    vi.restoreAllMocks();
  });

  const fence = (body) => ({ based_on_seq: body.based_on_seq, generation: body.generation });
  const okFetch = () => vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return { ok: true, status: 204 }; });

  it('sends based_on_seq + generation when nothing is pending', async () => {
    basis = { seq: 7, pending: 0 };
    globalThis.fetch = okFetch();

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });

    expect(puts.map(fence)).toEqual([{ based_on_seq: 7, generation: 2 }]);
    expect(puts[0].entries.length).toBeGreaterThan(0);
    expect(requestFreshDrain).not.toHaveBeenCalled();
  });

  it('defers the PUT while writes are unflushed, then builds once after the pull', async () => {
    basis = { seq: 7, pending: 1 };
    globalThis.fetch = okFetch();
    requestFreshDrain.mockImplementation(async () => { basis = { seq: 8, pending: 0 }; });

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });

    // One PUT, after the pull: the cursor it carries is the post-drain one.
    expect(puts.map(fence)).toEqual([{ based_on_seq: 8, generation: 2 }]);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
  });

  // Archie 5808 (breakage F1): a queue that cannot drain (quota, wedged, 426)
  // must not stop the relay horizon — the post-drain pass PUTs fenced with the
  // cursor it captured, never more than it pulled.
  it('a drain that leaves writes pending still PUTs once, fenced at the captured cursor', async () => {
    basis = { seq: 7, pending: 2 };
    globalThis.fetch = okFetch();

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });
    await vi.advanceTimersByTimeAsync(1000);

    expect(puts.map(fence)).toEqual([{ based_on_seq: 7, generation: 2 }]);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
  });

  it('a stuck device whose cursor is stale gets 409 on that pass, and no second PUT', async () => {
    basis = { seq: 7, pending: 2 };
    globalThis.fetch = vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return { ok: false, status: 409 }; });

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(1000);

    expect(puts.map(fence)).toEqual([{ based_on_seq: 7, generation: 2 }]);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
  });

  it('a 409 pulls, rebuilds and PUTs once from the newer cursor', async () => {
    basis = { seq: 5, pending: 0 };
    globalThis.fetch = vi.fn(async (url, init) => {
      puts.push(JSON.parse(init.body));
      return puts.length === 1 ? { ok: false, status: 409 } : { ok: true, status: 204 };
    });
    requestFreshDrain.mockImplementation(async () => { basis = { seq: 9, pending: 0 }; });

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });
    await vi.waitFor(() => expect(puts).toHaveLength(2));

    expect(puts.map(fence)).toEqual([{ based_on_seq: 5, generation: 2 }, { based_on_seq: 9, generation: 2 }]);
  });

  it('a second 409 after the rebuild stops there', async () => {
    basis = { seq: 5, pending: 0 };
    globalThis.fetch = vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return { ok: false, status: 409 }; });

    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(1000);

    expect(puts).toHaveLength(2);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
  });

  // Argus 5809 #3: a pull landing during the async build must not inflate
  // based_on_seq — the basis is read before the build.
  it('based_on_seq is the cursor read before the build, not one a mid-build pull moved', async () => {
    basis = { seq: 7, pending: 0 };
    globalThis.fetch = okFetch();
    const port = records();
    // listRaw is read only by the build itself (the pref floor before the
    // basis read uses list).
    const listRaw = port.listRaw;
    port.listRaw = async (type) => { basis = { seq: 30, pending: 0 }; return listRaw(type); };

    await recomputeAndPush(ctx, { records: port, timeZone: 'UTC' });

    expect(puts.map(fence)).toEqual([{ based_on_seq: 7, generation: 2 }]);
  });

  // Argus 5809 #2: Settings awaits recomputeAndPush to say "Reminder delivery
  // updated." — a deferred PUT that then fails must reject that promise, not
  // resolve before the PUT ran.
  it('a deferred PUT that fails rejects recomputeAndPush; one that lands resolves after it', async () => {
    basis = { seq: 7, pending: 1 };
    requestFreshDrain.mockImplementation(async () => { basis = { seq: 8, pending: 0 }; });
    globalThis.fetch = vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return { ok: false, status: 500 }; });

    await expect(recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' })).rejects.toThrow('Could not schedule the reminder.');
    expect(puts).toHaveLength(1);

    basis = { seq: 8, pending: 1 };
    puts = [];
    globalThis.fetch = okFetch();
    await recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' });
    expect(puts.map(fence)).toEqual([{ based_on_seq: 8, generation: 2 }]);
  });

  // bd med-wi09.22: the schedule PUT takes the sync writer gate, so its 426
  // raises the same "Update required — reload" surface as a sync write.
  it('a 426 on the schedule PUT raises the update-required surface and rejects', async () => {
    basis = { seq: 7, pending: 0 };
    markUpdateRequired.mockClear();
    globalThis.fetch = vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return new Response('{"error":"update_required"}', { status: 426 }); });

    await expect(recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' })).rejects.toThrow(/Update required/);
    expect(markUpdateRequired).toHaveBeenCalledTimes(1);
    expect(puts).toHaveLength(1);
  });

  // Rule-15 review: a 426 that is not the server's gate (a proxy, another
  // cause) must not pause uploads for the page's lifetime.
  it('a 426 with another body is a plain scheduling error, not the update surface', async () => {
    basis = { seq: 7, pending: 0 };
    markUpdateRequired.mockClear();
    globalThis.fetch = vi.fn(async (url, init) => { puts.push(JSON.parse(init.body)); return new Response('upgrade required', { status: 426 }); });

    await expect(recomputeAndPush(ctx, { records: records(), timeZone: 'UTC' })).rejects.toThrow('Could not schedule the reminder.');
    expect(markUpdateRequired).not.toHaveBeenCalled();
  });

  it('a records port without horizonBasis sends the legacy unfenced body', async () => {
    globalThis.fetch = okFetch();

    await recomputeAndPush(ctx, { records: fakeRecords(seed), timeZone: 'UTC' });

    expect(puts).toHaveLength(1);
    expect('based_on_seq' in puts[0]).toBe(false);
    expect('generation' in puts[0]).toBe(false);
  });
});

// bd med-acmu — every fenced PUT lists the med slots still due (`chains`), the
// state the relay sets its re-fire chains from, so a lost or reordered
// cancel/rearm post is repaired by the next upload. Wire shape:
// internal/cloudserver/push.go putScheduleRequest.Chains / scheduleChainWire.
describe('chains: the fenced schedule PUT lists the med slots still due (med-acmu)', () => {
  const ctx = { accountId: 'acct-chains' };
  const NOW = Date.UTC(2026, 0, 1, 9, 10); // 09:10Z
  const at = (hhmm) => Date.UTC(2026, 0, 1, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)));
  const stem = (hhmm) => `s:${at(hhmm) / 1000}`;
  const med = (recordId, name, times, extra = {}) => ({
    recordId, deleted: false, name, dosage: '10mg', schedule: JSON.stringify({ type: 'daily', times: [].concat(times) }), ...extra,
  });
  // The deterministic slot id (lineage.js slotId), as the vault writes it.
  const intake = (medId, hhmm, extra = {}) => ({
    recordId: `intake-${medId}-${at(hhmm) / 1000}`, deleted: false, medication_id: medId,
    scheduled_at: new Date(at(hhmm)).toISOString(), status: 'PENDING', ...extra,
  });
  const pref = (delivery, verbosity = 'detailed') => [{ recordId: 'reminderdeliverypref', deleted: false, delivery, verbosity }];
  // sync.js recordsPort.horizonBasis: pulled cursor, nothing pending.
  const fenced = (seed) => ({ ...fakeRecords(seed), horizonBasis: async () => ({ seq: 7, pending: 0 }) });
  let puts;
  let posts;
  // Relay stub: PUT /api/push/schedule answers 204 (push.go PutSchedule); the
  // refire posts answer 204 (telegram.go CancelRefire / RearmRefire).
  const relay = (answer = () => ({ ok: true, status: 204 })) => vi.fn(async (url, init) => {
    if (url === '/api/push/schedule') {
      puts.push(JSON.parse(init.body));
      return answer(puts.length);
    }
    posts.push([url, JSON.parse(init.body)]);
    return { ok: true, status: 204 };
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    puts = [];
    posts = [];
    requestFreshDrain.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.fetch;
    vi.restoreAllMocks();
  });

  // Acceptance 1: due 10 min ago listed; taken, 7 h old and snoozed not.
  it.each([
    ['telegram', 'detailed', '\u{1F48A} Time to take: A (10mg)'],
    ['both', 'generic', '\u{1F48A} Medication time'],
  ])('%s, %s: exactly the slot due 10 min ago, with its id and text', async (delivery, verbosity, text) => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC',
      records: fenced({
        medication: [med(2, 'A', '09:00'), med(3, 'B', '08:00'), med(4, 'C', '02:00'), med(5, 'D', '07:00')],
        intake: [
          intake(3, '08:00', { status: 'TAKEN', taken_at: new Date(at('08:05')).toISOString() }),
          intake(5, '07:00', { snoozed_until: new Date(at('09:30')).toISOString() }),
        ],
        reminderdeliverypref: pref(delivery, verbosity),
      }),
    });

    expect(puts).toHaveLength(1);
    expect(puts[0].chains).toEqual([{ callback: stem('09:00'), med_ids: '2', text }]);
  });

  // Acceptance 2, through the app's own take.
  it('two due doses in one slot, one taken in the app: the next PUT lists the slot with the other id only', async () => {
    globalThis.fetch = relay();
    const records = fenced({ medication: [med(2, 'A', '09:00'), med(9, 'B', '09:00')], reminderdeliverypref: pref('telegram') });
    const router = createApiRouter(ctx, { records, timeZone: 'UTC', effects: { scheduleReminderRecompute: vi.fn() } });

    await router('/api/doses/act', 'POST', { action: 'take', occ_ids: [intake(2, '09:00').recordId] });
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });

    expect(puts.at(-1).chains).toEqual([{ callback: stem('09:00'), med_ids: '9', text: '\u{1F48A} Time to take: B (10mg)' }]);
  });

  // Acceptance 3: webpush ends a chain left from before a delivery switch.
  it('webpush: chains is [] and the body carries no name and no med id', async () => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC', records: fenced({ medication: [med(2, 'Alphamed', '09:00')], reminderdeliverypref: pref('webpush') }),
    });

    expect(puts[0].chains).toEqual([]);
    for (const e of puts[0].entries) {
      expect(e.tg_text).toBeUndefined();
      expect(e.tg_med_ids).toBeUndefined();
    }
    expect(JSON.stringify(puts[0])).not.toContain('Alphamed');
  });

  // Acceptance 4.
  it('an unfenced PUT (no horizonBasis: local records) has no chains field', async () => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC', records: fakeRecords({ medication: [med(2, 'A', '09:00')], reminderdeliverypref: pref('telegram') }),
    });

    expect(puts).toHaveLength(1);
    expect('chains' in puts[0]).toBe(false);
  });

  // Acceptance 5: 200 {"chains":"stale"} (push.go PutSchedule: horizon
  // stored, chains not applied) takes the 409 path, once.
  it('200 {"chains":"stale"}: one pull and one more PUT, no third', async () => {
    globalThis.fetch = relay(() => new Response('{"chains":"stale"}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await recomputeAndPush(ctx, { timeZone: 'UTC', records: fenced({ medication: [med(2, 'A', '09:00')], reminderdeliverypref: pref('telegram') }) });
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(1000);

    expect(puts).toHaveLength(2);
    expect(requestFreshDrain).toHaveBeenCalledTimes(1);
    expect(puts[1].chains).toEqual([{ callback: stem('09:00'), med_ids: '2', text: '\u{1F48A} Time to take: A (10mg)' }]);
  });

  // Acceptance 6: the undo's rearm never reached the relay; the boot upload
  // still names the re-opened dose.
  it('an offline Undo (both rearm posts fail), then a boot recompute online: the PUT lists the slot', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = relay();
    const records = fenced({ medication: [med(2, 'A', '09:00')], reminderdeliverypref: pref('telegram') });
    const router = createApiRouter(ctx, { records, timeZone: 'UTC', effects: { scheduleReminderRecompute: vi.fn() } });
    const occ = intake(2, '09:00').recordId;

    await router('/api/doses/act', 'POST', { action: 'take', occ_ids: [occ] });
    const offline = vi.fn(async (url) => { posts.push([url]); throw new TypeError('Failed to fetch'); });
    globalThis.fetch = offline;
    await router('/api/doses/act', 'POST', { action: 'undo', occ_ids: [occ] });
    await vi.waitFor(() => expect(offline.mock.calls.filter(([url]) => url === '/api/telegram/rearm-refire')).toHaveLength(2));

    globalThis.fetch = relay();
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });

    expect(puts.at(-1).chains).toEqual([{ callback: stem('09:00'), med_ids: '2', text: '\u{1F48A} Time to take: A (10mg)' }]);
  });

  // Acceptance 6b: the horizon's own gates, no second predicate.
  it('med reminders turned off: chains is [] with a dose due 10 min ago', async () => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC',
      records: fenced({
        medication: [med(2, 'A', '09:00')],
        reminderdeliverypref: pref('telegram'),
        medreminderpref: [{ recordId: 'medreminderpref', deleted: false, enabled: false }],
      }),
    });

    expect(puts[0].chains).toEqual([]);
  });

  it('a due dose of an archived med and one of a deleted med are not listed', async () => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC',
      records: fenced({
        medication: [med(2, 'A', '09:00'), med(3, 'Arch', '09:00', { archived: true }), med(4, 'Gone', '08:30', { deleted: true })],
        reminderdeliverypref: pref('telegram'),
      }),
    });

    expect(puts[0].chains).toEqual([{ callback: stem('09:00'), med_ids: '2', text: '\u{1F48A} Time to take: A (10mg)' }]);
  });

  // The relay answers 400 to the whole upload above 64 items
  // (push.go maxScheduleChains), which would freeze the horizon.
  it('70 due slots inside 6 h: the body carries the 64 newest', async () => {
    globalThis.fetch = relay();
    const times = Array.from({ length: 70 }, (_, i) => new Date(at('03:20') + i * 5 * 60000).toISOString().slice(11, 16));
    await recomputeAndPush(ctx, { timeZone: 'UTC', records: fenced({ medication: [med(2, 'A', times)], reminderdeliverypref: pref('telegram') }) });

    const newest = times.slice(-64).reverse().map(stem);
    expect(puts[0].chains.map((c) => c.callback)).toEqual(newest);
  });

  // push.go maxScheduleTGTextLen (1024 bytes): a longer item 400s the whole
  // PUT, so the detailed text falls back to generic, slot and ids kept.
  it('a due slot whose detailed text exceeds 1024 bytes is sent with the generic text', async () => {
    globalThis.fetch = relay();
    const long = Array.from({ length: 12 }, (_, i) => med(10 + i, `\u{1F48A}Ünïcödé-${'x'.repeat(80)}-${i}`, '09:00'));
    await recomputeAndPush(ctx, {
      timeZone: 'UTC', records: fenced({ medication: [...long, med(2, 'A', '12:00')], reminderdeliverypref: pref('telegram') }),
    });

    expect(puts[0].chains).toEqual([{ callback: stem('09:00'), med_ids: long.map((m) => m.recordId).join(','), text: '\u{1F48A} Medication time' }]);
    // The valid future 12:00 reminder rides the same PUT.
    expect(puts[0].entries.find((e) => e.tg_callback === stem('12:00')).tg_text).toBe('\u{1F48A} Time to take: A (10mg)');
  });

  it('a slot whose ids fail the tg_med_ids rule is sent with med_ids "", not dropped', async () => {
    globalThis.fetch = relay();
    await recomputeAndPush(ctx, {
      timeZone: 'UTC', records: fenced({ medication: [med('med-x', 'X', '09:00')], reminderdeliverypref: pref('telegram', 'generic') }),
    });

    expect(puts[0].chains).toEqual([{ callback: stem('09:00'), med_ids: '', text: '\u{1F48A} Medication time' }]);
  });
});

// bd med-zhrx — the relay drops and sends by its own clock, so what the upload
// leaves out as "already past" is decided on the server's time (the skew sync.js
// noteServerDate measured). The phone's own schedule fires by the device clock
// and keeps it.
describe('the uploaded schedule cuts off at the server time (med-zhrx)', () => {
  const ctx = { accountId: 'acct-skew' };
  const SLOT = Date.UTC(2026, 0, 1, 8, 0); // 08:00Z
  const STEM = `s:${SLOT / 1000}`;
  const seed = {
    medication: [{ recordId: 2, deleted: false, name: 'A', dosage: '10mg', schedule: '{"type":"daily","times":["08:00"]}' }],
    reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'both', verbosity: 'detailed' }],
  };
  let phone;

  beforeEach(() => {
    vi.useFakeTimers();
    // web/static/js/native/local-notifications.js: schedule(items) resolves to a count.
    phone = vi.fn(async () => 0);
    globalThis.LocalNotifications = { isSupported: () => true, schedule: phone };
  });
  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.fetch;
    delete globalThis.LocalNotifications;
  });

  // One upload at the server time SLOT + offset, on a clock `skew` ahead.
  // `known` is what horizonBasis reports (absent = never measured).
  const upload = async (offset, skew, known) => {
    vi.setSystemTime(SLOT + offset + skew);
    phone.mockClear();
    let raw;
    globalThis.fetch = vi.fn(async (url, init) => { raw = init.body; return { ok: true, status: 204 }; });
    const records = { ...fakeRecords(seed), horizonBasis: async () => ({ seq: 7, pending: 0, ...known }) };
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    const body = JSON.parse(raw);
    return { raw, stems: body.entries.map((e) => e.tg_callback), fires: body.entries.map((e) => e.fire_at_unix), chains: body.chains.map((c) => c.callback), phone: phone.mock.calls[0][0] };
  };

  it('clock 90 s ahead, 60 s before the slot: the slot is uploaded at its own time, not listed as due', async () => {
    const got = await upload(-60_000, 90_000, { skewMs: 90_000 });
    expect(got.stems[0]).toBe(STEM);
    expect(got.fires[0]).toBe(SLOT / 1000);
    expect(got.chains).toEqual([]);
    expect(got.phone).toEqual((await upload(-60_000, 90_000)).phone);
  });

  it('clock 90 s behind, 60 s after the slot: the slot is not planned again, it is listed as due', async () => {
    const got = await upload(60_000, -90_000, { skewMs: -90_000 });
    expect(got.stems).not.toContain(STEM);
    expect(got.stems.length).toBeGreaterThan(0);
    expect(got.chains).toEqual([STEM]);
    expect(got.phone).toEqual((await upload(60_000, -90_000)).phone);
  });

  it('no measured skew: the device clock decides, as before', async () => {
    const before = await upload(-60_000, 0);
    expect(before.stems[0]).toBe(STEM);
    expect(await upload(-60_000, 0, { skewMs: 0 })).toEqual(before);
    expect((await upload(-60_000, 90_000)).stems).not.toContain(STEM);
  });

  // Network delay alone measures up to a second or a few on a right clock.
  it.each([9_999, -9_999])('a measured skew of %i ms counts as a right clock', async (skewMs) => {
    for (const offset of [-5_000, 5_000]) {
      expect(await upload(offset, 0, { skewMs })).toEqual(await upload(offset, 0));
    }
  });

  it.each([10_000, -10_000])('a measured skew of %i ms is corrected', async (skewMs) => {
    const right = await upload(-5_000, 0);
    expect((await upload(-5_000, skewMs, { skewMs })).raw).toBe(right.raw);
    const after = await upload(5_000, 0);
    expect((await upload(5_000, skewMs, { skewMs })).raw).toBe(after.raw);
  });
});

// bd med-qlvo: the next weekly dose can be more than 7 x 24 h away when this one
// is taken: a few minutes early, or on time before the clocks go back. With
// nothing planned and the app not opened again, it never rang again.
describe('a weekly dose taken: the next one is planned without opening the app again (med-qlvo)', () => {
  const ctx = { accountId: 'acct-weekly' };
  const MIN = 60_000;
  const JUNE = Date.UTC(2026, 5, 3, 9); // a Wednesday, 09:00 UTC
  const NEXT = Date.UTC(2026, 5, 10, 9);
  const BERLIN = Date.UTC(2026, 9, 19, 7); // Monday 09:00 in summer time
  const LA = Date.UTC(2026, 9, 26, 16);
  const DAILY = { recordId: 3, deleted: false, name: 'Daily', dosage: '1mg', schedule: '{"type":"daily","times":["12:00"]}' };
  let entries;
  let phone;
  beforeEach(() => {
    vi.useFakeTimers();
    entries = phone = null;
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url) === '/api/push/schedule') entries = JSON.parse(init.body).entries;
      return { ok: true, status: 200, json: async () => ({}) };
    });
    globalThis.LocalNotifications = { isSupported: () => true, schedule: async (items) => { phone = items; return items.length; } };
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    delete globalThis.fetch;
    delete globalThis.LocalNotifications;
  });

  // [name, zone, slot, taken (minutes after it), snooze minutes, next slot]
  const cases = [
    ['5 minutes early', 'UTC', JUNE, -5, 0, NEXT],
    ['30 minutes early', 'UTC', JUNE, -30, 0, NEXT],
    ['12 hours early', 'UTC', JUNE, -720, 0, NEXT],
    ['on time', 'UTC', JUNE, 1, 0, NEXT],
    ['on time, Berlin, clocks go back', 'Europe/Berlin', BERLIN, 1, 0, Date.UTC(2026, 9, 26, 8)],
    ['on time, Los Angeles, clocks go back', 'America/Los_Angeles', LA, 1, 0, Date.UTC(2026, 10, 2, 17)],
    ['30 minutes early, Berlin, clocks go back', 'Europe/Berlin', BERLIN, -30, 0, Date.UTC(2026, 9, 26, 8)],
    ['12 hours early, Berlin, clocks go back', 'Europe/Berlin', BERLIN, -720, 0, Date.UTC(2026, 9, 26, 8)],
    ['12 hours early, Los Angeles, clocks go back', 'America/Los_Angeles', LA, -720, 0, Date.UTC(2026, 10, 2, 17)],
    ['snoozed 30 minutes, Berlin, clocks go back', 'Europe/Berlin', BERLIN, 31, 30, Date.UTC(2026, 9, 26, 8)],
  ];
  it.each(cases.flatMap((c) => [[...c, false], [...c, true]]))('%s (%s): phone, web push and Telegram', async (_name, timeZone, slot, takenMin, snoozeMin, next, daily) => {
    const weekly = { recordId: 2, deleted: false, name: 'Weekly', dosage: '1mg', schedule: JSON.stringify({ type: 'weekly', days: [new Date(slot).getUTCDay()], times: ['09:00'] }) };
    const records = createInMemoryRecordsPort({
      medication: daily ? [weekly, DAILY] : [weekly],
      reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'both', verbosity: 'detailed' }],
    });
    const api = createApiRouter(ctx, { records, timeZone });
    if (snoozeMin) {
      vi.setSystemTime(slot + MIN);
      await api('/api/medications/snooze', 'POST', { intake_id: `intake-2-${slot / 1000}`, duration_minutes: snoozeMin });
    }
    vi.setSystemTime(slot + takenMin * MIN);
    expect(await api('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(slot).toISOString(), medication_ids: [2] })).toEqual({ status: 'confirmed' });
    await recomputeAndPush(ctx, { records, timeZone });

    const at = (list) => list.map((e) => (e.fire_at_unix || e.fireAtUnix) * 1000);
    const sealed = (e) => new TextDecoder().decode(Uint8Array.from(atob(e.ct), (c) => c.charCodeAt(0)));
    expect(at(phone.filter((i) => i.body.includes('Weekly')))).toEqual([next]);
    expect(at(entries.filter((e) => sealed(e).includes('Weekly')))).toEqual([next]);
    expect(at(entries.filter((e) => e.tg_text.includes('Weekly')))).toEqual([next]);
    // The phone says "Open the app" after the last reminder it holds.
    expect(phone.at(-1).body).toBe('Open the app to keep reminders running');
  });

  // bd med-37tf: taken two days early, the next dose is past the plan.
  const NOTICE = 'Open the app to keep reminders running';
  it.each([
    ['notice alone', {}, 1],
    ['beside a daily weigh-in', { weightreminderpref: [{ recordId: 'weightreminderpref', deleted: false, enabled: true, cadence: 'daily', preferred_reminder_hour: 9 }] }, 7],
    ['medicine reminders off', { medreminderpref: [{ recordId: 'medreminderpref', deleted: false, enabled: false }] }, 0],
  ])('taken two days early (%s): one notice on the 7th day, on every channel', async (_name, extra, rows) => {
    const records = createInMemoryRecordsPort({
      medication: [{ recordId: 2, deleted: false, name: 'Weekly', dosage: '1mg', schedule: '{"type":"weekly","days":[3],"times":["09:00"]}' }],
      reminderdeliverypref: [{ recordId: 'reminderdeliverypref', deleted: false, delivery: 'both', verbosity: 'generic' }],
      ...extra,
    });
    vi.setSystemTime(JUNE - 2 * 1440 * MIN);
    await createApiRouter(ctx, { records, timeZone: 'UTC' })('/api/medications/confirm-schedule', 'POST', { scheduled_at: new Date(JUNE).toISOString(), medication_ids: [2] });
    await recomputeAndPush(ctx, { records, timeZone: 'UTC' });
    const at = rows ? [Date.UTC(2026, 5, 8, 10) / 1000] : [];
    expect(phone).toHaveLength(rows);
    expect(entries).toHaveLength(rows);
    // The phone adds no second one of its own.
    expect(phone.filter((i) => i.body === NOTICE).map((i) => i.fireAtUnix)).toEqual(at);
    expect(entries.filter((e) => e.tg_text === NOTICE).map((e) => e.fire_at_unix)).toEqual(at);
    const sealed = entries.map((e) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(e.ct), (c) => c.charCodeAt(0)))));
    expect(sealed.filter((b) => b.body === NOTICE)).toHaveLength(at.length);
  });
});
