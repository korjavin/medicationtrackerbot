import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import { openMCPFrame, sealMCPFrame, utf8 } from '../crypto.js';
import { createInboxRouter } from '../inbox-apply.js';
import { createApiRouter } from '../apishim.js';
import { createInMemoryRecordsPort } from '../../../static/js/tests/helpers/cloud-shim-harness.js';
import { planDoses } from '../../../domain/medschedule.js';
import { vaultToRecords } from '../../../domain/vault.js';
import { allowConsoleNoise } from '../../../static/js/tests/helpers/setup.js';
import {
  CATALOG, clearNonceRing, createDispatcher, createNonceRing, createResponder,
  handleRequest, MAX_FRAME_BYTES, STATUS_NO_PAIRING, STATUS_PAIRING_REPLACED,
  normalizeRelativeDates, substitutePath, suggestOperations,
} from '../mcp-responder.js';
import { openDb } from '../localdb.js';

// The coverage sweep drives medications.create, whose domain module calls the
// rxnorm port — the real one fetches RxNav over the network. Stub it file-wide;
// it mirrors createRxnormPort's searchRxNorm. It resolves a real rxcui so the
// created row carries the rxcui/normalized_name that medications.list documents.
vi.mock('../rxnorm.js', () => ({
  createRxnormPort: () => ({
    searchRxNorm: async () => ({ rxcui: '2601723', normalizedName: 'tirzepatide' }),
  }),
}));

// The controller's reconcile() reaches mcp-pairing through a *dynamic*
// import('./mcp-pairing.js') (a static one would close an import cycle). A
// per-test vi.doMock of it is not reliable: the controller describe below calls
// vi.resetModules() in beforeEach, and a doMock registered against a registry
// that is being torn down and rebuilt intermittently misses that dynamic
// import. reconcile then ran the REAL getPairing against a stub ctx — returning
// null (no socket, no error) or throwing inside SubtleCrypto.importKey — which
// is bd med-tc1.2, a ~1-in-3 full-suite flake that CI hit as
// "expected [] to have a length of 1". A hoisted vi.mock is applied when the
// module graph is built, so it holds across resetModules. Nothing else in this
// file uses mcp-pairing, so mocking it file-wide is safe.
const pairingMock = vi.hoisted(() => ({
  getPairing: vi.fn(),
  purgePairing: vi.fn(),
}));
vi.mock('../mcp-pairing.js', () => pairingMock);

// The dispatcher under test routes through the real apishim router over an
// in-memory records port — the same code path the cloud UI takes. Injecting a
// stub router here would prove nothing about whether a catalogued op reaches a
// domain module.
function makeRouter(now = () => Date.parse('2026-07-06T12:00:00.000Z'), records = createInMemoryRecordsPort()) {
  return createApiRouter(null, { records, now, timeZone: 'UTC' });
}

function makeDispatcher() {
  const now = () => Date.parse('2026-07-06T12:00:00.000Z');
  return createDispatcher({ router: makeRouter(now), now });
}

describe('mcp-responder dispatch', () => {
  it('mcp_help returns the compact catalog and a usage protocol', async () => {
    const dispatcher = makeDispatcher();
    const response = await handleRequest(dispatcher, { jsonrpc: '2.0', id: 1, method: 'mcp_help', params: {} });
    expect(response.error).toBeUndefined();
    expect(response.result.count).toBe(CATALOG.length);
    expect(response.result.usage_protocol).toEqual(expect.any(String));
    expect(response.result.compact_operations.map((op) => op.id)).toContain('health.bp.list');
  });

  it('round-trips bp.create then bp.list as wire-shaped JSON-RPC responses', async () => {
    const dispatcher = makeDispatcher();

    const createResp = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 2,
      method: 'mcp_call',
      params: {
        op: 'health.bp.create',
        mode: 'write',
        intent: 'log the reading the user just dictated',
        params: { measured_at: '2026-07-06T09:00:00.000Z', systolic: 120, diastolic: 80 },
      },
    });
    expect(createResp.error).toBeUndefined();
    // Bot mode's CallResponse envelope: {status, result, api_calls} always.
    expect(createResp).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      result: { status: 'ok', api_calls: 1, result: { systolic: 120, diastolic: 80 } },
    });
    expect(createResp.result.warnings).toBeUndefined();

    const listResp = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 3,
      method: 'mcp_call',
      params: { op: 'health.bp.list', params: {} },
    });
    expect(listResp.error).toBeUndefined();
    expect(listResp.jsonrpc).toBe('2.0');
    expect(listResp.id).toBe(3);
    expect(listResp.result.result).toHaveLength(1);
    expect(listResp.result.result[0]).toMatchObject({ systolic: 120, diastolic: 80 });
  });

  // The write-gate and the anti-replay ring both read `risk` off the catalog,
  // so a wired op the catalog doesn't carry would execute writes ungated and
  // undeduped. createDispatcher throws on that; this pins the six wired ids as
  // catalogued so an exclusion can't quietly reopen the hole.
  it('catalogues every dispatchable operation, with write risk on the writes', () => {
    const byID = new Map(CATALOG.map((op) => [op.id, op]));
    for (const id of ['health.bp.list', 'health.weight.list', 'health.notes.list']) {
      expect(byID.has(id), id).toBe(true);
    }
    for (const id of ['health.bp.create', 'health.weight.create', 'health.notes.create']) {
      expect(byID.get(id)?.risk, id).toBe('write');
    }
  });

  // The generated catalog advertises `days` on health.notes.list, so the
  // dispatcher must honor it — not silently return the newest N regardless.
  it('honors the advertised days window on health.notes.list', async () => {
    let clock = Date.parse('2026-06-01T12:00:00.000Z');
    const dispatcher = createDispatcher({ router: makeRouter(() => clock), now: () => clock });
    const call = (params) => handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 9, method: 'mcp_call', params: { op: 'health.notes.list', params },
    });

    const write = (content) => handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 8, method: 'mcp_call',
      params: {
        op: 'health.notes.create', mode: 'write', intent: 'seed a note', params: { content },
      },
    });
    await write('old note');
    clock = Date.parse('2026-07-06T12:00:00.000Z');
    await write('fresh note');

    expect((await call({ days: 7 })).result.result.map((n) => n.content)).toEqual(['fresh note']);
    // Absent or non-positive days is unbounded, matching handleListNotes.
    expect((await call({})).result.result).toHaveLength(2);
    expect((await call({ days: 0 })).result.result).toHaveLength(2);
  });

  it('returns a JSON-RPC error with a did-you-mean hint for an unknown op', async () => {
    const dispatcher = makeDispatcher();
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 4,
      method: 'mcp_call',
      params: { op: 'health.bp.lst', params: {} },
    });
    expect(response.result).toBeUndefined();
    expect(response.error.code).toBe(-32602);
    expect(response.error.message).toContain('health.bp.list');
  });

  it('maps a domain string error code to numeric -32602 with the code in error.data', async () => {
    const dispatcher = makeDispatcher();
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 5,
      method: 'mcp_call',
      params: {
        op: 'health.notes.create', mode: 'write', intent: 'log a note', params: { content: '' },
      },
    });
    expect(response.result).toBeUndefined();
    // Must be numeric so the Go shim's int64 decode doesn't drop the frame.
    expect(typeof response.error.code).toBe('number');
    expect(response.error.code).toBe(-32602);
    expect(response.error.data).toEqual({ domain_code: 'empty_content' });
  });

  it('suggestOperations falls back to Levenshtein distance for an unrelated typo', () => {
    expect(suggestOperations('health.notes.creat')).toContain('health.notes.create');
  });

  // med-csu.4: cloud MCP is mcp_help + mcp_call by design. An agent that knows
  // bot mode reaches for mcp_execute; a bare "unknown method" reads as an
  // unimplemented method worth retrying, so the error must name the reason.
  it('explains why mcp_execute does not exist in cloud mode', async () => {
    const response = await handleRequest(makeDispatcher(), {
      jsonrpc: '2.0', id: 7, method: 'mcp_execute', params: { script: 'output(1)' },
    });
    expect(response.result).toBeUndefined();
    expect(response.error.code).toBe(-32601);
    expect(response.error.message).toContain('not available in cloud mode');
    // med-yor.1: the reason is "the server has no vault key", not "this
    // connector is zero-knowledge" — the latter was false for the opt-in
    // hosted tier-2 connector, which does see request/response plaintext.
    expect(response.error.message).toContain('no vault key');
    expect(response.error.message).not.toContain('zero-knowledge');
    // It must point the agent at the thing that does work, or it will retry.
    expect(response.error.message).toContain('mcp_call');
  });

  it('still reports a genuinely unknown method as unknown', async () => {
    const response = await handleRequest(makeDispatcher(), {
      jsonrpc: '2.0', id: 8, method: 'mcp_nonsense', params: {},
    });
    expect(response.error.code).toBe(-32601);
    expect(response.error.message).toContain('unknown method');
  });

  it('rejects a path_param the catalog does not declare for the op', async () => {
    const dispatcher = makeDispatcher();
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 6, method: 'mcp_call',
      params: { op: 'health.bp.list', params: {}, path_params: { id: '1' } },
    });
    expect(response.result).toBeUndefined();
    expect(response.error.code).toBe(-32602);
    expect(response.error.message).toContain('unknown path_param "id"');
  });

  // A caller-supplied value must not escape its `{id}` segment, and an unfilled
  // slot must fail loudly rather than resolve to a literal "undefined".
  it('substitutePath encodes values into their slot and rejects a missing one', () => {
    const op = { id: 'food.log.delete', path: '/api/food/log/{id}', path_params: ['id'] };
    expect(substitutePath(op, { id: '1/../2' })).toBe('/api/food/log/1%2F..%2F2');
    expect(() => substitutePath(op, {})).toThrow('missing path_param "id"');
  });

  // A `risk: 'write'` op is refused unless the caller states mode + intent
  // (call.go:74-80). Nothing is persisted by the refused call.
  it('gates a write op on mode: write plus a non-empty intent', async () => {
    const dispatcher = makeDispatcher();
    const create = (extra) => handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 7,
      method: 'mcp_call',
      params: { op: 'health.notes.create', params: { content: 'hi' }, ...extra },
    });

    const noMode = await create({});
    expect(noMode.error.code).toBe(-32602);
    expect(noMode.error.message).toContain('mode: "write"');
    expect(noMode.error.message).toContain('intent');

    const blankIntent = await create({ mode: 'write', intent: '   ' });
    expect(blankIntent.error.code).toBe(-32602);
    expect(blankIntent.error.message).toContain('intent is required');

    const badMode = await create({ mode: 'readonly' });
    expect(badMode.error.code).toBe(-32602);

    const listed = await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 7, method: 'mcp_call', params: { op: 'health.notes.list', params: {} },
    });
    expect(listed.result.result).toHaveLength(0);

    const ok = await create({ mode: 'write', intent: 'user dictated a note' });
    expect(ok.error).toBeUndefined();
    expect(ok.result.result).toMatchObject({ content: 'hi' });
  });

  // The toggle ops advertise preferred_reminder_hour with `enabled` optional
  // (med-inf4.17): an hour-only write keeps the stored enabled, an out-of-range
  // hour is a 400 with nothing written.
  it.each(['bp', 'weight'])('health.%s.reminder.toggle sets the hour alone and rejects hour 24', async (kind) => {
    const records = createInMemoryRecordsPort();
    const put = vi.spyOn(records, 'put');
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const dispatcher = createDispatcher({ router: makeRouter(now, records), now });
    const call = (op, body) => handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 1, method: 'mcp_call',
      params: { op, mode: 'write', intent: 'set the reminder hour', body },
    });
    const toggle = `health.${kind}.reminder.toggle`;
    const status = async () => (await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 2, method: 'mcp_call', params: { op: `health.${kind}.reminder.status`, params: {} },
    })).result.result;

    expect((await call(toggle, { enabled: true })).error).toBeUndefined();
    const hourOnly = await call(toggle, { preferred_reminder_hour: 7 });
    expect(hourOnly.error).toBeUndefined();
    expect(hourOnly.result.result).toMatchObject({ enabled: true, preferred_reminder_hour: 7, pref_set: true });

    const writes = put.mock.calls.length;
    const bad = await call(toggle, { preferred_reminder_hour: 24 });
    expect(bad.error.code).toBe(-32602);
    expect(bad.error.message).toContain('preferred_reminder_hour must be an integer 0-23');
    expect(put.mock.calls.length).toBe(writes);
    expect(await status()).toMatchObject({ enabled: true, preferred_reminder_hour: 7 });
  });

  // The wired write ops advertise only `body_schema`, so an agent following the
  // catalog sends its payload in `body`. That payload must reach the domain call
  // rather than being dropped for an empty `params`.
  it('dispatches a write payload sent in body, not just params', async () => {
    const dispatcher = makeDispatcher();
    const created = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 20,
      method: 'mcp_call',
      params: {
        operation_id: 'health.bp.create',
        mode: 'write',
        intent: 'log the morning reading',
        body: { measured_at: '2026-07-05T08:00:00Z', systolic: 120, diastolic: 80 },
      },
    });
    expect(created.error).toBeUndefined();
    expect(created.result.warnings).toBeUndefined();
    expect(created.result.result).toMatchObject({ systolic: 120, diastolic: 80 });
  });

  // registry.NormalizeCallInput (normalize_input.go:105) resolves the relative
  // date tokens a clockless agent writes into a timestamp field. Without the
  // repair the token persists verbatim and `Date.parse` makes the row invisible
  // to every subsequent list — a silent write corruption, not an error.
  it('resolves a relative date token in a write and warns about the repair', async () => {
    const dispatcher = makeDispatcher();

    const created = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 30,
      method: 'mcp_call',
      params: {
        operation_id: 'health.bp.create',
        mode: 'write',
        intent: 'log the reading the user just dictated',
        body: { measured_at: 'now', systolic: 118, diastolic: 76 },
      },
    });
    expect(created.error).toBeUndefined();
    expect(created.result.warnings).toEqual([
      'resolved relative date measured_at="now" to "2026-07-06T12:00:00.000Z" using the device clock',
    ]);
    expect(created.result.result.measured_at).toBe('2026-07-06T12:00:00.000Z');

    const listed = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 31,
      method: 'mcp_call',
      params: { operation_id: 'health.bp.list', params: {} },
    });
    expect(listed.result.result.map((r) => r.systolic)).toEqual([118]);
  });

  it('leaves a real timestamp and an unrecognized word untouched', async () => {
    const dispatcher = makeDispatcher();
    const created = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 32,
      method: 'mcp_call',
      params: {
        operation_id: 'health.bp.create',
        mode: 'write',
        intent: 'log a backdated reading',
        body: { measured_at: '2026-07-05T09:00:00.000Z', systolic: 120, diastolic: 80 },
      },
    });
    expect(created.result.warnings).toBeUndefined();
    expect(created.result.result.measured_at).toBe('2026-07-05T09:00:00.000Z');
  });

  // "constructor"/"valueOf" are inherited Object.prototype members, not date
  // tokens. A prototype-carrying lookup map resolves them to a function, and
  // `new Date(NaN).toISOString()` then throws — turning the warn-only repair
  // into a -32603. Go's map lookup simply misses; so must this one, and the word
  // is then refused like any other that is no time (bd med-ls9g).
  it('refuses a prototype-member name in a date field as a time it cannot read', async () => {
    const dispatcher = makeDispatcher();
    const created = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 33,
      method: 'mcp_call',
      params: {
        operation_id: 'health.bp.create',
        mode: 'write',
        intent: 'log a reading',
        body: { measured_at: 'constructor', systolic: 120, diastolic: 80 },
      },
    });
    expect(created.error).toMatchObject({ code: -32602, message: expect.stringContaining('measured_at="constructor"') });
  });

  // bd med-ls9g: a time without Z or offset is the person's own clock, in the
  // account's zone, whatever zone the device that answers is in.
  describe('times and dates in the account\'s zone', () => {
    async function setup({ account, device, at }) {
      const now = () => Date.parse(at);
      const records = createInMemoryRecordsPort();
      if (account) await records.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: account });
      const dispatcher = createDispatcher({ router: createApiRouter(null, { records, now, timeZone: device }), now });
      const call = (operationId, params, mode = 'write') => dispatcher.handle('mcp_call', {
        operation_id: operationId, mode, intent: 'log what the user said', params,
      });
      return { records, dispatcher, call };
    }

    it.each([
      ['Berlin account, UTC device', 'Europe/Berlin', 'UTC', '2026-12-24T11:00:00.000Z', '2026-12-24T12:00:00+01:00'],
      ['UTC account, Berlin device', 'UTC', 'Europe/Berlin', '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z'],
      ['no zone stored, New York device', null, 'America/New_York', '2026-12-24T17:00:00.000Z', '2026-12-24T12:00:00-05:00'],
    ])('stores a time without offset as that instant in every record: %s', async (_label, account, device, want, told) => {
      const { records, call } = await setup({ account, device, at: '2026-12-24T18:00:00Z' });
      const said = '2026-12-24T12:00';
      const med = (await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}' })).result;

      const logged = await call('medications.log_past', { medication_id: med.id, taken_at: said });
      expect(logged.warnings).toEqual([`read taken_at="${said}" as the user's local time: "${told}"`]);
      await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 });
      await call('health.weight.create', { measured_at: '2026-12-24 12:00:00', weight: 80 });
      await call('food.log.create', { eaten_at: said, name: 'Egg', weight: 50, calories: 70 });

      expect((await records.list('intake'))[0]).toMatchObject({ taken_at: want, scheduled_at: want });
      expect((await records.list('bp'))[0].measured_at).toBe(want);
      expect((await records.list('weight'))[0].measured_at).toBe(want);
      expect((await records.list('foodlog'))[0].eaten_at).toBe(want);
    });

    it('reads the times inside an update list the same way', async () => {
      const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      const med = (await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}' })).result;
      const dose = (await call('medications.log_past', { medication_id: med.id, taken_at: 'now' })).result;
      await call('medications.intake.update', { updates: [{ id: dose.id, status: 'TAKEN', taken_at: '2026-12-24T12:00' }] });
      expect((await records.list('intake'))[0].taken_at).toBe('2026-12-24T11:00:00.000Z');
    });

    it('stores a time with Z as given and one with an offset, the form of every answer, as that moment in UTC', async () => {
      const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      for (const given of ['2026-12-24T12:00:00Z', '2026-12-24T12:00:00-05:00']) {
        const created = await call('health.bp.create', { measured_at: given, systolic: 120, diastolic: 80 });
        expect(created.warnings).toBeUndefined();
      }
      expect((await records.list('bp')).map((r) => r.measured_at).sort())
        .toEqual(['2026-12-24T12:00:00Z', '2026-12-24T17:00:00.000Z']);
    });

    // bd med-detv: a model reads "07:05Z" out as "five past seven".
    describe('an answer gives each moment on the person\'s clock, with the offset of its own day', () => {
      it.each([
        ['this morning', 'Europe/Berlin', '2026-12-25T07:05:00.000Z', '2026-12-25T08:05:00+01:00'],
        ['last summer, before the clock change', 'Europe/Berlin', '2026-07-10T06:05:00.000Z', '2026-07-10T08:05:00+02:00'],
        ['shortly after midnight, the day before in UTC', 'Europe/Berlin', '2026-12-24T23:10:00.000Z', '2026-12-25T00:10:00+01:00'],
        ['late evening, the day after in UTC', 'America/New_York', '2026-12-25T03:40:00.000Z', '2026-12-24T22:40:00-05:00'],
        ['the first 02:30 of the autumn night', 'Europe/Berlin', '2026-10-25T00:30:00.000Z', '2026-10-25T02:30:00+02:00'],
        ['the second 02:30', 'Europe/Berlin', '2026-10-25T01:30:00.000Z', '2026-10-25T02:30:00+01:00'],
        ['a half-hour zone, with milliseconds', 'Asia/Kolkata', '2026-12-25T07:05:06.789Z', '2026-12-25T12:35:06.789+05:30'],
        ['UTC', 'UTC', '2026-12-25T07:05:00.000Z', '2026-12-25T07:05:00.000Z'],
        ['a time stored with a space and another offset', 'America/New_York', '2026-12-24 12:00+01:00', '2026-12-24T06:00:00-05:00'],
        ['no readable time', 'Europe/Berlin', '2026-13-45T07:05:00Z', '2026-13-45T07:05:00Z'],
      ])('the last dose: %s', async (_label, account, takenAt, want) => {
        const { records, call } = await setup({ account, device: 'UTC', at: '2026-12-25T12:00:00Z' });
        await records.put('medication', { recordId: '1', clientTs: 1, deleted: false, name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}', start_date: '2026-07-01T00:00:00.000Z' });
        await records.put('intake', { recordId: 'intake-1-5', clientTs: 1, deleted: false, medication_id: '1', status: 'TAKEN', scheduled_at: takenAt, taken_at: takenAt });
        const [med] = (await call('medications.list', {}, 'read_only')).result;
        // The first day stays a day: no offset may move it to the day before.
        expect(med).toMatchObject({ last_taken_at: want, start_date: '2026-07-01T00:00:00.000Z' });
        expect((await records.list('intake'))[0].taken_at).toBe(takenAt);
      });

      it('a time sent back in that form hits the same dose, measurement and meal', async () => {
        allowConsoleNoise(); // no relay to call off the reminder with
        const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-07-10T12:00:00Z' });
        await records.put('medication', { recordId: '1', clientTs: 1, deleted: false, name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["08:00"]}', created_at: '2026-07-01T00:00:00.000Z' });
        const doses = async () => (await call('medications.doses.list', { from: 'yesterday 00:00' }, 'read_only')).result.filter((d) => d.localDate === '2026-07-10');
        const [due] = await doses();
        expect(due).toMatchObject({ plannedAt: '2026-07-10T08:00:00+02:00', state: 'due' });
        // As the window's bounds, as the planned time and as the time taken.
        expect((await call('medications.doses.list', { from: due.plannedAt, to: due.plannedAt }, 'read_only')).result.map((d) => d.occId)).toEqual([due.occId]);
        await call('medications.confirm_schedule', { medication_ids: [1], scheduled_at: due.plannedAt, taken_at: '2026-07-10T08:05:00+02:00' });
        const [taken] = await doses();
        expect(taken).toMatchObject({ occId: due.occId, state: 'taken', takenAt: '2026-07-10T08:05:00+02:00' });
        await call('medications.intake.update', { updates: [{ id: taken.occId, status: 'TAKEN', taken_at: taken.takenAt }] });
        expect(await records.list('intake')).toMatchObject([{ taken_at: '2026-07-10T06:05:00.000Z', status: 'TAKEN' }]);

        for (const [op, type, field, rest] of [
          ['health.bp.create', 'bp', 'measured_at', { systolic: 120, diastolic: 80 }],
          ['health.weight.create', 'weight', 'measured_at', { weight: 80 }],
          ['food.log.create', 'foodlog', 'eaten_at', { name: 'Egg', weight: 50, calories: 70 }],
        ]) {
          const { [field]: said } = (await call(op, { [field]: 'today 09:15', ...rest })).result;
          expect(said).toBe('2026-07-10T09:15:00+02:00');
          await call(op, { [field]: said, ...rest });
          expect((await records.list(type)).map((row) => row[field])).toEqual(['2026-07-10T07:15:00.000Z', '2026-07-10T07:15:00.000Z']);
        }
        const [meal] = await records.list('foodlog');
        await call('food.log.move', { ids: [meal.recordId], eaten_at: '2026-07-09T23:50:00+02:00' });
        expect((await records.list('foodlog')).find((row) => row.recordId === meal.recordId).eaten_at).toBe('2026-07-09T21:50:00.000Z');
      });

      it('the brief: a first day stays a day, and the moment a medicine was added is a local time', async () => {
        const { records, call } = await setup({ account: 'America/New_York', device: 'UTC', at: '2026-07-20T12:00:00Z' });
        const med = { clientTs: 1, deleted: false, dosage: '1', schedule: '{"type":"as_needed"}', created_at: '2026-07-10T06:05:00.000Z' };
        await records.put('medication', { ...med, recordId: '1', name: 'Dated', start_date: '2026-07-01T00:00:00.000Z' });
        await records.put('medication', { ...med, recordId: '2', name: 'Undated' });
        // As courses begun while the account was in Berlin keep it, one sent with a space, and one with a time in UTC.
        const firstDays = ['2026-07-01T00:00+02:00', '2026-07-01T05:00+02:00', '2026-07-01 00:00:00Z', '2026-07-01T02:00:00.000Z'];
        for (const [i, day] of firstDays.entries()) await records.put('medication', { ...med, recordId: String(i + 3), name: `Moved ${i}`, start_date: day });
        const text = JSON.stringify((await call('health.brief', {}, 'read_only')).result);
        expect(text).toMatch(/"name":"Dated"[^}]*"started_at":"2026-07-01T00:00:00.000Z"/);
        for (const day of firstDays) expect(text).toContain(`"started_at":"${day}"`);
        expect(text).toMatch(/"name":"Undated"[^}]*"started_at":"2026-07-10T02:05:00.000-04:00"/);
      });

      it('an unreadable day with an offset is not turned into a raw error', () => {
        const op = CATALOG.find((o) => o.id === 'food.log.list');
        expect(normalizeRelativeDates(op, { date: 'at 9:00+01:00' }, 0, 'UTC').input).toEqual({ date: 'at 9:00+01:00' });
      });

      // Beside a dose at 00:10+01:00, a clock in UTC made models count an hour short.
      it.each([
        ['just after midnight, the day before in UTC', 'Europe/Berlin', '2026-12-24T23:10:00Z', '2026-12-25T00:10:00+01:00 (Friday)'],
        ['summer', 'Europe/Berlin', '2026-07-10T06:05:00.789Z', '2026-07-10T08:05:00+02:00 (Friday)'],
        ['late evening, the day after in UTC', 'America/New_York', '2026-12-25T03:40:00Z', '2026-12-24T22:40:00-05:00 (Thursday)'],
        ['the first 02:30 of the autumn night', 'Europe/Berlin', '2026-10-25T00:30:00Z', '2026-10-25T02:30:00+02:00 (Sunday)'],
        ['the second 02:30', 'Europe/Berlin', '2026-10-25T01:30:00Z', '2026-10-25T02:30:00+01:00 (Sunday)'],
        ['UTC', 'UTC', '2026-12-25T09:10:00Z', '2026-12-25T09:10:00Z (Friday)'],
      ])('and mcp_help the clock itself: %s', async (_label, account, at, want) => {
        const { records, dispatcher } = await setup({ account, device: 'Asia/Kolkata', at });
        expect((await dispatcher.handle('mcp_help', {})).current_time).toBe(want);
        // For Telegram it is the time the message was sent, not the present.
        const later = () => Date.parse(at) + 8 * 3600000;
        const late = createDispatcher({ router: createApiRouter(null, { records, now: later, timeZone: 'Asia/Kolkata' }), now: later, saidAt: () => Date.parse(at) });
        expect((await late.handle('mcp_help', {})).current_time).toBe(want);
      });

      it('and in UTC when the zone cannot be read: the catalog needs none', async () => {
        const router = Object.assign(() => {}, { accountTimeZone: async () => { throw new Error('store busy'); } });
        const dispatcher = createDispatcher({ router, now: () => Date.parse('2026-12-24T23:10:00Z') });
        expect((await dispatcher.handle('mcp_help', {})).current_time).toBe('2026-12-24T23:10:00Z (Thursday)');
      });

      it.each([
        ['Europe/Berlin', '2026-12-24T23:10:00Z', '2026-12-24T22:10:00.000Z'],
        ['America/New_York', '2026-07-10T03:40:00Z', '2026-07-10T02:40:00.000Z'],
        // 02:30+01:00: an hour before is 01:30+01:00 on its clock, the first 02:30 on the wall.
        ['Europe/Berlin', '2026-10-25T01:30:00Z', '2026-10-25T00:30:00.000Z'],
      ])('an hour ago, worked out on that clock, is stored as that moment: %s %s', async (account, at, want) => {
        const { records, dispatcher, call } = await setup({ account, device: 'UTC', at });
        const [, wall, offset] = /^(\S+?)([+-]\d\d:\d\d) /.exec((await dispatcher.handle('mcp_help', {})).current_time);
        const said = new Date(Date.parse(`${wall}Z`) - 3600000).toISOString().slice(0, 19) + offset;
        const med = (await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}' })).result;
        await call('medications.log_past', { medication_id: med.id, taken_at: said });
        await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 });
        await call('food.log.create', { eaten_at: said, name: 'Egg', weight: 50, calories: 70 });
        expect([(await records.list('intake'))[0].taken_at, (await records.list('bp'))[0].measured_at, (await records.list('foodlog'))[0].eaten_at]).toEqual([want, want, want]);
      });

      describe('and beside a taken dose how long ago that was, counted by the app', () => {
        const PRN = { recordId: '1', clientTs: 1, deleted: false, name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}', created_at: '2026-07-01T00:00:00.000Z' };
        const dose = (takenAt, id = 'intake-1-5') => ({ recordId: id, clientTs: 1, deleted: false, medication_id: '1', status: 'TAKEN', source: 'manual', scheduled_at: takenAt, taken_at: takenAt });

        // 18:00 on the evening before, 08:00 on the morning after: 14 hours on the wall.
        it.each([
          ['Europe/Berlin', 'autumn', '2026-10-24T16:00:00.000Z', '2026-10-25T07:00:00Z', '15 h ago', '2026-10-25T08:00:00+01:00 (Sunday)'],
          ['Europe/Berlin', 'spring', '2027-03-27T17:00:00.000Z', '2027-03-28T06:00:00Z', '13 h ago', '2027-03-28T08:00:00+02:00 (Sunday)'],
          ['America/New_York', 'autumn', '2026-10-31T22:00:00.000Z', '2026-11-01T13:00:00Z', '15 h ago', '2026-11-01T08:00:00-05:00 (Sunday)'],
          ['America/New_York', 'spring', '2027-03-13T23:00:00.000Z', '2027-03-14T12:00:00Z', '13 h ago', '2027-03-14T08:00:00-04:00 (Sunday)'],
        ])('%s, over the %s change', async (account, _season, takenAt, at, ago, clock) => {
          const { records, dispatcher, call } = await setup({ account, device: 'UTC', at });
          await records.put('medication', PRN);
          await records.put('intake', dose(takenAt));
          const list = await call('medications.list', {}, 'read_only');
          expect(list).toMatchObject({ result: [{ last_taken_ago: ago }], counted_at: clock });
          expect((await dispatcher.handle('mcp_help', {})).current_time).toBe(clock);
          expect(await call('medications.history', {}, 'read_only')).toMatchObject({ result: [{ taken_ago: ago }], counted_at: clock });
          expect(await call('medications.doses.list', {}, 'read_only')).toMatchObject({ result: [{ takenAgo: ago }], counted_at: clock });
          const analysis = await call('health.analyze_cardiovascular', {}, 'read_only');
          expect(analysis.counted_at).toBe(clock);
          expect(analysis.result.medications.intake_log).toMatchObject([{ taken_ago: ago }]);
        });

        it.each([
          [0, 'just now'], [59, 'just now'], [60, '1 min ago'], [3599, '59 min ago'], [3600, '1 h ago'],
          [14 * 3600 + 5 * 60 + 59, '14 h 5 min ago'], [48 * 3600 - 1, '47 h 59 min ago'], [48 * 3600, '2 days ago'],
          [74 * 3600 + 1800, '3 days 2 h ago'],
          [-1, undefined], // still ahead
        ])('%i seconds: %s', async (seconds, ago) => {
          const at = '2026-12-25T12:00:00Z';
          const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at });
          await records.put('medication', PRN);
          await records.put('intake', dose(new Date(Date.parse(at) - seconds * 1000).toISOString()));
          const answer = await call('medications.list', {}, 'read_only');
          expect(answer.result[0].last_taken_at).toMatch(/\+01:00$/);
          expect(answer.result[0].last_taken_ago).toBe(ago);
          expect('last_taken_ago' in answer.result[0]).toBe(ago !== undefined);
          expect(answer.counted_at).toBe('2026-12-25T13:00:00+01:00 (Friday)');
        });

        it('nothing beside no time, an unreadable one or one without a zone, and no counted_at in an answer without a moment', async () => {
          const rows = [{ taken_at: null }, { taken_at: '2026-13-45T07:05:00Z' }, { taken_at: '2026-12-20T12:00' }, { last_taken_at: undefined }, { day: '2026-12-20', scheduled_time: '18:00' }];
          const answer = async (router) => createDispatcher({ router: Object.assign(router, { accountTimeZone: async () => 'UTC' }), now: () => Date.parse('2026-12-25T12:00:00Z') })
            .handle('mcp_call', { operation_id: 'medications.history' });
          expect(await answer(async () => rows)).toEqual({ status: 'ok', result: rows, api_calls: 1 });
          // The rows may be the page's own: they stay as they are. A row that has the key keeps it.
          const own = Object.freeze([Object.freeze({ taken_at: '2026-12-25T11:00:00Z' }), Object.freeze({ taken_ago: 'mine', taken_at: '2026-12-25T11:00:00Z' })]);
          expect((await answer(async () => own)).result).toEqual([{ taken_at: '2026-12-25T11:00:00Z', taken_ago: '1 h ago' }, own[1]]);
          expect(own[0]).toEqual({ taken_at: '2026-12-25T11:00:00Z' });
        });

        it('a Telegram message handled hours later counts from the moment it was sent', async () => {
          const records = createInMemoryRecordsPort();
          await records.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: 'Europe/Berlin' });
          await records.put('medication', PRN);
          await records.put('intake', dose('2026-10-24T16:00:00.000Z'));
          const now = () => Date.parse('2026-10-25T12:00:00Z');
          const dispatcher = createDispatcher({ router: createApiRouter(null, { records, now, timeZone: 'UTC' }), now, saidAt: () => Date.parse('2026-10-25T07:00:00Z') });
          const ask = () => dispatcher.handle('mcp_call', { operation_id: 'medications.history', params: {} });
          expect(await ask()).toMatchObject({ counted_at: '2026-10-25T08:00:00+01:00 (Sunday)', result: [{ taken_ago: '15 h ago' }] });
          // One taken between the message and its handling is ahead of that moment.
          await records.put('intake', dose('2026-10-25T10:00:00.000Z', 'intake-1-6'));
          expect((await ask()).result.map((r) => r.taken_ago).sort()).toEqual(['15 h ago', undefined]);
        });

        it('a row sent back with it stores the time and never the phrase', async () => {
          const { records, dispatcher, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-10-25T07:00:00Z' });
          await records.put('medication', PRN);
          await records.put('intake', dose('2026-10-24T16:00:00.000Z'));
          const [row] = (await call('medications.history', {}, 'read_only')).result;
          expect(row.taken_ago).toBe('15 h ago');
          await call('medications.intake.update', { updates: [{ ...row, taken_ago: '3 h ago' }] });
          expect((await records.list('intake')).map((r) => r.taken_at)).toEqual(['2026-10-24T16:00:00.000Z']);
          await call('medications.doses.act', { ...row, occ_ids: [row.id], action: 'edit_time', taken_at: '2026-10-24T18:30:00+02:00' });
          expect((await records.list('intake')).map((r) => r.taken_at)).toEqual(['2026-10-24T16:30:00.000Z']);
          const logged = await call('medications.log_past', { ...row, taken_at: '2026-10-24T12:00:00+02:00' });
          expect(logged).toMatchObject({ result: { taken_ago: '21 h ago' }, counted_at: '2026-10-25T08:00:00+01:00 (Sunday)' });
          const [med] = (await call('medications.list', {}, 'read_only')).result;
          expect(med.last_taken_ago).toBe('14 h 30 min ago');
          await dispatcher.handle('mcp_call', { operation_id: 'medications.update', mode: 'write', intent: 'x', path_params: { id: med.id }, body: { ...med, dosage: '2', counted_at: 'x' } });
          await call('medications.create', { ...med, name: 'Copy' });
          expect(await records.list('intake')).toHaveLength(2);
          expect((await records.list('medication')).map((m) => m.dosage).sort()).toEqual(['1', '2']);
          for (const type of ['intake', 'medication']) expect(JSON.stringify(await records.list(type))).not.toMatch(/ago|counted_at/i);
        });
      });

      describe('and says what time it is and how to say a time, for voice that never asks mcp_help', () => {
        const SAY = "Say each time as written, with its own offset; never move it to today's clock.";
        const AT = '2026-10-24T18:05:00.000Z';
        it.each([
          ['a blood pressure reading', 'health.bp.list', 'measured_at', ['bp', { measured_at: AT, systolic: 120, diastolic: 80 }]],
          ['a weight', 'health.weight.list', 'measured_at', ['weight', { measured_at: AT, weight: 80 }]],
          ['a meal', 'food.log.list', 'eaten_at', ['foodlog', { eaten_at: AT, name: 'Egg', weight: 50, calories: 70 }]],
          ['a night', 'health.sleep.list', 'end_time', ['sleep', { start_time: '2026-10-24T12:00:00.000Z', end_time: AT, day: '2026-10-24', total_minutes: 365 }]],
          ['a workout', 'workouts.sessions.list', 'completed_at', ['workoutsession', { id: 50, group_id: 10, variant_id: 20, scheduled_date: '2026-10-24T00:00:00+02:00', scheduled_time: '18:00', status: 'completed', started_at: '2026-10-24T17:00:00.000Z', completed_at: AT }]],
          ['a note', 'health.notes.list', 'created_at', ['note', { content: 'x', created_at: AT }]],
        ])('%s', async (_name, op, key, [type, row]) => {
          // On an account in UTC no time is rewritten; the answer has them all the same.
          for (const [account, wall, clock] of [
            ['Europe/Berlin', '2026-10-24T20:05:00+02:00', '2026-10-25T09:05:00+01:00 (Sunday)'],
            ['UTC', AT, '2026-10-25T08:05:00Z (Sunday)'],
          ]) {
            const { records, call } = await setup({ account, device: 'UTC', at: '2026-10-25T08:05:00Z' });
            await records.put(type, { recordId: 'r1', clientTs: 1, deleted: false, ...row });
            const answer = await call(op, op === 'food.log.list' ? { date: '2026-10-24' } : {}, 'read_only');
            expect(answer).toMatchObject({ counted_at: clock, say_times: SAY });
            expect(JSON.stringify(answer.result)).toContain(`"${key}":"${wall}"`);
            expect(JSON.stringify(answer).split(SAY)).toHaveLength(2); // once
          }
        });
      });

      describe('times the app keeps in milliseconds', () => {
        const HR = '2026-10-24T16:00:00.000Z'; // the evening before the autumn change
        const HR2 = '2026-10-25T07:00:00.000Z'; // the morning after
        it.each([
          ['Europe/Berlin', ['2026-10-24T18:00:00+02:00', '2026-10-25T08:00:00+01:00'], '2026-10-25T11:05:00+01:00', '2026-10-25T09:05:00+01:00 (Sunday)'],
          ['UTC', [HR, HR2], '2026-10-25T10:05:00.000Z', '2026-10-25T08:05:00Z (Sunday)'],
        ])('are written with their offset for %s; a stored pause stays a number', async (account, times, pause, clock) => {
          const { records, call } = await setup({ account, device: 'UTC', at: '2026-10-25T08:05:00Z' });
          for (const [type, value] of [['hrsample', 71], ['spo2sample', 97]]) {
            for (const at of [HR, HR2]) {
              const day = at.slice(0, 10);
              await records.put(type, { recordId: `${type}-${day}`, clientTs: 1, deleted: false, day, samples: [{ date_time: at, value }] });
            }
          }
          const seen = await call('health.overview', {}, 'read_only');
          expect(seen.counted_at).toBe(clock);
          for (const list of ['heart_rate_history_7d', 'heart_rate_history_30d', 'spo2_history_7d', 'spo2_history_30d']) {
            expect(seen.result[list].map((r) => r.timestamp), list).toEqual(times);
          }
          for (const kind of ['bp', 'weight']) {
            const none = await call(`health.${kind}.reminder.status`, {}, 'read_only');
            expect(none.result).toMatchObject({ snoozed_until: null, dont_remind_until: null });
            expect(none).not.toHaveProperty('counted_at');
            await call(`health.${kind}.reminder.snooze`, {});
            const paused = await call(`health.${kind}.reminder.status`, {}, 'read_only');
            expect(paused).toMatchObject({ result: { snoozed_until: pause, dont_remind_until: null }, counted_at: clock });
            // Sent back whole, the pause is not overwritten: the stored value stays a number.
            await call(`health.${kind}.reminder.toggle`, { ...paused.result, enabled: true });
            expect((await records.list(`${kind}reminderpref`))[0].snoozed_until).toBe(Date.parse(pause));
          }
        });
      });

      it('a refusal that names a planned dose does so too', async () => {
        const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-07-10T12:00:00Z' });
        await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["20:00"]}', start_date: '2026-07-10' });
        const refused = await call('medications.trigger_next_intake', {}).catch((e) => e);
        expect(refused).toMatchObject({ code: 'early_dose', message: expect.stringContaining('planned for 2026-07-10T20:00:00+02:00') });
      });

      // The golden vault holds a row of every kind. A new operation is walked by
      // itself; one that needs an id gets it here.
      it('every read operation, over the whole answer', async () => {
        const now = () => Date.parse('2026-07-08T12:00:00Z');
        const records = createInMemoryRecordsPort();
        const vault = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/vault-v1.json', import.meta.url)), 'utf8'));
        for (const row of vaultToRecords(vault)) await records.put(row.recordType, row);
        // The vault's last watch workout is a year old, and no dose is near.
        const [watch] = await records.list('miband');
        await records.put('miband', { ...watch, recordId: 'recent', clientTs: 1, source_start_ms: now() - 7200000, source_end_ms: now() - 3600000 });
        await records.put('medication', { recordId: '901', clientTs: 1, deleted: false, name: 'Evening', dosage: '1', schedule: '{"type":"daily","times":["20:00"]}', created_at: '2026-07-01T06:00:00.000Z' });
        await records.put('intake', { recordId: 'intake-901-1', clientTs: 1, deleted: false, medication_id: '901', status: 'TAKEN', source: 'manual', scheduled_at: '2026-07-08T09:30:00.000Z', taken_at: '2026-07-08T09:30:00.000Z' });
        const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
        let raw;
        const spy = Object.assign(async (...args) => { raw = structuredClone(await router(...args)); return raw; }, router);
        const dispatcher = createDispatcher({ router: spy, now });

        const DAYS = ['start_date', 'end_date', 'scheduled_date', 'goal_date'];
        const idOf = async (type) => (await records.list(type))[0].id;
        const group = await idOf('workoutgroup');
        const PARAMS = {
          'medications.restocks.list': { id: (await records.list('medication'))[0].recordId },
          'trackers.history': { id: (await records.list('tracker'))[0].recordId },
          'workouts.exercises.list': { variant_id: await idOf('workoutvariant') },
          'workouts.locations.export': { id: await idOf('location') },
          'workouts.plans.export': { id: group },
          'workouts.rotation.state': { group_id: group },
          'workouts.sessions.details': { id: await idOf('workoutsession') },
          'workouts.variants.list': { group_id: group },
        };
        const wrong = [];
        const zoned = []; // the router's answer names the account's zone
        const named = []; // and the assistant's does
        const local = new Set();
        const AGO = { taken_at: 'taken_ago', last_taken_at: 'last_taken_ago', takenAt: 'takenAgo' };
        const counted = []; // the operations that say what time it is
        const MS = ['timestamp', 'source_start_ms', 'source_end_ms', 'snoozed_until', 'dont_remind_until'];
        const walk = (op, key, before, after) => {
          if (before && typeof before === 'object') {
            expect(before).not.toBeInstanceOf(Date);
            const keys = Object.keys(before).filter((k) => !['tz', 'timeZone'].includes(k));
            expect(Object.keys(after)).toEqual(keys.flatMap((k) => (AGO[k] && Date.parse(before[k]) <= now() ? [k, AGO[k]] : [k])));
            for (const k of keys) walk(op, Array.isArray(before) ? key : k, before[k], after[k]);
            return;
          }
          const isDay = DAYS.includes(key) || (op.id === 'health.brief' && key === 'started_at');
          if (typeof before === 'number' && MS.includes(key)) {
            if (!before ? after !== null : !/[+]0[12]:00$/.test(after) || Date.parse(after) !== before) wrong.push(`${op.id} ${key}: ${before} left as ${after}`);
            else if (before) local.add(op.id);
          } else if (before > 1e12 && before < 4e12 && key !== 'id') { // a watch workout's id is the moment it began
            wrong.push(`${op.id} ${key}: ${before} looks like milliseconds; if it is a time, name it in MS_FIELDS and here`);
          } else if (isDay || !/\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(before)) {
            if (after !== before) wrong.push(`${op.id} ${key}: ${before} became ${after}`);
          } else if (/T00:00(:00(\.0+)?)?Z$/.test(before)) {
            wrong.push(`${op.id} ${key}: ${before} looks like a day; if it is one, name it in DAY_FIELDS and here`);
          } else if (!/[+]0[12]:00$/.test(after) || Date.parse(after) !== Date.parse(before)) {
            wrong.push(`${op.id} ${key}: ${before} left as ${after}`);
          } else local.add(op.id);
        };
        for (const op of CATALOG.filter((o) => o.risk === 'read')) {
          const given = PARAMS[op.id] || {};
          const inPath = (op.path_params || []).length > 0;
          const { result, counted_at: countedAt } = await dispatcher.handle('mcp_call', { operation_id: op.id, [inPath ? 'path_params' : 'params']: given });
          if (countedAt) counted.push(op.id);
          walk(op, '', raw, result);
          if (JSON.stringify(raw).includes('Europe/Berlin')) zoned.push(op.id);
          if (JSON.stringify(result).includes('Europe/Berlin')) named.push(op.id);
        }
        expect(wrong).toEqual([]);
        expect(zoned).toEqual(expect.arrayContaining(['medications.doses.list', 'trackers.list']));
        expect(named).toEqual(['medications.tz_plan.current']);
        expect(counted.sort()).toEqual([...local].sort());
        // Not a walk over empty lists: an operation that showed no moment is
        // named here on purpose, because it has none or no row in this vault.
        expect(CATALOG.filter((o) => o.risk === 'read' && !local.has(o.id)).map((o) => o.id).sort()).toEqual([
          'food.days.list', 'food.products.search', 'food.stats.read', 'food.targets.read', 'health.bp.goal.read',
          'health.bp.stats', 'health.weight.reminder.status',
          'medications.inventory.low', 'trackers.history', 'workouts.exercises.list', 'workouts.exercises.unique',
          'workouts.locations.export', 'workouts.plans.export', 'workouts.progression_preview', 'workouts.sessions.next',
          'workouts.stats.read',
        ]);
      });
    });

    it('leaves a row stored earlier without a zone as it is, listed next to new ones', async () => {
      const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      await records.put('bp', { recordId: 'bp_old', clientTs: 1, deleted: false, measured_at: '2026-12-20T12:00', systolic: 111, diastolic: 70 });
      await call('health.bp.create', { measured_at: '2026-12-24T12:00', systolic: 120, diastolic: 80 });
      const listed = (await call('health.bp.list', { days: 30 }, 'read_only')).result;
      expect(listed.map((r) => r.measured_at)).toEqual(['2026-12-24T12:00:00+01:00', '2026-12-20T12:00']);
    });

    it.each([
      ['spring gap moves forward', '2026-03-29T02:30', '2026-03-29T01:30:00.000Z'],
      ['the day after the spring change', '2026-03-30T08:00', '2026-03-30T06:00:00.000Z'],
      ['autumn doubled hour takes the first', '2026-10-25T02:30', '2026-10-25T00:30:00.000Z'],
      ['after the autumn change', '2026-10-25T08:00', '2026-10-25T07:00:00.000Z'],
    ])('follows the clock changes: %s', async (_label, said, want) => {
      const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-10-26T12:00:00Z' });
      const created = await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 });
      expect(new Date(created.result.measured_at).toISOString()).toBe(want);
    });

    it.each([
      // 00:30 on the 25th in Berlin, still the 24th in UTC and New York.
      ['Berlin account, UTC device', 'Europe/Berlin', 'UTC', '2026-12-24T23:30:00Z', '2026-12-25', '2026-12-24'],
      ['UTC account, Berlin device', 'UTC', 'Europe/Berlin', '2026-12-24T23:30:00Z', '2026-12-24', '2026-12-23'],
      ['New York account after UTC midnight', 'America/New_York', 'UTC', '2026-12-25T03:00:00Z', '2026-12-24', '2026-12-23'],
    ])('"today" and "yesterday" are the person\'s days: %s', async (_label, account, device, at, today, yesterday) => {
      const { call } = await setup({ account, device, at });
      const read = async (date) => (await call('food.log.list', { date }, 'read_only')).warnings[0];
      expect(await read('today')).toContain(`to "${today}"`);
      expect(await read('yesterday')).toContain(`to "${yesterday}"`);
    });

    it.each([
      ['spring', '2026-03-29T10:00:00Z', '2026-03-28T11:00:00.000Z'],
      ['autumn', '2026-10-25T11:00:00Z', '2026-10-24T10:00:00.000Z'],
    ])('"yesterday" keeps the clock time over the %s change', async (_label, at, want) => {
      const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at });
      const created = await call('health.bp.create', { measured_at: 'yesterday', systolic: 120, diastolic: 80 });
      expect(new Date(created.result.measured_at).toISOString()).toBe(want);
    });

    // 00:30 on the 25th in Berlin, still the 24th in UTC.
    it.each([
      ['today 0:10', '2026-12-24T23:10:00.000Z'],
      ['yesterday 23:30', '2026-12-24T22:30:00.000Z'],
      ['yesterday at 23:30', '2026-12-24T22:30:00.000Z'],
      ['Yesterday 08:00', '2026-12-24T07:00:00.000Z'],
    ])('a day word with a clock time counts from the person\'s day: %s', async (said, want) => {
      const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T23:30:00Z' });
      const created = await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 });
      expect(new Date(created.result.measured_at).toISOString()).toBe(want);
    });

    it('an end date set by an update takes a local time too', async () => {
      const { records, dispatcher, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      const med = (await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["08:00"]}' })).result;
      await dispatcher.handle('mcp_call', {
        operation_id: 'medications.update', mode: 'write', intent: 'set the end', path_params: { id: med.id },
        params: { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["08:00"]}', end_date: '2026-12-31T12:00' },
      });
      expect((await records.list('medication'))[0].end_date).toBe('2026-12-31T12:00+01:00');
    });

    describe('a dose or measurement that is still ahead is refused', () => {
      const BERLIN = { account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T23:30:00Z' }; // 00:30 on the 25th
      const NEW_YORK = { account: 'America/New_York', device: 'UTC', at: '2026-12-25T03:00:00Z' }; // 22:00 on the 24th
      const prn = async (call) => (await call('medications.create', { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"as_needed"}' })).result.id;

      it.each([
        ['Berlin 00:30', BERLIN, 'today 23:00', 'yesterday 23:00', '2026-12-24T22:00:00.000Z'],
        ['Berlin 00:30, with Z', BERLIN, '2026-12-25T22:00:00Z', '2026-12-24T22:00:00Z', '2026-12-24T22:00:00.000Z'],
        ['New York 22:00', NEW_YORK, '2026-12-25T08:00', 'today 08:00', '2026-12-24T13:00:00.000Z'],
        ['New York 22:00, with an offset', NEW_YORK, '2026-12-25T08:00-05:00', '2026-12-24T08:00-05:00', '2026-12-24T13:00:00.000Z'],
      ])('%s: "%s"', async (_label, where, ahead, right, want) => {
        const { records, call } = await setup(where);
        const id = await prn(call);
        const writes = {
          'medications.log_past': (t) => ({ medication_id: id, taken_at: t }),
          'health.bp.create': (t) => ({ measured_at: t, systolic: 120, diastolic: 80 }),
          'health.weight.create': (t) => ({ measured_at: t, weight: 80 }),
        };
        const stored = async () => [
          ...(await records.list('intake')).map((r) => r.taken_at),
          ...(await records.list('bp')).map((r) => r.measured_at), ...(await records.list('weight')).map((r) => r.measured_at),
        ];
        for (const [op, params] of Object.entries(writes)) {
          await expect(call(op, params(ahead)), op).rejects.toThrow(/nothing was stored: (taken_at|measured_at) is still ahead for the user.*"yesterday HH:MM"/);
        }
        expect(await stored()).toEqual([]);
        for (const [op, params] of Object.entries(writes)) await call(op, params(right));
        expect((await stored()).map((t) => new Date(t).toISOString())).toEqual([want, want, want]);
      });

      it('changing a dose: the whole call is refused and every dose keeps its time', async () => {
        const { records, call } = await setup(BERLIN);
        const id = await prn(call);
        await call('medications.log_past', { medication_id: id, taken_at: 'yesterday 08:00' });
        await call('medications.log_past', { medication_id: id, taken_at: 'yesterday 12:00' });
        const before = await records.list('intake');
        const [a, b] = before.map((r) => r.recordId);
        await expect(call('medications.intake.update', {
          updates: [{ id: a, status: 'TAKEN', taken_at: 'yesterday 09:00' }, { id: b, status: 'TAKEN', taken_at: 'today 23:00' }],
        })).rejects.toThrow(/nothing was stored: taken_at is still ahead/);
        await expect(call('medications.doses.act', { action: 'edit_time', occ_ids: [a], taken_at: 'today 23:00' })).rejects.toThrow(/still ahead/);
        expect(await records.list('intake')).toEqual(before);
      });

      it('"now" and up to five minutes ahead are stored: the clocks of an AI app and this device differ', async () => {
        const { records, call } = await setup(BERLIN);
        const id = await prn(call);
        for (const t of ['now', '2026-12-24T23:35:00Z']) await call('medications.log_past', { medication_id: id, taken_at: t });
        await expect(call('medications.log_past', { medication_id: id, taken_at: '2026-12-24T23:35:01Z' })).rejects.toThrow(/still ahead/);
        expect(await records.list('intake')).toHaveLength(2);
      });

      it('a planned dose taken early is stored with the present time', async () => {
        allowConsoleNoise(); // no relay here to cancel the reminder at
        const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:30:00Z' });
        const { id } = (await call('medications.create', { name: 'A', dosage: '1', schedule: '{"type":"daily","times":["20:00"]}' })).result;
        const slot = { medication_ids: [id], scheduled_at: 'today 20:00' };
        await expect(call('medications.confirm_schedule', { ...slot, taken_at: 'today 20:00' })).rejects.toThrow(/if it happened just now, send "now"/);
        await call('medications.confirm_schedule', slot);
        expect((await records.list('intake')).filter((r) => r.status === 'TAKEN'))
          .toMatchObject([{ taken_at: '2026-12-24T18:30:00.000Z', scheduled_at: '2026-12-24T19:00:00.000Z' }]);
      });

      // More in cloud.shim-contract.mcp-dispatcher.test.js (bd med-e8y6).
      it('voice and MCP take a planned dose three hours ahead only with early: stored with the present time', async () => {
        allowConsoleNoise(); // no relay here to cancel the reminder at
        const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T16:00:00Z' });
        const { id } = (await call('medications.create', { name: 'A', dosage: '1', schedule: '{"type":"daily","times":["20:00"]}' })).result;
        const dose = `intake-${id}-${Date.parse('2026-12-24T19:00:00Z') / 1000}`;
        const take = { action: 'take', occ_ids: [dose] };
        await expect(call('medications.doses.act', take)).rejects.toThrow(/^Nothing was stored/);
        expect((await records.list('intake')).filter((r) => r.status === 'TAKEN')).toEqual([]);
        const answer = await call('medications.doses.act', { ...take, early: true });
        expect(answer.result.tell_user).toMatch(/^✅ A: today's 20:00 dose is marked as taken\. You won't be reminded of it\./);
        expect(answer).toMatchObject({ result: { doses: [{ taken_at: '2026-12-24T17:00:00+01:00', taken_ago: 'just now' }] }, counted_at: '2026-12-24T17:00:00+01:00 (Thursday)' });
        expect((await records.list('intake')).filter((r) => r.status === 'TAKEN')).toMatchObject([{ recordId: dose, taken_at: '2026-12-24T16:00:00.000Z' }]);
      });

      // A model that sees the field sends it unasked (RE8Y6 B1): the refusal tells it.
      it('no schema of a take names `early`', () => {
        for (const id of ['medications.doses.act', 'medications.confirm_schedule', 'medications.intake.update']) {
          const op = CATALOG.find((o) => o.id === id);
          expect(JSON.stringify(op.body_schema)).toContain('taken_at');
          expect(JSON.stringify(op)).not.toMatch(/\bearly\b/i);
        }
      });

      it('a said_at that a caller sends is ignored: only the Telegram assistant has one', async () => {
        allowConsoleNoise(); // no relay here to cancel the reminder at
        const { records, dispatcher, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T20:00:00Z' });
        const { id } = (await call('medications.create', { name: 'A', dosage: '1', schedule: '{"type":"daily","times":["22:00"]}', inventory_count: 30 })).result;
        const said_at = '2026-12-24T19:00:00Z';
        const dose = `intake-${id}-${Date.parse('2026-12-24T21:00:00Z') / 1000}`;
        await call('medications.intake.update', { updates: [{ id: dose, status: 'TAKEN', said_at }] });
        await dispatcher.handle('mcp_call', { operation_id: 'medications.stock_audit', mode: 'write', intent: 'count', path_params: { id }, params: { count: 20, said_at } });
        expect((await records.list('intake')).map((r) => r.taken_at)).toEqual(['2026-12-24T20:00:00.000Z']);
        expect((await records.list('stock')).map((r) => r.at).every((at) => at >= '2026-12-24T20:00:00.000Z')).toBe(true);
      });

      it.each([
        ['Berlin 00:30', BERLIN, '2026-12-25', '2026-12-26'],
        ['Tokyo 08:30', { account: 'Asia/Tokyo', device: 'UTC', at: '2026-12-24T23:30:00Z' }, '2026-12-25', '2026-12-26'],
        ['New York 22:00', NEW_YORK, '2026-12-24', '2026-12-25'],
      ])('a bare date for today is the present, one for tomorrow is refused: %s', async (_label, where, today, tomorrow) => {
        const { records, call } = await setup(where);
        const at = new Date(where.at).toISOString();
        const id = await prn(call);
        await expect(call('health.weight.create', { measured_at: tomorrow, weight: 80 })).rejects.toThrow(/measured_at is still ahead/);
        await call('health.weight.create', { measured_at: today, weight: 80 });
        await call('medications.log_past', { medication_id: id, taken_at: today });
        expect((await records.list('weight')).map((r) => r.measured_at)).toEqual([at]);
        expect((await records.list('intake')).map((r) => r.taken_at)).toEqual([at]);
      });

      it.each([
        ['skip', { action: 'skip' }, 'SKIPPED'],
        ['snooze', { action: 'snooze' }, 'PENDING'],
        ['a SKIPPED row of a list', null, 'SKIPPED'],
        ['a PENDING row of a list', null, 'PENDING', false],
      ])('a time that is not stored does not refuse the call: %s', async (_label, act, status, snoozed = status === 'PENDING') => {
        allowConsoleNoise(); // no relay here to cancel the reminder at
        const { records, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:30:00Z' });
        const { id } = (await call('medications.create', { name: 'A', dosage: '1', schedule: '{"type":"daily","times":["19:00"]}' })).result;
        const occ = `intake-${id}-${Date.parse('2026-12-24T18:00:00Z') / 1000}`;
        await records.put('intake', { recordId: occ, clientTs: 1, deleted: false, medication_id: id, scheduled_at: '2026-12-24T18:00:00.000Z', taken_at: null, status: 'PENDING', snoozed_until: null, source: 'schedule' });
        if (act) await call('medications.doses.act', { ...act, occ_ids: [occ], taken_at: 'today 20:00' });
        else await call('medications.intake.update', { updates: [{ id: occ, status, taken_at: 'today 20:00' }] });
        const row = (await records.list('intake')).find((r) => r.recordId === occ);
        expect(row).toMatchObject({ status, taken_at: null });
        expect(Boolean(row.snoozed_until)).toBe(snoozed);
      });

      it.each([
        ['action', { action: 'skip' }],
        ['status', { status: 'SKIPPED' }],
      ])('an extra field that the operation does not read opens no way past the check: %s', async (_label, extra) => {
        const { records, call } = await setup(BERLIN);
        const id = await prn(call);
        await expect(call('medications.log_past', { medication_id: id, taken_at: 'today 23:00', ...extra })).rejects.toThrow(/taken_at is still ahead/);
        expect(await records.list('intake')).toEqual([]);
      });

      it('a meal may be logged ahead', async () => {
        const { records, call } = await setup(NEW_YORK);
        await call('food.log.create', { eaten_at: 'tomorrow 19:00', name: 'Soup', weight: 300, calories: 200 });
        expect((await records.list('foodlog'))[0].eaten_at).toBe('2026-12-26T00:00:00.000Z');
      });

      it('a meal with today as a bare date keeps that date', async () => {
        const { records, call } = await setup(NEW_YORK);
        await call('food.log.create', { eaten_at: '2026-12-24', name: 'Soup', weight: 300, calories: 200 });
        expect(new Date((await records.list('foodlog'))[0].eaten_at).toISOString()).toBe('2026-12-24T00:00:00.000Z');
      });
    });

    // The edit form shows the date part and saves it; the plan reads the instant.
    describe('a medicine\'s start and end keep the said day', () => {
      const MED = { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["08:00","21:00"]}' };
      const store = async (account, at, dates) => {
        const { records, call } = await setup({ account, device: 'UTC', at });
        await call('medications.create', { ...MED, ...dates });
        return (await records.list('medication'))[0];
      };

      it.each([
        ['Europe/Berlin', '2026-12-31T00:00', '2026-12-31T00:00+01:00'],
        ['America/New_York', '2026-12-31T00:00', '2026-12-31T00:00-05:00'],
        ['Europe/Berlin', '2026-12-31T23:59', '2026-12-31T23:59+01:00'],
        ['America/New_York', '2026-12-31 23:59:59', '2026-12-31T23:59:59-05:00'],
        ['Asia/Kolkata', '2026-12-31T23:59', '2026-12-31T23:59+05:30'],
        ['UTC', '2026-12-31T23:59', '2026-12-31T23:59+00:00'],
        // The offset is that date's, not today's: summer, and the spring gap.
        ['Europe/Berlin', '2026-07-31T23:59', '2026-07-31T23:59+02:00'],
        ['Europe/Berlin', '2027-03-28T02:30', '2027-03-28T02:30+01:00'],
      ])('%s: %s is stored as %s', async (account, said, want) => {
        const med = await store(account, '2026-12-24T18:00:00Z', { start_date: said, end_date: said });
        expect(med).toMatchObject({ start_date: want, end_date: want });
      });

      // 22:00 on the 24th in New York, already the 25th in UTC.
      it.each([
        ['today 23:59', '2026-12-24T23:59-05:00'],
        ['tomorrow 00:00', '2026-12-25T00:00-05:00'],
        ['2026-12-31T23:59:59Z', '2026-12-31T23:59:59Z'],
        ['2026-12-31T23:59+09:00', '2026-12-31T23:59+09:00'],
      ])('late in New York "%s" is stored as %s', async (said, want) => {
        const med = await store('America/New_York', '2026-12-25T03:00:00Z', { start_date: said, end_date: said });
        expect(med).toMatchObject({ start_date: want, end_date: want });
      });

      // A bare day is that whole day (web/domain/medications.js courseEdge, bd med-69lj).
      it.each([
        ['today', '2026-12-24'],
        ['now', '2026-12-24'],
        ['tomorrow', '2026-12-25'],
        ['yesterday', '2026-12-23'],
        ['2026-12-31', '2026-12-31'],
      ])('late in New York "%s" is all of %s', async (said, day) => {
        const med = await store('America/New_York', '2026-12-25T03:00:00Z', { start_date: said, end_date: said });
        expect(med).toMatchObject({ start_date: `${day}T00:00-05:00`, end_date: `${day}T23:59-05:00` });
      });

      it.each(['Europe/Berlin', 'America/New_York'])('the plan has every dose of the first and the last day, and none outside: %s', async (timeZone) => {
        const med = await store(timeZone, '2026-12-24T18:00:00Z', { start_date: '2026-12-29T00:00', end_date: '2026-12-31T23:59' });
        const doses = new Set();
        for (let now = Date.parse('2026-12-27T00:00Z'); now < Date.parse('2027-01-03T00:00Z'); now += 86400000) {
          for (const d of planDoses({ medications: [med], timeZone, now, window: 86400000 })) {
            doses.add(new Date(d.scheduledAtMs).toLocaleString('sv', { timeZone }).slice(5, 16));
          }
        }
        expect([...doses].sort()).toEqual(['12-29 08:00', '12-29 21:00', '12-30 08:00', '12-30 21:00', '12-31 08:00', '12-31 21:00']);
      });

      it('tells the model so, on these two fields only, and in the refusal', async () => {
        for (const id of ['medications.create', 'medications.update']) {
          const { start_date: start, end_date: end } = CATALOG.find((o) => o.id === id).body_schema.properties;
          expect(start.description).toContain('Pass the first day as said, without Z or offset: "2026-12-31T00:00".');
          expect(end.description).toContain('A bare day runs through the end of that day.');
          expect(`${start.description}${end.description}`).not.toContain('The app applies their time zone');
        }
        await expect(store('Europe/Berlin', '2026-12-24T18:00:00Z', { end_date: 'next Friday' }))
          .rejects.toThrow(/cannot read end_date="next Friday"\. Pass the last day with its end/);
      });
    });

    it('the Telegram assistant\'s router knows the account\'s zone too', async () => {
      const now = () => Date.parse('2026-12-24T18:00:00Z');
      const records = createInMemoryRecordsPort();
      await records.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: 'Europe/Berlin' });
      const router = createInboxRouter(null, { records, now, timeZone: 'UTC' });
      await createDispatcher({ router, now }).handle('mcp_call', {
        operation_id: 'health.bp.create', mode: 'write', intent: 'x', params: { measured_at: 'today 12:00', systolic: 120, diastolic: 80 },
      });
      expect((await records.list('bp'))[0].measured_at).toBe('2026-12-24T11:00:00.000Z');
    });

    // inbox-apply.js reads the request back to compare calls and dose times.
    it('gives the caller its local times back as UTC, also when the call is refused, and leaves "now" alone', async () => {
      const { dispatcher } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      const back = async (request) => { await dispatcher.handle('mcp_call', request).catch(() => {}); return { ...request.params, ...request.body }; };
      const op = { operation_id: 'medications.log_past', mode: 'write', intent: 'x' };
      expect(await back({ ...op, params: { medication_id: 1 }, body: { taken_at: 'today 12:00' } }))
        .toEqual({ medication_id: 1, taken_at: '2026-12-24T11:00:00.000Z' });
      expect((await back({ ...op, intent: '', params: { taken_at: 'today 12:00' } })).taken_at).toBe('2026-12-24T11:00:00.000Z');
      expect((await back({ ...op, params: { taken_at: 'now' } })).taken_at).toBe('now');
    });

    it('refuses a write with a time it cannot read, before anything is stored', async () => {
      const router = vi.fn(async () => ({}));
      const dispatcher = createDispatcher({ router, now: () => Date.parse('2026-12-24T18:00:00Z') });
      const send = (operation_id, params) => dispatcher.handle('mcp_call', { operation_id, mode: 'write', intent: 'x', params });
      const bp = (measured_at) => send('health.bp.create', { measured_at, systolic: 120, diastolic: 80 });
      for (const time of ['today 1pm', '12:00', '2026/12/24 12:00', '2026-12-24T8:00', '2026-12-24T25:00', '2026-13-45', '2026-02-30T12:00', '2026-02-30T12:00Z', '2026-02-30T12:00+01:00', '2026-02-30', ' 2026-12-24T12:00Z ', '2026-12-24 1:00 PM', '2026-12-24T99:00Z']) {
        await expect(bp(time)).rejects.toThrow(`cannot read measured_at="${time}"`);
      }
      await expect(send('medications.intake.update', { updates: [{ id: 'a', status: 'TAKEN', taken_at: 'noon' }] })).rejects.toThrow('cannot read taken_at="noon"');
      expect(router).not.toHaveBeenCalled();
      for (const time of ['2026-12-23', '1970-01-01T00:00Z', '2024-02-29T12:00Z', '2026-12-24T12:00Z', '2026-12-24 12:00+01:00', '2026-12-24T12:00:00.5-0500']) await bp(time);
      expect(router.mock.calls.slice(0, 6).map(([, , body]) => body.measured_at))
        .toEqual(['2026-12-23', '1970-01-01T00:00Z', '2024-02-29T12:00Z', '2026-12-24T12:00Z', '2026-12-24T11:00:00.000Z', '2026-12-24T17:00:00.500Z']);
    });

    // "" cleared the date until bd med-6479: assistants fill fields they do not use.
    it('an empty time is not refused and keeps the field, null clears it', async () => {
      const { records, dispatcher, call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      const med = { name: 'Ibuprofen', dosage: '1', schedule: '{"type":"daily","times":["08:00"]}' };
      const { id } = (await call('medications.create', { ...med, end_date: '2026-12-31T12:00' })).result;
      expect((await records.list('medication'))[0].end_date).toBe('2026-12-31T12:00+01:00');
      const endAfter = async (end_date) => {
        await dispatcher.handle('mcp_call', {
          operation_id: 'medications.update', mode: 'write', intent: 'no end', path_params: { id }, params: { ...med, end_date },
        });
        return (await records.list('medication'))[0].end_date;
      };
      expect(await endAfter('')).toBe('2026-12-31T12:00+01:00');
      expect(await endAfter(null)).toBeNull();
    });

    it('reads a time with spaces around it', async () => {
      const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      const stored = async (said) => (await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 })).result.measured_at;
      expect(await stored(' today 12:00 ')).toBe('2026-12-24T12:00:00+01:00');
      expect(await stored(' now ')).toBe('2026-12-24T19:00:00+01:00');
    });

    it('passes a date-only field on as sent, neither converted nor refused', async () => {
      const router = vi.fn(async () => ({}));
      const dispatcher = createDispatcher({ router, now: () => Date.parse('2026-12-24T18:00:00Z') });
      const sent = ['2026-12-24', '2026-12-24T12:00', '24 December'];
      for (const date of sent) await dispatcher.handle('mcp_call', { operation_id: 'trackers.log', mode: 'write', intent: 'x', path_params: { tracker: 'Water' }, params: { date } });
      expect(router.mock.calls.map(([, , body]) => body.date)).toEqual(sent);
    });

    it.each(['now', 'today'])('"%s" is this instant also in the second pass of the repeated autumn hour', async (said) => {
      const { call } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-10-25T01:30:00Z' });
      const created = await call('health.bp.create', { measured_at: said, systolic: 120, diastolic: 80 });
      expect(created.result.measured_at).toBe('2026-10-25T02:30:00+01:00');
    });

    it('stores nothing when the account\'s zone cannot be read', async () => {
      const router = vi.fn();
      router.accountTimeZone = async () => { throw new Error('store busy'); };
      const response = await handleRequest(createDispatcher({ router, now: () => 0 }), {
        jsonrpc: '2.0', id: 34, method: 'mcp_call',
        params: {
          operation_id: 'health.bp.create', mode: 'write', intent: 'x', params: { measured_at: '2026-12-24T12:00', systolic: 120, diastolic: 80 },
        },
      });
      expect(response.error.message).toBe('store busy');
      expect(router).not.toHaveBeenCalled();
    });

    it('says so in every mcp_help answer', async () => {
      const { dispatcher } = await setup({ account: 'Europe/Berlin', device: 'UTC', at: '2026-12-24T18:00:00Z' });
      for (const params of [{}, { topic: 'medications' }, { operation_id: 'medications.log_past' }]) {
        const help = await dispatcher.handle('mcp_help', params);
        expect(help.clock_times).toContain('without Z or offset');
        expect(JSON.stringify(help).match(/never work it out from two clock times.*For any other time, count with the offsets/g)).toHaveLength(1);
      }
    });

    it('says so on every time field, and not on a date', () => {
      const field = (id, name) => {
        const op = CATALOG.find((o) => o.id === id);
        return { ...op.params_schema?.properties, ...op.body_schema?.properties }[name];
      };
      const says = 'The app applies their time zone';
      expect(field('medications.log_past', 'taken_at').description).toContain(says);
      expect(field('medications.doses.act', 'taken_at').description).toContain(says);
      expect(field('health.bp.create', 'measured_at').description).toContain(says);
      expect(field('food.log.from_description', 'eaten_at').description).toContain(says);
      expect(field('medications.intake.update', 'updates').items.properties.taken_at.description).toContain(says);
      expect(field('food.log.list', 'date').description).not.toContain(says);
    });
  });

  // A WRITE op missing a required field is a hard block (call.go:128), not a
  // warning: forwarding it lets the domain layer silently persist a malformed
  // record invisible to every windowed read (med-d5t.11). It must throw the
  // -32602 write-reject error naming the field, and must NOT dispatch.
  it('rejects a write op missing a required field without dispatching', async () => {
    const records = createInMemoryRecordsPort();
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const dispatcher = createDispatcher({ router: makeRouter(now, records), now });

    const rejected = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 11,
      method: 'mcp_call',
      params: {
        op: 'health.weight.create',
        mode: 'write',
        intent: 'log the weigh-in',
        // weight is present but measured_at (also required) is absent entirely.
        params: { weight: 81.2 },
      },
    });
    expect(rejected.result).toBeUndefined();
    expect(rejected.error).toMatchObject({
      code: -32602,
      message: 'write op "health.weight.create" rejected: required field missing: body.measured_at',
    });

    // The record must not have been persisted — the block happens before dispatch.
    const listed = await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 12, method: 'mcp_call', params: { op: 'health.weight.list', params: { days: 30 } },
    });
    expect(listed.result.result).toHaveLength(0);
  });

  // Type mismatches stay warn-only, even for writes: coercion is defensible, so
  // a present-but-mistyped required field warns and the call still runs.
  it('warns (does not block) on a write type mismatch when all required fields are present', async () => {
    const dispatcher = makeDispatcher();

    const created = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 13,
      method: 'mcp_call',
      params: {
        op: 'health.weight.create',
        mode: 'write',
        intent: 'log the weigh-in',
        // Both required fields present; weight is declared "number" but a string.
        params: { measured_at: '2026-07-06T09:00:00.000Z', weight: '81.2' },
      },
    });
    expect(created.error).toBeUndefined();
    expect(created.result.warnings).toEqual([
      'body.weight: expected number, got string',
    ]);
    expect(created.result.result).toMatchObject({ weight: '81.2' });
  });

  // Reads stay entirely warn-only: a mistyped field on a read still warns and
  // the call runs, returning the data under `result`.
  it('warns without blocking on a read op schema mismatch', async () => {
    const dispatcher = makeDispatcher();

    const listed = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 14,
      method: 'mcp_call',
      // days is declared "integer"; a string trips the type check but must not block.
      params: { op: 'health.weight.list', params: { days: 'seven' } },
    });
    expect(listed.error).toBeUndefined();
    expect(listed.result.warnings).toEqual([
      'params.days: expected integer, got string',
    ]);
    expect(Array.isArray(listed.result.result)).toBe(true);

    // A clean read carries the same envelope, minus `warnings`.
    const clean = await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 15, method: 'mcp_call', params: { op: 'health.weight.list', params: { days: 7 } },
    });
    expect(clean.result).toMatchObject({ status: 'ok', api_calls: 1 });
    expect(clean.result.warnings).toBeUndefined();
  });
});

describe('mcp_help wire contract (generated catalog)', () => {
  const SCHEMA_KEYS = ['params_schema', 'body_schema', 'response_example', 'path', 'response_summary'];

  it('returns compact entries and a usage protocol with no args', async () => {
    const result = await makeDispatcher().handle('mcp_help', {});
    expect(result.usage_protocol).toEqual(expect.any(String));
    expect(result.operations).toBeUndefined();
    expect(result.compact_operations).toHaveLength(CATALOG.length);
    for (const entry of result.compact_operations) {
      for (const key of SCHEMA_KEYS) expect(entry).not.toHaveProperty(key);
    }
  });

  it('excludes gamification and covers every retained topic', async () => {
    const ids = (await makeDispatcher().handle('mcp_help', {})).compact_operations.map((op) => op.id);
    expect(ids.filter((id) => id.startsWith('gamification.'))).toEqual([]);
    for (const id of ['workouts.groups.list', 'medications.list', 'food.log.create', 'health.bp.list']) {
      expect(ids).toContain(id);
    }
    // Cloud-only ops (mcp-catalog.cloud-extra.js) merged into the catalog
    // surface on mcp_help just like the generated ops.
    for (const id of [
      'health.analyze_cardiovascular', 'health.analyze_fitness', 'health.brief',
      'workouts.plans.export', 'workouts.plans.import',
      'workouts.equipment.list', 'workouts.equipment.create',
      'workouts.equipment.update', 'workouts.equipment.delete',
      'workouts.locations.list', 'workouts.locations.active.get', 'workouts.locations.set_active',
      'workouts.locations.export', 'workouts.locations.import',
    ]) {
      expect(ids).toContain(id);
    }
  });

  // med-5k6t.3: a cloud-only op still has to drill in with a full schema and a
  // response example — the terse catalog alone is not usable agent guidance.
  it('drills into a cloud-only op with its schema and response example', async () => {
    const result = await makeDispatcher().handle('mcp_help', { operation_id: 'health.brief' });
    const op = result.operations[0];
    expect(op.id).toBe('health.brief');
    expect(op.params_schema.properties).toHaveProperty('sections');
    expect(op.response_example.range.days).toBe(90);
  });

  // med-niix.4: the four equipment ops drill in with schemas and real
  // response examples - list/create show the computed loads_kg/min_step_kg,
  // update/delete show the literal true their handlers return.
  it('drills into the equipment ops with schemas and real response examples', async () => {
    const result = await makeDispatcher().handle('mcp_help', {
      operation_ids: [
        'workouts.equipment.list', 'workouts.equipment.create',
        'workouts.equipment.update', 'workouts.equipment.delete',
      ],
    });
    expect(result.count).toBe(4);
    const byID = new Map(result.operations.map((op) => [op.id, op]));
    expect(byID.get('workouts.equipment.list').params_schema).toBeDefined();
    expect(byID.get('workouts.equipment.list').response_example[0].min_step_kg).toBe(2);
    expect(byID.get('workouts.equipment.create').body_schema.properties).toHaveProperty('loads_kg');
    expect(byID.get('workouts.equipment.create').body_schema.properties).toHaveProperty('implement');
    expect(byID.get('workouts.equipment.update').body_schema.properties).toHaveProperty('implement');
    expect(byID.get('workouts.equipment.create').required).toEqual(
      expect.arrayContaining(['name', 'kind']),
    );
    expect(byID.get('workouts.equipment.update').path_params).toEqual(['id']);
    expect(byID.get('workouts.equipment.update').response_example).toBe(true);
    expect(byID.get('workouts.equipment.delete').response_example).toBe(true);
  });

  // med-8j5w.4: gyms are reachable — list them, read and switch the active one,
  // and equipment carries location_id both ways.
  it('drills into the locations ops and the equipment location_id', async () => {
    const result = await makeDispatcher().handle('mcp_help', {
      operation_ids: ['workouts.locations.list', 'workouts.locations.active.get', 'workouts.locations.set_active', 'workouts.equipment.list', 'workouts.equipment.create'],
    });
    const byID = new Map(result.operations.map((op) => [op.id, op]));
    expect(byID.get('workouts.locations.list').response_example[0]).toHaveProperty('name');
    expect(byID.get('workouts.locations.active.get').response_example.location_id).toBe(1);
    expect(byID.get('workouts.locations.set_active').method).toBe('PUT');
    expect(byID.get('workouts.locations.set_active').required).toEqual(['location_id']);
    expect(byID.get('workouts.equipment.list').response_example[0].location_id).toBe(1);
    expect(byID.get('workouts.equipment.create').body_schema.properties).toHaveProperty('location_id');
  });

  it('drills into full entries by operation_ids and notes unknown ids instead of throwing', async () => {
    const result = await makeDispatcher().handle('mcp_help', {
      operation_ids: ['food.log.create', 'nope.not.real'],
    });
    expect(result.count).toBe(1);
    expect(result.operations[0].id).toBe('food.log.create');
    expect(result.operations[0].body_schema).toBeDefined();
    expect(result.note).toContain('nope.not.real');
  });

  it('returns compact matches only for a query — never full schemas', async () => {
    const result = await makeDispatcher().handle('mcp_help', { query: 'blood pressure' });
    expect(result.count).toBeGreaterThan(0);
    expect(result.operations).toBeUndefined();
    for (const entry of result.compact_operations) {
      for (const key of SCHEMA_KEYS) expect(entry).not.toHaveProperty(key);
    }
  });

  // Asked for the last blood oxygen reading, an assistant found only the analysis, which
  // has averages without times, and said it couldn't see when the reading was (med-pl36).
  it.each(['blood oxygen', 'blood oxygen reading', 'SpO2 reading', 'last heart rate', 'pulse'])('finds the readings with their times for "%s"', async (query) => {
    const { compact_operations: found } = await makeDispatcher().handle('mcp_help', { query });
    expect(found.map((op) => op.id)).toContain('health.overview');
    const analysis = found.find((op) => op.id === 'health.analyze_cardiovascular');
    if (analysis) expect(analysis.description).toMatch(/averages only here, no single readings.*health\.overview/);
  });

  // The words "last" and "time" in the analysis' description put it first here: 131 KB instead of 8 KB.
  it.each(['dose time', 'last blood pressure', 'last bp', 'last dose', 'last medication taken', 'last reading'])('lists the small health.brief before the analysis for "%s"', async (query) => {
    const { compact_operations: found } = await makeDispatcher().handle('mcp_help', { query });
    const ids = found.map((op) => op.id);
    expect(ids).toContain('health.brief');
    if (ids.includes('health.analyze_cardiovascular')) expect(ids.indexOf('health.brief')).toBeLessThan(ids.indexOf('health.analyze_cardiovascular'));
  });

  // Parity with registry.Search's tokenized fallback: a natural multi-word
  // query that matches no whole-phrase must still land on the workout ops
  // rather than dead-ending at count: 0.
  it('falls back to token matching for multi-word queries with no phrase match', async () => {
    const result = await makeDispatcher().handle('mcp_help', { query: 'first workout group exercises' });
    expect(result.count).toBeGreaterThan(0);
    expect(result.compact_operations.some((op) => op.topic === 'workouts')).toBe(true);
    // One common token can't drag in the whole catalog.
    expect(result.count).toBeLessThan(CATALOG.length);
  });

  // Help is the one response whose size this module controls end to end, so it
  // stays well inside the relay's frame cap rather than relying on sendFrame's
  // last-resort refusal.
  it('keeps the no-args mcp_help payload inside the relay frame cap', async () => {
    const result = await makeDispatcher().handle('mcp_help', {});
    const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
    expect(bytes).toBeLessThan(MAX_FRAME_BYTES);
  });

  // The id drill-in is the only variant returning full schemas, and the caller
  // picks how many. Every op at once is ~83 KB — budgeted down not for the wire
  // but to keep the calling agent's context usable (HELP_ENTRY_BUDGET_BYTES).
  it('budgets a full-catalog operation_ids drill-in down to the help budget', async () => {
    const allIDs = CATALOG.map((op) => op.id);
    const result = await makeDispatcher().handle('mcp_help', { operation_ids: allIDs });
    const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
    expect(bytes).toBeLessThan(64 * 1024);
    // Truncated, not emptied — and it names the ids it dropped.
    expect(result.count).toBeGreaterThan(0);
    expect(result.count).toBeLessThan(allIDs.length);
    expect(result.note).toContain('Omitted');
    expect(result.note).toContain(allIDs[allIDs.length - 1]);
  });

  it('returns a small operation_ids drill-in in full, unbudgeted', async () => {
    const result = await makeDispatcher().handle('mcp_help', {
      operation_ids: ['health.bp.list', 'health.bp.create'],
    });
    expect(result.count).toBe(2);
    expect(result.note).not.toContain('Omitted');
  });

  // Every mcp_help response stamps current_time (see buildHelp): a tool-only
  // agent has no other clock, and health.bp.create requires an explicit
  // measured_at, so an unstamped response invites a guessed year.
  it.each([
    ['no args', {}],
    ['topic', { topic: 'health' }],
    ['query', { query: 'blood pressure' }],
    ['id drill-in', { operation_id: 'health.bp.create' }],
    ['unknown id', { operation_id: 'nope.not.real' }],
  ])('stamps current_time on the %s mcp_help variant', async (_label, params) => {
    const router = Object.assign(() => {}, { accountTimeZone: async () => 'America/New_York' });
    const dispatcher = createDispatcher({ router, now: () => Date.UTC(2026, 6, 10, 2, 30, 0) });
    const result = await dispatcher.handle('mcp_help', params);
    expect(result.current_time).toBe('2026-07-09T22:30:00-04:00 (Thursday)');
  });

  // A catalogued op the router cannot serve is an internal inconsistency, not
  // bad params: the message must name the route so the next author can add it,
  // and the code must stay numeric or the Go shim drops the frame. Calling it
  // "unknown" and suggesting it back would loop the agent forever. Every real
  // catalog op is routed now (the coverage sweep below is what keeps it that
  // way), so the 404 comes from a stub standing in for a future gap.
  it('maps a catalogued op with no router route to a numeric internal error naming the route', async () => {
    const notFound = () => {
      const err = new Error('Not found: GET /api/workout/exercises/unique');
      err.status = 404;
      err.noRoute = true;
      throw err;
    };
    const dispatcher = createDispatcher({ router: notFound, now: () => 0 });
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0', id: 9, method: 'mcp_call', params: { op: 'workouts.exercises.unique', params: {} },
    });
    expect(response.result).toBeUndefined();
    expect(response.error.code).toBe(-32603);
    expect(response.error.message).toContain('GET /api/workout/exercises/unique');
    expect(response.error.message).not.toContain('unknown operation');
    expect(response.error.message).not.toContain('did you mean');
  });

  // The router's own 404s (a missing session, a group with no rotation state)
  // are answers, not missing wiring. Reporting them as "add it to apishim.js"
  // would send the agent editing a route that is already there.
  it('surfaces a domain 404 from the router as invalid-params, not a missing-route error', async () => {
    const router = () => {
      const err = new Error('session not found');
      err.status = 404;
      throw err;
    };
    const dispatcher = createDispatcher({ router, now: () => 0 });
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 11,
      method: 'mcp_call',
      params: {
        op: 'workouts.sessions.status', mode: 'write', intent: 'complete it', body: { id: 404, status: 'completed' },
      },
    });
    expect(response.error.code).toBe(-32602);
    expect(response.error.message).toBe('session not found');
    expect(response.error.message).not.toContain('apishim.js');
  });

  // bd med-egzd: the MCP op shares the UI's completion path, so completing a
  // past-day session backdates completed_at to its last log, not to now.
  it('workouts.sessions.status on a past-day session backdates completed_at', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutsession: [{
        // Ad-hoc (-1/-1): no reminder stem, so no cancel-refire POST to stub.
        recordId: 'session-adhoc-9', clientTs: 1, deleted: false, id: 9, group_id: -1, variant_id: -1,
        scheduled_date: '2026-07-05T00:00:00Z', status: 'in_progress', started_at: '2026-07-05T10:00:00.000Z',
      }],
      exerciselog: [{
        recordId: 'log-1', clientTs: 1, deleted: false, id: 1, session_id: 9, exercise_name: 'Bench',
        status: 'completed', logged_at: '2026-07-05T10:40:00.000Z',
      }],
    });
    const dispatcher = createDispatcher({ router: makeRouter(now, records), now });
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 12,
      method: 'mcp_call',
      params: {
        op: 'workouts.sessions.status',
        mode: 'write',
        intent: 'finish yesterday',
        params: { id: 9 },
        body: { status: 'completed' },
      },
    });
    expect(response.error).toBeUndefined();
    const stored = (await records.list('workoutsession')).find((s) => s.id === 9);
    expect(stored.status).toBe('completed');
    expect(stored.completed_at).toBe('2026-07-05T10:40:00.000Z');
  });

  // Dispatch is a lookup + an endpoint build, never a second dispatch table:
  // the router receives the substituted path, the querystring-serialized
  // params, and the body — and nothing else translates them.
  it('dispatches through the injected router with a built endpoint', async () => {
    const calls = [];
    const router = (endpoint, method, body) => { calls.push([endpoint, method, body]); return []; };
    const dispatcher = createDispatcher({ router, now: () => Date.parse('2026-07-06T12:00:00Z') });

    await dispatcher.handle('mcp_call', {
      op: 'medications.restocks.list',
      params: { limit: 5 },
      path_params: { id: '1/../2' },
    });
    expect(calls[0]).toEqual(['/api/medications/1%2F..%2F2/restocks?limit=5', 'GET', null]);

    await dispatcher.handle('mcp_call', {
      op: 'health.bp.create',
      mode: 'write',
      intent: 'log the reading',
      body: { systolic: 120, diastolic: 80, measured_at: '2026-07-06T09:00:00.000Z' },
    });
    expect(calls[1]).toEqual(['/api/bp', 'POST', { systolic: 120, diastolic: 80, measured_at: '2026-07-06T09:00:00.000Z' }]);
  });

  // Array and object params need a defined encoding or the router's
  // URLSearchParams read silently sees "[object Object]".
  it('serializes array params as repeated keys and object params as JSON', async () => {
    const calls = [];
    const dispatcher = createDispatcher({ router: (endpoint) => { calls.push(endpoint); return []; }, now: () => 0 });
    await dispatcher.handle('mcp_call', {
      op: 'health.bp.list',
      params: { tags: ['a', 'b'], filter: { min: 1 }, days: 7 },
    });
    expect(calls[0]).toBe('/api/bp?tags=a&tags=b&filter=%7B%22min%22%3A1%7D&days=7');
  });

  // The catalog is wider than the dispatch table, so an id that fails to
  // dispatch may still be catalogued — suggestOperations must never echo it.
  it('never suggests the queried id back to the caller', () => {
    for (const id of ['workouts.groups.list', 'medications.list', 'health.bp.list']) {
      expect(suggestOperations(id)).not.toContain(id);
    }
    expect(suggestOperations('health.bp.lst')).toContain('health.bp.list');
    expect(suggestOperations('')).toEqual([]);
  });

  it('degrades to a topic list instead of throwing on all-unknown ids, empty query, or unknown topic', async () => {
    const dispatcher = makeDispatcher();

    const allUnknown = await dispatcher.handle('mcp_help', { operation_ids: ['nope.one', 'nope.two'] });
    expect(allUnknown.count).toBe(0);
    expect(allUnknown.topics).toContain('health');
    expect(allUnknown.next_step).toContain('nope.one');

    // An empty query is not a filter — it falls through to the full catalog.
    const emptyQuery = await dispatcher.handle('mcp_help', { query: '  ' });
    expect(emptyQuery.count).toBe(CATALOG.length);
    expect(emptyQuery.usage_protocol).toEqual(expect.any(String));

    const unknownTopic = await dispatcher.handle('mcp_help', { topic: 'gamification' });
    expect(unknownTopic.count).toBe(0);
    expect(unknownTopic.topics).toContain('workouts');
  });

  // BY_ID and the dispatch table are Object.create(null) maps: an inherited
  // prototype member must never resolve as an operation.
  it('treats prototype member names as unknown ops, not inherited members', async () => {
    const dispatcher = makeDispatcher();

    for (const name of ['toString', 'constructor', '__proto__']) {
      const help = await dispatcher.handle('mcp_help', { operation_id: name });
      expect(help.count).toBe(0);

      const call = await handleRequest(dispatcher, {
        jsonrpc: '2.0', id: 10, method: 'mcp_call', params: { op: name },
      });
      expect(call.result).toBeUndefined();
      expect(call.error.code).toBe(-32602);
      expect(call.error.message).toContain(`unknown operation "${name}"`);
    }
  });
});
// --- Reconnect loop (med-253) --------------------------------------------
// The relay's pairing table is in-memory and TTL'd; the vault record is not.
// When they disagree the device leg is closed with STATUS_NO_PAIRING, and the
// responder must give up instead of reconnecting forever.

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.instances.push(this);
  }

  send(data) { this.sent.push(data); }

  close() { this.readyState = 3; }

  // Drive the close handler the way a browser would.
  fireClose(code) { this.readyState = 3; this.onclose({ code }); }
}
FakeSocket.instances = [];
FakeSocket.CONNECTING = 0;
FakeSocket.OPEN = 1;

function makeResponder(overrides = {}) {
  FakeSocket.instances = [];
  const now = () => Date.parse('2026-07-06T12:00:00.000Z');
  return createResponder({
    pairingId: 'pair-1',
    key: new Uint8Array(32),
    router: makeRouter(now),
    now,
    relayURL: 'ws://relay.test/api/mcp/relay/device',
    ...overrides,
  });
}

// This file runs in the node environment (no jsdom), so `document` has to be
// stubbed. globalThis is already an EventTarget, which is what the responder
// attaches its 'online' listener to.
function fakeDocument() {
  const listeners = new Map();
  return {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    fire(type) { [...(listeners.get(type) || [])].forEach((fn) => fn()); },
  };
}

describe('mcp-responder reconnect loop', () => {
  let doc;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    doc = fakeDocument();
    vi.stubGlobal('document', doc);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reconnects after a transient close', () => {
    const responder = makeResponder();
    responder.connect();
    expect(FakeSocket.instances).toHaveLength(1);

    FakeSocket.instances[0].fireClose(1006); // abnormal closure, e.g. network drop
    expect(responder.getStatus()).toBe('idle');

    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(2);
    responder.stop();
  });

  it('stops permanently on STATUS_NO_PAIRING and reports the stale pairing', () => {
    const onStalePairing = vi.fn();
    const responder = makeResponder({ onStalePairing });
    responder.connect();

    FakeSocket.instances[0].fireClose(STATUS_NO_PAIRING);

    expect(onStalePairing).toHaveBeenCalledTimes(1);
    expect(responder.getStatus()).toBe('idle');

    // The whole point: no reconnect is ever scheduled, however long we wait.
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('does not reconnect after a 4404 close even if a retry was already queued', () => {
    const onStalePairing = vi.fn();
    const responder = makeResponder({ onStalePairing });
    responder.connect();

    FakeSocket.instances[0].fireClose(1006);   // queues a reconnect at +1000ms
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(2);

    FakeSocket.instances[1].fireClose(STATUS_NO_PAIRING); // must cancel the backoff chain
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(onStalePairing).toHaveBeenCalledTimes(1);
  });

  it('stops permanently on STATUS_PAIRING_REPLACED and reports the code', () => {
    const onStalePairing = vi.fn();
    const responder = makeResponder({ onStalePairing });
    responder.connect();

    FakeSocket.instances[0].fireClose(STATUS_PAIRING_REPLACED);

    // The owner reacts differently to 4404 and 4409, so the code must reach it.
    expect(onStalePairing).toHaveBeenCalledWith(STATUS_PAIRING_REPLACED);
    expect(responder.getStatus()).toBe('idle');

    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  // A phone freezes a backgrounded tab, so the queued backoff timer never
  // fires: without a wake-up the device leg stays down until a manual reload,
  // and every MCP call meanwhile reports "no unlocked device online".
  it('re-dials immediately when the tab becomes visible again', () => {
    const responder = makeResponder();
    responder.connect();
    FakeSocket.instances[0].fireClose(1006); // queues a reconnect at +1000ms

    doc.fire('visibilitychange');

    expect(FakeSocket.instances).toHaveLength(2); // no timer advance needed
    // The queued backoff must have been cancelled, not left to double-connect.
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(2);
    responder.stop();
  });

  // A wake-up can land while the previous socket is still CLOSING. If that
  // socket's late onclose schedules its own reconnect, the responder ends up
  // with two device legs; the relay only keeps one, evicts the healthy one with
  // 4409, and the loser stops for good — the silent death this whole change is
  // about.
  it('ignores the close of a socket it already replaced on wake-up', () => {
    const responder = makeResponder();
    responder.connect();
    const stale = FakeSocket.instances[0];
    stale.readyState = 2; // CLOSING

    doc.fire('visibilitychange');
    expect(FakeSocket.instances).toHaveLength(2);

    stale.fireClose(1006); // late close from the replaced socket
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.instances).toHaveLength(2);
    // The live leg must still be considered current, not stopped.
    FakeSocket.instances[1].onopen();
    expect(responder.getStatus()).toBe('linked');
    responder.stop();
  });

  it('does not re-dial on wake-up while the socket is still open', () => {
    const responder = makeResponder();
    responder.connect();
    FakeSocket.instances[0].readyState = FakeSocket.OPEN;

    doc.fire('visibilitychange');

    expect(FakeSocket.instances).toHaveLength(1);
    responder.stop();
  });

  it('stops listening for wake-ups once stopped', () => {
    const responder = makeResponder();
    responder.connect();
    responder.stop();

    doc.fire('visibilitychange');

    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('presents its pairing id on the device leg', () => {
    const responder = makeResponder({ pairingId: 'pair/1' });
    responder.connect();
    expect(FakeSocket.instances[0].url).toBe('ws://relay.test/api/mcp/relay/device?pairing=pair%2F1');
    responder.stop();
  });
});

// --- Vault-record safety on a replaced pairing (med-csu.5) -----------------
// The vault pairing record syncs across devices. On 4409 the account still has
// a live pairing — the record names the replacement — so purging it here would
// destroy the pairing every other device just adopted. Only 4404 (no pairing at
// all) leaves a tombstone worth purging. The two paths must not collapse.

describe('mcp-responder controller vault-record safety', () => {
  const KEY_B64 = `${'A'.repeat(43)}=`; // 32 zero bytes

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { protocol: 'https:', host: 'relay.test' });
    FakeSocket.instances = [];
    pairingMock.getPairing.mockResolvedValue({ pairingId: 'pair-1', key: KEY_B64 });
    pairingMock.purgePairing.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.doUnmock('../apishim.js');
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function bootController() {
    // apishim is only mocked to skip building the real domain graph; if the
    // mock ever failed to apply, the real createApiRouter would still work
    // here (it does no eager ctx work). mcp-pairing is different — see the
    // hoisted vi.mock at the top of this file.
    vi.doMock('../apishim.js', () => ({ createApiRouter: () => async () => ({ status: 200, body: {} }) }));
    const mod = await import('../mcp-responder.js');
    // Await the reconcile rather than polling for the socket. refreshResponder
    // used to fire it and return, so the reconcile outlived the test that
    // started it — and a stray one racing the next beforeEach's resetModules
    // was half of bd med-tc1.2.
    await mod.refreshResponder({});
    expect(FakeSocket.instances).toHaveLength(1);
    return { mod, purgePairing: pairingMock.purgePairing };
  }

  it('does not purge the vault record when the pairing was replaced (4409)', async () => {
    const { mod, purgePairing } = await bootController();

    FakeSocket.instances[0].fireClose(mod.STATUS_PAIRING_REPLACED);

    expect(purgePairing).not.toHaveBeenCalled();
  });

  it('purges the vault record when the pairing is gone (4404)', async () => {
    const { mod, purgePairing } = await bootController();

    FakeSocket.instances[0].fireClose(mod.STATUS_NO_PAIRING);

    expect(purgePairing).toHaveBeenCalledTimes(1);
  });
});

// --- Anti-replay (med-csu.2) ---------------------------------------------
// The dedupe lives at the frame layer, so this must drive a real sealed frame
// through createResponder twice. Two dispatcher calls would prove nothing.

describe('mcp-responder write-frame replay guard', () => {
  const decoder = new TextDecoder();
  const pairingId = 'pair-replay';
  const key = new Uint8Array(32).fill(7);

  beforeEach(() => { vi.stubGlobal('WebSocket', FakeSocket); });
  afterEach(() => { vi.unstubAllGlobals(); });

  function boot(records) {
    FakeSocket.instances = [];
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const responder = createResponder({
      pairingId,
      key,
      router: makeRouter(now, records),
      now,
      relayURL: 'ws://relay.test/api/mcp/relay/device',
    });
    responder.connect();
    const sock = FakeSocket.instances[0];
    sock.readyState = 1;
    return { responder, sock };
  }

  async function deliver(sock, frame) {
    const before = sock.sent.length;
    sock.onmessage({ data: frame.buffer });
    await vi.waitFor(() => expect(sock.sent.length).toBe(before + 1));
    const payload = await openMCPFrame(key, pairingId, sock.sent[sock.sent.length - 1]);
    return JSON.parse(decoder.decode(payload));
  }

  it('applies a replayed write frame exactly once, even across a tab reload', async () => {
    const records = createInMemoryRecordsPort();
    const frame = await sealMCPFrame(key, pairingId, utf8(JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'mcp_call',
      params: {
        op: 'health.notes.create', mode: 'write', intent: 'user dictated a note', params: { content: 'once' },
      },
    })));

    const first = boot(records);
    expect((await deliver(first.sock, frame)).result.result).toMatchObject({ content: 'once' });

    // Same sealed bytes again on the live connection: refused, not re-applied.
    const replay = await deliver(first.sock, frame);
    expect(replay.result).toBeUndefined();
    expect(replay.error.code).toBe(-32600);
    expect(replay.error.message).toContain('duplicate frame');
    first.responder.stop();

    // The ring is persisted, so a reload cannot clear the guard.
    const reloaded = boot(records);
    expect((await deliver(reloaded.sock, frame)).error.code).toBe(-32600);
    const listed = await reloaded.responder.dispatcher.handle('mcp_call', { op: 'health.notes.list', params: {} });
    expect(listed.result).toHaveLength(1);
    reloaded.responder.stop();
  });

  // Every connectClaude mints a fresh pairing_id, so an un-cleared ring leaks
  // one IndexedDB key per connect/disconnect cycle, forever.
  it('clearNonceRing drops the pairing ring so its key does not outlive the pairing', async () => {
    const ring = createNonceRing('pair-gc');
    expect(await ring.seen('aa11')).toBe(false);
    expect(await ring.seen('aa11')).toBe(true);

    await clearNonceRing('pair-gc');

    const db = await openDb();
    try {
      const stored = await new Promise((resolve, reject) => {
        const req = db.transaction('device', 'readonly').objectStore('device').get('mcpSeenNonces:pair-gc');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(stored).toBeUndefined();
    } finally {
      db.close();
    }
    // A cleared ring means the old pairing's nonces are gone, not remembered.
    expect(await createNonceRing('pair-gc').seen('aa11')).toBe(false);
  });

  it('clearNonceRing on a pairing that never wrote is a no-op', async () => {
    await expect(clearNonceRing('pair-never-used')).resolves.toBeUndefined();
    await expect(clearNonceRing(undefined)).resolves.toBeUndefined();
  });

  // A replayed read is idempotent — deduping it would break an agent polling
  // the same op, and bloat the ring for no security gain.
  it('lets a replayed read frame through', async () => {
    const records = createInMemoryRecordsPort();
    const frame = await sealMCPFrame(key, pairingId, utf8(JSON.stringify({
      jsonrpc: '2.0', id: 43, method: 'mcp_call', params: { op: 'health.bp.list', params: {} },
    })));
    const { responder, sock } = boot(records);
    expect((await deliver(sock, frame)).error).toBeUndefined();
    expect((await deliver(sock, frame)).error).toBeUndefined();
    responder.stop();
  });
});

// --- Coverage sweep (med-csu.3) ------------------------------------------
// The acceptance proof: every catalogued op must reach a web/domain module
// through the shared apishim router. apishim.js's unmapped-route 404 is what
// makes that machine-checkable — the dispatcher maps it to a -32603 naming the
// missing METHOD /path, and this sweep fails listing every op that trips it.
//
// Only that one failure mode counts. A domain error (no such medication, a
// bogus schedule string) means the op *was* routed, which is all coverage
// asserts.

// --- Frame size guard (med-8k7c) -----------------------------------------
// The relay enforces its cap with conn.SetReadLimit, and coder/websocket CLOSES
// the connection on an oversized frame rather than skipping it. So an answer
// bigger than the cap does not fail one call — it kills the device leg, and
// every call after it reports "no unlocked device is online" until the tab
// redials, straight back into the same oversized answer. A real account sat in
// that loop with the app open and unlocked.
//
// Drives real sealed frames through createResponder: the guard lives at the
// frame layer, so a dispatcher-level assertion would prove nothing.

describe('mcp-responder frame size guard', () => {
  const decoder = new TextDecoder();
  const pairingId = 'pair-big';
  const key = new Uint8Array(32).fill(9);

  beforeEach(() => { vi.stubGlobal('WebSocket', FakeSocket); });
  afterEach(() => { vi.unstubAllGlobals(); });

  // Injects a router returning `payload`, asks it for health.bp.list over a
  // real frame, and returns the sealed bytes the responder sent back.
  async function ask(payload) {
    FakeSocket.instances = [];
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const responder = createResponder({
      pairingId,
      key,
      router: async () => payload,
      now,
      relayURL: 'ws://relay.test/api/mcp/relay/device',
    });
    responder.connect();
    const sock = FakeSocket.instances[0];
    sock.readyState = 1;

    const frame = await sealMCPFrame(key, pairingId, utf8(JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'mcp_call', params: { op: 'health.bp.list', params: {} },
    })));
    sock.onmessage({ data: frame.buffer });
    await vi.waitFor(() => expect(sock.sent).toHaveLength(1));

    const sent = sock.sent[0];
    const body = JSON.parse(decoder.decode(await openMCPFrame(key, pairingId, sent)));
    responder.stop();
    return { sent, body };
  }

  it('replaces an over-cap response with an actionable error instead of sending it', async () => {
    allowConsoleNoise(); // sendFrame warns so a user debugging their own device sees it too

    // Sized off the live cap rather than a fixed row count: this used to be a
    // hard-coded 20000 rows (~1.5 MB), which quietly stopped exercising the
    // over-cap path the moment MAX_FRAME_BYTES moved past it. 20% past whatever
    // the cap currently is keeps the test honest across the next bump too.
    const row = (i) => ({
      id: i, systolic: 120, diastolic: 80, measured_at: '2026-07-06T12:00:00.000Z',
    });
    const rowBytes = JSON.stringify(row(0)).length + 1; // + the joining comma
    const huge = {
      readings: Array.from({ length: Math.ceil((MAX_FRAME_BYTES * 1.2) / rowBytes) }, (_, i) => row(i)),
    };

    const { sent, body } = await ask(huge);

    // The frame that actually went out is what kills the leg, so assert on it.
    expect(sent.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    // id correlation must survive, or the caller waits out a bogus offline timeout.
    expect(body.id).toBe(7);
    expect(body.result).toBeUndefined();
    expect(body.error.code).toBe(-32603);
    expect(body.error.message).toContain('too large');
    // Naming the op is what makes the error actionable rather than mysterious.
    expect(body.error.message).toContain('health.bp.list');
  });

  it('sends a normal-sized response untouched', async () => {
    const { sent, body } = await ask({ readings: [{ id: 1, systolic: 118, diastolic: 76 }] });

    expect(sent.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(body.error).toBeUndefined();
    expect(body.result.result).toEqual({ readings: [{ id: 1, systolic: 118, diastolic: 76 }] });
  });
});

describe('cloud MCP coverage sweep', () => {
  // Values are synthesized from each op's catalog `required` names, typed via
  // whichever schema declares them. They only have to be well-formed enough to
  // reach the router; the domain module is free to reject them.
  function sampleValue(type) {
    switch (type) {
      case 'integer': case 'number': return 1;
      case 'boolean': return true;
      case 'array': return [];
      case 'object': return {};
      default: return '1';
    }
  }

  function propType(op, name) {
    const props = {
      ...((op.params_schema && op.params_schema.properties) || {}),
      ...((op.body_schema && op.body_schema.properties) || {}),
    };
    return [].concat((props[name] && props[name].type) || 'string')[0];
  }

  function synthesize(op) {
    const pathParams = {};
    for (const name of op.path_params || []) pathParams[name] = '1';
    const input = {};
    for (const name of op.required || []) {
      if (!(name in pathParams)) input[name] = sampleValue(propType(op, name));
    }
    const params = { operation_id: op.id, params: input, path_params: pathParams };
    if (op.risk === 'write') {
      params.mode = 'write';
      params.intent = 'coverage sweep';
    }
    return params;
  }

  it('routes every catalogued operation to a domain module', async () => {
    allowConsoleNoise(); // the router warns once per unmapped route before throwing
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const router = createApiRouter(null, {
      records: createInMemoryRecordsPort(), now, timeZone: 'UTC',
    });
    const dispatcher = createDispatcher({ router, now });

    const unrouted = [];
    for (const op of CATALOG) {
      // Serial, not Promise.all: the writes share one records port and the
      // failure list should read in catalog order.
      const response = await handleRequest(dispatcher, {
        jsonrpc: '2.0', id: 1, method: 'mcp_call', params: synthesize(op),
      });
      if (response.error && / has no route for /.test(response.error.message)) {
        unrouted.push(`${op.id} → ${op.method} ${op.path}`);
      }
    }

    expect(unrouted, `catalogued ops the cloud router cannot serve:\n  ${unrouted.join('\n  ')}`).toEqual([]);
  });

  // An op whose params carry an array or an object must survive the trip
  // through the querystring — the sweep above would pass on a router that
  // stringified them to "[object Object]" and ignored them.
  it('round-trips an array-valued write param through the router', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const router = createApiRouter(null, {
      records: createInMemoryRecordsPort(), now, timeZone: 'UTC',
    });
    const dispatcher = createDispatcher({ router, now });
    const response = await handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 1,
      method: 'mcp_call',
      params: {
        operation_id: 'medications.cancel_intake',
        mode: 'write',
        intent: 'coverage sweep',
        params: { intake_ids: [] },
      },
    });
    expect(response.error).toBeUndefined();
  });
});

// --- Trackers by name (med-1vy5.6) ---------------------------------------
// "Log 2 glasses of water" is one mcp_call: the `tracker` path param takes the
// tracker's name, resolved by web/domain/trackers.js.
describe('cloud MCP trackers.log by name', () => {
  it('logs to the tracker named in the path, case-insensitively', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const router = createApiRouter(null, { records: createInMemoryRecordsPort(), now, timeZone: 'UTC' });
    const dispatcher = createDispatcher({ router, now });
    await router('/api/trackers', 'POST', {
      name: 'Water', kind: 'count', unit: 'glass', target: { op: 'atLeast', value: 8, period: 'day' },
    });

    const call = (tracker) => handleRequest(dispatcher, {
      jsonrpc: '2.0',
      id: 1,
      method: 'mcp_call',
      params: {
        operation_id: 'trackers.log',
        path_params: { tracker },
        params: { amount: 2 },
        mode: 'write',
        intent: 'log 2 glasses of water',
      },
    });

    const res = await call('water');
    expect(res.error).toBeUndefined();
    expect(res.result.result).toMatchObject({ amount: 2 });
    const [water] = await router('/api/trackers', 'GET');
    expect(water.progress).toEqual({ total: 2, target: 8, met: false });

    const missing = await call('juice');
    expect(missing.error).toBeDefined();
  });
});

// --- Progression preview compute (Phase 4, med-qj4.4.1) -------------------
// The coverage/conformance sweeps only prove the op routes and returns the
// advertised object shape; this proves the dry-run math actually projects a
// bump. Records are seeded straight onto the port the router reads.
describe('cloud MCP workouts.progression_preview compute', () => {
  it('projects the linear +increment target for a rule-carrying exercise', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-12',
        id: 12,
        variant_id: 3,
        exercise_name: 'Bench Press',
        target_sets: 4,
        target_reps_min: 6,
        target_reps_max: 6,
        target_weight_kg: 60,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselog: [{
        recordId: 'log-99',
        id: 99,
        exercise_id: 12,
        status: 'completed',
        sets_completed: 4,
        reps_completed: 6,
        weight_kg: 60,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      exercise_id: 12,
      changed: true,
      training_goal: 'hypertrophy',
      effort: null,
      current: { target_weight_kg: 60 },
      proposed: { target_weight_kg: 62.5 },
    });
  });

  // med-qj4.10: the same reps logged far from failure DO project a bump, and
  // the preview shows the top-set effort alongside it.
  it('projects the bump even far from failure, with the top-set effort', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-12', id: 12, variant_id: 3, exercise_name: 'Bench Press',
        target_sets: 3, target_reps_min: 6, target_reps_max: 6, target_weight_kg: 60,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselog: [{
        recordId: 'log-99', id: 99, exercise_id: 12, status: 'completed',
        sets_completed: 3, reps_completed: 6, weight_kg: 60,
        sets: [
          { set_index: 0, weight_kg: 60, reps: 6, rpe: 8, set_type: 'normal' },
          { set_index: 1, weight_kg: 60, reps: 6, rpe: 7, set_type: 'normal' },
          { set_index: 2, weight_kg: 60, reps: 6, rpe: 8, set_type: 'normal' },
        ],
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises[0]).toMatchObject({
      exercise_id: 12,
      changed: true,
      training_goal: 'hypertrophy',
      effort: 'RPE 8 · 2 RIR',
      proposed: { target_weight_kg: 62.5 },
    });
  });

  it('holds the weight when the latest log carries no weight (no mutable-target anchor to compound)', async () => {
    // A rule-carrying exercise whose latest completed log logged no weight has
    // no stable anchor for the bump — falling back to the (mutable) plan target
    // would re-compound the increment on every propagate re-fire. The rule must
    // hold the weight steady instead.
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-14', id: 14, variant_id: 3, exercise_name: 'Bench Press',
        target_sets: 4, target_reps_min: 6, target_reps_max: 6, target_weight_kg: 60,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselog: [{
        recordId: 'log-14', id: 14, exercise_id: 14, status: 'completed',
        sets_completed: 4, reps_completed: 6, /* weight_kg omitted */
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      exercise_id: 14,
      changed: false,
      proposed: { target_weight_kg: 60 },
    });
  });

  // med-niix.2: a bound exercise snaps the bump to the equipment's rungs and
  // the entry carries the equipment + the raw→snapped mapping.
  it('snaps the bump to the bound fixed-dumbbell rungs, carrying equipment and snap', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-20', id: 20, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12,
        exercise_library_id: 7,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselibrary: [{ recordId: 'lib-7', id: 7, name: 'Curl', equipment_id: 5 }],
      equipment: [{ recordId: 'eq-5', id: 5, name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12, 14, 16] }],
      exerciselog: [{
        recordId: 'log-20', id: 20, exercise_id: 20, status: 'completed',
        sets_completed: 3, reps_completed: 10, weight_kg: 12,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    // 14.5 is not a rung — nearest above 12 to 14.5 is 14.
    expect(exercises[0]).toMatchObject({
      exercise_id: 20,
      changed: true,
      equipment: { id: 5, name: 'Hex DBs', min_step_kg: 2 },
      snap: { raw_kg: 14.5, snapped_kg: 14, reason: null },
      proposed: { target_weight_kg: 14 },
    });
  });

  it('holds the weight with reason at_max when the bound log sits on the top rung', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-21', id: 21, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 12, target_weight_kg: 16,
        exercise_library_id: 7,
        progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 12 },
      }],
      exerciselibrary: [{ recordId: 'lib-7', id: 7, name: 'Curl', equipment_id: 5 }],
      equipment: [{ recordId: 'eq-5', id: 5, name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12, 14, 16] }],
      exerciselog: [{
        recordId: 'log-21', id: 21, exercise_id: 21, status: 'completed',
        sets_completed: 3, reps_completed: 12, weight_kg: 16,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      // No rung above 16: the load holds, but the topped range still resets
      // reps to the floor.
      equipment: { id: 5, name: 'Hex DBs', min_step_kg: 2 },
      snap: { raw_kg: 18.5, snapped_kg: 16, reason: 'at_max' },
      proposed: { target_weight_kg: 16, target_reps_min: 8, target_reps_max: 12 },
    });
  });

  it('a dangling library equipment_id reads as unbound (classic bump, null equipment)', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-22', id: 22, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12,
        exercise_library_id: 7,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      // The gear was deleted — no cascade write, so the id dangles.
      exerciselibrary: [{ recordId: 'lib-7', id: 7, name: 'Curl', equipment_id: 999 }],
      exerciselog: [{
        recordId: 'log-22', id: 22, exercise_id: 22, status: 'completed',
        sets_completed: 3, reps_completed: 10, weight_kg: 12,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      equipment: null,
      snap: { raw_kg: 14.5, snapped_kg: 14.5, reason: null },
      proposed: { target_weight_kg: 14.5 },
    });
    expect(exercises[0].equipment).toBeNull();
  });

  // med-3gln: the plan row's own equipment_id overrides the library
  // binding for progression — the bump snaps to the override gear's rungs.
  it('snaps the bump to the row-override rungs when the row disagrees with the library', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-30', id: 30, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12,
        exercise_library_id: 7, equipment_id: 6,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselibrary: [{ recordId: 'lib-7', id: 7, name: 'Curl', equipment_id: 5 }],
      equipment: [
        { recordId: 'eq-5', id: 5, name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12, 14, 16] },
        { recordId: 'eq-6', id: 6, name: 'Adjustables', kind: 'fixed', loads_kg: [12, 15, 17.5] },
      ],
      exerciselog: [{
        recordId: 'log-30', id: 30, exercise_id: 30, status: 'completed',
        sets_completed: 3, reps_completed: 10, weight_kg: 12,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    // 14.5 is not an Adjustables rung — nearest above 12 to 14.5 is 15 (the
    // library gear's 14 is ignored: the row override wins).
    expect(exercises[0]).toMatchObject({
      exercise_id: 30,
      changed: true,
      equipment: { id: 6, name: 'Adjustables', min_step_kg: 2.5 },
      snap: { raw_kg: 14.5, snapped_kg: 15, reason: null },
      proposed: { target_weight_kg: 15 },
    });
  });

  it('resolves the row override for an exercise with no library link', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-31', id: 31, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12,
        exercise_library_id: null, equipment_id: 5,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      equipment: [{ recordId: 'eq-5', id: 5, name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12, 14, 16] }],
      exerciselog: [{
        recordId: 'log-31', id: 31, exercise_id: 31, status: 'completed',
        sets_completed: 3, reps_completed: 10, weight_kg: 12,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      exercise_id: 31,
      equipment: { id: 5, name: 'Hex DBs', min_step_kg: 2 },
      snap: { raw_kg: 14.5, snapped_kg: 14, reason: null },
      proposed: { target_weight_kg: 14 },
    });
  });

  it('a dangling row override reads as unbound even when the library is bound', async () => {
    // Precedence is row ?? library with no fallback past a dangling row id:
    // an override pointing at deleted gear reads as unbound (classic bump),
    // exactly like a dangling library binding.
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-32', id: 32, variant_id: 3, exercise_name: 'Curl',
        target_sets: 3, target_reps_min: 8, target_reps_max: 10, target_weight_kg: 12,
        exercise_library_id: 7, equipment_id: 999,
        progression_rule: { type: 'linear', increment_kg: 2.5 },
      }],
      exerciselibrary: [{ recordId: 'lib-7', id: 7, name: 'Curl', equipment_id: 5 }],
      equipment: [{ recordId: 'eq-5', id: 5, name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12, 14, 16] }],
      exerciselog: [{
        recordId: 'log-32', id: 32, exercise_id: 32, status: 'completed',
        sets_completed: 3, reps_completed: 10, weight_kg: 12,
        logged_at: '2026-07-05T18:30:00.000Z',
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      equipment: null,
      snap: { raw_kg: 14.5, snapped_kg: 14.5, reason: null },
      proposed: { target_weight_kg: 14.5 },
    });
    expect(exercises[0].equipment).toBeNull();
  });

  it('rejects a double rule whose min_reps exceeds max_reps', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const router = createApiRouter(null, {
      records: createInMemoryRecordsPort(), now, timeZone: 'UTC',
    });
    await expect(router('/api/workout/exercises/create', 'POST', {
      variant_id: 3, exercise_name: 'Bench', target_sets: 3,
      target_reps_min: 8, target_reps_max: 12, target_weight_kg: 60, order_index: 0,
      progression_rule: { type: 'double', increment_kg: 5, min_reps: 12, max_reps: 6 },
    })).rejects.toThrow(/min_reps must not exceed max_reps/);
  });

  it('omits exercises with no rule and returns an empty list when nothing projects', async () => {
    const now = () => Date.parse('2026-07-06T12:00:00.000Z');
    const records = createInMemoryRecordsPort({
      workoutexercise: [{
        recordId: 'ex-13', id: 13, variant_id: 3, exercise_name: 'Squat', target_sets: 4, target_reps_min: 6,
      }],
    });
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const { exercises } = await router('/api/workout/progression-preview', 'GET');
    expect(exercises).toEqual([]);
  });
});

// --- Workout plan share round trip (med-uo64.4) ---------------------------
// The coverage sweep above only proves the two share ops route; this proves
// the cross-account trip through mcp_call: export on a seeded router →
// import on a FRESH router (mode:'write' + intent, like health.notes.create)
// → workouts.groups.list shows the new plan with the same name.
describe('cloud MCP workout plan share round trip', () => {
  const NOW = Date.parse('2026-07-06T12:00:00.000Z');

  function freshRouter() {
    return createApiRouter(null, {
      records: createInMemoryRecordsPort(), now: () => NOW, timeZone: 'UTC',
    });
  }

  async function seedSourceRouter() {
    const router = freshRouter();
    const group = await router('/api/workout/groups/create', 'POST', { name: 'Share Me' });
    const variant = await router('/api/workout/variants/create', 'POST', {
      group_id: group.id, name: 'Day A', rotation_order: 0,
    });
    await router('/api/workout/exercises/create', 'POST', {
      variant_id: variant.id, exercise_name: 'Bench Press', target_sets: 4,
      target_reps_min: 8, target_reps_max: 10, target_weight_kg: 60, order_index: 0,
      progression_rule: { type: 'double', increment_kg: 2.5 }, training_goal: 'strength',
    });
    await router('/api/workout/exercises/create', 'POST', {
      variant_id: variant.id, exercise_name: 'Overhead Press', target_sets: 3,
      target_reps_min: 8, order_index: 1,
    });
    return { router, groupID: group.id };
  }

  it('exports on a seeded router and imports on a fresh one under the same name', async () => {
    const { router: sourceRouter, groupID } = await seedSourceRouter();
    const source = createDispatcher({ router: sourceRouter, now: () => NOW });

    const exported = await handleRequest(source, {
      jsonrpc: '2.0', id: 1, method: 'mcp_call',
      params: { op: 'workouts.plans.export', params: { id: groupID } },
    });
    expect(exported.error).toBeUndefined();
    expect(exported.result.result).toMatchObject({ v: 1, plan: { name: 'Share Me' } });
    expect(exported.result.result.plan.days).toHaveLength(1);

    // Fresh router over an empty store — the cross-account case.
    const target = createDispatcher({ router: freshRouter(), now: () => NOW });
    const imported = await handleRequest(target, {
      jsonrpc: '2.0', id: 2, method: 'mcp_call',
      params: {
        op: 'workouts.plans.import',
        mode: 'write',
        intent: 'import the shared plan the user was sent',
        params: JSON.parse(JSON.stringify(exported.result.result)),
      },
    });
    expect(imported.error).toBeUndefined();
    expect(imported.result.result).toMatchObject({
      name: 'Share Me', days: 1, exercises: 2, exercises_created: 2, exercises_matched: 0,
    });

    const listed = await handleRequest(target, {
      jsonrpc: '2.0', id: 3, method: 'mcp_call',
      params: { op: 'workouts.groups.list', params: {} },
    });
    expect(listed.error).toBeUndefined();
    expect(listed.result.result.map((g) => g.name)).toEqual(['Share Me']);
  });

  // The catalog promises import ALWAYS creates a new plan and suffixes on
  // collision — the second import of the same token must land as "Share Me (2)".
  it('suffixes the name when the same token is imported twice', async () => {
    const { router: sourceRouter, groupID } = await seedSourceRouter();
    const source = createDispatcher({ router: sourceRouter, now: () => NOW });
    const exported = await handleRequest(source, {
      jsonrpc: '2.0', id: 1, method: 'mcp_call',
      params: { op: 'workouts.plans.export', params: { id: groupID } },
    });
    expect(exported.error).toBeUndefined();
    const token = JSON.parse(JSON.stringify(exported.result.result));

    const target = createDispatcher({ router: freshRouter(), now: () => NOW });
    const importOnce = (id) => handleRequest(target, {
      jsonrpc: '2.0', id, method: 'mcp_call',
      params: {
        op: 'workouts.plans.import',
        mode: 'write',
        intent: 'import the shared plan the user was sent',
        params: JSON.parse(JSON.stringify(token)),
      },
    });
    const first = await importOnce(2);
    expect(first.error).toBeUndefined();
    expect(first.result.result).toMatchObject({ name: 'Share Me' });
    const second = await importOnce(3);
    expect(second.error).toBeUndefined();
    expect(second.result.result).toMatchObject({
      name: 'Share Me (2)', exercises: 2, exercises_created: 0, exercises_matched: 2,
    });
  });
});

// --- Equipment inventory round trip (med-niix.4) --------------------------
// The coverage sweep only proves the four equipment ops route; this proves
// the write path end to end through mcp_call: create -> list (min_step_kg
// readable) -> update (full replacement via :id path_params) -> delete.
describe('cloud MCP workouts.equipment round trip', () => {
  const NOW = Date.parse('2026-07-06T12:00:00.000Z');

  function equipmentDispatcher() {
    const router = createApiRouter(null, {
      records: createInMemoryRecordsPort(), now: () => NOW, timeZone: 'UTC',
    });
    return createDispatcher({ router, now: () => NOW });
  }

  const call = (dispatcher, id, op, extra = {}) => handleRequest(dispatcher, {
    jsonrpc: '2.0', id, method: 'mcp_call', params: { operation_id: op, ...extra },
  });
  const write = { mode: 'write', intent: 'track the home-gym inventory' };

  it('creates, lists, updates, and deletes an implement through mcp_call', async () => {
    const dispatcher = equipmentDispatcher();

    const created = await call(dispatcher, 1, 'workouts.equipment.create', {
      ...write,
      params: {
        kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16], implement: 'dumbbell',
      },
    });
    expect(created.error).toBeUndefined();
    expect(created.result.result).toMatchObject({
      name: 'Hex DBs', loads_kg: [10, 12, 14, 16], min_step_kg: 2, max_kg: 16,
      implement: 'dumbbell',
    });
    const itemID = created.result.result.id;

    const listed = await call(dispatcher, 2, 'workouts.equipment.list', { params: {} });
    expect(listed.error).toBeUndefined();
    expect(listed.result.result).toHaveLength(1);
    expect(listed.result.result[0].min_step_kg).toBe(2);

    const updated = await call(dispatcher, 3, 'workouts.equipment.update', {
      ...write,
      path_params: { id: String(itemID) },
      params: { kind: 'fixed', name: 'Hex DBs v2', loads_kg: [10, 12] },
    });
    expect(updated.error).toBeUndefined();
    expect(updated.result.result).toBe(true);

    const relisted = await call(dispatcher, 4, 'workouts.equipment.list', { params: {} });
    expect(relisted.error).toBeUndefined();
    // The update above omitted implement: the stored label survives (preserve on omit).
    expect(relisted.result.result[0]).toMatchObject({ name: 'Hex DBs v2', max_kg: 12, implement: 'dumbbell' });

    const deleted = await call(dispatcher, 5, 'workouts.equipment.delete', {
      ...write,
      path_params: { id: String(itemID) },
    });
    expect(deleted.error).toBeUndefined();
    expect(deleted.result.result).toBe(true);

    const empty = await call(dispatcher, 6, 'workouts.equipment.list', { params: {} });
    expect(empty.error).toBeUndefined();
    expect(empty.result.result).toEqual([]);
  });

  // A write missing a required field blocks before dispatch (mirrors
  // call.go:128); an unknown :id is a domain no-op answering true.
  it('blocks a create missing kind and no-ops a delete of an unknown id', async () => {
    const dispatcher = equipmentDispatcher();

    const missing = await call(dispatcher, 1, 'workouts.equipment.create', {
      ...write,
      params: { name: 'Nameless' },
    });
    expect(missing.result).toBeUndefined();
    expect(missing.error.code).toBe(-32602);
    expect(missing.error.message).toContain('body.kind');

    const noOp = await call(dispatcher, 2, 'workouts.equipment.delete', {
      ...write,
      path_params: { id: '999999' },
    });
    expect(noOp.error).toBeUndefined();
    expect(noOp.result.result).toBe(true);
  });
});

// --- ResponseExample shape conformance (med-csu.3, Task 5) ----------------
// The registry's ResponseExample is the shape both surfaces advertise to an
// agent. The coverage sweep above only proves an op *reaches* a domain module;
// this proves what comes back looks like what mcp_help promised. Records are
// seeded through the router's own write ops — an all-empty sweep would assert
// nothing about element shape.

describe('cloud MCP response_example conformance', () => {
  const NOW = Date.parse('2026-07-06T12:00:00.000Z');

  // Ops whose reads must come back non-empty: if a fixture stops landing, the
  // key checks below silently degrade to "is an array" and prove nothing.
  const MUST_BE_NON_EMPTY = [
    'health.bp.list', 'health.weight.list', 'health.notes.list', 'food.log.list',
    'food.products.list', 'food.products.search', 'health.weight.goal.history.list',
    'health.sleep.list', 'medications.list', 'medications.history',
    'medications.restocks.list', 'workouts.groups.list', 'workouts.variants.list',
    'workouts.exercises.list', 'workouts.exercise_library.list', 'workouts.miband.list',
    'workouts.sessions.list', 'workouts.equipment.list', 'workouts.locations.list',
    'trackers.list', 'trackers.history',
  ];

  async function seedFixtures(dispatcher) {
    const w = async (op, input, pathParams = {}) => {
      const res = await handleRequest(dispatcher, {
        jsonrpc: '2.0',
        id: 1,
        method: 'mcp_call',
        params: {
          operation_id: op,
          params: input,
          path_params: pathParams,
          mode: 'write',
          intent: 'seed the conformance fixture',
        },
      });
      expect(res.error, `${op}: ${res.error && res.error.message}`).toBeUndefined();
      return res.result.result;
    };

    // Every optional field the examples advertise is filled in: the Go handlers
    // mark them `omitempty`, so a sparse fixture would let a domain module that
    // never emits them at all pass the key check.
    await w('health.bp.create', {
      measured_at: '2026-07-06T08:00:00.000Z',
      systolic: 122,
      diastolic: 79,
      pulse: 61,
      site: 'left arm',
      position: 'sitting',
      notes: 'after coffee',
      tag: 'MORNING',
    });
    await w('health.weight.create', {
      measured_at: '2026-07-06T07:00:00.000Z', weight: 78.4, body_fat: 18.2, muscle_mass: 34.1, notes: 'post-run',
    });
    await w('health.notes.create', { content: 'slept well', tag: 'SLEEP' });
    await w('food.targets.set', {
      calories: 2200, carbs: 250, protein: 140, fat: 70,
    });
    await w('food.log.create', {
      name: 'oatmeal', eaten_at: '2026-07-06T08:30:00.000Z', weight: 100, calories: 370, carbs: 60, protein: 13, fat: 7,
    });

    // 13:00 today, inside nextIntake's 12h forecast window from the fixed clock.
    const med = await w('medications.create', {
      name: 'Mounjaro', dosage: '5 mg', schedule: JSON.stringify({ type: 'daily', times: ['13:00', '20:00'] }), inventory_count: 4,
    });
    // med-cb7i: the MCP create keeps the schedule it is given (not as_needed).
    const created = (await w('medications.list', {})).find((m) => m.id === med.id);
    expect(JSON.parse(created.schedule)).toEqual({ type: 'daily', times: ['13:00', '20:00'] });
    const medID = med.id;
    await w('medications.restock', { quantity: 30, note: 'Pharmacy refill' }, { id: String(medID) });
    await w('medications.log_past', { medication_id: medID, taken_at: '2026-07-05T20:00:00.000Z', extra: true });

    const group = await w('workouts.groups.create', { name: 'Home Workout', description: 'Bodyweight rotation' });
    // sessions.next scans active groups for a weekday + time match, so the
    // group needs a schedule before it can name a next session.
    await w('workouts.groups.update', {
      id: group.id,
      name: 'Home Workout',
      description: 'Bodyweight rotation',
      is_rotating: true,
      days_of_week: '[0,1,2,3,4,5,6]',
      scheduled_time: '18:00',
      notification_advance_minutes: 15,
      active: true,
    });
    const variant = await w('workouts.variants.create', {
      group_id: group.id, name: 'Push Day', description: 'chest and triceps', rotation_order: 1,
    });
    await w('workouts.exercises.create', {
      variant_id: variant.id,
      exercise_name: 'Bench Press',
      target_sets: 4,
      target_reps_min: 6,
      target_reps_max: 8,
      target_weight_kg: 65,
      order_index: 0,
      // The create op's body schema advertises both (med-qj4.8); seeding them
      // here is what lets the exercises.list conformance check see the shape.
      progression_rule: { type: 'linear', increment_kg: 2.5 },
      training_goal: 'strength',
    });
    // Creating the "Bench Press" plan exercise above now also promotes a
    // notes-less "Bench Press" library entry (med-spp). exercise_library.list is
    // sorted by name and the response_example shape check inspects the first
    // element, so this fully-populated anchor is named to sort before the
    // promoted plan exercises — keep its name alphabetically first.
    await w('workouts.exercise_library.create', {
      name: 'Barbell Curl', default_sets: 3, default_reps_min: 8, default_reps_max: 12, default_weight_kg: 5, notes: 'weighted',
    });
    // A duplicate pair for workouts.exercise_library.merge (med-l5yr.3).
    const swings = await w('workouts.exercise_library.create', { name: 'Kettlebell Swings', default_sets: 3, default_reps_min: 15 });
    const swingsDup = await w('workouts.exercise_library.create', { name: 'Swings', default_sets: 3, default_reps_min: 15 });
    await w('workouts.rotation.initialize', { group_id: group.id, starting_variant_id: variant.id });
    const session = await w('workouts.sessions.schedule', {
      scheduled_date: '2026-07-07',
      scheduled_time: '18:00',
      exercises: [{ exercise_name: 'Bench Press', target_sets: 4, target_reps_min: 6 }],
    });

    const equipment = await w('workouts.equipment.create', {
      kind: 'fixed', name: 'Hex DBs', loads_kg: [10, 12, 14, 16], implement: 'dumbbell', location_id: 1,
    });

    return {
      medID, groupID: group.id, variantID: variant.id, sessionID: session.session.id,
      equipmentID: equipment.id, swingsID: swings.id, swingsDupID: swingsDup.id,
    };
  }

  // Per-op inputs for the reads that need one; everything else runs bare.
  function inputsFor(op, ids) {
    switch (op.id) {
      case 'workouts.variants.list': return { params: { group_id: ids.groupID } };
      case 'workouts.exercises.list': return { params: { variant_id: ids.variantID } };
      case 'workouts.sessions.details': return { params: { id: ids.sessionID } };
      case 'workouts.plans.export': return { params: { id: ids.groupID } };
      // A write op missing a required field is blocked before dispatch, so
      // the sweep must send a whole valid token (splitInput routes v/plan to
      // the POST body via body_schema). 'Barbell Curl' is seeded by
      // seedFixtures, so it lands as a library match.
      case 'workouts.plans.import': return {
        params: {
          v: 1,
          plan: {
            name: 'Conformance Import',
            days: [{
              name: 'Day',
              exercises: [{ name: 'Barbell Curl', sets: 3, reps_min: 8, order_index: 0 }],
            }],
            library: [],
          },
        },
      };
      // The seeded 'oatmeal' in plural (med-5jq.3): links it, carries matched.
      case 'food.log.create': return {
        params: { name: 'oatmeals', eaten_at: '2026-07-06T09:00:00.000Z', weight: 50, calories: 185, carbs: 30, protein: 6, fat: 3 },
      };
      case 'workouts.equipment.create': return {
        params: { kind: 'fixed', name: 'Conformance Kettlebell', loads_kg: [16, 24] },
      };
      case 'workouts.equipment.update': return {
        params: { kind: 'fixed', name: 'Hex DBs v2', loads_kg: [10, 12] },
        path_params: { id: String(ids.equipmentID) },
      };
      case 'workouts.equipment.delete': return { path_params: { id: String(ids.equipmentID) } };
      case 'workouts.locations.set_active': return { params: { location_id: 1 } };
      // Location 1 is seeded straight onto the records port (seedRecordsPort).
      case 'workouts.locations.export': return { path_params: { id: '1' } };
      case 'workouts.locations.import': return {
        params: {
          v: 1,
          location: {
            name: 'Partner Gym',
            equipment: [{ name: 'Hex DBs', kind: 'fixed', loads_kg: [10, 12] }],
          },
        },
      };
      case 'workouts.rotation.state': return { params: { group_id: ids.groupID } };
      case 'workouts.exercise_library.merge': return { params: { id: ids.swingsDupID, into_id: ids.swingsID } };
      case 'medications.restocks.list': return { path_params: { id: String(ids.medID) } };
      case 'medications.update': return { path_params: { id: ids.medID }, params: { dosage: '7.5 mg' } };
      // Tomorrow's 20:00 dose.
      case 'medications.intake.delete': return { params: { intake_ids: [`intake-${ids.medID}-${Date.parse('2026-07-07T20:00:00.000Z') / 1000}`] } };
      // Now, an hour before the seeded 13:00 dose, still open: carries open_planned_dose (med-qwkt).
      case 'medications.log_past': return { params: { medication_id: ids.medID, taken_at: '2026-07-06T12:00:00.000Z', extra: true } };
      case 'trackers.history': return { params: { days: 2 }, path_params: { id: ids.trackerID } };
      case 'food.products.search': return { params: { q: 'oat' } };
      case 'medications.intake.update': return { params: { updates: [] } };
      // An unknown occId is a per-id failure, not an error — the envelope
      // shape is what is checked.
      case 'medications.doses.act': return { params: { action: 'take', occ_ids: ['intake-none-0'] } };
      default: return {};
    }
  }

  function parseExample(op) {
    return typeof op.response_example === 'string' ? JSON.parse(op.response_example) : op.response_example;
  }

  const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // Returns a mismatch string, or '' when the shapes agree. Scalar
  // examples (the equipment update/delete literal true) match by equality -
  // only object/array examples carry indexable shape.
  function compareShape(example, actual) {
    if (!isPlainObject(example) && !Array.isArray(example)) {
      return Object.is(example, actual) ? '' : `expected ${JSON.stringify(example)}, got ${JSON.stringify(actual)}`;
    }
    if (Array.isArray(example)) {
      if (!Array.isArray(actual)) return `expected an array, got ${actual === null ? 'null' : typeof actual}`;
      if (!example.length || !actual.length) return '';
      // A scalar-element example must not stand in for an object-element
      // response (and vice versa) — that mismatch is exactly what agents
      // index into, so it has to fail rather than short-circuit.
      if (isPlainObject(example[0]) !== isPlainObject(actual[0])) {
        return `element expected ${isPlainObject(example[0]) ? 'an object' : typeof example[0]}, got ${isPlainObject(actual[0]) ? 'an object' : typeof actual[0]}`;
      }
      return missingKeys(example[0], actual[0], 'element');
    }
    if (!isPlainObject(actual)) return `expected an object, got ${actual === null ? 'null' : typeof actual}`;
    return missingKeys(example, actual, 'top level');
  }

  function missingKeys(example, actual, where) {
    if (!isPlainObject(example) || !isPlainObject(actual)) return '';
    const missing = Object.keys(example).filter((k) => !(k in actual));
    return missing.length ? `${where} missing ${missing.join(', ')}` : '';
  }

  // Sleep and Mi Band have no catalogued write op (the bands upload them), and
  // the BP goal has no cloud route at all — only the read is catalogued. Those
  // three are seeded straight onto the records port the router reads.
  function seedRecordsPort() {
    return createInMemoryRecordsPort({
      bpgoal: [{ recordId: 'bpgoal', target_systolic: 120, target_diastolic: 80 }],
      // Gym create is UI-only (no catalogued write); the equipment fixture
      // binds to it so equipment.list carries location_id.
      location: [{
        recordId: 'location-1', id: 1, name: 'Home', created_at: '2026-07-06T12:00:00.000Z', updated_at: '2026-07-06T12:00:00.000Z',
      }],
      sleep: [{
        recordId: 305,
        start_time: '2026-07-05T23:10:00.000Z',
        end_time: '2026-07-06T06:40:00.000Z',
        day: '2026-07-06',
        light_minutes: 240,
        deep_minutes: 110,
        rem_minutes: 80,
        awake_minutes: 20,
        total_minutes: 450,
        turn_over_count: 12,
        heart_rate_avg: 56,
        spo2_avg: 97,
        notes: 'restless',
      }],
      // Raw HR/SpO2 day-batches + a daystats row feed the composite-analysis
      // ops' heart_rate / spo2 / steps sections (health.analyze_cardiovascular /
      // health.analyze_fitness), so their response_example keys come back present.
      hrsample: [{
        recordId: 'hrsample-2026-07-06',
        samples: [
          { date_time: '2026-07-06T06:00:00.000Z', value: 58 },
          { date_time: '2026-07-06T07:00:00.000Z', value: 72 },
        ],
      }],
      spo2sample: [{
        recordId: 'spo2sample-2026-07-06',
        samples: [{ date_time: '2026-07-06T06:00:00.000Z', value: 97 }],
      }],
      daystats: [{
        recordId: 'daystats-2026-07-06', day: '2026-07-06', steps: 8421, calories: 2100, distance: 6300,
      }],
      miband: [{
        recordId: 'miband-88',
        id: 88,
        activity_type: 1,
        activity_name: 'Outdoor Running',
        source_start_ms: NOW - 3600_000,
        source_end_ms: NOW - 1200_000,
        tz_offset: 0,
        duration_sec: 2400,
        distance_m: 5200,
        steps: 5400,
        calories: 320,
        heart_rate_avg: 148,
        spo2_avg: 97,
        source: 'miband',
      }],
    });
  }

  it('returns the shape mcp_help advertises for every op carrying a response_example', async () => {
    allowConsoleNoise();
    const now = () => NOW;
    const records = seedRecordsPort();
    const router = createApiRouter(null, { records, now, timeZone: 'UTC' });
    const dispatcher = createDispatcher({ router, now });

    // The weight goal has no catalogued write; post it through the same router.
    await router('/api/weight/goal', 'POST', { target_weight: 75, set_at: '2026-07-01T08:00:00.000Z' });
    // Height is Settings-only (no catalogued write); with it the weight summary
    // carries height_cm / bmi / bmi_band like its example (med-a6fb.3).
    await router('/api/settings/body', 'PATCH', { height_cm: 180 });

    const ids = await seedFixtures(dispatcher);
    // Tracker create is UI-only (no catalogued write); log goes through the op.
    ids.trackerID = (await router('/api/trackers', 'POST', {
      name: 'Water', emoji: '💧', kind: 'count', unit: 'glass', target: { op: 'atLeast', value: 8, period: 'day' }, reminder: { time: '20:00' },
    })).id;

    const mismatches = [];
    const empty = [];
    for (const op of CATALOG.filter((o) => o.response_example !== undefined)) {
      const { params = {}, path_params: pathParams = {} } = inputsFor(op, ids);
      const request = { operation_id: op.id, params, path_params: pathParams };
      if (op.risk === 'write') { request.mode = 'write'; request.intent = 'conformance check'; }
      const response = await handleRequest(dispatcher, {
        jsonrpc: '2.0', id: 1, method: 'mcp_call', params: request,
      });
      if (response.error) { mismatches.push(`${op.id}: errored — ${response.error.message}`); continue; }
      const actual = response.result.result;
      if (Array.isArray(actual) && !actual.length) empty.push(op.id);
      const mismatch = compareShape(parseExample(op), actual);
      if (mismatch) mismatches.push(`${op.id}: ${mismatch}`);
    }

    expect(mismatches, `ops whose result disagrees with the registry response_example:\n  ${mismatches.join('\n  ')}`).toEqual([]);
    // A read that came back empty checked nothing about its element shape.
    expect(
      MUST_BE_NON_EMPTY.filter((id) => empty.includes(id)),
      'seeded reads that still returned an empty array — the fixture stopped landing',
    ).toEqual([]);
  });
});
