// bd med-ds3k: a finished workout meets the same workout from a device that did
// not know about the finish: real sync.js and workout.js, one store per device.
// The Merge import: web/static/js/tests/cloud.vault-roundtrip.test.js.
// For the person: testscenarios/common/workout-finish-survives-other-device.yaml.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { device, fixtureAccount, syncServer, uploadStore } from './helpers/two-devices.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules(); });

const EVERY_DAY = '[0,1,2,3,4,5,6]';
// An hour before the clock: a repair stamped with the clock would beat everything
// here. Fixed at noon: a device acts 2 h later, and near midnight that was the
// next day's workout (bd med-tlx8).
const T = Date.UTC(2026, 5, 15, 12);
beforeEach(() => { vi.useFakeTimers({ now: T + 3600e3, toFake: ['Date'] }); });

// A device whose person acts through the workout domain at a set time, offline
// until synced: sync() is the only thing that pushes or pulls.
// `old`: a page from before the rule, which merges a workout by clientTs alone.
async function person(server, ctx, { old = false } = {}) {
  if (old) {
    vi.doMock('../../../domain/workoutsession.js', () => ({
      finishStands: () => false,
      tiedSessions: () => false,
      deleteTie: () => false,
      mergeWorkoutSession: (local, incoming) => (!local || incoming.clientTs > local.clientTs ? incoming : local),
    }));
  }
  const d = await device(server, ctx);
  vi.doUnmock('../../../domain/workoutsession.js');
  const { createWorkoutDomain } = await import('../../../domain/workout.js');
  const records = d.sync.recordsPort(ctx, undefined, { deferFlush: true });
  let clock = T;
  const workout = createWorkoutDomain({ records, now: () => clock, timeZone: 'UTC' });
  return Object.assign(d, {
    records,
    at: (ms, fn) => { d.use(); clock = T + ms; return fn(workout); },
    sync1: async () => { d.use(); await d.sync.pullOnOpen(ctx); return d.sync.flushConfirmed(ctx); },
    session: async () => { d.use(); return (await records.listRaw('workoutsession'))[0]; },
    logs: async () => { d.use(); return (await records.list('exerciselog')).map((l) => l.exercise_name).sort(); },
    // A delete at a set time (records.del takes the clock's).
    remove: async (ms) => { const { recordId } = await d.session(); return records.put('workoutsession', { recordId, clientTs: T + ms, deleted: true }); },
    settle: async (...others) => { for (let i = 0; i < 3; i += 1) for (const x of [d, ...others]) await x.sync1(); },
  });
}

// A and B both have today's open Push workout of a Push/Pull/Legs plan.
async function setup() {
  const server = syncServer();
  const ctx = await fixtureAccount();
  const a = await person(server, ctx);
  await a.sync1();
  const { group, variants } = await a.at(0, async (w) => {
    const group = await w.createGroup({ name: 'PPL', is_rotating: true, days_of_week: EVERY_DAY, scheduled_time: '23:59' });
    const variants = [];
    for (const [i, name] of ['Push', 'Pull', 'Legs'].entries()) variants.push(await w.createVariant({ group_id: group.id, name, rotation_order: i }));
    await w.createExercise({ variant_id: variants[0].id, exercise_name: 'Bench', target_sets: 3, target_reps_min: 8 });
    await w.getNext();
    return { group, variants };
  });
  const b = await person(server, ctx);
  await a.settle(b);
  const { id } = await b.session();
  const finish = (ms) => a.at(ms, async (w) => {
    await w.startSession(id);
    await w.createLog({ session_id: id, exercise_id: 1, exercise_name: 'Bench', source: 'schedule', target_sets: 3, target_reps_min: 8, target_weight_kg: 60, status: 'completed', notes: 'easy' });
    await w.setSessionStatus(id, 'completed');
  });
  const reopen = (ms) => a.at(ms, (w) => w.setSessionStatus(id, 'in_progress'));
  const fresh = async () => { const c = await person(server, ctx); await c.sync1(); return c; };
  return { server, ctx, a, b, id, group, variants, finish, reopen, fresh };
}

// Pulls while the uploads fail, so two devices can repair without seeing each other.
async function pullOnly(server, d) {
  server.appendStatus = () => 503;
  await d.sync1();
  server.appendStatus = null;
}

const shape = (s) => ({ status: s.status, deleted: !!s.deleted, completed_at: s.completed_at, variant_id: s.variant_id, snapshot: (s.exercise_snapshot || []).length });
const ACTS = {
  Start: (w, id) => w.startSession(id),
  Skip: (w, id) => w.skipSession(id),
  'Next day': (w, id) => w.nextVariant(id),
  'Next day twice': async (w, id) => { await w.nextVariant(id); await w.nextVariant(id); },
};

describe('a finished workout and a device that did not know', () => {
  // Rows of the measured table; B acts later, or its clock runs 2 h ahead.
  const CASES = Object.keys(ACTS).flatMap((act) => ['A', 'B'].flatMap((first) => [[act, first, 200], [act, first, 7200e3]]));
  it.each(CASES)('%s on B, %s syncs first, B %i ms later: stays finished on every device', async (act, first, ms) => {
    const { a, b, id, variants, finish, fresh } = await setup();
    await finish(100);
    await b.at(ms, (w) => ACTS[act](w, id));

    await (first === 'A' ? a.settle(b) : b.settle(a));

    const finished = { status: 'completed', deleted: false, completed_at: new Date(T + 100).toISOString(), variant_id: variants[0].id, snapshot: 1 };
    for (const d of [a, b, await fresh()]) {
      expect(shape(await d.session())).toEqual(finished);
      expect(await d.logs()).toEqual(['Bench']);
    }
  });

  it('sends one repair and then rests', async () => {
    const { server, a, b, id, finish } = await setup();
    await finish(100);
    await b.at(200, (w) => w.startSession(id));
    await a.settle(b);
    // One above both, never the clock.
    for (const d of [a, b]) expect((await d.session()).clientTs).toBe(T + 201);
    const posts = () => server.requests.filter((r) => r === 'POST ops').length;
    const before = posts();
    await a.settle(b);
    expect(posts()).toBe(before);
  });

  it('a page from before the rule ends on the finished workout too', async () => {
    const { server, ctx, a, b, id, finish } = await setup();
    const old = await person(server, ctx, { old: true });
    await old.sync1();
    await finish(100);
    await b.at(200, (w) => w.startSession(id));
    await b.sync1();
    await old.sync1();
    expect((await old.session()).status).toBe('in_progress');

    await a.settle(b, old);

    for (const d of [a, b, old]) expect(shape(await d.session())).toMatchObject({ status: 'completed', completed_at: new Date(T + 100).toISOString() });
  });

  it('a synced finish outlives a compacted snapshot that holds the open workout', async () => {
    const { a, b, id, finish } = await setup();
    await finish(100);
    await a.sync1();
    await b.at(200, (w) => w.startSession(id));
    const open = await b.session();
    a.use();
    await a.sync.replaceAllRecords([open], { reduceAcked: true });
    expect(await a.session()).toMatchObject({ status: 'completed', clientTs: T + 201 });
    await a.settle(b);
    for (const d of [a, b]) expect((await d.session()).status).toBe('completed');
  });

  it.each([
    ['an unsent Start meets a snapshot with the finish', 'b', false],
    ['an unsent finish meets a snapshot with a later Start', 'a', true],
  ])('%s', async (_what, unsent, repaired) => {
    const s = await setup();
    const { a, b, id, finish } = s;
    await finish(100);
    await b.at(200, (w) => w.startSession(id));
    const snapshot = await (unsent === 'a' ? b : a).session();
    s[unsent].use();
    await s[unsent].sync.replaceAllRecords([snapshot], { reduceAcked: true });
    expect(await s[unsent].session()).toMatchObject({ status: 'completed', clientTs: snapshot.clientTs + (repaired ? 1 : 0) });
    await a.settle(b);
    for (const d of [a, b]) expect((await d.session()).status).toBe('completed');
  });
});

describe('what a person does on purpose still counts', () => {
  it.each([
    ['reopened', 'in_progress'],
    ['skipped', 'skipped'],
  ])('a finished workout %s on a device that knew stays so', async (_what, status) => {
    const { a, b, id, finish, fresh } = await setup();
    await finish(100);
    await a.settle(b);
    await b.at(200, (w) => w.setSessionStatus(id, status));
    await b.settle(a);
    for (const d of [a, b, await fresh()]) expect((await d.session()).status).toBe(status);
  });

  // A knows of the finish at 100, B starts offline at 200 and syncs last.
  it.each([
    ['deleted', (s) => s.a.remove(240), { deleted: true }],
    ['reopened', (s) => s.reopen(240), { deleted: false, status: 'in_progress' }],
  ])('finished, %s after that, and a device with an offline Start syncs last', async (_what, act, want) => {
    const s = await setup();
    const { a, b, id, finish } = s;
    const c = await s.fresh();
    await finish(100);
    await a.sync1();
    await c.sync1();
    await b.at(200, (w) => w.startSession(id));
    await act(s);
    await a.sync1();

    await b.sync1();

    await a.settle(b, c);
    for (const d of [a, b, c, await s.fresh()]) expect(shape(await d.session())).toMatchObject(want);
  });

  // The reopen keeps the finish time, so it beats the Start itself. Named limit:
  // it loses to the plain finish another device repaired above that Start.
  it.each([
    ['the Start', true, 'in_progress'],
    ['the finish repaired above the Start', false, 'completed'],
  ])('an unsent reopen, older than an unknowing Start, meets %s', async (_what, old, status) => {
    const { server, ctx, a, b: known, finish, reopen, id } = await setup();
    const b = old ? await person(server, ctx, { old }) : known;
    await b.sync1();
    await finish(100);
    await a.sync1();
    await reopen(150);
    await b.at(200, (w) => w.startSession(id));
    await b.sync1();
    await a.settle(b);
    for (const d of [a, b]) expect(shape(await d.session())).toMatchObject({ status, completed_at: new Date(T + 100).toISOString() });
  });

  // An old page sends its unknowing Start at 200. Every device that knows the
  // finish repairs its own copy to 201: different rows, one stamp.
  const TIES = [
    ['a reopen and the finish', 'in_progress', null, 'in_progress'],
    ['a reopen with an exercise removed (the smaller body) and the finish', 'in_progress', null, 'in_progress', 'Bench'],
    ['a skip and the finish', 'skipped', null, 'skipped'],
    ['a skip and a reopen', 'skipped', 'in_progress', 'skipped'], // the larger body
    ['a reopen and a skip', 'in_progress', 'skipped', 'skipped'],
  ];
  it.each(TIES.flatMap(([name, onA, onC, status, removed]) => ['first', 'last'].map((order) => [name, onA, onC, status, order, removed])))('%s repaired to one stamp end on one row (%s, %s: %s; A syncs %s)', async (_what, onA, onC, status, order, removed) => {
    const { server, ctx, a, id, finish, fresh } = await setup();
    const c = await fresh();
    const old = await person(server, ctx, { old: true });
    await old.sync1();
    await finish(100);
    await a.sync1();
    await c.sync1();
    await a.at(150, (w) => w.setSessionStatus(id, onA));
    if (removed) await a.at(155, (w) => w.removePlannedExercise({ session_id: id, exercise_name: removed }));
    if (onC) await c.at(160, (w) => w.setSessionStatus(id, onC));
    await old.at(200, (w) => w.startSession(id));
    old.use();
    await old.sync.flushConfirmed(ctx);
    for (const d of [a, c]) await pullOnly(server, d);
    for (const d of [a, c]) expect((await d.session()).clientTs).toBe(T + 201);

    await (order === 'first' ? a.settle(c, old) : c.settle(old, a));

    const row = { status, completed_at: new Date(T + 100).toISOString() };
    for (const d of [a, c, old]) expect(await d.session()).toMatchObject({ ...row, clientTs: T + 202 });
    const posts = () => server.requests.filter((r) => r === 'POST ops').length;
    const before = posts();
    await a.settle(c, old);
    expect(posts()).toBe(before);

    // A new device replays the old rows one by one and may lift the same row
    // once more; the next new one ends where all the others are.
    const all = [a, c, old];
    const stamps = [];
    for (let i = 0; i < 2; i += 1) {
      all.push(await fresh());
      await a.settle(...all.slice(1));
      for (const d of all) expect(await d.session()).toMatchObject(row);
      const at = [];
      for (const d of all) at.push((await d.session()).clientTs - T);
      expect(new Set(at).size).toBe(1);
      stamps.push(at[0]);
    }
    expect(stamps[1]).toBe(stamps[0]);
    expect(stamps[0]).toBeLessThanOrEqual(203);
  });

  it('the device with the winner lifts it too: an old page holds the other row, its sender is gone', async () => {
    const { server, ctx, a, id, finish, reopen, fresh } = await setup();
    const c = await fresh();
    const old = await person(server, ctx, { old: true });
    await old.sync1();
    await finish(100);
    await a.sync1();
    await c.sync1();
    await reopen(150);
    await old.at(200, (w) => w.startSession(id));
    old.use();
    await old.sync.flushConfirmed(ctx);
    await pullOnly(server, a);
    await c.sync1();
    await old.settle(a);
    for (const d of [a, old]) expect(await d.session()).toMatchObject({ status: 'in_progress', clientTs: T + 202 });
  });

  // An old page past the compacted changes only hears of the winner if the device
  // that loads the snapshot lifts it.
  it('a snapshot whose reopen wins at the stamp of a synced finish is lifted for an old page', async () => {
    const { server, ctx, a, id, finish, reopen, fresh } = await setup();
    const c = await fresh();
    const old = await person(server, ctx, { old: true });
    await old.sync1();
    await finish(100);
    await a.sync1();
    await c.sync1();
    await reopen(150);
    await old.at(200, (w) => w.startSession(id));
    old.use();
    await old.sync.flushConfirmed(ctx);
    await pullOnly(server, a);
    const snapshot = await a.session();
    await c.settle(old);
    expect([(await old.session()).status, (await old.session()).clientTs, snapshot.clientTs]).toEqual(['completed', T + 201, T + 201]);
    c.use();
    await c.sync.replaceAllRecords([snapshot], { reduceAcked: true });
    await c.settle(old);
    for (const d of [c, old]) expect(await d.session()).toMatchObject({ status: 'in_progress', clientTs: T + 202 });
  });

  it('a snapshot whose finish beats a later, synced Start is lifted for an old page', async () => {
    const { server, ctx, a, b, id, finish } = await setup();
    const old = await person(server, ctx, { old: true });
    await old.sync1();
    await finish(100);
    await b.at(200, (w) => w.startSession(id));
    await b.settle(old);
    const snapshot = await a.session();
    b.use();
    await b.sync.replaceAllRecords([snapshot], { reduceAcked: true });
    await b.settle(old);
    for (const d of [b, old]) expect(await d.session()).toMatchObject({ status: 'completed', clientTs: T + 201 });
  });

  it('loading one old snapshot again and again does not lift the finish further', async () => {
    const { ctx, a, b, id, finish } = await setup();
    await b.at(200, (w) => w.startSession(id));
    const open = await b.session();
    await finish(100);
    await a.sync1();
    for (let i = 0; i < 3; i += 1) {
      a.use();
      await a.sync.replaceAllRecords([open], { reduceAcked: true });
      await a.sync.flushConfirmed(ctx);
      expect(await a.session()).toMatchObject({ status: 'completed', clientTs: T + 201 });
    }
  });

  it('a deleted workout in a snapshot keeps its stamp against a live row of the same one', async () => {
    const { a, finish } = await setup();
    await finish(100);
    await a.sync1();
    const { recordId, clientTs } = await a.session();
    const gone = { recordId, recordType: 'workoutsession', clientTs, deleted: true };
    a.use();
    await a.sync.replaceAllRecords([gone], { reduceAcked: true });
    expect(await a.session()).toEqual(gone);
  });

  // Named limit: the sets of a workout deleted this way stay stored.
  it.each([
    ['later', 200, true],
    ['earlier', 50, false],
  ])('a delete %s than the finish, on a device that did not know', async (_what, ms, deleted) => {
    const { a, b, finish, fresh } = await setup();
    await finish(100);
    await b.at(ms, () => b.remove(ms));
    await b.settle(a);
    for (const d of [a, b, await fresh()]) {
      expect(!!(await d.session()).deleted).toBe(deleted);
      expect(await d.logs()).toEqual(['Bench']);
    }
  });
});

// bd med-m7ts, ruling 6: a fast clock starts it, a repairs its unsent finish one
// above that, c deletes the open workout without knowing, at the same stamp.
describe('a delete at the stamp of a live row', () => {
  it.each(['finish', 'delete'])('is deleted on every device, the %s arriving first', async (first) => {
    const { server, a, b, id, finish, fresh } = await setup();
    const c = await fresh();
    await b.at(7200e3, (w) => w.startSession(id));
    await b.sync1();
    await finish(100);
    await c.sync1();
    await pullOnly(server, a);
    c.use();
    await c.remove(300);
    const [mine, gone] = [await a.session(), await c.session()];
    expect([mine.clientTs, !!mine.completed_at, gone.deleted]).toEqual([gone.clientTs, true, true]);
    for (const d of first === 'finish' ? [a, c, b] : [c, a, b]) await d.sync1();
    await a.settle(b, c);
    for (const d of [a, b, c, await fresh()]) expect(await d.session()).toMatchObject({ deleted: true, clientTs: gone.clientTs });
    const sent = server.requests.filter((r) => r === 'POST ops').length;
    await a.settle(b, c);
    expect(server.requests.filter((r) => r === 'POST ops').length).toBe(sent);
  });

  it.each([
    ['an unsent delete stays and keeps its stamp', true],
    ['an unsent edit goes', false],
  ])('in a snapshot: %s', async (_what, mineDeleted) => {
    const { a } = await setup();
    const { recordId, ...rest } = await a.session();
    const at = (deleted) => ({ ...(deleted ? {} : rest), recordId, recordType: 'workoutsession', clientTs: T + 500, deleted });
    await a.records.put('workoutsession', at(mineDeleted));
    await a.sync.replaceAllRecords([at(!mineDeleted)], { reduceAcked: true, newerWins: true });
    expect(await a.session()).toMatchObject({ deleted: true, clientTs: T + 500 });
    expect((await a.sync.getSyncStatus()).pendingCount).toBe(mineDeleted ? 1 : 0);
  });
});

// CLAUDE.md rule 12: a day nobody touched stays at 0, or a file's row would no
// longer replace it in a Merge import (vault.js mergeRecords).
describe('two devices filled in the same day differently', () => {
  // Today is done; B moved the plan's time offline, then both looked at tomorrow.
  async function placeholders() {
    const s = await setup();
    const { a, b, group, finish } = s;
    await finish(100);
    await a.settle(b);
    await b.at(200, (w) => w.updateGroup(group.id, { ...group, scheduled_time: '22:00' }));
    const day = async (d) => { d.use(); return (await d.records.listRaw('workoutsession')).find((r) => r.status === 'pending'); };
    for (const d of [a, b]) await d.at(300, (w) => w.getNext());
    const rows = [await day(a), await day(b)];
    expect(rows.map((r) => [r.clientTs, r.scheduled_time])).toEqual([[0, '23:59'], [0, '22:00']]);
    expect(rows[0].recordId).toBe(rows[1].recordId);
    return { ...s, day, rows };
  }

  it('both stay at 0, nothing more is uploaded, and a skipped workout in a file replaces either', async () => {
    const { server, a, b, day, rows } = await placeholders();
    // Each device sends its own row once and reads the other's.
    for (const d of [a, b, a]) await d.sync1();
    const posts = () => server.requests.filter((r) => r === 'POST ops').length;
    const before = posts();
    await a.settle(b);
    expect(posts()).toBe(before);
    expect([await day(a), await day(b)]).toEqual(rows);

    const { mergeRecords } = await import('../../../domain/vault.js');
    const file = { ...rows[0], status: 'skipped', clientTs: T + 400 };
    for (const d of [a, b]) expect(mergeRecords([await day(d)], [file])).toEqual([file]);
  });

  it('a loaded snapshot does not lift one either', async () => {
    const { a, b, day, rows } = await placeholders();
    for (const d of [a, b, a]) await d.sync1();
    // The larger body on either side of the pair.
    for (const [d, snapshot] of [[a, rows[1]], [b, rows[0]]]) {
      d.use();
      await d.sync.replaceAllRecords([snapshot], { reduceAcked: true });
      expect(await day(d)).toEqual(snapshot);
    }
  });
});

describe('own saves under the same rule', () => {
  it('a day change refuses a finished workout that is pending again, and the plan stays', async () => {
    const { a, id, variants, finish } = await setup();
    await finish(100);
    await a.at(200, (w) => w.preSkipSession(id));
    await a.at(210, (w) => w.cancelPreSkipSession(id)); // pending again, the finish time kept
    const plan = () => a.records.list('workoutrotation');
    const before = [await a.session(), await plan()];
    for (const act of [(w) => w.nextVariant(id), (w) => w.setVariant(id, variants[2].id)]) {
      await expect(a.at(300, act)).rejects.toThrow('cannot change variant for an active or completed session');
    }
    expect([await a.session(), await plan()]).toEqual(before);
  });

  // Named limit: the plan has moved one step by then.
  it('a day change says no when the finish arrives while it saves', async () => {
    const { a, b, id, variants, finish } = await setup();
    await finish(100);
    await a.sync1();
    const put = b.records.put;
    b.records.put = async (type, ...rest) => {
      const stored = await put(type, ...rest);
      if (type === 'workoutrotation') { b.records.put = put; await b.sync1(); }
      return stored;
    };
    await expect(b.at(200, (w) => w.nextVariant(id))).rejects.toThrow('cannot change variant for an active or completed session');
    expect(shape(await b.session())).toMatchObject({ status: 'completed', variant_id: variants[0].id, snapshot: 1 });
    expect(await b.logs()).toEqual(['Bench']);
  });

  // The Telegram drain (inbox-apply.js 'workout') delivers at least once, each
  // time at the message's own time.
  it('/workout delivered twice stays the one finished workout, under its first id', async () => {
    const { a } = await setup();
    const deliver = () => a.at(100, async (w) => {
      const s = await w.createAdHocSession({ recordId: 'tg-14', notes: 'legs' });
      await w.setSessionStatus(s.id, 'completed');
    });
    const stored = async () => (await a.records.list('workoutsession')).filter((s) => s.recordId === 'tg-14');
    await deliver();
    const [first] = await stored();
    await deliver();
    expect(await stored()).toEqual([first]);
    expect(first).toMatchObject({ status: 'completed', notes: 'legs' });
  });
});
