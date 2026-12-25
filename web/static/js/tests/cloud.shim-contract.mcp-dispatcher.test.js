// Plan 2026-07-06 cloud-voice, Task 2 — the in-tab MCP dispatcher
// (createDispatcher from web/cloud/js/mcp-responder.js) published as
// window.CloudMCPDispatcher by apishim.js over the same bp/weight/notes
// domain instances the shim serves. This is the seam the voice clientTools
// (Task 3) dispatch into directly — no relay/crypto — so the contract is:
// handle('mcp_call', {op}) returns wire-shaped domain JSON, handle('mcp_help')
// returns the catalog + usage protocol.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter } from '../../../cloud/js/apishim.js';
import { createDispatcher, handleRequest } from '../../../cloud/js/mcp-responder.js';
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
    const now = () => at(12, 30);
    let env;
    let dispatcher;

    beforeEach(() => {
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
});
