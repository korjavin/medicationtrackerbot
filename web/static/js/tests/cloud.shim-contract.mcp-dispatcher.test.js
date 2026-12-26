// Plan 2026-07-06 cloud-voice, Task 2 — the in-tab MCP dispatcher
// (createDispatcher from web/cloud/js/mcp-responder.js) published as
// window.CloudMCPDispatcher by apishim.js over the same bp/weight/notes
// domain instances the shim serves. This is the seam the voice clientTools
// (Task 3) dispatch into directly — no relay/crypto — so the contract is:
// handle('mcp_call', {op}) returns wire-shaped domain JSON, handle('mcp_help')
// returns the catalog + usage protocol.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter } from '../../../cloud/js/apishim.js';
import { CATALOG, createDispatcher, handleRequest } from '../../../cloud/js/mcp-responder.js';
import { createRemindersDomain } from '../../../domain/reminders.js';
import { loadCloudShimFrontendEnv } from './helpers/cloud-shim-harness.js';

function daysAgo(n) {
    return new Date(Date.now() - n * 86400000).toISOString();
}

describe('cloud shim contract — in-tab MCP dispatcher (window.CloudMCPDispatcher)', () => {
    let env;

    beforeEach(() => {
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                // Relative to the wall clock, not fixed dates: health.bp.list
                // defaults to a 30-day window, so hard-coded timestamps silently
                // aged out of it and the assertion below started failing on every
                // branch a month after they were written.
                bp: [
                    { recordId: 'bp-1', clientTs: 2, deleted: false, measured_at: daysAgo(1), systolic: 120, diastolic: 80 },
                    { recordId: 'bp-2', clientTs: 1, deleted: false, measured_at: daysAgo(2), systolic: 130, diastolic: 85 },
                ],
            },
        });
        env.window.__MEDTRACKER_CLOUD__ = true;
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('mcp_call bp.list returns the vault readings over the in-memory records port', async () => {
        const resp = await env.window.CloudMCPDispatcher.handle('mcp_call', { op: 'health.bp.list', params: {} });
        // Bot mode's CallResponse envelope wraps the payload, always.
        expect(resp).toMatchObject({ status: 'ok', api_calls: 1 });
        const result = resp.result;
        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBe(2);
        // Newest first — same wire shape the /api/bp GET route returns.
        expect(result[0].systolic).toBe(120);
        expect(result[0].diastolic).toBe(80);
    });

    it('mcp_help returns the catalog + usage_protocol', async () => {
        const help = await env.window.CloudMCPDispatcher.handle('mcp_help', {});
        expect(Array.isArray(help.compact_operations)).toBe(true);
        expect(help.compact_operations.map((op) => op.id)).toContain('health.bp.list');
        expect(typeof help.usage_protocol).toBe('string');
        expect(help.usage_protocol.length).toBeGreaterThan(0);
    });

    it('unknown op throws a did-you-mean error (never dispatches a bogus result)', async () => {
        await expect(env.window.CloudMCPDispatcher.handle('mcp_call', { op: 'health.bp.lst', params: {} }))
            .rejects.toThrow(/unknown operation.*did you mean.*health\.bp\.list/i);
    });
});

// bd med-xdze: a dose of a planned medicine is that planned dose, or an extra
// one only on the person's word. A refusal stores nothing.
describe.each(['voice', 'MCP'])('an assistant logs a dose of a planned medicine (%s)', (channel) => {
    const at = (h, m = 0) => Date.UTC(2026, 6, 6, h, m);
    const iso = (ms) => new Date(ms).toISOString();
    const PLANNED = `intake-1-${at(11) / 1000}`;
    const med = (recordId, name, schedule) => ({
        recordId, name, dosage: '10mg', schedule: JSON.stringify(schedule), inventory_count: 10, created_at: iso(at(0) - 30 * 86400000), clientTs: 1, deleted: false,
    });
    let nowMs;
    const now = () => nowMs;
    let env;
    let dispatcher;

    beforeEach(() => {
        nowMs = at(12, 30);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('{}'))); // the relay's re-fire cancel
        env = loadCloudShimFrontendEnv({
            now, timeZone: 'UTC',
            seedRecords: {
                medication: [med(1, 'Lisinopril', { type: 'daily', times: ['11:00'] }), med(2, 'Ibuprofen', { type: 'as_needed' })],
                ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(at(0)) }],
            },
        });
        // The relay's responder builds exactly this (createResponder).
        dispatcher = channel === 'voice' ? env.window.CloudMCPDispatcher : createDispatcher({
            router: createApiRouter(null, { records: env.records, via: 'mcp', now, timeZone: 'UTC' }), now,
        });
    });
    afterEach(() => { env.cleanup(); vi.unstubAllGlobals(); });

    const call = (op, params) => handleRequest(dispatcher, { jsonrpc: '2.0', id: 1, method: 'mcp_call', params: { op, mode: 'write', intent: 'the person said so', params } });
    const intakes = async () => (await env.records.list('intake')).map((i) => [i.recordId, i.status, i.taken_at]);
    const stock = async () => (await call('medications.list', {})).result.result.find((m) => m.id === 1).inventory_count;
    const remindersDue = async () => {
        const [medications, rows] = await Promise.all([env.records.list('medication'), env.records.list('intake')]);
        const { buildDueSlots } = createRemindersDomain({ records: env.records, now, timeZone: 'UTC' });
        return (await buildDueSlots({ medications, intakes: rows })).length;
    };
    const dose = { medication_id: 1, taken_at: iso(at(12)) };
    async function expectRefused(more = {}) {
        const { error, result } = await call('medications.log_past', { ...dose, ...more });
        expect(result).toBeUndefined();
        expect(error).toMatchObject({ code: -32602, data: { domain_code: 'planned_medicine' } });
        expect(error.message).toMatch(/^Nothing was saved by this call/);
        expect(error.message).toContain('find it with medications.doses.list, with from/to around that time, and call medications.doses.act with action "take", its occId in occ_ids and the same taken_at');
        expect(error.message).toContain('medications.log_past again with "extra": true');
    }

    // bd med-f840: only the fields that are sent change.
    describe('an assistant changes one field of a medicine', () => {
        const DAY = 86400000;
        const FULL = { archived: true, supplement: true, start_date: iso(at(0) - 9 * DAY), end_date: iso(at(0) + 9 * DAY), pack_size: 28, tz_shift_policy: 'strict' };
        const stored = async () => (await env.records.list('medication')).find((m) => m.recordId === 1);
        const update = (params) => handleRequest(dispatcher, { jsonrpc: '2.0', id: 1, method: 'mcp_call', params: { op: 'medications.update', mode: 'write', intent: 'the person said so', path_params: { id: 1 }, params } });
        const change = async (params) => {
            const { result, error } = await update(params);
            expect(error).toBeUndefined();
            return result.result;
        };
        let before;
        beforeEach(async () => {
            before = { ...await stored(), ...FULL, clientTs: 2 };
            await env.records.put('medication', before);
        });

        it('a new dosage keeps the dates, the archive, the time-zone policy and the stock, and the answer names it', async () => {
            const answer = await change({ dosage: '20mg' });
            expect(await stored()).toMatchObject({ ...before, clientTs: nowMs, dosage: '20mg' });
            expect(answer).toEqual({ status: 'updated', changed: [{ field: 'dosage', old: '10mg', new: '20mg' }], inventory_count: 10 });
        });

        // What real models sent in 5 of 44 conversations: it ended the stock tracking.
        it('every field but inventory_count: the stock is still counted', async () => {
            const { name, schedule, archived, supplement, start_date, end_date, pack_size, tz_shift_policy } = before;
            const answer = await change({ id: 1, name, dosage: '20mg', schedule, archived, supplement, start_date, end_date, pack_size, tz_shift_policy });
            expect(await stored()).toMatchObject({ ...before, clientTs: nowMs, dosage: '20mg' });
            expect(answer).toEqual({ status: 'updated', changed: [{ field: 'dosage', old: '10mg', new: '20mg' }], inventory_count: 10 });
        });

        it('a new box for an archived medicine adds to its stock and leaves it archived', async () => {
            const { result } = await handleRequest(dispatcher, { jsonrpc: '2.0', id: 1, method: 'mcp_call', params: { op: 'medications.restock', mode: 'write', intent: 'a new box', path_params: { id: 1 }, params: { quantity: 30 } } });
            expect(result.result).toEqual({ status: 'restocked', quantity_added: 30, inventory_count: 40 });
            expect(await stored()).toMatchObject({ ...before, clientTs: expect.any(Number), inventory_count: 40 });
        });

        it('null clears the dates, the pack size and the stock tracking, and nothing else', async () => {
            expect((await change({ start_date: null, end_date: null, pack_size: null, inventory_count: null })).changed).toEqual([
                { field: 'start_date', old: FULL.start_date, new: null },
                { field: 'end_date', old: FULL.end_date, new: null },
                { field: 'inventory_count', old: 10, new: null },
                { field: 'pack_size', old: 28, new: null },
            ]);
            expect(await stored()).toMatchObject({ ...before, clientTs: nowMs, start_date: null, end_date: null, pack_size: null, inventory_count: null });
        });

        // bd med-6479: an assistant that fills the fields it does not use.
        it('an empty text in every other field changes none of them', async () => {
            const { recordId, clientTs, deleted, created_at, dosage, ...others } = before;
            const answer = await change({ ...Object.fromEntries(Object.keys(others).map((field) => [field, ''])), dosage: '20mg' });
            expect(answer).toEqual({ status: 'updated', changed: [{ field: 'dosage', old: '10mg', new: '20mg' }], inventory_count: 10 });
            expect(await stored()).toMatchObject({ ...before, clientTs: nowMs, dosage: '20mg' });
        });

        it.each([[{ type: 'daily', times: ['08:00'] }], [['08:00']], [0], [null]])('a new medicine with a schedule that is not a string is refused: %j', async (schedule) => {
            const medicines = await env.records.list('medication');
            const { error } = await call('medications.create', { name: 'Metformin', dosage: '1g', schedule });
            expect(error?.message).toContain('Nothing was saved: schedule must be a JSON-encoded string');
            expect(await env.records.list('medication')).toEqual(medicines);
        });

        // bd med-8tj5: a schedule the planner cannot use was stored and never rang,
        // or rang at another time ("25:00" at 01:00).
        const json = (type, times, days) => JSON.stringify({ type, times, days });
        // In a loop: a page per example is more than the test worker's memory holds.
        const UNPLANNABLE = [
            '', '08:00,20:00', '08:00, 20:00', 'daily at 9', '9am', '25:00', '24:00', '09:60', '09:0x', '0x:10', '-1:00', ' 9:00', '09:00:30',
            'null', '5', '[]', '"09:00"', '{}',
            '{"times":["09:00"]}', json('Daily', ['09:00']), json('monthly', ['09:00']), json('monthly', ['09:00'], [1]),
            json('daily'), json('daily', []), json('daily', '09:00'), json('daily', [900]),
            ...['9am', '', '25:00', '09:0x', '09.30', '08:00, 20:00', '09:00:30'].map((t) => json('daily', ['08:00', t])),
            ...[['09:00'], '09:00', 900, { length: 0 }].map((times) => json('as_needed', times)), json('as_needed', [], ['Mon']),
            json('daily', ['09:00'], [1, 4]), json('daily', ['09:00'], 'Mon'),
            json('weekly', ['09:00']), json('weekly', ['09:00'], []), json('weekly', [], [1]), json('weekly', ['09:00', '9pm'], [1]),
            ...['Mon', '1', 7, -1, 1.5, null].map((d) => json('weekly', ['09:00'], [1, d])),
        ];
        it('a schedule the app cannot plan is refused, new or changed, and nothing is stored', async () => {
            const rows = () => Promise.all(['medication', 'medsched', 'stock'].map((type) => env.records.list(type)));
            const was = await rows();
            for (const schedule of UNPLANNABLE) {
                const refused = [await call('medications.create', { name: 'Metformin', dosage: '1g', schedule })];
                if (schedule) refused.push(await update({ dosage: '20mg', schedule })); // '' is left out
                for (const { error, result } of refused) {
                    expect(result, schedule).toBeUndefined();
                    expect(error.message, schedule).toMatch(/^Nothing was saved: schedule must be a JSON-encoded string/);
                    expect(error.message).toContain('{"type":"daily","times":["09:00","21:00"]}');
                    expect(error.message).toContain('{"type":"weekly","days":[1,4],"times":["09:00"]}');
                }
                expect(await rows(), schedule).toEqual(was);
            }
        });

        it.each([
            ['9:00', '09:00'], ['09:00:00', '09:00'], ['09:00', '09:00'],
            [json('daily', ['9:00', '21:00:00']), json('daily', ['09:00', '21:00'])],
            [json('daily', ['09:00'], [0, 1, 2, 3, 4, 5, 6]), json('daily', ['09:00'], [0, 1, 2, 3, 4, 5, 6])],
            [json('weekly', ['9:00'], [2]), json('weekly', ['09:00'], [2])],
            ['{ "type": "daily", "times": ["09:00"] }', '{ "type": "daily", "times": ["09:00"] }'],
        ])('a clear time is stored as HH:MM and planned, new or changed: %s', async (schedule, text) => {
            const { result: { result: { id } } } = await call('medications.create', { name: 'Metformin', dosage: '1g', schedule });
            await change({ schedule, archived: false });
            const list = await env.records.list('medication');
            expect([id, 1].map((m) => list.find((r) => r.recordId === m).schedule)).toEqual([text, text]);
            const morning = { from: iso(at(33)), to: iso(at(33)) }; // Tuesday 09:00
            const planned = (await call('medications.doses.list', morning)).result.result;
            expect(planned.map((d) => d.medId).sort()).toEqual([1, id]);
        });

        // Archive, "Stop tracking" and the editor send every field.
        it.each(['', '08:00, 20:00', '9:00', json('daily', ['25:00']), json('weekly', ['09:00'], ['Mon'])])('the stored schedule sent back as it is stays, whatever it is: %j', async (schedule) => {
            await env.records.put('medication', { ...before, archived: false, schedule });
            expect((await change({ schedule, archived: true })).changed).toEqual([{ field: 'archived', old: false, new: true }]);
            expect(await stored()).toMatchObject({ schedule, archived: true });
        });

        // bd med-lfmh: an empty count was tracked at 0, shown as out of stock.
        it('a new medicine: an empty text is a field left out, a count of 0 is a count', async () => {
            const add = async (dosage, more) => {
                const { result } = await call('medications.create', { name: 'Metformin', dosage, schedule: '{"type":"as_needed"}', ...more });
                const { recordId, dosage: _, sched_row: _own, ...row } = (await env.records.list('medication')).find((m) => m.recordId === result.result.id);
                return { row, audits: (await env.records.list('stock')).filter((s) => String(s.medication_id) === String(recordId)).length };
            };
            const empty = Object.fromEntries(['supplement', 'start_date', 'end_date', 'inventory_count', 'pack_size', 'tz_shift_policy', 'ema_substances'].map((field) => [field, '']));
            const plain = await add('1g', {});
            expect(plain).toMatchObject({ row: { inventory_count: null, tz_shift_policy: 'flexible' }, audits: 0 });
            expect(await add('2g', empty)).toEqual(plain);
            expect(await add('3g', { inventory_count: 0 })).toEqual({ row: { ...plain.row, inventory_count: 0 }, audits: 1 });
        });

        it('the value it already has: the answer says nothing changed', async () => {
            expect(await change({ dosage: '10mg' })).toEqual({ status: 'updated', changed: [], inventory_count: 10 });
        });
    });

    it('"I took it at 12:00" with the 11:00 dose open: that dose, once, at 12:00, and no reminder left', async () => {
        expect(await remindersDue()).toBe(1);
        await expectRefused();
        expect(await intakes()).toEqual([]);
        expect(await stock()).toBe(10);
        // What the refusal says to do.
        const day = { from: iso(at(0)), to: iso(at(12, 30)) };
        const open = (await call('medications.doses.list', day)).result.result.filter((d) => d.medId === 1 && d.state === 'due');
        expect(open.map((d) => d.occId)).toEqual([PLANNED]);
        await call('medications.doses.act', { action: 'take', occ_ids: [open[0].occId], taken_at: dose.taken_at });
        expect(await intakes()).toEqual([[PLANNED, 'TAKEN', dose.taken_at]]);
        expect(await stock()).toBe(9);
        expect(await remindersDue()).toBe(0);
        await expectRefused(); // said twice: still one dose
        expect(await intakes()).toHaveLength(1);
    });

    it.each([[{ extra: false }], [{ extra: 'false' }], [{ medication_id: '1' }]])('refused as well with %j', async (more) => {
        await expectRefused(more);
        expect(await intakes()).toEqual([]);
    });

    // Two refusals in one call: the time first (bd med-ls9g), then the planned dose.
    it('"at 23:00" sent as today: still ahead, with or without extra; as yesterday it is asked about, and stored with extra', async () => {
        for (const extra of [{}, { extra: true }]) {
            const { error } = await call('medications.log_past', { ...dose, taken_at: 'today 23:00', ...extra });
            expect(error.message).toMatch(/nothing was stored: taken_at is still ahead/);
        }
        await expectRefused({ taken_at: 'yesterday 23:00' });
        expect(await intakes()).toEqual([]);
        await call('medications.log_past', { ...dose, taken_at: 'yesterday 23:00', extra: true });
        expect(await intakes()).toEqual([[expect.stringMatching(/^intake-manual-/), 'TAKEN', iso(at(-1))]]);
    });

    it('only log_past is asked about: another call that names the medicine goes through', async () => {
        const res = await call('medications.confirm_schedule', { scheduled_at: iso(at(11)), medication_ids: [1], medication_id: 1 });
        expect(res.error).toBeUndefined();
        expect((await intakes()).map(([id, status]) => [id, status])).toEqual([[PLANNED, 'TAKEN']]);
    });

    it('a deleted medicine is not found, not "has planned doses"', async () => {
        await env.records.put('medication', { ...med(1, 'Lisinopril', { type: 'daily', times: ['11:00'] }), clientTs: 2, deleted: true });
        const { error } = await call('medications.log_past', dose);
        expect(error.message).toBe('medication not found');
        expect(await intakes()).toEqual([]);
    });

    it('an extra dose on the person\'s word, and an as-needed medicine, are stored once', async () => {
        for (const params of [{ ...dose, extra: true }, { ...dose, medication_id: 2 }]) {
            expect((await call('medications.log_past', params)).result.status).toBe('ok');
        }
        expect(await intakes()).toEqual([1, 2].map(() => [expect.stringMatching(/^intake-manual-/), 'TAKEN', dose.taken_at]));
    });

    // bd med-e8y6: planned at 08:00 and 20:00, noon unless a test says otherwise.
    describe('a planned dose that is still ahead', () => {
        const [MORNING, EVENING] = [8, 20].map((h) => `intake-1-${at(h) / 1000}`);
        const plan = (id, name, ...times) => env.records.put('medication', { ...med(id, name, { type: 'daily', times }), clientTs: 2 });
        const taken = async () => (await intakes()).filter(([, status]) => status === 'TAKEN').map(([id]) => id).sort();
        const take = (id, more = {}) => call('medications.doses.act', { action: 'take', occ_ids: [id], ...more });
        const next = (params = {}) => call('medications.trigger_next_intake', params);
        async function expectNothing(res, ...said) {
            expect(res.result).toBeUndefined();
            expect(res.error).toMatchObject({ code: -32602 });
            expect(res.error.message).toMatch(/^Nothing was stored/);
            for (const text of said) expect(res.error.message).toContain(text);
        }
        beforeEach(async () => { nowMs = at(12); await plan(1, 'Lisinopril', '08:00', '20:00'); });

        it.each([
            ['medications.doses.act', { action: 'take', occ_ids: [MORNING, EVENING] }, [MORNING, EVENING]],
            ['medications.confirm_schedule', { scheduled_at: iso(at(20)), medication_ids: [1] }, [EVENING]],
            ['medications.confirm_schedule', { intake_ids: [EVENING] }, [EVENING]],
            ['medications.intake.update', { updates: [{ id: EVENING, status: 'TAKEN' }] }, [EVENING]],
        ])('%s %j: refused as a whole, stored once with early, and the answer says so', async (op, params, doses) => {
            if (op === 'medications.intake.update') { // it needs a row: skipped by mistake
                await call('medications.doses.act', { action: 'skip', occ_ids: [EVENING] });
            }
            const before = await intakes();
            await expectNothing(await call(op, params), `${EVENING} is planned for ${iso(at(20))}`, `Due already and not taken: ${MORNING}, planned for ${iso(at(8))}`,
                'medications.log_past with "extra": true', 'repeat this call with "early": true', 'store nothing and ask');
            expect(await intakes()).toEqual(before);
            expect(await stock()).toBe(10);
            for (let i = 0; i < 2; i++) { // said twice: still one dose
                expect((await call(op, { ...params, early: true })).result.result.tell_user).toBe('✅ Lisinopril: today\'s 20:00 dose is marked as taken. You won\'t be reminded of it.\n'
                    + 'Was it an extra dose? Then open the 20:00 dose in the app, set it to Not taken, and log the extra dose.');
                expect(await taken()).toEqual([...doses].sort());
                expect(await stock()).toBe(10 - doses.length);
                if (op !== 'medications.doses.act') break;
                await take(EVENING, { action: 'undo' });
            }
        });

        it('up to an hour ahead needs no word, a minute more does', async () => {
            nowMs = at(18, 59);
            await expectNothing(await take(EVENING));
            nowMs = at(19);
            expect((await take(EVENING)).result.result.tell_user).toBeUndefined();
            expect(await taken()).toEqual([EVENING]);
        });

        it('the answer names only what is stored, and early on a due dose adds nothing', async () => {
            expect((await take(MORNING, { early: true })).result.result.tell_user).toBeUndefined();
            await call('medications.doses.act', { action: 'skip', occ_ids: [EVENING] });
            for (const id of [EVENING, `intake-1-${at(21) / 1000}`]) { // skipped; not planned at all
                const res = await take(id, { early: true });
                expect(res.result.result).toMatchObject({ updated: 0 });
                expect(res.result.result.tell_user).toBeUndefined();
            }
        });

        it('a failed look-up for the sentence does not fail a dose that is stored', async () => {
            const { list } = env.records;
            let failed = 0;
            env.records.list = async (type) => {
                if (!new Error().stack.includes('earlyTakenText')) return list(type);
                failed++;
                throw new Error('storage');
            };
            const res = await take(EVENING, { early: true });
            env.records.list = list;
            expect(failed).toBeGreaterThan(0);
            expect(await taken()).toEqual([EVENING]);
            expect(res.error).toBeUndefined();
            expect(res.result.result.tell_user).toBeUndefined();
        });

        // bd med-68au: such a dose counted as taken nowhere, and the answer said updated.
        it.each([['taken'], ['Taken'], ['foo'], ['UNTAKEN'], [undefined]])('intake.update with the status %j stores nothing, for any dose of the call', async (status) => {
            await call('medications.doses.act', { action: 'skip', occ_ids: [EVENING] });
            const before = await env.records.list('intake');
            for (const early of [{}, { early: true }]) {
                const { result, error } = await call('medications.intake.update', { updates: [{ id: MORNING, status: 'TAKEN' }, { id: EVENING, status }], ...early });
                expect(result).toBeUndefined();
                expect(error).toMatchObject({ code: -32602, message: expect.stringMatching(/^Nothing was saved by this call.*"TAKEN"/) });
            }
            expect(await env.records.list('intake')).toEqual(before);
            expect(await stock()).toBe(10);
        });

        it('intake.update stores every status the catalog names', async () => {
            const { enum: statuses } = CATALOG.find((op) => op.id === 'medications.intake.update').body_schema.properties.updates.items.properties.status;
            expect(statuses).toHaveLength(4);
            for (const status of statuses) {
                expect((await call('medications.intake.update', { updates: [{ id: MORNING, status }] })).result.result).toMatchObject({ updated: 1, failed: 0 });
            }
        });

        it('"due already" is today in the account\'s zone, also when the take is the first call', async () => {
            await env.records.put('settings', { recordId: 'settings', timezone: 'Asia/Tokyo', clientTs: 1, deleted: false });
            await env.records.put('ledgercut', { recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(at(0) - 86400_000) });
            await plan(1, 'Lisinopril', '00:30', '23:50'); // 21:00 in Tokyo; 00:30 there is 15:30 UTC the day before
            await expectNothing(await take(`intake-1-${at(14, 50) / 1000}`), `Due already and not taken: intake-1-${(at(15, 30) - 86400_000) / 1000}, planned for`);
        });

        it.each([[{ medication_ids: '1' }], [{ medication_ids: '11' }], [{ intake_ids: EVENING }]])('confirm_schedule takes lists only: %j stores nothing', async (params) => {
            const { error } = await call('medications.confirm_schedule', { scheduled_at: iso(at(20)), ...params });
            expect(error.message).toMatch(/^Nothing was saved by this call/);
            expect(await intakes()).toEqual([]);
        });

        // RE8Y6 A: trigger_next_intake never stores.
        it.each([[{}], [{ early: true }]])('trigger_next_intake %j: nothing, however soon, repeated or side by side', async (params) => {
            for (const ms of [at(7, 59), at(12), at(19, 59)]) {
                nowMs = ms;
                for (const res of [await next(params), await next(params), ...await Promise.all([next(params), next(params)])]) {
                    await expectNothing(res, ms < at(8) ? MORNING : EVENING, 'medications.doses.act, action "take"');
                }
            }
            expect(await intakes()).toEqual([]);
            expect(await stock()).toBe(10);
        });

        it('trigger_next_intake names every due dose, whatever its medicine, before the one ahead; the due one is then taken', async () => {
            nowMs = at(8, 5);
            await plan(1, 'Lisinopril', '08:00');
            await plan(3, 'Metformin', '08:50');
            await plan(4, 'Aspirin', '07:30');
            await env.records.put('medication', { ...med(5, 'Old', { type: 'daily', times: ['07:45'] }), clientTs: 2, archived: true });
            await env.records.put('intake', { recordId: `intake-5-${at(7, 45) / 1000}`, clientTs: 1, deleted: false, medication_id: 5, scheduled_at: iso(at(7, 45)), taken_at: null, status: 'PENDING', snoozed_until: null, source: 'schedule' });
            const { error } = await next();
            const spots = [`intake-4-${at(7, 30) / 1000}, planned for ${iso(at(7, 30))} (Aspirin)`, `${MORNING}, planned for ${iso(at(8))} (Lisinopril)`, `Still ahead: intake-3-${at(8, 50) / 1000}`]
                .map((text) => error.message.indexOf(text));
            expect(spots.every((n) => n > 0)).toBe(true);
            expect(spots).toEqual([...spots].sort((a, b) => a - b));
            expect(error.message).not.toContain('Old');
            await take(MORNING);
            expect(await taken()).toEqual([MORNING]);
        });

        it('trigger_next_intake with nothing ahead in 12 hours names yesterday evening\'s open dose', async () => {
            await env.records.put('ledgercut', { recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(at(0) - 86400_000) });
            nowMs = at(6);
            await plan(1, 'Lisinopril', '20:00');
            await expectNothing(await next(), `Due already and not taken: intake-1-${(at(20) - 86400_000) / 1000}`);
            await plan(1, 'Lisinopril', '19:00'); // 13 hours ahead, and 11 back
            nowMs = at(6, 30);
            await expectNothing(await next(), 'Due already and not taken: intake-1-');
            expect(await taken()).toEqual([]);
        });

        it('trigger_next_intake with nothing due or ahead says so', async () => {
            await env.records.put('medication', { ...med(1, 'Lisinopril', { type: 'as_needed' }), clientTs: 3 });
            await expectNothing(await next(), 'No open dose was found', 'medications.doses.list');
        });
    });
});
