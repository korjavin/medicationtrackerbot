// Plan 2026-07-05 cloud-c2b, Task 8 — shim-mode contract run of the meds CRUD
// flows against web/domain/medications.js. Drives the real feature code
// (saveMedication / deleteMed) through window.offlineAwareApiCall / apiCall,
// which route to the cloud shim (web/cloud/js/apishim.js) instead of the
// network — same pattern as cloud.shim-contract.bp.test.js. Divergences here
// are contract bugs in the JS domain layer, not test bugs; the original
// (network-mocked) features.meds.test.js keeps running unshimmed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    afterEach, beforeEach, describe, expect, it, vi
} from 'vitest';
import { loadCloudShimFrontendEnv, createInMemoryRecordsPort, applyIncomingReplica } from './helpers/cloud-shim-harness.js';
import { holdTapPause } from './helpers/frontend-harness.js';
import { mergeTzFloor } from '../../../domain/settings.js';
import { mergeRecords, recordsToVault, vaultToRecords } from '../../../domain/vault.js';
import { createApiRouter, materializationSettled } from '../../../cloud/js/apishim.js';
import { createIntakeDomain, foldAdherence, mergeIntake, REMOVAL_VIA } from '../../../domain/medintake.js';
import { createMedicationsDomain } from '../../../domain/medications.js';
import { createEMACatalogue } from '../../../domain/ema-catalogue.js';
import { planDoses, sortByEffective } from '../../../domain/medschedule.js';
import { computeReminderHorizon } from '../../../domain/reminders.js';
import { computeReminderEntries, openMedSlots } from '../../../cloud/js/reminders.js';
import { boundary } from '../../../domain/lineage.js';

const EMA_ASSET = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/ema-article57-rev90-v1.json');

// Fake rxnorm port — the real browser impl does live RxNav fetches; this one
// always answers "ran, no match" (web/cloud/js/rxnorm.js searchRxNorm). The
// suites below that need matches import the real port over a fake fetch.
vi.mock('../../../cloud/js/rxnorm.js', () => ({
    createRxnormPort: () => ({
        async searchRxNorm() { return { rxcui: '', normalizedName: '' }; },
    })
}));

function installApiCache(window, seed = {}) {
    const map = new Map(Object.entries(seed));
    const stamps = new Map(); // db.js keeps the write time beside each entry
    window.MedTrackerDB = {
        ...(window.MedTrackerDB || {}),
        ApiCache: {
            async get(key) { return map.has(key) ? map.get(key) : null; },
            async getWithMeta(key) { return map.has(key) ? { data: map.get(key), timestamp: stamps.get(key) ?? 0 } : null; },
            async set(key, value) { map.set(key, value); stamps.set(key, window.Date.now()); },
            async setWithMeta(key, value, ts) { map.set(key, value); stamps.set(key, ts); },
            async clear(key) { map.delete(key); },
            async keys(prefix) {
                const all = [...map.keys()];
                return typeof prefix === 'string' && prefix
                    ? all.filter((k) => k.startsWith(prefix))
                    : all;
            }
        },
        MedicationStore: {
            getAll: async () => [],
            getCache: async () => null,
            saveCache: async () => undefined
        },
        IntakeHistoryStore: {
            saveCache: async () => undefined
        }
    };
    return map;
}

function fillMedForm(window, document, {
    name, dosage, type = 'as_needed', archived = false, supplement = false,
    times = [], trackInventory = false, inventoryCount = ''
}) {
    window.ModalManager.med.open();
    document.getElementById('med-name').value = name;
    document.getElementById('med-dosage').value = dosage;
    document.getElementById('schedule-type').value = type;
    document.getElementById('med-archived').checked = archived;
    document.getElementById('med-supplement').checked = supplement;
    if (type !== 'as_needed') {
        const inputs = document.querySelectorAll('.med-time-input');
        times.forEach((t, i) => { if (inputs[i]) inputs[i].value = t; });
    }
    document.getElementById('med-track-inventory').checked = trackInventory;
    document.getElementById('med-inventory-count').value = trackInventory ? String(inventoryCount) : '';
}

describe('cloud shim contract — meds CRUD flows (features/meds.js over web/domain/medications.js)', () => {
    let env;

    beforeEach(() => {
        env = loadCloudShimFrontendEnv();
        installApiCache(env.window);
        env.window.loadMeds = vi.fn();
        env.window.safeAlert = vi.fn();
        env.window.editingMedId = null;
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('saveMedication (create) round-trips through the shim into the medications list', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Aspirin', dosage: '100mg' });

        await window.saveMedication();

        const list = await window.apiCall('/api/medications');
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
            name: 'Aspirin', dosage: '100mg', archived: false, supplement: false
        });
    });

    it('saveMedication (create) with track-inventory persists the initial stock (med-eas.13)', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Aspirin', dosage: '100mg', trackInventory: true, inventoryCount: 42 });

        await window.saveMedication();

        const list = await window.apiCall('/api/medications');
        expect(list).toHaveLength(1);
        expect(list[0].inventory_count).toBe(42);
    });

    it('saveMedication (edit) updates the matching record', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Aspirin', dosage: '100mg' });
        await window.saveMedication();
        const [created] = await window.apiCall('/api/medications');

        window.editingMedId = created.id;
        fillMedForm(window, document, { name: 'Aspirin', dosage: '200mg' });
        await window.saveMedication();

        const list = await window.apiCall('/api/medications');
        expect(list).toHaveLength(1);
        expect(list[0].dosage).toBe('200mg');
    });

    it('saveMedication (create) rejects a name+dosage duplicate with a 409 and shows the friendly alert', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Aspirin', dosage: '100mg' });
        await window.saveMedication();

        fillMedForm(window, document, { name: 'Aspirin', dosage: '100mg' });
        await window.saveMedication();

        expect(window.safeAlert).toHaveBeenCalledWith(
            expect.stringContaining('already exists')
        );
        const list = await window.apiCall('/api/medications');
        expect(list).toHaveLength(1);
    });

    it('rx-check answers no match for an unknown drug', async () => {
        const { window } = env;
        const res = await window.offlineAwareApiCall('/api/medications/rx-check?name=Plain', 'GET');
        expect(res).toEqual({ rxcui: '', normalized_name: '' });
    });

    it('deleteMed archives a medication, then permanently deletes it once archived', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Ibuprofen', dosage: '200mg' });
        await window.saveMedication();
        const [created] = await window.apiCall('/api/medications');

        window.medications = [created];
        window.safeConfirm = vi.fn(async (_msg, cb) => { await cb(true); });

        // Archive is the undoable row action: flush() closes the Undo window.
        await (await window.deleteMed(created.id)).flush();
        let list = await window.apiCall('/api/medications?archived=true');
        expect(list).toHaveLength(1);
        expect(list[0].archived).toBe(true);

        window.medications = list;
        await window.deleteMed(created.id);
        list = await window.apiCall('/api/medications?archived=true');
        expect(list).toHaveLength(0);
    });

    // bd med-h1wk: the domain update replaces the record, so the list row's
    // archive (and its boot replay) must send the full record.
    it('archiving from the list row keeps dates, tz policy and stock tracking; so does the replay', async () => {
        const { window } = env;
        const full = {
            schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }), supplement: false,
            start_date: '2026-09-01T00:00:00.000Z', end_date: '2026-12-01T00:00:00.000Z',
            tz_shift_policy: 'strict', inventory_count: 12, pack_size: 28,
        };
        await window.apiCall('/api/medications', 'POST', { name: 'Losartan', dosage: '50mg', ...full });
        await window.apiCall('/api/medications', 'POST', { name: 'Ramipril', dosage: '5mg', ...full });
        const [losartan, ramipril] = await window.apiCall('/api/medications');
        window.medications = [losartan, ramipril];

        await (await window.deleteMed(losartan.id)).flush();
        expect(await window._archiveMedById(ramipril.id)).toBe(true);

        const list = await window.apiCall('/api/medications?archived=true');
        list.forEach((med) => expect(med).toMatchObject({
            archived: true, start_date: full.start_date, end_date: full.end_date,
            tz_shift_policy: 'strict', inventory_count: 12, pack_size: 28,
        }));
    });

    // bd med-5uwb.1: Stop tracking sets tracking off through the same full
    // update and deletes nothing — the ledger survives.
    it('Stop tracking turns tracking off, keeps the rest of the record and the restock ledger', async () => {
        const { window } = env;
        await window.apiCall('/api/medications', 'POST', {
            name: 'Amoxicillin', dosage: '500mg', schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }),
            start_date: '2026-09-01T00:00:00.000Z', end_date: '2026-09-10T00:00:00.000Z', tz_shift_policy: 'strict', inventory_count: 9,
        });
        const [med] = await window.apiCall('/api/medications');
        await window.apiCall(`/api/medications/${med.id}/restock`, 'POST', { quantity: 21 });
        window.medications = await window.apiCall('/api/medications');

        expect(await window.stopTrackingMed(med.id)).toBe(true);

        const [after] = await window.apiCall('/api/medications');
        expect(after.inventory_count).toBeUndefined();
        expect(after).toMatchObject({
            archived: false, start_date: '2026-09-01T00:00:00.000Z', end_date: '2026-09-10T00:00:00.000Z', tz_shift_policy: 'strict',
        });
        expect((await window.apiCall(`/api/medications/${med.id}/restocks`)).map((r) => r.quantity)).toEqual([21]);
    });

    it('restock starts tracking inventory (COALESCE-to-0) and is reflected in listRestocks + the medications list', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Metformin', dosage: '500mg' });
        await window.saveMedication();
        const [created] = await window.apiCall('/api/medications');
        expect(created.inventory_count).toBeUndefined();

        const res = await window.apiCall(`/api/medications/${created.id}/restock`, 'POST', { quantity: 20, note: 'refill' });
        expect(res).toEqual({ status: 'restocked', quantity_added: 20, inventory_count: 20 });

        const res2 = await window.apiCall(`/api/medications/${created.id}/restock`, 'POST', { quantity: 10 });
        expect(res2).toEqual({ status: 'restocked', quantity_added: 10, inventory_count: 30 });

        const restocks = await window.apiCall(`/api/medications/${created.id}/restocks`);
        expect(restocks).toHaveLength(2);
        expect(restocks.map((r) => r.quantity).sort()).toEqual([10, 20]);
        expect(restocks[0].medication_id).toBe(created.id);

        const list = await window.apiCall('/api/medications');
        expect(list[0].inventory_count).toBe(30);
    });

    it('low-stock list flags a medication whose days-of-stock falls under the default threshold', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Warfarin', dosage: '5mg', type: 'daily', times: ['08:00'] });
        await window.saveMedication();
        const [created] = await window.apiCall('/api/medications');
        await window.apiCall(`/api/medications/${created.id}/restock`, 'POST', { quantity: 1 });

        const low = await window.apiCall('/api/inventory/low');
        expect(low).toHaveLength(1);
        expect(low[0].name).toBe('Warfarin');
        expect(low[0].days_remaining).toBeDefined();
        expect(low[0].days_remaining).toBeLessThan(7);
    });
});

describe('cloud medication identity through the real RxNorm port', () => {
    let env;
    let replyForName;
    let fetchRxnav;

    beforeEach(async () => {
        env = loadCloudShimFrontendEnv();
        installApiCache(env.window);
        env.window.loadMeds = vi.fn();
        env.window.safeAlert = vi.fn();
        // Captured 2026-10-30 from NLM /REST/rxcui.json?name=<name>&search=0:
        // Candecor, Candecor comp, Smecta and Lipitorr -> { idGroup: {} };
        // Lipitor/lipitor -> { idGroup: { rxnormId: ['153165'] } }.
        // Contract: exact is case-insensitive; JSON IDs are strings, and an
        // exact lookup may return multiple concepts (which must abstain).
        // https://lhncbc.nlm.nih.gov/RxNav/APIs/api-RxNorm.findRxcuiByString.html
        // Properties/approximate response shapes:
        // https://lhncbc.nlm.nih.gov/RxNav/APIs/api-RxNorm.getRxConceptProperties.html
        // https://lhncbc.nlm.nih.gov/RxNav/APIs/api-RxNorm.getApproximateMatch.html
        replyForName = (name) => name.toLowerCase() === 'lipitor'
            ? { idGroup: { rxnormId: ['153165'] } } : { idGroup: {} };
        fetchRxnav = vi.fn(async (url) => {
            const request = new URL(url, 'https://example.test');
            let data;
            if (request.pathname === '/api/rxnav/rxcui') data = replyForName(request.searchParams.get('name'));
            else if (request.pathname === '/api/rxnav/properties') data = { properties: { name: 'Lipitor' } };
            // A tempting approximate candidate must never be consulted, even
            // if it reports rank=1 or a large score (scores are query-relative).
            else if (request.pathname === '/api/rxnav/approximate') {
                data = { approximateGroup: { candidate: [{ rxcui: '999', name: 'Caldecort / Umecta', score: '1000', rank: '1' }] } };
            } else return { ok: false, status: 404 }; // the only routes: internal/cloudserver/rxnav_proxy.go:48-50
            return { ok: true, json: async () => data };
        });
        vi.stubGlobal('fetch', fetchRxnav);
        const { createRxnormPort } = await vi.importActual('../../../cloud/js/rxnorm.js');
        env.window.offlineAwareApiCall = createApiRouter({}, {
            records: env.records, win: env.window, rxnorm: createRxnormPort(),
            now: () => Date.parse('2026-10-30T12:00:00Z'), timeZone: () => 'UTC',
            effects: { scheduleReminderRecompute: vi.fn() },
        });
    });

    afterEach(() => {
        env.cleanup();
        vi.unstubAllGlobals();
    });

    it.each(['Candecor', 'Candecor comp', 'Smecta', 'Lipitorr'])(
        'keeps %s unverified across editor checking and Save without asking for a spelling guess', async (name) => {
            const { window, document } = env;
            fillMedForm(window, document, { name, dosage: 'user-entered dose' });
            await window.checkMedRx();
            expect(document.getElementById('med-rx-display').classList.contains('hidden')).toBe(true);
            expect(await window.apiCall(`/api/medications/rx-check?name=${encodeURIComponent(name)}`)).toEqual({
                rxcui: '', normalized_name: '',
            });
            await window.saveMedication();
            const [stored] = await env.records.list('medication');
            expect(stored).toMatchObject({ name, dosage: 'user-entered dose', rxcui: '', normalized_name: '' });
            expect(fetchRxnav.mock.calls.every(([url]) => new URL(url, 'https://example.test').pathname === '/api/rxnav/rxcui')).toBe(true);
        },
    );

    it('accepts one exact US identity, including case variants, without replacing the typed name', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'lipitor', dosage: '10mg' });
        await window.checkMedRx();
        expect(document.getElementById('med-name').value).toBe('lipitor');
        expect(document.getElementById('med-rx-name').textContent).toBe('Rx · Lipitor');
        await window.saveMedication();
        expect((await env.records.list('medication'))[0]).toMatchObject({
            name: 'lipitor', rxcui: '153165', normalized_name: 'Lipitor',
        });
        expect(fetchRxnav.mock.calls.some(([url]) => url.includes('/approximate'))).toBe(false);
    });

    // bd med-w6gx.36: the dead check of matched medicines against each other is
    // gone; only the name lookup may leave the device.
    it('saving, editing and unarchiving with several matched medicines sends only name lookups and shows no warning', async () => {
        const { window, document } = env;
        const ids = { lipitor: '153165', aspirin: '1191', warfarin: '11289' };
        replyForName = (name) => ({ idGroup: { rxnormId: [ids[name.toLowerCase()]] } });
        const save = async (name, dosage, id = null, archived = false) => {
            if (id) window.showEditModal(id); else window.showAddModal();
            document.getElementById('med-name').value = name;
            document.getElementById('med-dosage').value = dosage;
            document.getElementById('med-archived').checked = archived;
            await window.checkMedRx();
            await window.saveMedication();
            window.medications = await window.apiCall('/api/medications?archived=true');
            return window.medications.find((m) => m.name === name);
        };
        await save('Lipitor', '10mg');
        await save('Aspirin', '100mg');
        const { id } = await save('Warfarin', '5mg');
        expect(await save('Warfarin', '3mg', id)).toMatchObject({ dosage: '3mg', rxcui: '11289' });
        expect(await save('Warfarin', '3mg', id, true)).toMatchObject({ archived: true });
        expect(await save('Warfarin', '3mg', id, false)).toMatchObject({ archived: false, rxcui: '11289' });

        const paths = new Set(fetchRxnav.mock.calls.map(([url]) => new URL(url, 'https://example.test').pathname));
        expect([...paths].sort()).toEqual(['/api/rxnav/properties', '/api/rxnav/rxcui']);
        expect(window.safeAlert).not.toHaveBeenCalled();
        expect(document.getElementById('med-rx-warning')).toBeNull();
    });

    it('a medication saved before the check was removed keeps every stored byte through an edit of another field', async () => {
        const { window } = env;
        const saved = {
            recordId: 1, clientTs: 1, deleted: false, name: 'Lipitor', dosage: '10mg', schedule: '{"type":"as_needed"}',
            archived: false, supplement: true, start_date: null, end_date: null, rxcui: '153165', normalized_name: 'Lipitor',
            inventory_count: null, pack_size: null, tz_shift_policy: 'strict', created_at: '2026-10-01T12:00:00Z',
            ema: { for_name: 'Lipitor', substances: 'Atorvastatin', revision: 'EMA/518502/2018, Rev.90', data_date: '09/10/2026', sha256: 'a'.repeat(64) },
        };
        await env.records.put('medication', saved);
        const [before] = await env.records.list('medication');
        expect(await window.apiCall('/api/medications/1', 'POST', {
            name: 'Lipitor', dosage: '20mg', schedule: saved.schedule, supplement: true, tz_shift_policy: 'strict',
        })).toEqual({ status: 'updated', changed: [{ field: 'dosage', old: '10mg', new: '20mg' }], inventory_count: null });
        // sched_row (bd med-2cxg): no history yet, so it names the first row to come.
        const [{ sched_row: row, ...after }] = await env.records.list('medication');
        expect(row).toBe(`medsched-1-${Date.parse(saved.created_at) / 1000}-base`);
        expect(JSON.stringify({ ...after, clientTs: 1, dosage: '10mg' })).toBe(JSON.stringify(before));
    });

    it.each([
        { idGroup: { rxnormId: [] } },
        { idGroup: { rxnormId: '153165' } },
        { idGroup: { rxnormId: [153165] } },
        { idGroup: { rxnormId: [''] } },
        { idGroup: { rxnormId: ['not-an-id'] } },
        { idGroup: { rxnormId: ['153165', '1191'] } },
    ])('abstains on a malformed or ambiguous exact reply: %j', async (reply) => {
        replyForName = () => reply;
        expect(await env.window.apiCall('/api/medications/rx-check?name=Lipitor')).toEqual({
            rxcui: '', normalized_name: '',
        });
        expect(fetchRxnav).toHaveBeenCalledTimes(1);
    });

    it('accepts duplicate copies of the same exact ID as one identity', async () => {
        replyForName = () => ({ idGroup: { rxnormId: ['153165', '153165'] } });
        expect(await env.window.apiCall('/api/medications/rx-check?name=Lipitor')).toEqual({
            rxcui: '153165', normalized_name: 'Lipitor',
        });
    });

    it('rechecks a legacy wrong identity without writing on open; ordinary Save clears only its derived match', async () => {
        const { window, document } = env;
        const legacy = {
            recordId: 1, clientTs: 1, name: 'Candecor', dosage: '8mg', schedule: '{"type":"as_needed"}',
            rxcui: '999', normalized_name: 'Caldecort', archived: false, supplement: true,
            inventory_count: null, tz_shift_policy: 'strict', pack_size: null,
            start_date: null, end_date: null, created_at: '2026-10-01T12:00:00Z',
        };
        await env.records.put('medication', legacy);
        window.medications = await window.apiCall('/api/medications');
        const write = vi.spyOn(env.records, 'put');
        window.showEditModal(1);
        await vi.waitFor(() => expect(fetchRxnav).toHaveBeenCalled());
        expect(document.getElementById('med-rx-name').textContent).toBe('');
        expect(await window.apiCall('/api/medications/rx-check?name=Candecor&rxcui=999&exclude_id=1')).toEqual({
            rxcui: '', normalized_name: '',
        });
        expect(await window.apiCall('/api/medications/rx-check?rxcui=999')).toEqual({
            rxcui: '', normalized_name: '',
        });
        expect(write).not.toHaveBeenCalled();
        expect((await env.records.list('medication'))[0]).toMatchObject(legacy);
        await window.saveMedication();
        expect((await env.records.list('medication'))[0]).toMatchObject({
            name: 'Candecor', dosage: '8mg', schedule: '{"type":"as_needed"}', supplement: true,
            tz_shift_policy: 'strict', pack_size: null, rxcui: '', normalized_name: '',
        });
    });

    describe('"Check names in" (bd med-3u28.2)', () => {
        const LIPITOR = {
            recordId: 1, clientTs: 1, name: 'Lipitor', dosage: '10mg', schedule: '{"type":"as_needed"}',
            rxcui: '153165', normalized_name: 'Lipitor', archived: false, supplement: false,
            inventory_count: null, tz_shift_policy: 'flexible', pack_size: null,
            start_date: null, end_date: null, created_at: '2026-10-01T12:00:00Z',
        };
        const edit = (name) => ({ name, dosage: '10mg', schedule: '{"type":"as_needed"}', tz_shift_policy: 'flexible' });
        const stored = async () => {
            const { clientTs, ...rest } = (await env.records.list('medication'))[0];
            return rest;
        };
        const pick = (register) => env.window.apiCall('/api/settings/body', 'PATCH', { med_register: register });

        afterEach(() => env.window.localStorage.clear());

        it('EU register: no RxNav call at all; an unchanged name keeps the US match, a rename takes the empty result', async () => {
            await env.records.put('medication', { ...LIPITOR });
            await pick('eu');
            expect(await env.window.apiCall('/api/medications/rx-check?name=Lipitor')).toEqual({ rxcui: '', normalized_name: '' });
            await env.window.apiCall('/api/medications/1', 'POST', edit('lipitor '));
            const kept = await stored();
            expect(kept).toMatchObject({ name: 'lipitor', rxcui: '153165', normalized_name: 'Lipitor' });
            await env.window.apiCall('/api/medications/1', 'POST', edit('Sortis'));
            const euRenamed = await stored();
            expect(euRenamed).toMatchObject({ name: 'Sortis', rxcui: '', normalized_name: '' });
            expect(fetchRxnav).not.toHaveBeenCalled();

            // Otherwise byte-identical to the same save with the US register.
            await env.records.put('medication', { ...LIPITOR });
            await pick('us');
            await env.window.apiCall('/api/medications/1', 'POST', edit('Sortis'));
            expect(fetchRxnav).toHaveBeenCalled();
            expect(await stored()).toEqual(euRenamed);
        });

        it('US register with RxNav failing: an unchanged name keeps its match; a changed name takes the lookup', async () => {
            await env.records.put('medication', { ...LIPITOR });
            fetchRxnav.mockRejectedValue(new Error('timeout'));
            await env.window.apiCall('/api/medications/1', 'POST', edit('Lipitor'));
            expect(await stored()).toMatchObject({ rxcui: '153165', normalized_name: 'Lipitor' });
            // Non-2xx and a malformed reply are failures too: kept.
            fetchRxnav.mockResolvedValue(new Response('', { status: 503 }));
            await env.window.apiCall('/api/medications/1', 'POST', edit('Lipitor'));
            expect(await stored()).toMatchObject({ rxcui: '153165', normalized_name: 'Lipitor' });
            fetchRxnav.mockResolvedValue(new Response(JSON.stringify({ idGroup: { rxnormId: [7] } })));
            await env.window.apiCall('/api/medications/1', 'POST', edit('Lipitor'));
            expect(await stored()).toMatchObject({ rxcui: '153165', normalized_name: 'Lipitor' });
            // RxNav answered with no unique exact match: cleared (5382c9aca).
            fetchRxnav.mockImplementation(async () => new Response(JSON.stringify({ idGroup: { name: 'Lipitor' } })));
            await env.window.apiCall('/api/medications/1', 'POST', edit('Lipitor'));
            expect(await stored()).toMatchObject({ rxcui: '', normalized_name: '' });
            await env.records.put('medication', { ...LIPITOR });
            await env.window.apiCall('/api/medications/1', 'POST', edit('Sortis'));
            expect(await stored()).toMatchObject({ name: 'Sortis', rxcui: '', normalized_name: '' });
        });

        it('switching the register applies on the next check without a reload; US never loads the EU register', async () => {
            const { createEmaLoader } = await import('../../../cloud/js/ema.js');
            const asset = vi.fn(async () => new Response(fs.readFileSync(EMA_ASSET, 'utf8')));
            const caches = { open: vi.fn(async () => ({ match: async () => undefined, put: async () => {} })), keys: async () => [], delete: async () => true };
            const { createRxnormPort } = await vi.importActual('../../../cloud/js/rxnorm.js');
            env.window.offlineAwareApiCall = createApiRouter({}, {
                records: env.records, win: env.window, rxnorm: createRxnormPort(),
                emaLoader: createEmaLoader({ fetch: asset, caches }),
                now: () => Date.parse('2026-10-30T12:00:00Z'), timeZone: () => 'UTC',
                effects: { scheduleReminderRecompute: vi.fn() },
            });
            const check = () => env.window.apiCall('/api/medications/ema-check?name=Candecor');
            const poll = () => env.window.apiCall('/api/medications/ema-check?name=Candecor&poll=1');
            expect(await check()).toEqual({ status: 'off', candidates: [], ambiguous: false, source: null });
            expect(asset).not.toHaveBeenCalled();
            expect(caches.open).not.toHaveBeenCalled();

            await pick('eu');
            // A poll only reads the load; the check starts it.
            expect((await poll()).status).toBe('idle');
            expect(caches.open).not.toHaveBeenCalled();
            expect((await check()).status).toBe('loading');
            await vi.waitFor(async () => expect((await poll()).status).toBe('ready'));
            const res = await check();
            expect(res.candidates.map((c) => c.jurisdiction)).toEqual(['Germany', 'Slovenia']);
            expect(res).toMatchObject({ ambiguous: true, source: { revision: 'EMA/518502/2018, Rev.90' } });
            expect(asset).toHaveBeenCalledTimes(1);

            await pick('us');
            expect((await check()).status).toBe('off');
            expect((await env.window.apiCall('/api/medications/rx-check?name=Lipitor')).rxcui).toBe('153165');
        });

        // bd med-3u28.6 (b): the choice is the synced settings record, so a
        // pick pulled from another device applies on the next check.
        it('an EU pick pulled from another device applies on the next check, no reload', async () => {
            expect((await env.window.apiCall('/api/settings')).med_register).toBe('us');
            await env.records.put('settings', { recordId: 'settings', clientTs: 5, deleted: false, med_register: 'eu' });
            expect((await env.window.apiCall('/api/settings')).med_register).toBe('eu');
            expect(await env.window.apiCall('/api/medications/rx-check?name=Lipitor')).toEqual({ rxcui: '', normalized_name: '' });
            expect(fetchRxnav).not.toHaveBeenCalled();
        });

        it('rejects a register that is neither us nor eu', async () => {
            await expect(env.window.offlineAwareApiCall('/api/settings/body', 'PATCH', { med_register: 'uk' }))
                .rejects.toMatchObject({ code: 'invalid_request' });
        });

        // bd med-3u28.6 (c), Archie 16428: slice 1's device-local key is carried
        // once this page may write from its mirror (canFloor); before that it
        // is read, never written; the key stays (an open slice-1 tab reads it).
        const routerWith = (extra = {}) => createApiRouter({}, {
            records: env.records, win: env.window, rxnorm: { searchRxNorm: fetchRxnav },
            now: () => Date.parse('2026-10-30T12:00:00Z'), timeZone: () => 'UTC',
            effects: { scheduleReminderRecompute: vi.fn() }, ...extra,
        });
        const settingsWrites = (write) => write.mock.calls.filter(([type]) => type === 'settings');

        it('before the first pull a slice-1 EU key decides but writes nothing; after it, one write and the key stays', async () => {
            env.window.localStorage.setItem('medRegister:unknown', 'eu');
            let pulled = false;
            const router = routerWith({ canFloor: async () => pulled });
            const write = vi.spyOn(env.records, 'put');
            expect(await router('/api/medications/rx-check?name=Lipitor', 'GET')).toEqual({ rxcui: '', normalized_name: '' });
            expect((await router('/api/settings', 'GET')).med_register).toBe('eu');
            expect(settingsWrites(write)).toHaveLength(0);

            pulled = true;
            await router('/api/medications/rx-check?name=Lipitor', 'GET');
            expect(settingsWrites(write)).toHaveLength(1);
            expect(settingsWrites(write)[0][1]).toMatchObject({ med_register: 'eu' });
            expect(env.window.localStorage.getItem('medRegister:unknown')).toBe('eu');
            await router('/api/medications/rx-check?name=Lipitor', 'GET');
            expect((await router('/api/settings', 'GET')).med_register).toBe('eu');
            expect(settingsWrites(write)).toHaveLength(1);
            expect(fetchRxnav).not.toHaveBeenCalled();
        });

        it('a pick pulled before the gate opens wins: the carry-over writes nothing over it', async () => {
            env.window.localStorage.setItem('medRegister:unknown', 'eu');
            let pulled = false;
            const router = routerWith({ canFloor: async () => pulled });
            const write = vi.spyOn(env.records, 'put');
            await router('/api/medications/rx-check?name=Lipitor', 'GET');
            // The pull lands another device's settings: a zone pin and US.
            await env.records.put('settings', { recordId: 'settings', clientTs: 5, deleted: false, timezone: 'Asia/Tokyo', med_register: 'us' });
            pulled = true;
            expect((await router('/api/settings', 'GET')).med_register).toBe('us');
            expect(settingsWrites(write)).toHaveLength(1); // only the pull's own put
            expect((await env.records.list('settings'))[0]).toMatchObject({ timezone: 'Asia/Tokyo', med_register: 'us' });
        });

        it('local mode (no pull, one device) carries at once', async () => {
            env.window.localStorage.setItem('medRegister:unknown', 'eu');
            const write = vi.spyOn(env.records, 'put');
            const local = routerWith({ records: undefined, recordsPort: () => env.records, canFloor: async () => false, rxnorm: null });
            expect((await local('/api/settings', 'GET')).med_register).toBe('eu');
            expect(settingsWrites(write)).toHaveLength(1);
        });

        it('a stored pick is never overridden; a US key is ignored', async () => {
            await pick('us');
            env.window.localStorage.setItem('medRegister:unknown', 'eu');
            const write = vi.spyOn(env.records, 'put');
            expect((await routerWith()('/api/settings', 'GET')).med_register).toBe('us');

            await env.records.put('settings', { recordId: 'settings', clientTs: 6, deleted: false });
            env.window.localStorage.setItem('medRegister:unknown', 'us');
            expect((await routerWith()('/api/settings', 'GET')).med_register).toBe('us');
            expect(settingsWrites(write)).toHaveLength(1); // the test's own put
            expect(env.window.localStorage.getItem('medRegister:unknown')).toBe('us');
        });

        // bd med-w6gx.37: the W1 save's default. It only ever writes 'eu'.
        describe('first run (POST /api/settings/med-register/first-run)', () => {
            const FIRST_RUN = ['/api/settings/med-register/first-run', 'POST'];
            const settingsRow = async () => (await env.records.list('settings')).find((r) => r.recordId === 'settings');

            // testscenarios/common/new-account-eu-register.yaml
            it('an empty vault gets EU: the first medicine sends no name and loads no EU register', async () => {
                const ensure = vi.fn();
                // Mirrors web/cloud/js/ema.js createEmaLoader: 'idle' before ensure().
                const router = routerWith({ emaLoader: { ensure, state: () => ({ status: 'idle' }) } });
                await env.records.put('settings', { recordId: 'settings', clientTs: 5, deleted: false, timezone: 'Asia/Tokyo' });
                expect(await router(...FIRST_RUN)).toEqual({ ok: true, med_register: 'eu' });
                expect(await settingsRow()).toMatchObject({ timezone: 'Asia/Tokyo', med_register: 'eu' });
                const { id } = await router('/api/medications', 'POST', edit('Lipitor'));
                await router(`/api/medications/${id}`, 'POST', edit('Sortis'));
                expect((await router('/api/medications/ema-check?name=Sortis&poll=1')).status).toBe('idle');
                expect(fetchRxnav).not.toHaveBeenCalled();
                expect(ensure).not.toHaveBeenCalled();
            });

            it('a vault that ever held a medication, a deleted one too, writes nothing and stays on the US lookup', async () => {
                for (const gone of [false, true]) {
                    await env.records.put('medication', { ...LIPITOR });
                    if (gone) await env.records.del('medication', 1);
                    const write = vi.spyOn(env.records, 'put');
                    // Not caught up: nothing to write, so W1 is not held up either.
                    expect(await routerWith({ canFloor: async () => false })(...FIRST_RUN)).toEqual({ ok: true, med_register: 'us' });
                    expect(await routerWith()(...FIRST_RUN)).toEqual({ ok: true, med_register: 'us' });
                    expect(settingsWrites(write)).toHaveLength(0);
                    write.mockRestore();
                }
                await routerWith()('/api/medications/rx-check?name=Lipitor');
                expect(fetchRxnav).toHaveBeenCalled();
            });

            it('not caught up (canFloor false): ok false, nothing written', async () => {
                const write = vi.spyOn(env.records, 'put');
                expect(await routerWith({ canFloor: async () => false })(...FIRST_RUN)).toEqual({ ok: false, med_register: 'us' });
                expect(settingsWrites(write)).toHaveLength(0);
            });

            it('not caught up but a register is already stored: ok, so W1 closes; nothing written', async () => {
                for (const stored of ['us', 'eu']) {
                    await env.records.put('settings', { recordId: 'settings', clientTs: 5, deleted: false, med_register: stored });
                    const write = vi.spyOn(env.records, 'put');
                    expect(await routerWith({ canFloor: async () => false })(...FIRST_RUN)).toEqual({ ok: true, med_register: stored });
                    expect(settingsWrites(write)).toHaveLength(0);
                    write.mockRestore();
                }
            });

            it('a stored choice stands, also one that lands while the write is queued; no "us" is ever written', async () => {
                const write = vi.spyOn(env.records, 'put');
                await pick('us');
                expect(await routerWith()(...FIRST_RUN)).toEqual({ ok: true, med_register: 'us' });
                expect((await settingsRow()).med_register).toBe('us');
                expect(settingsWrites(write)).toHaveLength(1); // the pick

                // The user's pick is queued first; the default's re-read sees it.
                await env.records.put('settings', { recordId: 'settings', clientTs: 6, deleted: false });
                await Promise.all([pick('us'), routerWith()(...FIRST_RUN)]);
                expect((await settingsRow()).med_register).toBe('us');
            });

            it('two at once write once', async () => {
                const router = routerWith();
                const write = vi.spyOn(env.records, 'put');
                await Promise.all([router(...FIRST_RUN), router(...FIRST_RUN), router(...FIRST_RUN)]);
                expect(settingsWrites(write).map(([, r]) => r.med_register)).toEqual(['eu']);
            });
        });
    });

    it('does not revive a saved chip or block Save when RxNav is unavailable', async () => {
        const { window, document } = env;
        fetchRxnav.mockRejectedValue(new Error('offline'));
        fillMedForm(window, document, { name: 'Candecor', dosage: '8mg' });
        window.setMedRxMatch('Caldecort');
        await window.checkMedRx('999', 'Caldecort'); // old callers are not proof
        expect(document.getElementById('med-rx-name').textContent).toBe('');
        await window.saveMedication();
        expect((await env.records.list('medication'))[0]).toMatchObject({ name: 'Candecor', rxcui: '', normalized_name: '' });
    });
});

// bd med-3u28.10 (kit ER10–ER13) — the EU register pick saved on the
// medication. The real router, domain and editor over a ready register whose
// state each test sets (rev 90, then rev 91 that lost cards).
describe('saved EU register match (bd med-3u28.10)', () => {
    const SHA90 = 'a'.repeat(64);
    const SHA91 = 'b'.repeat(64);
    const catalogue = (rev, sha256, rows) => createEMACatalogue({
        schema_version: 1, columns: ['name', 'substances', 'route', 'jurisdiction'], source_rows: rows.length, rows,
        source: {
            url: 'https://www.ema.europa.eu/x.xlsx', page_url: 'https://www.ema.europa.eu/p', revision: `EMA/518502/2018, Rev.${rev}`,
            data_date: rev === 90 ? '09/10/2026' : '13/11/2026', published_date: '2026-10-13', sha256,
            reuse_url: 'https://www.ema.europa.eu/en/about-us/about-website/legal-notice', reuse_checked: '2026-10-30', attribution: 'EMA',
        },
    });
    const REV90 = catalogue(90, SHA90, [
        ['Candecor', 'Candesartan Cilexetil', 'Oral Use', 'Germany'],
        ['Voltaren', 'Diclofenac Sodium', 'Rectal Use', 'Austria'],
        ['Voltaren', 'Diclofenac Sodium', 'Oral Use', 'Cyprus'],
        ['Voltaren', 'Diclofenac Potassium', 'Oral Use', 'Portugal'],
        ['Voltaren', 'Diclofenac Diethylamine', 'Cutaneous Use', 'Denmark'],
    ]);
    // Rev 91 lost Voltaren's Sodium and Diethylamine cards: one card left.
    const REV91 = catalogue(91, SHA91, [['Voltaren', 'Diclofenac Potassium', 'Oral Use', 'Portugal']]);
    const REF90 = (forName, substances) => ({
        for_name: forName, substances, revision: 'EMA/518502/2018, Rev.90', data_date: '09/10/2026', sha256: SHA90,
    });
    let env;
    let reg;
    let ensure;

    beforeEach(async () => {
        env = loadCloudShimFrontendEnv();
        installApiCache(env.window);
        env.window.loadMeds = vi.fn();
        env.window.safeAlert = vi.fn();
        reg = { status: 'ready', catalogue: REV90 };
        ensure = vi.fn();
        env.window.offlineAwareApiCall = createApiRouter({}, {
            records: env.records, win: env.window, rxnorm: null,
            emaLoader: { ensure, state: () => reg },
            now: () => Date.parse('2026-10-30T12:00:00Z'), timeZone: () => 'UTC',
            effects: { scheduleReminderRecompute: vi.fn() },
        });
        await pick('eu');
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    const pick = (register) => env.window.apiCall('/api/settings/body', 'PATCH', { med_register: register });
    const body = (name, extra = {}) => ({ name, dosage: '10mg', schedule: '{"type":"as_needed"}', tz_shift_policy: 'flexible', ...extra });
    const create = (name, extra) => env.window.apiCall('/api/medications', 'POST', body(name, extra));
    const save = (id, name, extra) => env.window.apiCall(`/api/medications/${id}`, 'POST', body(name, extra));
    const row = async (id) => (await env.records.list('medication')).find((m) => m.recordId === id);
    const listed = async (id) => (await env.window.apiCall('/api/medications')).find((m) => m.id === id);

    it('one card: Save stores it with the register source triple, and the list read carries it', async () => {
        const { id } = await create('Candecor');
        expect((await row(id)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
        expect((await listed(id)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
    });

    it('several cards: no pick stores none; a pick stores that card; a name with no card stores none', async () => {
        const { id } = await create('Voltaren');
        expect('ema' in await row(id)).toBe(false);
        await save(id, 'Voltaren', { ema_substances: 'Diclofenac Potassium' });
        expect((await row(id)).ema).toEqual(REF90('Voltaren', 'Diclofenac Potassium'));
        const other = await create('Candekor');
        expect('ema' in await row(other.id)).toBe(false);
    });

    it('never blocks: a register not ready saves without one, and keeps a saved one for the same name', async () => {
        reg = { status: 'loading', progress: 0.3 };
        const { id } = await create('Candecor');
        expect('ema' in await row(id)).toBe(false);
        reg = { status: 'ready', catalogue: REV90 };
        await save(id, 'Candecor');
        for (const state of [{ status: 'unavailable' }, { status: 'idle' }]) {
            reg = state;
            await save(id, 'Candecor', { dosage: '16mg' });
            expect((await row(id)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
        }
    });

    it('a rename drops it, ready or not; the US register keeps it while the name holds and drops it on a rename', async () => {
        const { id } = await create('Candecor');
        reg = { status: 'unavailable' };
        await save(id, 'Candecor 16');
        expect('ema' in await row(id)).toBe(false);

        reg = { status: 'ready', catalogue: REV90 };
        await save(id, 'Candecor');
        expect((await row(id)).ema).toBeDefined();
        await pick('us');
        await save(id, 'Candecor', { dosage: '32mg' });
        expect((await row(id)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
        await save(id, 'Atacand');
        expect('ema' in await row(id)).toBe(false);
    });

    it('a saved rev-90 reference is never revalidated: kept with its triple against rev 91 and an unready loader', async () => {
        const { id } = await create('Voltaren', { ema_substances: 'Diclofenac Sodium' });
        expect((await row(id)).ema).toEqual(REF90('Voltaren', 'Diclofenac Sodium'));
        reg = { status: 'ready', catalogue: REV91 }; // the card is gone; one other card left
        await save(id, 'Voltaren', { dosage: '50mg' });
        expect((await row(id)).ema).toEqual(REF90('Voltaren', 'Diclofenac Sodium'));
        reg = { status: 'unavailable' };
        await save(id, 'Voltaren', { dosage: '75mg' });
        expect((await row(id)).ema).toEqual(REF90('Voltaren', 'Diclofenac Sodium'));
    });

    it('a pick naming a card that vanished keeps the old reference, or none; never another card', async () => {
        const { id } = await create('Voltaren', { ema_substances: 'Diclofenac Sodium' });
        reg = { status: 'ready', catalogue: REV91 };
        await save(id, 'Voltaren', { ema_substances: 'Diclofenac Diethylamine' });
        expect((await row(id)).ema).toEqual(REF90('Voltaren', 'Diclofenac Sodium'));
        const fresh = await create('Voltaren', { dosage: '1mg', ema_substances: 'Diclofenac Diethylamine' });
        expect('ema' in await row(fresh.id)).toBe(false);
        // A real pick against rev 91 replaces it with rev 91's triple.
        await save(id, 'Voltaren', { ema_substances: 'Diclofenac Potassium' });
        expect((await row(id)).ema).toMatchObject({ substances: 'Diclofenac Potassium', revision: 'EMA/518502/2018, Rev.91', sha256: SHA91 });
    });

    // Stated limit (Socrates 17090 §2): for_name is string equality. An old
    // bundle's update spreads the row (keeps ema, never touches it), so its
    // rename A→B→A brings the historical reference back into view.
    it('an old-bundle update keeps it; its A→B→A rename shows the historical reference again (documented limit)', async () => {
        const { id } = await create('Candecor');
        const oldTab = async (patch) => {
            const existing = await row(id);
            await env.records.put('medication', { ...existing, ...patch, clientTs: existing.clientTs + 1 });
        };
        await oldTab({ dosage: '32mg' });
        expect((await listed(id)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
        await oldTab({ name: 'Atacand' });
        const renamed = await listed(id);
        expect(renamed.ema.for_name).not.toBe(renamed.name); // readers hide it
        expect(env.window._buildMedsRow(renamed, JSON.parse(renamed.schedule)).textContent).not.toContain('EU ');
        await oldTab({ name: 'Candecor' });
        const back = await listed(id);
        expect(env.window._buildMedsRow(back, JSON.parse(back.schedule)).querySelector('.wg-meds-row__eu').textContent)
            .toBe('EU Candesartan Cilexetil');
    });

    it('a malformed reference (an imported row) is left out of every read and never thrown on, and kept on the row', async () => {
        const bad = [{ for_name: 'Candecor', substances: 5 }, { ...REF90('Candecor', 'X'), sha256: 'nothex' }, ['x'], 'str', null, false, 0, ''];
        for (const [i, ema] of bad.entries()) {
            await env.records.put('medication', {
                recordId: 100 + i, clientTs: 1, deleted: false, name: 'Candecor', dosage: `${i}mg`, schedule: '{"type":"as_needed"}',
                archived: false, supplement: false, rxcui: '', normalized_name: '', inventory_count: null, tz_shift_policy: 'flexible',
                created_at: '2026-10-01T12:00:00Z', ema,
            });
            expect('ema' in await listed(100 + i)).toBe(false);
            expect((await row(100 + i)).ema).toEqual(ema);
            // An unrelated Save keeps it untouched, ready register or US.
            await save(100 + i, 'Candecor', { dosage: `${i}mg`, schedule: '{"type":"as_needed"}' });
            expect((await row(100 + i)).ema).toEqual(ema);
        }
        await pick('us');
        await save(100, 'Candecor', { dosage: '0mg' });
        expect((await row(100)).ema).toEqual(bad[0]);
        // A pick that resolves replaces it; a rename drops it.
        await pick('eu');
        await save(100, 'Candecor', { dosage: '0mg', ema_substances: 'Candesartan Cilexetil' });
        expect((await row(100)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
        await save(101, 'Atacand', { dosage: '1mg' });
        expect('ema' in await row(101)).toBe(false);
        await save(104, 'Atacand', { dosage: '4mg' }); // null
        expect('ema' in await row(104)).toBe(false);
        await save(105, 'Candecor', { dosage: '5mg', ema_substances: 'Candesartan Cilexetil' }); // false
        expect((await row(105)).ema).toEqual(REF90('Candecor', 'Candesartan Cilexetil'));
    });

    it('editor: Use this → Picked → Save; the list shows "EU <substance>"; reopened offline the saved chip paints from the record', async () => {
        const { window, document } = env;
        fillMedForm(window, document, { name: 'Voltaren', dosage: '50mg' });
        await window.checkMedRx();
        const chip = () => document.getElementById('med-eu-chip');
        expect(chip().textContent).toBe('EU · 3 entries');
        chip().click();
        const cards = () => Array.from(document.querySelectorAll('#med-eu-sheet .wg-sheet__body > .wg-card'));
        expect(cards().map((c) => c.querySelector('.wg-card__head .wg-btn').textContent)).toEqual(['Use this', 'Use this', 'Use this']);
        cards().find((c) => c.querySelector('.wg-card__title').textContent === 'Diclofenac Potassium')
            .querySelector('.wg-btn').click();
        expect(document.getElementById('med-eu-sheet')).toBeNull(); // ER10: the pick closes the sheet
        expect(chip().className).toBe('wg-chip wg-chip--ok'); // ER11
        expect(chip().textContent).toBe('EU · Diclofenac Potassium');
        chip().click();
        const picked = cards().find((c) => c.querySelector('.wg-card__title').textContent === 'Diclofenac Potassium');
        expect(picked.querySelector('.wg-chip--ok').textContent).toBe('Picked'); // ER12
        expect(picked.querySelector('.wg-btn')).toBeNull();
        expect(cards().filter((c) => c.querySelector('.wg-btn'))).toHaveLength(2);
        document.querySelector('#med-eu-sheet .wg-sheethead .wg-btn').click();

        await window.saveMedication();
        const [med] = await window.apiCall('/api/medications');
        expect(med.ema).toEqual(REF90('Voltaren', 'Diclofenac Potassium'));
        const rowEl = window._buildMedsRow(med, JSON.parse(med.schedule)); // ER13
        expect(rowEl.querySelector('.wg-meds-row__eu').textContent).toBe('EU Diclofenac Potassium');

        // Reopened after a reload, list not loaded: the saved match with
        // "Check name" under it (ER14); opening loads nothing.
        reg = { status: 'idle' };
        window.closeModal();
        window.fillMedEditor(med);
        await vi.waitFor(() => expect(document.getElementById('med-eu-check')).not.toBeNull());
        expect(Array.from(document.getElementById('med-eu-slot').children, (el) => el.textContent)).toEqual([
            'EU · Diclofenac Potassium', 'Saved EU entry · Rev.90, data of 09.10.2026',
            'Check name', 'Checked on this phone; nothing is sent.',
        ]);
        expect(ensure).not.toHaveBeenCalled();
        document.getElementById('med-eu-check').click();
        await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));

        // Offline reopen: the register can't load; the saved match still shows.
        reg = { status: 'unavailable' };
        window.closeModal();
        window.fillMedEditor(med);
        const slot = document.getElementById('med-eu-slot');
        expect(slot.classList.contains('hidden')).toBe(false);
        expect(slot.querySelector('.wg-chip--ok').textContent).toBe('EU · Diclofenac Potassium');
        expect(document.getElementById('med-eu-saved').textContent).toBe('Saved EU entry · Rev.90, data of 09.10.2026');
        await vi.waitFor(() => expect(document.getElementById('med-eu-retry')).not.toBeNull());
        expect(document.getElementById('med-eu-saved')).not.toBeNull();
        // A rename hides it; Save then drops it.
        document.getElementById('med-name').value = 'Voltaren Dolo';
        await window.checkMedRx();
        expect(document.getElementById('med-eu-saved')).toBeNull();
        await window.saveMedication();
        expect('ema' in (await window.apiCall('/api/medications'))[0]).toBe(false);
    });
});

// bd med-gut.1 / med-gut.2 — GET /api/medications/upcoming. Drives the REAL
// router (the single entry point the cloud UI and mcp-responder share) with an
// explicit `timeZone` that is NOT the device zone, which is the whole point:
// the Schedule tab used to bucket doses in the browser's own timezone and so
// disagreed with Home's next-intake card. `now` is pinned so the assertions
// are wall-clock independent.
describe('cloud shim contract — plan-aware upcoming doses (web/domain/medintake.js upcomingDoses)', () => {
    const TZ = 'Asia/Tokyo'; // UTC+9, no DST
    // 2026-08-16T00:00Z === 09:00 on 2026-08-16 in Tokyo.
    const NOW = Date.UTC(2026, 7, 16, 0, 0);
    const HOUR = 3600_000;

    function seedMed(overrides = {}) {
        return {
            recordId: 1,
            clientTs: NOW,
            deleted: false,
            name: 'Metformin',
            dosage: '500mg',
            schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }),
            archived: false,
            start_date: null,
            end_date: null,
            inventory_count: null,
            tz_shift_policy: 'strict',
            created_at: '2026-01-01T00:00:00.000Z',
            ...overrides
        };
    }

    function routerWith(seedRecords) {
        const records = createInMemoryRecordsPort(seedRecords);
        return createApiRouter({}, {
            records, win: {}, now: () => NOW, timeZone: TZ
        });
    }

    it('forecasts a full week in the tracked timezone, not the device one', async () => {
        const call = routerWith({ medication: [seedMed()] });

        const doses = await call('/api/medications/upcoming?days=7', 'GET');

        // 08:00 Tokyo has already passed today (it is 09:00 there), so the
        // week runs Aug 17..Aug 23 — seven doses, one per day.
        expect(doses.map((d) => d.local_date)).toEqual([
            '2026-08-17', '2026-08-18', '2026-08-19',
            '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23'
        ]);
        expect(doses.every((d) => d.local_time === '08:00')).toBe(true);
        expect(doses.map((d) => d.day_offset)).toEqual([1, 2, 3, 4, 5, 6, 7]);
        // 08:00 Tokyo on Aug 17 is 23:00Z on Aug 16 — proof the instant was
        // computed in Tokyo rather than in whatever zone the runner is in.
        expect(doses[0].scheduled_at).toBe('2026-08-16T23:00:00.000Z');
        expect(doses[0]).toMatchObject({
            medication_id: 1, med_name: 'Metformin', dosage: '500mg', source: 'schedule'
        });
        expect(doses[0].step_number).toBeUndefined();
    });

    it('reads a legacy "HH:MM" schedule string as a daily one-dose schedule', async () => {
        const call = routerWith({ medication: [seedMed({ schedule: '20:00' })] });

        const doses = await call('/api/medications/upcoming?days=2', 'GET');

        expect(doses).toHaveLength(2);
        expect(doses[0].local_date).toBe('2026-08-16');
        expect(doses[0].local_time).toBe('20:00');
    });

    it('surfaces an approved plan\'s steps with their number and note, then resumes the normal schedule', async () => {
        const steps = [
            {
                medicationId: 1,
                medName: 'Metformin',
                stepNumber: 1,
                totalSteps: 2,
                scheduledAtMs: NOW + 3 * HOUR,
                note: 'Metformin (strict — gradual shift): step 1/2 — 14:00 JST old / 12:00 GMT new'
            },
            {
                medicationId: 1,
                medName: 'Metformin',
                stepNumber: 2,
                totalSteps: 2,
                // 12:00 Tokyo on Aug 17 — after that day's normal 08:00 slot,
                // so the transition is still running when it would land.
                scheduledAtMs: NOW + 27 * HOUR,
                note: 'Metformin (strict — gradual shift): step 2/2 — 14:00 JST old / 12:00 GMT new'
            }
        ];
        const call = routerWith({
            medication: [seedMed()],
            tzplan: [{
                recordId: 'tzplan-current',
                clientTs: NOW,
                deleted: false,
                old_tz: 'Asia/Tokyo',
                new_tz: 'Europe/London',
                status: 'APPROVED',
                created_at: '2026-08-15T00:00:00.000Z',
                steps
            }]
        });

        const doses = await call('/api/medications/upcoming?days=7', 'GET');

        const stepRows = doses.filter((d) => d.source === 'tz_step');
        expect(stepRows).toHaveLength(2);
        expect(stepRows[0]).toMatchObject({
            step_number: 1, total_steps: 2, note: steps[0].note, local_time: '12:00'
        });
        expect(stepRows[1]).toMatchObject({
            step_number: 2, total_steps: 2, note: steps[1].note, local_date: '2026-08-17'
        });

        // The Aug-17 08:00 dose lands mid-transition (the last step is at
        // 12:00 that day), so the steps replace it...
        const dates = doses.filter((d) => d.source === 'schedule').map((d) => d.local_date);
        expect(dates).not.toContain('2026-08-17');
        // ...and the normal schedule resumes on its own from the day after the
        // last step, instead of staying suppressed for the whole horizon.
        expect(dates).toEqual([
            '2026-08-18', '2026-08-19', '2026-08-20',
            '2026-08-21', '2026-08-22', '2026-08-23'
        ]);
    });

    it('drops a slot that has already been taken or skipped', async () => {
        const call = routerWith({
            medication: [seedMed()],
            intake: [{
                // The real deterministic slot id: the projection matches a
                // stored row to its forecast slot by exact id (bd med-wi09.1).
                recordId: `intake-1-${Date.UTC(2026, 7, 16, 23, 0) / 1000}`,
                clientTs: NOW,
                deleted: false,
                medication_id: 1,
                // 08:00 Tokyo on Aug 17.
                scheduled_at: '2026-08-16T23:00:00.000Z',
                taken_at: '2026-08-16T23:05:00.000Z',
                status: 'TAKEN',
                snoozed_until: null,
                source: 'schedule'
            }]
        });

        const doses = await call('/api/medications/upcoming?days=3', 'GET');

        expect(doses.map((d) => d.local_date)).toEqual(['2026-08-18', '2026-08-19']);
    });

    // planDoses' medication-level start gate used to be `start_date > now`,
    // which in a day-by-day forecast walk skipped the med for exactly the
    // window containing its first dose — the next window then began after that
    // dose, so a course starting tomorrow silently lost its first day.
    it('includes a course that starts inside the forecast window, from its start onward', async () => {
        const call = routerWith({
            medication: [seedMed({
                name: 'NewCourse',
                // Midnight Tokyo on Aug 17 — after `now` (09:00 Tokyo, Aug 16).
                start_date: '2026-08-16T15:00:00.000Z'
            })]
        });

        const doses = await call('/api/medications/upcoming?days=3', 'GET');

        expect(doses.map((d) => d.local_date)).toEqual([
            '2026-08-17', '2026-08-18', '2026-08-19'
        ]);
    });

    it('still excludes doses before the course starts and courses starting past the horizon', async () => {
        // Course opens 15:00 Tokyo on Aug 17, so that day's 08:00 dose is not
        // part of it.
        const midCourse = routerWith({
            medication: [seedMed({ start_date: '2026-08-17T06:00:00.000Z' })]
        });
        expect((await midCourse('/api/medications/upcoming?days=3', 'GET')).map((d) => d.local_date))
            .toEqual(['2026-08-18', '2026-08-19']);

        const later = routerWith({
            medication: [seedMed({ start_date: '2026-09-01T00:00:00.000Z' })]
        });
        expect(await later('/api/medications/upcoming?days=3', 'GET')).toEqual([]);
    });

    it('clamps the requested window', async () => {
        const call = routerWith({ medication: [seedMed()] });

        // days=0 / garbage falls back to the 7-day default rather than
        // "everything"; an oversized ask is clamped, not honoured.
        expect(await call('/api/medications/upcoming?days=0', 'GET')).toHaveLength(7);
        expect(await call('/api/medications/upcoming?days=abc', 'GET')).toHaveLength(7);
        expect(await call('/api/medications/upcoming?days=999', 'GET')).toHaveLength(30);
    });
});

// bd med-wi09.12 — ledger v2 activation. Nothing stores a PENDING prediction:
// before the ledger cut the stored rows are the truth, from the cut on the
// projection regenerates doses from history (medsched / tztransition) + lineage
// and unions the stored evidence, deduped by id. Driven through the shim
// (installApiShim writes the ledgercut row) and the /api routes the screens use.
describe('ledger v2 — doses regenerated from the cut (bd med-wi09.12)', () => {
    const TZ = 'UTC';
    const HOUR = 3600_000;
    const iso = (ms) => new Date(ms).toISOString();
    const DAILY = (t) => JSON.stringify({ type: 'daily', times: [t] });
    const slot = (ms) => `intake-7-${ms / 1000}`;
    // Sun 2026-10-18 … Thu 2026-10-22, all UTC.
    const day = (d, h, m = 0) => Date.UTC(2026, 9, d, h, m);
    const med = (created = '2026-10-18T06:00:00.000Z') => ({
        recordId: 7,
        clientTs: 1,
        deleted: false,
        name: 'Metformin',
        dosage: '500mg',
        schedule: DAILY('08:00'),
        archived: false,
        start_date: null,
        end_date: null,
        inventory_count: 30,
        tz_shift_policy: 'flexible',
        created_at: created
    });
    const pending = (recordId, ms, extra = {}) => ({
        recordId,
        clientTs: 0,
        deleted: false,
        medication_id: 7,
        scheduled_at: iso(ms),
        taken_at: null,
        status: 'PENDING',
        snoozed_until: null,
        source: 'schedule',
        ...extra
    });
    const cutRow = (ms) => ({ recordId: 'ledgercut', clientTs: 0, deleted: false, at: iso(ms) });

    let env = null;
    let nowMs = 0;
    const realFetch = globalThis.fetch;
    const open = (seedRecords, at) => {
        nowMs = at;
        env = loadCloudShimFrontendEnv({ seedRecords, now: () => nowMs, timeZone: TZ });
        // A take best-effort POSTs /api/telegram/cancel-refire (med-r3dm).
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        return env;
    };
    const doses = (fromMs, toMs) => env.window.apiCall(`/api/doses?from=${iso(fromMs)}&to=${iso(toMs)}`);
    const shape = (rows) => rows.map((r) => [r.plannedAt, r.state]);

    afterEach(async () => {
        await materializationSettled();
        if (env) env.cleanup();
        env = null;
        globalThis.fetch = realFetch;
    });

    // Socrates' case: the schedule moves 08:00 → 20:00 on Tuesday while this
    // device is closed (no sweep ever ran on it). Wednesday's open regenerates
    // Monday and Tuesday from history. Tuesday's untaken 08:00 gives way to
    // Tuesday's 20:00 (one dose per slot per day — Archie's F3 ruling).
    it('Mon/Tue/Wed: a schedule edit made Tuesday while closed regenerates Tuesday from history', async () => {
        open({ medication: [med()], ledgercut: [cutRow(day(18, 7))] }, day(20, 12));
        await env.window.apiCall('/api/medications/7', 'POST', {
            name: 'Metformin', dosage: '500mg', schedule: DAILY('20:00'), tz_shift_policy: 'flexible', inventory_count: 30
        });

        nowMs = day(21, 10);
        expect(shape(await doses(day(18, 0), day(22, 10)))).toEqual([
            [iso(day(18, 8)), 'due'],
            [iso(day(19, 8)), 'due'],
            // Tuesday 08:00 (untaken at the edit) was replaced by Tuesday 20:00,
            // Wednesday 08:00 by Wednesday 20:00 — the edit's lineage.
            [iso(day(20, 20)), 'due'],
            [iso(day(21, 20)), 'upcoming']
        ]);

        // A regenerated dose is actionable at its exact id: the take writes
        // the evidence there, nothing else.
        const res = await env.window.apiCall('/api/doses/act', 'POST', { occ_ids: [slot(day(19, 8))], action: 'take' });
        expect(res).toMatchObject({ updated: 1, failed: 0 });
        expect((await env.records.list('intake')).map((i) => [i.recordId, i.status, i.rev]))
            .toEqual([[slot(day(19, 8)), 'TAKEN', 1]]);
        expect((await doses(day(19, 0), day(20, 23))).map((r) => r.state)).toEqual(['taken', 'due']);
    });

    it('pre-cut rows are untouched; a post-cut PENDING row from an old client reads as no evidence', async () => {
        open({
            medication: [med('2026-10-01T00:00:00.000Z')],
            ledgercut: [cutRow(day(19, 12))],
            intake: [
                // Before the cut: as stored, orphaned instant and all.
                pending('intake-7-legacy-a', day(18, 9)),
                { ...pending(slot(day(18, 8)), day(18, 8)), status: 'TAKEN', taken_at: iso(day(18, 8)) },
                // After the cut, written by an old client that still predicted.
                pending(slot(day(20, 9)), day(20, 9)), // instant no history yields
                pending(slot(day(20, 8)), day(20, 8), { snoozed_until: iso(day(20, 13)) }) // a real slot
            ]
        }, day(20, 12));

        // 17 Oct: before the cut day, nothing stored — absent. 19 Oct 08:00:
        // the cut day regenerates from its midnight (N2), and no stored row
        // holds that instant — due. 20 Oct 09:00: the old client's
        // prediction — hidden.
        expect(shape(await doses(day(17, 0), day(20, 12)))).toEqual([
            [iso(day(18, 8)), 'taken'],
            [iso(day(18, 9)), 'due'],
            [iso(day(19, 8)), 'due'],
            [iso(day(20, 8)), 'snoozed'] // its stored snooze rides on the real slot
        ]);
        const history = await env.window.apiCall('/api/history?days=7');
        expect(history.map((h) => h.scheduled_at)).toEqual([
            iso(day(20, 8)), iso(day(19, 8)), iso(day(18, 9)), iso(day(18, 8))
        ]);
    });

    // bd med-ry7b.3 merge gate (Archie 4709): the pending-only read has no age
    // cap. A stored PENDING row from long before the cut still reaches the
    // timeline's focus card count, next to the doses regenerated after the cut.
    it('a stored PENDING row 120 days before the cut reaches the pending read, the focus card and +N', async () => {
        const ancient = day(18, 9) - 120 * 24 * HOUR;
        open({
            medication: [med('2026-06-01T00:00:00.000Z')],
            ledgercut: [cutRow(day(18, 7))],
            intake: [pending('intake-7-legacy-old', ancient)]
        }, day(20, 12));

        const read = await env.window.apiCall(`/api/doses?status=due,snoozed&to=${iso(nowMs)}`);
        expect(shape(read)).toEqual([
            [iso(ancient), 'due'],
            [iso(day(18, 8)), 'due'],
            [iso(day(19, 8)), 'due'],
            [iso(day(20, 8)), 'due']
        ]);

        const { document } = env;
        env.window.Date.now = () => nowMs;
        env.window.loadMeds = async () => {};
        env.window.medications = [{ id: 7, name: 'Metformin', dosage: '500mg' }];
        await env.window.loadTimeline({ anchor: true });
        const focus = document.querySelector('#med-timeline-list .wg-tl-focus');
        expect(focus.querySelector('.wg-timeline__row').dataset.occIds).toBe(slot(day(20, 8)));
        expect(focus.querySelector('.wg-tl-focus__label .wg-meta').textContent.trim()).toBe('+3 more pending');
    });

    it('day one: stuck pendings show as due with their dates, and nothing writes PENDING', async () => {
        open({
            medication: [med('2026-10-01T00:00:00.000Z')],
            intake: [pending(slot(day(16, 8)), day(16, 8)), pending(slot(day(17, 8)), day(17, 8))]
        }, day(18, 12));
        await materializationSettled();
        // First boot of this client wrote the cut: floored, put-if-absent.
        expect(await env.records.list('ledgercut')).toEqual([
            expect.objectContaining({ recordId: 'ledgercut', clientTs: 0, at: iso(day(18, 12)) })
        ]);

        const rows = await doses(day(15, 0), day(18, 12));
        expect(rows.map((r) => [r.localDate, r.localTime, r.state])).toEqual([
            ['2026-10-16', '08:00', 'due'],
            ['2026-10-17', '08:00', 'due'],
            // Today's 08:00 is before the cut (12:00, this boot) with no row:
            // the cut day regenerates from its midnight (N2) — due.
            ['2026-10-18', '08:00', 'due']
        ]);
        await env.window.apiCall('/api/history?days=7');
        await env.window.apiCall('/api/medications/next-intake');
        nowMs = day(19, 12);
        await doses(day(15, 0), day(19, 12));
        expect((await env.records.list('intake')).map((i) => i.recordId))
            .toEqual([slot(day(16, 8)), slot(day(17, 8))]);
    });

    // bd med-wi09.16 — a string med recordId against numeric intake ids (imported
    // vault) must still match: no duplicate slot, no missing name.
    it('string med recordId vs numeric intake medication_id: no duplicate, name resolved', async () => {
        const SLOT_MS = day(18, 8);
        const records = createInMemoryRecordsPort({
            medication: [{ ...med(), recordId: '7' }],
            intake: [pending(slot(SLOT_MS), SLOT_MS)]
        });
        const domain = createIntakeDomain({ records, now: () => day(18, 9), timeZone: TZ });
        await createIntakeDomain({ records, now: () => SLOT_MS - HOUR, timeZone: TZ })
            .confirmSchedule({ scheduledAt: new Date(SLOT_MS).toISOString(), medicationIds: [7] });
        const rows = await records.list('intake');
        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe('TAKEN');
        expect((await domain.listWindow())[0].medication_name).toBe('Metformin');

        // logPast finds the med by String id.
        await expect(domain.logPast(7, SLOT_MS - 86400_000)).resolves.toBeDefined();

        // Reminder horizon: the slot is a medication entry (med found by String
        // id); the TAKEN slot just logged is not nagged again.
        const horizon = (intakes) => computeReminderHorizon({
            medications: [{ ...med(), recordId: '7' }],
            intakes,
            timeZone: TZ,
            now: SLOT_MS - HOUR
        }).filter((e) => e.kind === 'medication' && e.fireAtUnix === SLOT_MS / 1000);
        expect(horizon([])).toHaveLength(1);
        expect(horizon(await records.listRaw('intake'))).toHaveLength(0);
    });

    it.each(['app', 'mcp', 'telegram', 'native'])('a take via %s beats the assistant\'s removal at the same rev, whichever came first (bd med-kjl9)', (via) => {
        const row = (over) => ({ ...pending(slot(day(19, 8)), day(19, 8)), rev: 1, ...over });
        for (const [takenAt, removedAt] of [[day(18, 8), day(18, 9)], [day(18, 9), day(18, 8)]]) {
            const take = row({ status: 'TAKEN', taken_at: iso(takenAt), acted_at: iso(takenAt), clientTs: takenAt, via });
            const removal = row({ status: 'SKIPPED', acted_at: iso(removedAt), clientTs: removedAt, via: REMOVAL_VIA });
            expect(mergeIntake(take, removal)).toEqual(take);
            expect(mergeIntake(removal, take)).toEqual(take);
        }
    });

    it('medications.intake.delete: skips the planned doses it names, names a taken one, writes nothing else (bd med-kjl9)', async () => {
        const at = day(18, 9);
        const [past, next, orphan, snoozed, taken] = [slot(day(18, 8)), slot(day(19, 8)), slot(day(19, 15)), slot(day(20, 8)), slot(day(21, 8))];
        const records = createInMemoryRecordsPort({
            medication: [med()], ledgercut: [cutRow(day(18, 0))],
            intake: [
                pending(orphan, day(19, 15)),
                pending(snoozed, day(20, 8), { snoozed_until: iso(day(20, 9)) }),
                pending('intake-manual-1-1', day(19, 10), { status: 'UNTAKEN', rev: 2, via: 'app' }),
                pending(taken, day(21, 8), { status: 'TAKEN', taken_at: iso(day(18, 7)), rev: 1, via: 'app' }),
            ],
        });
        const domain = createIntakeDomain({ records, now: () => at, timeZone: TZ, via: 'mcp' });
        const stored = new Map((await records.listRaw('intake')).map((r) => [r.recordId, { ...r }]));
        const ids = [past, next, orphan, snoozed, taken, slot(day(19, 16)), next, 'intake-manual-1-1'];
        expect(await domain.deleteFutureIntakes(ids)).toEqual({
            status: 'skipped', skipped_count: 2, requested_count: 8,
            doses: [
                ...[day(19, 8), day(20, 8)].map((ms) => ({ medication: 'Metformin', scheduled_at: iso(ms), status: 'SKIPPED' })),
                { medication: 'Metformin', scheduled_at: iso(day(21, 8)), status: 'TAKEN', taken_at: iso(day(18, 7)) },
            ],
        });
        const rows = new Map((await records.listRaw('intake')).map((r) => [r.recordId, r]));
        expect(rows.get(next)).toMatchObject({ status: 'SKIPPED', rev: 1, via: 'mcp-remove' });
        for (const id of [orphan, taken, 'intake-manual-1-1']) expect(rows.get(id)).toEqual(stored.get(id));
        expect([...rows.keys()].sort()).toEqual([next, orphan, snoozed, taken, 'intake-manual-1-1'].sort());
        expect((await domain.occurrences({ fromMs: day(19, 0), toMs: day(19, 9) })).map((r) => [r.state, r.via])).toEqual([['skipped', 'mcp']]);
        // Asked again: nothing left to do.
        expect(await domain.deleteFutureIntakes(ids)).toMatchObject({ status: 'unchanged', skipped_count: 0, doses: [{ status: 'TAKEN' }] });
    });

    it('a deleted dose stays deleted once it comes due: the tombstone hides the regenerated slot', async () => {
        const SLOT_MS = day(18, 8);
        const records = createInMemoryRecordsPort({ medication: [med()], ledgercut: [cutRow(day(18, 0))] });
        let at = day(18, 7); // an hour before the slot
        const domain = createIntakeDomain({ records, now: () => at, timeZone: TZ });
        // What medications.intake.delete left at a planned slot before bd med-kjl9.
        await records.del('intake', slot(SLOT_MS));

        at = day(18, 9);
        expect(await domain.occurrences({ fromMs: day(18, 0), toMs: at })).toEqual([]);
        expect((await domain.act({ occIds: [slot(SLOT_MS)], action: 'take' })).failures)
            .toEqual([{ id: slot(SLOT_MS), reason: 'not_found' }]);
        expect(await records.list('intake')).toEqual([]);
    });

    // codex review: with no PENDING rows to tombstone, the archive flip itself
    // (a medsched row) must cancel the open doses and keep archived days empty.
    it('archiving cancels the open derived doses and un-archiving brings none of them back', async () => {
        open({ medication: [med()], ledgercut: [cutRow(day(18, 0))] }, day(19, 12));
        const body = (archived) => ({
            name: 'Metformin', dosage: '500mg', schedule: DAILY('08:00'), tz_shift_policy: 'flexible', inventory_count: 30, archived
        });
        await env.window.apiCall('/api/medications/7', 'POST', body(true));
        nowMs = day(21, 12);
        await env.window.apiCall('/api/medications/7', 'POST', body(false));

        nowMs = day(21, 13);
        expect(shape(await doses(day(18, 0), day(22, 10)))).toEqual([[iso(day(22, 8)), 'upcoming']]);
        expect(await env.records.list('intake')).toEqual([]);
    });

    // bd med-2ss1: a stored open row (snoozed, undone, an old client's PENDING)
    // follows the archive's history row like a derived dose; nothing deletes it.
    describe('archiving a medicine with stored open doses', () => {
        const SLOT = slot(day(20, 8));
        const seed = () => ({ medication: [med()], ledgercut: [cutRow(day(18, 0))] });
        const doseAt = (records, at, via) => createIntakeDomain({ records, now: () => at, timeZone: TZ, ...(via ? { via } : {}) });
        const save = async (records, at, over) => createMedicationsDomain({ records, now: () => at, timeZone: TZ, rxnorm: null })
            .update(7, { ...(await records.list('medication'))[0], ...over });
        const OPEN = {
            snoozed: (records) => doseAt(records, day(20, 9)).act({ occIds: [SLOT], action: 'snooze', minutes: 600 }),
            undone: async (records) => {
                await doseAt(records, day(20, 9)).act({ occIds: [SLOT], action: 'take' });
                await doseAt(records, day(20, 9, 5)).act({ occIds: [SLOT], action: 'undo' });
            },
            'old PENDING': (records) => records.put('intake', pending(SLOT, day(20, 8))),
        };
        const stored = async (records) => (await records.listRaw('intake')).map((i) => [i.recordId, !!i.deleted, i.status]);

        it.each(Object.keys(OPEN).flatMap((state) => [['take', state], ['skip', state]]))('a %s on another device survives (%s here)', async (action, state) => {
            const here = createInMemoryRecordsPort(seed());
            await OPEN[state](here);
            const there = createInMemoryRecordsPort({ ...seed(), intake: await here.listRaw('intake') });
            expect(await doseAt(there, day(20, 10)).act({ occIds: [SLOT], action })).toMatchObject({ updated: 1 });
            await save(here, day(20, 10, 30), { archived: true });

            const [mine, theirs] = [(await here.listRaw('intake'))[0], (await there.listRaw('intake'))[0]];
            const merged = mergeIntake(mine, theirs);
            expect(mergeIntake(theirs, mine)).toEqual(merged);
            await here.put('intake', merged);
            for (const r of await there.listRaw('stock')) await here.put('stock', r);
            const seen = await doseAt(here, day(20, 11)).occurrences({ fromMs: day(20, 0), toMs: day(20, 23) });
            expect(shape(seen)).toEqual([[iso(day(20, 8)), action === 'take' ? 'taken' : 'skipped']]);
            const [m] = await createMedicationsDomain({ records: here, now: () => day(20, 11), timeZone: TZ, rxnorm: null }).list({ archived: true });
            expect(m.inventory_count).toBe(action === 'take' ? 29 : 30);
        });

        it.each(Object.keys(OPEN))('no reader shows, rings or takes the cancelled dose, nor after it is active again (%s)', async (state) => {
            open(seed(), day(20, 12));
            const { records } = env;
            await OPEN[state](records);
            const row = await stored(records);
            const body = (archived) => ({
                name: 'Metformin', dosage: '500mg', schedule: DAILY('08:00'), tz_shift_policy: 'flexible', inventory_count: 30, archived
            });
            const api = env.window.apiCall;
            const horizon = async () => (await computeReminderEntries({}, { records, timeZone: TZ })).filter((e) => e.kind === 'medication');
            vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
            try {
                // Control: the stored row is the open dose before the archive.
                expect(shape(await doses(day(20, 0), day(20, 12)))).toEqual([[iso(day(20, 8)), state === 'snoozed' ? 'snoozed' : 'due']]);
                expect(await openMedSlots({}, [day(20, 8)], { records, timeZone: TZ })).toEqual(new Set(state === 'snoozed' ? [] : [day(20, 8)]));
                if (state === 'snoozed') expect((await horizon()).map((e) => e.fireAtUnix)).toContain(day(20, 19) / 1000);

                await api('/api/medications/7', 'POST', body(true));
                expect(await stored(records)).toEqual(row);
                const quiet = async () => {
                    expect(await doses(day(18, 0), nowMs)).toEqual([]);
                    expect(await api('/api/history?days=7')).toEqual([]);
                    expect(await openMedSlots({}, [day(20, 8)], { records, timeZone: TZ })).toEqual(new Set());
                    const domain = doseAt(records, nowMs, 'telegram');
                    expect(await domain.dueToday(nowMs)).toEqual([]);
                    expect(await domain.listWindow({ fromMs: day(18, 0), toMs: nowMs })).toEqual([]); // the brief, analyses
                    expect(await domain.doseLog({ fromMs: day(18, 0), toMs: nowMs })).toEqual([]); // gamification
                    await expect(domain.confirm(SLOT, nowMs)).rejects.toMatchObject({ code: 'not_pending' }); // a Telegram tap
                    expect(await domain.act({ occIds: [SLOT], action: 'take' })).toMatchObject({ updated: 0, failed: 1 });
                    expect(await domain.confirmSchedule({ scheduledAt: iso(day(20, 8)), medicationIds: [7] })).toMatchObject({ failed: 1 });
                };
                await quiet();
                expect(await horizon()).toEqual([]);
                expect(await api('/api/medications/upcoming')).toEqual([]);
                // The settled-day cache must follow too.
                nowMs = day(21, 7);
                vi.setSystemTime(nowMs);
                await quiet();

                await api('/api/medications/7', 'POST', body(false));
                await quiet();
                expect((await horizon()).map((e) => e.fireAtUnix)).not.toContain(day(20, 8) / 1000);
                expect(shape(await doses(day(18, 0), day(21, 12)))).toEqual([[iso(day(21, 8)), 'upcoming']]);
                expect(await stored(records)).toEqual(row);
            } finally {
                vi.useRealTimers();
            }
        });

        it('a stored open dose whose time passed while archived stays hidden; one still ahead at the unarchive is planned again', async () => {
            const records = createInMemoryRecordsPort({
                ...seed(), intake: [pending(slot(day(21, 8)), day(21, 8)), pending(slot(day(22, 8)), day(22, 8))],
            });
            await save(records, day(20, 7), { archived: true });
            const seen = async (at) => shape(await doseAt(records, at).occurrences({ fromMs: day(20, 0), toMs: day(22, 12) }));
            expect(await seen(day(21, 12))).toEqual([]);
            await save(records, day(21, 13), { archived: false });
            expect(await seen(day(21, 14))).toEqual([[iso(day(22, 8)), 'upcoming']]);
            expect(await seen(day(22, 9))).toEqual([[iso(day(22, 8)), 'due']]);
        });

        it('a taken dose undone after the archive is not due while archived, and open again once active', async () => {
            const records = createInMemoryRecordsPort(seed());
            await doseAt(records, day(20, 9)).act({ occIds: [SLOT], action: 'take' });
            await save(records, day(20, 10), { archived: true });
            await doseAt(records, day(20, 11)).act({ occIds: [SLOT], action: 'undo' });
            const seen = async () => shape(await doseAt(records, day(20, 13)).occurrences({ fromMs: day(20, 0), toMs: day(20, 13) }));
            expect(await seen()).toEqual([]);
            await save(records, day(20, 12), { archived: false });
            expect(await seen()).toEqual([[iso(day(20, 8)), 'due']]);
            // Archived once more after the undo: gone for good.
            await save(records, day(20, 12, 10), { archived: true });
            await save(records, day(20, 12, 20), { archived: false });
            expect(await seen()).toEqual([]);
        });

        it('confirming by medicine and time passes a cancelled row and takes the visible one of the same slot', async () => {
            const step = `${SLOT}-tz_step`;
            const undone = (recordId, at) => pending(recordId, day(20, 8), { status: 'UNTAKEN', rev: 2, via: 'app', acted_at: iso(at) });
            const records = createInMemoryRecordsPort({ ...seed(), intake: [undone(SLOT, day(20, 9)), undone(step, day(20, 10, 30))] });
            await save(records, day(20, 10), { archived: true });
            await save(records, day(20, 11), { archived: false });
            const domain = doseAt(records, day(20, 12));
            expect((await domain.occurrences({ fromMs: day(20, 0), toMs: day(20, 12) })).map((o) => [o.occId, o.state])).toEqual([[step, 'due']]);
            expect(await domain.confirmSchedule({ scheduledAt: iso(day(20, 8)), medicationIds: [7] })).toEqual({ status: 'confirmed' });
            expect((await records.listRaw('intake')).map((i) => [i.recordId, i.status])).toEqual([[SLOT, 'UNTAKEN'], [step, 'TAKEN']]);
        });

        it('two devices un-archive one after the other: the dose the archive cancelled stays hidden', async () => {
            const records = createInMemoryRecordsPort(seed());
            await OPEN.undone(records);
            await save(records, day(20, 10), { archived: true });
            await save(records, day(20, 10, 30), { archived: false });
            const again = (await records.list('medsched')).find((h) => h.archived === false);
            await records.put('medsched', { ...again, recordId: `${again.recordId}b`, from: iso(day(20, 10, 40)) });
            expect(await doseAt(records, day(20, 12)).occurrences({ fromMs: day(20, 0), toMs: day(20, 12) })).toEqual([]);
        });

        it('a manual log set back to not taken still blocks deleting its medicine', async () => {
            const log = pending('intake-manual-1-a', day(20, 9), { status: 'UNTAKEN', rev: 2, via: 'app', acted_at: iso(day(20, 9, 5)) });
            const records = createInMemoryRecordsPort({ ...seed(), intake: [log] });
            await save(records, day(20, 10), { archived: true });
            await expect(createMedicationsDomain({ records, now: () => day(20, 11), timeZone: TZ, rxnorm: null }).remove(7))
                .rejects.toMatchObject({ code: 'has_intake_history' });
        });

        it('a snooze another device made after the archive is no action: the dose stays cancelled', async () => {
            const here = createInMemoryRecordsPort(seed());
            const there = createInMemoryRecordsPort(seed());
            await save(here, day(20, 10), { archived: true });
            await doseAt(there, day(20, 10, 30)).act({ occIds: [SLOT], action: 'snooze', minutes: 60 });
            await here.put('intake', (await there.listRaw('intake'))[0]);
            await save(here, day(20, 11), { archived: false });
            expect(await doseAt(here, day(20, 13)).occurrences({ fromMs: day(20, 0), toMs: day(20, 13) })).toEqual([]);
        });

        it('a medicine archived before archive rows existed: the archived flag hides its stored open dose', async () => {
            const records = createInMemoryRecordsPort({
                medication: [{ ...med(), archived: true }], ledgercut: [cutRow(day(18, 0))], intake: [pending(SLOT, day(20, 8), { status: 'UNTAKEN', rev: 2, via: 'app', acted_at: iso(day(20, 9)) })],
            });
            const seen = async () => shape(await doseAt(records, day(20, 13)).occurrences({ fromMs: day(20, 0), toMs: day(20, 13) }));
            expect(await seen()).toEqual([]);
            // Its first un-archive records that archive, at the medicine's last write
            // (clientTs 1): the undo came later, so the dose is open again.
            await save(records, day(20, 12), { archived: false });
            expect(await seen()).toEqual([[iso(day(20, 8)), 'due']]);
        });

        it('a medicine with only open rows can be deleted, one with a taken or skipped dose cannot; its open rows are no doses', async () => {
            for (const [state, action] of [['undone'], ['snoozed'], ['old PENDING', 'take'], ['old PENDING', 'skip']]) {
                const records = createInMemoryRecordsPort(seed());
                await OPEN[state](records);
                if (action) await doseAt(records, day(20, 10)).act({ occIds: [SLOT], action });
                await save(records, day(20, 11), { archived: true });
                const remove = createMedicationsDomain({ records, now: () => day(20, 12), timeZone: TZ, rxnorm: null }).remove(7);
                if (action) await expect(remove).rejects.toMatchObject({ code: 'has_intake_history' });
                else {
                    await remove;
                    expect(await records.list('medsched')).toEqual([]);
                    const empty = async (r) => expect(await doseAt(r, day(20, 12)).occurrences({ fromMs: day(18, 0), toMs: day(22, 0) })).toEqual([]);
                    await empty(records);
                    // The dose is kept, for a Take from another device; the export carries it.
                    const all = async (r) => (await Promise.all(['medication', 'medsched', 'intake', 'stock', 'ledgercut'].map((t) => r.listRaw(t)))).flat();
                    expect((await records.listRaw('intake')).map((i) => !!i.deleted)).toEqual([false]);
                    const back = vaultToRecords(JSON.parse(JSON.stringify(recordsToVault(await all(records), { now: day(20, 12) }))), { now: day(20, 12) });
                    expect(back.filter((r) => r.recordType === 'intake' && !r.deleted).map((r) => r.recordId)).toEqual([SLOT]);
                    const restored = createInMemoryRecordsPort({ ledgercut: [cutRow(day(18, 0))] });
                    for (const r of back) await restored.put(r.recordType, r);
                    await empty(restored);
                }
            }
        });
    });

    it('a Telegram confirm and an in-app take of the same regenerated dose land on one id', async () => {
        const SLOT_MS = day(18, 8);
        const seed = () => ({ medication: [med()], ledgercut: [cutRow(day(18, 0))] });
        const a = createInMemoryRecordsPort(seed());
        const b = createInMemoryRecordsPort(seed());
        await createIntakeDomain({ records: a, now: () => day(18, 9), timeZone: TZ }).act({ occIds: [slot(SLOT_MS)], action: 'take' });
        await createIntakeDomain({ records: b, now: () => day(18, 10), timeZone: TZ, via: 'telegram' }).confirm(slot(SLOT_MS), day(18, 8, 5));
        const [rowA] = await a.list('intake');
        const [rowB] = await b.list('intake');
        expect([rowA.recordId, rowB.recordId]).toEqual([slot(SLOT_MS), slot(SLOT_MS)]);
        expect([rowA.status, rowB.status, rowA.rev, rowB.rev]).toEqual(['TAKEN', 'TAKEN', 1, 1]);
    });

    // Archie 4934 point 3: nothing writes when a dose comes due, so the shim's
    // dose clock invalidates the intake caches at the projection's next
    // boundary and every mounted surface (Today, Meds) re-reads.
    it('a dose turns due on the clock alone: the next boundary invalidates the dose caches', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            open({ medication: [med()], ledgercut: [cutRow(day(18, 0))] }, day(18, 7, 59));
            const invalidate = vi.spyOn(env.window.DataStore, 'invalidateTags');
            expect(shape(await doses(day(18, 7), day(18, 9)))).toEqual([[iso(day(18, 8)), 'upcoming']]);
            expect(invalidate).not.toHaveBeenCalled();
            nowMs = day(18, 8, 1);
            await vi.advanceTimersByTimeAsync(2 * 60_000);
            expect(invalidate).toHaveBeenCalledWith(expect.arrayContaining(['medications', 'history']));
            expect(shape(await doses(day(18, 7), day(18, 9)))).toEqual([[iso(day(18, 8)), 'due']]);
        } finally {
            vi.useRealTimers();
        }
    });

    // Archie 4934 point 1: a batch resolves one snapshot, so a repeated id
    // must act once — one decrement on confirm, one increment on cancel.
    it('a repeated id in a batch confirm or cancel moves stock once', async () => {
        const records = createInMemoryRecordsPort({ medication: [med()], ledgercut: [cutRow(day(18, 0))] });
        const domain = createIntakeDomain({ records, now: () => day(18, 9), timeZone: TZ });
        const stock = async () => (await records.list('medication'))[0].inventory_count;
        await domain.confirmSchedule({ intakeIds: [slot(day(18, 8)), slot(day(18, 8))] });
        expect(await stock()).toBe(29);
        expect(await domain.cancelIntakes([slot(day(18, 8)), slot(day(18, 8))])).toMatchObject({ cancelled_count: 1 });
        expect(await stock()).toBe(30);
    });

    // F2 (Archie): a past day's zone comes from its evidence, never the device
    // clock. 08:00 taken in Berlin, 20:00 forgotten; the device is now in New
    // York with no tztransition recorded (an unpinned account).
    it('a past day regenerates in the zone its evidence was logged in, not the device zone', async () => {
        const TWICE = JSON.stringify({ type: 'daily', times: ['08:00', '20:00'] });
        const records = createInMemoryRecordsPort({
            medication: [{ ...med(), schedule: TWICE }],
            ledgercut: [cutRow(day(19, 23))] // 20 Oct 01:00 Berlin
        });
        const berlin = createIntakeDomain({ records, now: () => day(20, 7), timeZone: 'Europe/Berlin' });
        expect((await berlin.act({ occIds: [slot(day(20, 6))], action: 'take' })).updated).toBe(1);
        expect((await records.list('intake'))[0].tz).toBe('Europe/Berlin');

        const at = day(21, 2); // 20 Oct 22:00 in New York
        const ny = createIntakeDomain({ records, now: () => at, timeZone: 'America/New_York' });
        // Exactly one due — 20:00 Berlin (18:00Z). No 08:00/20:00 New York
        // phantom (12:00Z, and 00:00Z on the 21st, already past).
        expect(shape(await ny.occurrences({ fromMs: day(19, 22), toMs: at }))).toEqual([
            [iso(day(20, 6)), 'taken'],
            [iso(day(20, 18)), 'due']
        ]);
        // The brief's adherence fold over that day: 1 of 2.
        const log = await ny.listWindow({ fromMs: day(19, 22), toMs: at });
        expect(foldAdherence({ log, meds: await records.list('medication'), nowMs: at }).overall)
            .toEqual({ total: 2, taken: 1 });
        // "Took my meds" acts on exactly that dose (14:00 today in New York),
        // never a phantom.
        expect((await ny.dueToday(at)).map((i) => i.recordId)).toEqual([slot(day(20, 18))]);
    });

    // F3 (Archie): a time edit 08:00 → 20:00 made at 10:00 — one dose today
    // either way, and the reminder horizon reads the same projection (no band).
    it.each([
        ['untaken', false, [[iso(day(20, 20)), 'upcoming']], true],
        ['taken', true, [[iso(day(20, 8)), 'taken']], false]
    ])('a same-day time edit with 08:00 %s: one dose today, and the push agrees', async (_label, taken, today, pushesTonight) => {
        open({ medication: [med()], ledgercut: [cutRow(day(18, 7))] }, day(20, 8, 5));
        if (taken) await env.window.apiCall('/api/doses/act', 'POST', { occ_ids: [slot(day(20, 8))], action: 'take' });
        nowMs = day(20, 10);
        await env.window.apiCall('/api/medications/7', 'POST', {
            name: 'Metformin', dosage: '500mg', schedule: DAILY('20:00'), tz_shift_policy: 'flexible', inventory_count: 30
        });
        nowMs = day(20, 11);
        expect(shape(await doses(day(20, 0), day(20, 23, 59)))).toEqual(today);
        const horizon = computeReminderHorizon({
            medications: await env.records.list('medication'),
            intakes: await env.records.listRaw('intake'),
            scheds: await env.records.list('medsched'),
            timeZone: TZ,
            now: nowMs,
            cutMs: day(18, 7)
        }).filter((e) => e.kind === 'medication').map((e) => e.fireAtUnix * 1000);
        expect(horizon.includes(day(20, 20))).toBe(pushesTonight);
        expect(horizon).toContain(day(21, 20));
    });

    // N1 (Archie): the edit day pairs slots by order — k-th old with k-th new.
    it.each([
        ['08:00 taken, 20:00 untaken → 09:00/21:00', ['08:00', '20:00'], ['09:00', '21:00'],
            [[iso(day(20, 8)), 'taken'], [iso(day(20, 21)), 'upcoming']]],
        ['08:00 taken → 08:00/14:00/20:00', ['08:00', '20:00'], ['08:00', '14:00', '20:00'],
            [[iso(day(20, 8)), 'taken'], [iso(day(20, 14)), 'upcoming'], [iso(day(20, 20)), 'upcoming']]]
    ])('a same-day edit of a twice-daily med (%s at 10:00): no dose lost, none doubled', async (_label, from, to, today) => {
        const times = (list) => JSON.stringify({ type: 'daily', times: list });
        open({ medication: [{ ...med(), schedule: times(from) }], ledgercut: [cutRow(day(18, 7))] }, day(20, 8, 5));
        await env.window.apiCall('/api/doses/act', 'POST', { occ_ids: [slot(day(20, 8))], action: 'take' });
        nowMs = day(20, 10);
        await env.window.apiCall('/api/medications/7', 'POST', {
            name: 'Metformin', dosage: '500mg', schedule: times(to), tz_shift_policy: 'flexible', inventory_count: 29
        });
        nowMs = day(20, 11);
        expect(shape(await doses(day(20, 0), day(20, 23, 59)))).toEqual(today);
    });

    // N2 (Archie): the cut day regenerates from its local midnight; a stored
    // row at the same medication and instant wins.
    it.each([
        ['no stored row: 08:00 is due', [], [[iso(day(20, 8)), 'due', slot(day(20, 8))]]],
        ['a stored PENDING 08:00: one row, the stored one', [pending('intake-7-old-client', day(20, 8))],
            [[iso(day(20, 8)), 'due', 'intake-7-old-client']]]
    ])('first v2 boot at 11:00 — %s', async (_label, intake, want) => {
        open({ medication: [med('2026-10-01T00:00:00.000Z')], intake }, day(20, 11));
        await materializationSettled();
        expect((await env.records.list('ledgercut'))[0].at).toBe(iso(day(20, 11)));
        expect((await doses(day(20, 0), day(20, 11))).map((r) => [r.plannedAt, r.state, r.occId])).toEqual(want);
    });

    // HIGH-1: an old bundle (intake no longer gated) still writes PENDING
    // placeholders after the cut. At a regenerated slot's id it is one row with
    // that dose; at an instant history does not yield it is nothing; its own
    // TAKEN is the dose. A day only the old bundle logged (no tz on any of its
    // evidence) is still regenerated after the cut (NEW-2): its forgotten
    // evening dose is due, and a confirm lands on it.
    it('an old bundle\'s placeholders after the cut: one row per slot, nothing promoted, its TAKEN wins', async () => {
        const v2Take = (ms) => ({ ...pending(slot(ms), ms), status: 'TAKEN', taken_at: iso(ms), rev: 1, via: 'app', tz: TZ, acted_at: iso(ms) });
        const records = createInMemoryRecordsPort({
            medication: [{ ...med(), schedule: JSON.stringify({ type: 'daily', times: ['08:00', '20:00'] }) }],
            ledgercut: [cutRow(day(18, 0))],
            intake: [
                pending(slot(day(18, 8)), day(18, 8)), // on a regenerated slot
                pending(slot(day(18, 9)), day(18, 9)), // an instant no history yields
                v2Take(day(18, 20)),
                { ...pending(slot(day(19, 8)), day(19, 8)), status: 'TAKEN', taken_at: iso(day(19, 8, 10)) } // legacy TAKEN
            ]
        });
        const domain = createIntakeDomain({ records, now: () => day(19, 21), timeZone: TZ });
        expect(shape(await domain.occurrences({ fromMs: day(18, 0), toMs: day(19, 21) }))).toEqual([
            [iso(day(18, 8)), 'due'],
            [iso(day(18, 20)), 'taken'],
            [iso(day(19, 8)), 'taken'],
            [iso(day(19, 20)), 'due']
        ]);
        expect((await domain.withDueRows({ fromMs: day(19, 19), toMs: day(19, 21) })).map((i) => i.recordId))
            .toEqual([slot(day(19, 20))]);
        expect((await domain.confirm(slot(day(19, 20)), day(19, 20, 30))).status).toBe('TAKEN');
        // A v2 take of the placeholder's dose lands on the same id (rev 1).
        expect((await domain.act({ occIds: [slot(day(18, 8))], action: 'take' })).updated).toBe(1);
        expect((await records.list('intake')).find((i) => i.recordId === slot(day(18, 8))))
            .toMatchObject({ status: 'TAKEN', rev: 1 });
    });

    // Round 4 (bd med-wi09.12): not every writer reaches this tab's journal —
    // an old bundle's tab left open after the deploy, a cross-tab message lost
    // to a frozen page, Safari without BroadcastChannel. Such a take, on a day
    // the projection already cached, shows on the next read (the index is
    // fingerprinted against the list), so a second Take here is a no-op
    // instead of a second stock decrement.
    it('a take written past the journal (an old tab) shows on the next read; Take here does not decrement again', async () => {
        const store = new Map();
        const journal = [];
        const put = (type, r) => { store.set(`${type}|${r.recordId}`, { ...r, recordType: type }); journal.push({ type, id: String(r.recordId) }); return r; };
        const rows = (type) => [...store.values()].filter((r) => r.recordType === type);
        const records = {
            list: async (type) => rows(type).filter((r) => !r.deleted),
            listRaw: async (type) => rows(type),
            put: async (type, r) => put(type, r),
            putIfAbsent: async (type, r) => store.get(`${type}|${r.recordId}`) || put(type, r),
            putIfUnchanged: async (type, r, expected) => (store.get(`${type}|${r.recordId}`)?.clientTs === expected.clientTs ? put(type, r) : store.get(`${type}|${r.recordId}`)),
            del: async (type, id) => put(type, { recordId: id, clientTs: Date.now(), deleted: true }),
            changesSince: (type, token) => (typeof token !== 'string'
                ? { token: String(journal.length), ids: null }
                : { token: String(journal.length), ids: journal.slice(Number(token)).filter((j) => j.type === type).map((j) => j.id) }),
        };
        put('medication', med());
        put('ledgercut', cutRow(day(18, 0)));
        const domain = createIntakeDomain({ records, now: () => day(20, 12), timeZone: TZ });
        const span = { fromMs: day(18, 0), toMs: day(20, 12) };
        expect(shape(await domain.occurrences(span))).toEqual([
            [iso(day(18, 8)), 'due'], [iso(day(19, 8)), 'due'], [iso(day(20, 8)), 'due']
        ]);

        // The old tab's TAKEN on Monday (a settled, cached day), straight into
        // the store: no journal entry, no announcement.
        store.set(`intake|${slot(day(19, 8))}`, {
            ...pending(slot(day(19, 8)), day(19, 8)), recordType: 'intake', status: 'TAKEN', taken_at: iso(day(19, 8, 5)), clientTs: day(19, 8, 5)
        });
        expect(shape(await domain.occurrences(span))).toEqual([
            [iso(day(18, 8)), 'due'], [iso(day(19, 8)), 'taken'], [iso(day(20, 8)), 'due']
        ]);
        // Take on the same dose here: already taken, nothing written, stock kept.
        expect(await domain.act({ occIds: [slot(day(19, 8))], action: 'take' })).toMatchObject({ updated: 0, unchanged: 1 });
        expect(rows('medication')[0].inventory_count).toBe(30);

        // Round 5: a same-count edit below the newest stamp. Sunday's PENDING
        // row exists (journaled); a future-skewed row pins the newest clientTs.
        // The old tab then confirms Sunday straight into the store: same row
        // count, same max — only the clientTs sum moves.
        put('intake', { ...pending(slot(day(18, 8)), day(18, 8)), clientTs: 5 });
        put('intake', { ...pending('intake-7-skewed', day(18, 9)), status: 'SKIPPED', clientTs: day(30, 0) });
        expect(shape(await domain.occurrences(span))[0]).toEqual([iso(day(18, 8)), 'due']);
        store.set(`intake|${slot(day(18, 8))}`, {
            ...pending(slot(day(18, 8)), day(18, 8)), recordType: 'intake', status: 'TAKEN', taken_at: iso(day(18, 8, 5)), clientTs: 6
        });
        expect(shape(await domain.occurrences(span))[0]).toEqual([iso(day(18, 8)), 'taken']);
        expect(await domain.act({ occIds: [slot(day(18, 8))], action: 'take' })).toMatchObject({ updated: 0, unchanged: 1 });
        expect(rows('medication')[0].inventory_count).toBe(30);
    });
});

// bd med-wi09.1 — one occurrence projection. Every reader of "which doses
// exist and what state are they in" reads GET /api/doses' projection, so on one
// vault state they cannot disagree. The fixture carries every case the old
// readers split on: a stuck past PENDING, a snoozed row, a tombstone, a tz_step
// and a manual log.
describe('one occurrence projection — every reader agrees (bd med-wi09.1)', () => {
    const TZ = 'UTC';
    const NOW = Date.UTC(2026, 7, 16, 12, 0); // 12:00 UTC, Aug 16
    const HOUR = 3600_000;
    const at = (h, day = 16) => Date.UTC(2026, 7, day, h, 0);
    const iso = (ms) => new Date(ms).toISOString();
    const slotId = (medId, ms) => `intake-${medId}-${ms / 1000}`;
    const med = (recordId, name, schedule) => ({
        recordId,
        clientTs: 1,
        deleted: false,
        name,
        dosage: '10mg',
        schedule: JSON.stringify(schedule),
        archived: false,
        start_date: null,
        end_date: null,
        inventory_count: null,
        tz_shift_policy: 'strict',
        created_at: '2026-01-01T00:00:00.000Z'
    });
    const intake = (recordId, medId, ms, extra = {}) => ({
        recordId,
        clientTs: 1,
        deleted: false,
        medication_id: medId,
        scheduled_at: iso(ms),
        taken_at: null,
        status: 'PENDING',
        snoozed_until: null,
        source: 'schedule',
        ...extra
    });
    const STEP_NOTE = 'Losartan: step 1/1 — 09:00 old / 14:00 new';
    const seedRecords = () => ({
        medication: [
            med(1, 'Metformin', { type: 'daily', times: ['08:00', '20:00'] }),
            med(2, 'Losartan', { type: 'daily', times: ['09:00'] }),
            med(3, 'Ibuprofen', { type: 'as_needed' })
        ],
        intake: [
            // Stuck past PENDING: the 08:00 dose nobody acted on.
            intake(slotId(1, at(8)), 1, at(8)),
            // Snoozed past its slot, snooze still running.
            intake(slotId(2, at(9)), 2, at(9), { snoozed_until: iso(NOW + 5 * 60_000) }),
            // Tombstone: tonight's Metformin was deleted on purpose.
            intake(slotId(1, at(20)), 1, at(20), { deleted: true }),
            // Manual log of an as-needed med.
            intake(`intake-manual-${at(10)}-1`, 3, at(10), { status: 'TAKEN', taken_at: iso(at(10)) })
        ],
        // tz_step: an approved plan moves today's Losartan to 14:00.
        tzplan: [{
            recordId: 'tzplan-current',
            clientTs: 1,
            deleted: false,
            old_tz: 'UTC',
            new_tz: 'Asia/Dubai',
            status: 'APPROVED',
            created_at: '2026-08-15T00:00:00.000Z',
            steps: [{
                medicationId: 2, medName: 'Losartan', stepNumber: 1, totalSteps: 1, scheduledAtMs: at(14), note: STEP_NOTE
            }]
        }]
    });

    let env;
    beforeEach(() => {
        env = loadCloudShimFrontendEnv({ seedRecords: seedRecords(), now: () => NOW, timeZone: TZ });
    });
    afterEach(() => {
        env.cleanup();
        env = null;
    });
    const call = (path) => env.window.apiCall(path);
    const range = (fromMs, toMs) => `/api/doses?from=${iso(fromMs)}&to=${iso(toMs)}`;

    it('GET /api/doses: stored rows as-is ∪ future forecast, tombstone hidden, no missed state', async () => {
        const doses = await call(range(NOW - 24 * HOUR, NOW + 24 * HOUR));

        expect(doses.map((d) => [d.occId, d.medId, d.plannedAt, d.source, d.state])).toEqual([
            [slotId(1, at(8)), 1, iso(at(8)), 'schedule', 'due'],
            [slotId(2, at(9)), 2, iso(at(9)), 'schedule', 'snoozed'],
            [`intake-manual-${at(10)}-1`, 3, iso(at(10)), 'manual', 'taken'],
            [slotId(2, at(14)), 2, iso(at(14)), 'tz_step', 'upcoming'],
            // 20:00 Metformin is tombstoned → absent.
            [slotId(1, at(8, 17)), 1, iso(at(8, 17)), 'schedule', 'upcoming'],
            [slotId(2, at(9, 17)), 2, iso(at(9, 17)), 'schedule', 'upcoming']
        ]);
        expect(doses[0]).toMatchObject({
            name: 'Metformin', dosage: '10mg', tz: 'UTC', localDate: '2026-08-16', localTime: '08:00'
        });
        // Evidence channel (bd med-wi09.11): a rev-less stored row is legacy; a
        // forecast row has no evidence at all.
        expect(doses[0].via).toBe('legacy');
        expect(doses[3].via).toBeUndefined();
        expect(doses[1].snoozedUntil).toBe(iso(NOW + 5 * 60_000));
        expect(doses[2].takenAt).toBe(iso(at(10)));
        expect(doses[3].stepNote).toBe(STEP_NOTE);
    });

    // bd med-ry7b.3 — the timeline's focus card reads every pending dose, not
    // just its shown days: status keeps only those states, and pending never
    // expires, so from defaults to the start of the ledger.
    it('GET /api/doses?status=due,snoozed: only pending rows, of any age by default', async () => {
        const old = Date.UTC(2026, 6, 17, 8, 0); // 30 days back
        const veryOld = Date.UTC(2026, 3, 18, 8, 0); // 120 days back
        env.cleanup();
        const seed = seedRecords();
        seed.intake.push(intake(slotId(2, old), 2, old), intake(slotId(2, veryOld), 2, veryOld));
        env = loadCloudShimFrontendEnv({ seedRecords: seed, now: () => NOW, timeZone: TZ });

        const pending = await call(`/api/doses?status=due,snoozed&to=${iso(NOW)}`);
        expect(pending.map((d) => [d.occId, d.state])).toEqual([
            [slotId(2, veryOld), 'due'],
            [slotId(2, old), 'due'],
            [slotId(1, at(8)), 'due'],
            [slotId(2, at(9)), 'snoozed']
        ]);
        expect((await call(`/api/doses?status=due&to=${iso(NOW)}`)).map((d) => d.state)).toEqual(['due', 'due', 'due']);
    });

    it('next-intake, upcoming, the badge, history and the reminder horizon read the same rows', async () => {
        const week = await call(range(NOW - 24 * HOUR, NOW + 7 * 24 * HOUR));
        const upcomingRows = week.filter((d) => d.state === 'upcoming');

        // Home next-intake: the earliest upcoming cluster — the tz_step, since
        // the tombstoned 20:00 is not offered.
        const next = await call('/api/medications/next-intake');
        expect(next).toEqual({
            scheduled_at: upcomingRows[0].plannedAt, medication_ids: [2], medication_names: ['Losartan'],
            medication_scheduled_at: [upcomingRows[0].plannedAt]
        });

        // Schedule tab upcoming: exactly the projection's upcoming rows.
        const upcoming = await call('/api/medications/upcoming?days=7');
        expect(upcoming.map((u) => [u.medication_id, u.scheduled_at]))
            .toEqual(upcomingRows.map((d) => [d.medId, d.plannedAt]));
        expect(upcoming[0]).toMatchObject({ source: 'tz_step', step_number: 1, total_steps: 1, note: STEP_NOTE });

        // Meds badge (bd med-ry7b.4): the timeline's pending read, counted —
        // the stuck PENDING and the snoozed dose (the manual log is taken).
        const badgeRows = await env.window.readPendingDoses(NOW);
        expect(env.window.AppNav.countPendingDoses(badgeRows)).toBe(2);
        expect(badgeRows.map((d) => d.occId))
            .toEqual(week.filter((d) => d.state === 'due' || d.state === 'snoozed').map((d) => d.occId));

        // History: the projection's stored half, legacy wire shape, newest first.
        const history = await call('/api/history?days=1');
        expect(history.map((h) => [h.id, h.status, h.source])).toEqual([
            [`intake-manual-${at(10)}-1`, 'TAKEN', 'schedule'],
            [slotId(2, at(9)), 'PENDING', 'schedule'],
            [slotId(1, at(8)), 'PENDING', 'schedule']
        ]);
        expect(history[1].snoozed_until).toBe(iso(NOW + 5 * 60_000));

        // Reminder horizon: one push per upcoming instant, same instants.
        const records = env.records;
        const entries = computeReminderHorizon({
            medications: await records.list('medication'),
            intakes: await records.listRaw('intake'),
            tzPlan: (await records.list('tzplan'))[0],
            timeZone: TZ,
            now: NOW
        }).filter((e) => e.kind === 'medication');
        // The running snooze fires first, at its end, on its own 09:00 slot's
        // callback (bd med-4j49).
        // The horizon looks one day further than the week above (bd med-qlvo).
        const horizonRows = (await call(range(NOW, NOW + 8 * 24 * HOUR))).filter((d) => d.state === 'upcoming');
        expect(horizonRows.slice(0, upcomingRows.length)).toEqual(upcomingRows);
        const upcomingSlots = [...new Set(horizonRows.map((d) => Date.parse(d.plannedAt) / 1000))];
        expect(entries.map((e) => e.fireAtUnix)).toEqual([(NOW + 5 * 60_000) / 1000, ...upcomingSlots]);
        expect(entries[0]).toMatchObject({ callback: `s:${at(9) / 1000}`, medicationIds: [2] });
        expect(entries[1].medicationIds).toEqual([2]);
        expect(entries.map((e) => e.fireAtUnix)).not.toContain(at(20) / 1000);
    });

    // bd med-wi09.15 — Today's Next up and its take sheet named every missed
    // dose "Medication": the projection's name lookup was strict while the
    // sheet/Schedule match ids as strings. An imported vault can hold a med's
    // recordId as a string while its intakes carry a number (inbox-apply.js).
    it('missed doses carry real medicine names on Today, whatever the id type', async () => {
        env.cleanup();
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [
                    med('7', 'Atorvastatin', { type: 'daily', times: ['08:00'] }),
                    med(8, 'Metformin', { type: 'daily', times: ['08:00'] })
                ],
                intake: [intake(slotId(7, at(8)), 7, at(8)), intake(slotId(8, at(8)), 8, at(8))]
            },
            now: () => NOW,
            timeZone: TZ
        });
        const due = (await call(range(NOW - 24 * HOUR, NOW))).filter((d) => d.state === 'due');
        expect(due.map((d) => [d.name, d.dosage])).toEqual([['Atorvastatin', '10mg'], ['Metformin', '10mg']]);

        const todayJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../features/today.js');
        env.window.eval(fs.readFileSync(todayJs, 'utf8'));
        const features = { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false };
        const medications = await call('/api/medications');
        const missed = (rows) => env.window.TodayDashboard
            .aggregateToday({ features, medications, intake_history: rows }, {}, NOW).missedDoses.value;
        expect(missed(due)).toEqual([{
            scheduledAt: iso(at(8)), names: ['Atorvastatin', 'Metformin'], ids: [7, 8], intakeIds: [slotId(7, at(8)), slotId(8, at(8))]
        }]);
        // Rows cached by the buggy build (name '') still resolve from the
        // cached medications list — the offline doses_pending path.
        expect(missed(due.map((d) => ({ ...d, name: '' })))[0].names).toEqual(['Atorvastatin', 'Metformin']);
    });

    // bd med-ry7b.7 — Today's Next up read its own 24h window: a dose pending
    // for 30h was on the badge and not on Today, a snoozed one the other way
    // round. Next up now paints the badge's pending set from its cache, and a
    // take through Next up flips that one cache, so both repaint without a
    // refetch.
    it('Next up lists the pending set the badge counts; a take from Next up flips it with no refetch', async () => {
        env.cleanup();
        const OLD = at(6, 15); // 30h before NOW
        env = loadCloudShimFrontendEnv({
            seedRecords: {
                medication: [
                    med(1, 'Metformin', { type: 'daily', times: ['06:00'] }),
                    med(2, 'Losartan', { type: 'daily', times: ['09:00'] })
                ],
                intake: [
                    intake(slotId(1, OLD), 1, OLD),
                    intake(slotId(1, at(6)), 1, at(6), { status: 'TAKEN', taken_at: iso(at(6)) }),
                    intake(slotId(2, at(9, 15)), 2, at(9, 15), { status: 'TAKEN', taken_at: iso(at(9, 15)) }),
                    intake(slotId(2, at(9)), 2, at(9), { snoozed_until: iso(NOW + 30 * 60_000) })
                ]
            },
            now: () => NOW,
            timeZone: TZ
        });
        const { window, document } = env;
        installApiCache(window);
        window.eval(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../features/today.js'), 'utf8'));
        const features = { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false };
        const medications = await call('/api/medications');

        const badgeRows = await window.readPendingDoses(NOW);
        const badge = window.AppNav.countPendingDoses(badgeRows);
        expect(badgeRows.map((d) => d.occId)).toEqual(expect.arrayContaining([slotId(1, OLD), slotId(2, at(9))]));

        const root = document.createElement('div');
        document.body.appendChild(root);
        const paint = async () => {
            const state = window.TodayDashboard.aggregateToday(
                { features, medications, intake_history: await window.readCachedPendingDoses() }, {}, NOW);
            window.TodayDashboard.renderToday(state, root, { now: NOW });
            return state.missedDoses.value;
        };
        const groups = await paint();
        expect(groups.flatMap((g) => g.intakeIds).length).toBe(badge);
        expect(groups.flatMap((g) => g.intakeIds)).toEqual(expect.arrayContaining([slotId(1, OLD), slotId(2, at(9))]));
        const oldRow = [...root.querySelectorAll('[data-section="next-up"] [data-next="med-missed"]')]
            .find((r) => r.querySelector('.wg-row__title').textContent === 'Metformin');
        // Older than today: the Schedule tab's wording (pendingSlotLabel).
        const chipText = oldRow.querySelector('.wg-chip--danger').textContent;
        expect(chipText).toBe(`Missed ${window.pendingSlotLabel(new Date(OLD), new Date(NOW))}`);
        expect(chipText).toMatch(/ · (yesterday|\d+ days ago)$/);
        // The snoozed dose is listed as snoozed — the timeline's chip — not Missed.
        const snoozedRow = root.querySelector('[data-section="next-up"] [data-next="med-snoozed"]');
        expect(snoozedRow.querySelector('.wg-row__title').textContent).toBe('Losartan');
        expect(snoozedRow.querySelector('.wg-chip').textContent).toMatch(/^Snoozed until \d\d:\d\d$/);
        expect(snoozedRow.querySelector('.wg-chip--danger')).toBeNull();

        // The Meds tab badge, mounted: app-nav repaints it on the flip's
        // datastore:changed event from the same pending cache.
        const tabbar = document.createElement('nav');
        tabbar.className = 'wg-tabbar';
        const medsTab = document.createElement('a');
        medsTab.setAttribute('data-nav-id', 'meds');
        tabbar.appendChild(medsTab);
        document.body.appendChild(tabbar);
        window.featureSettings = { ...(window.featureSettings || {}), medication: true };
        const setBadge = vi.spyOn(window.WGBottomNav, 'setBadge').mockImplementation(() => {});

        // Take the 30h-old dose from Next up: before the POST goes out, the
        // sheet's optimistic flip is already in the one pending cache Today
        // and the badge read, the badge says badge − 1 — and nothing re-read
        // the pending set for it.
        const realApiCall = window.apiCall;
        const pendingReads = [];
        let atAct = null;
        window.apiCall = async (p, ...rest) => {
            if (String(p).startsWith('/api/doses?status=')) pendingReads.push(p);
            if (p === '/api/doses/act' && !atAct) {
                let badgeAtAct = null;
                await vi.waitFor(() => {
                    badgeAtAct = setBadge.mock.calls.length ? setBadge.mock.calls[setBadge.mock.calls.length - 1] : null;
                    expect(badgeAtAct).toEqual(['meds', badge - 1]);
                }).catch(() => {});
                atAct = { reads: pendingReads.length, groups: await paint(), badge: badgeAtAct };
            }
            return realApiCall(p, ...rest);
        };
        const refresh = vi.spyOn(window, 'refreshMedsAfterMutation').mockImplementation(() => {});
        oldRow.querySelector('[data-action="log-missed"]').click();
        const list = document.getElementById('med-confirm-list');
        await vi.waitFor(() => expect(list.querySelectorAll('.med-confirm-check').length).toBeGreaterThan(0));
        // The take's relay cancel-refire POST (cloud reminders) needs a fetch.
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        try {
            document.getElementById('med-confirm-action-btn').dispatchEvent(new window.Event('click', { bubbles: true }));
            await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
        } finally {
            delete globalThis.fetch;
        }

        expect(atAct.badge).toEqual(['meds', badge - 1]);
        expect(atAct.reads).toBe(0);
        expect(atAct.groups.flatMap((g) => g.intakeIds)).not.toContain(slotId(1, OLD));
        expect(atAct.groups.flatMap((g) => g.intakeIds).length).toBe(badge - 1);
    });

    // The cluster the Home card shows is read off the projection rows; the raw
    // planner disagrees whenever a stored row keeps or cancels a dose.
    describe('next-intake reads the projection (bd med-wi09.18)', () => {
        const EARLY = at(6);
        const reload = (seed) => {
            env.cleanup();
            env = loadCloudShimFrontendEnv({ seedRecords: seed, now: () => EARLY, timeZone: TZ });
        };

        it('a kept 08:00 is shown, not the edited 09:00; cancelled and archived doses are not', async () => {
            reload({
                medication: [
                    // Edited 08:00 → 09:00 after today's 08:00 row was stored untaken.
                    med(1, 'Metformin', { type: 'daily', times: ['09:00'] }),
                    // 07:00 today was cancelled (tombstone); the planner still yields it.
                    med(2, 'Losartan', { type: 'daily', times: ['07:00'] }),
                    // Archived, with a stored PENDING row in the 08:00 cluster.
                    { ...med(3, 'Aspirin', { type: 'daily', times: ['08:00'] }), archived: true }
                ],
                intake: [
                    // Ledger v2 (bd med-wi09.12): a post-cut PENDING row is no
                    // evidence, so the untaken 08:00 is stored as UNTAKEN.
                    intake(slotId(1, at(8)), 1, at(8), { status: 'UNTAKEN' }),
                    intake(slotId(2, at(7)), 2, at(7), { deleted: true }),
                    intake(slotId(3, at(8)), 3, at(8))
                ]
            });

            const next = await call('/api/medications/next-intake');
            expect(next).toEqual({
                scheduled_at: iso(at(8)), medication_ids: [1], medication_names: ['Metformin'], medication_scheduled_at: [iso(at(8))]
            });
        });

        it('a two-med cluster 5 min apart: each at its own instant, also a tz_step', async () => {
            const step = at(8) + 5 * 60_000;
            reload({
                medication: [
                    med(1, 'Metformin', { type: 'daily', times: ['08:00'] }),
                    med(2, 'Losartan', { type: 'daily', times: ['14:00'] })
                ],
                intake: [],
                tzplan: [{
                    ...seedRecords().tzplan[0],
                    steps: [{ medicationId: 2, medName: 'Losartan', stepNumber: 1, totalSteps: 1, scheduledAtMs: step, note: 'step' }]
                }]
            });

            const next = await call('/api/medications/next-intake');
            // Each med carries its own instant in the cluster (bd med-s2q8).
            expect(next).toMatchObject({
                scheduled_at: iso(at(8)), medication_ids: [1, 2], medication_scheduled_at: [iso(at(8)), iso(step)]
            });
        });
    });
});

// bd med-wi09.9 — schedule history: one immutable medsched-* row per change,
// so the planner can regenerate the past. Nothing reads it yet.
describe('schedule history — medsched-* on every schedule/policy edit (bd med-wi09.9)', () => {
    const DAILY = (t) => JSON.stringify({ type: 'daily', times: [t] });
    const legacyMed = () => ({
        recordId: 7,
        clientTs: 1,
        deleted: false,
        name: 'Metformin',
        dosage: '500mg',
        schedule: DAILY('08:00'),
        archived: false,
        tz_shift_policy: 'flexible',
        created_at: '2026-01-01T00:00:00.000Z'
    });
    const edit = (schedule, policy = 'flexible') => ({
        name: 'Metformin', dosage: '500mg', schedule, tz_shift_policy: policy
    });
    let env = null;

    afterEach(() => {
        if (env) env.cleanup();
        env = null;
    });

    it('create writes the base generation; schedule and policy edits each add one; other edits add none', async () => {
        // Each write a minute apart, so the effective order is the edit order.
        let t = Date.parse('2026-07-01T09:00:00Z');
        env = loadCloudShimFrontendEnv({ now: () => (t += 60_000) });
        const { id } = await env.window.apiCall('/api/medications', 'POST', edit(DAILY('08:00')));
        // med-cb7i: the create path keeps the schedule it is given (never defaults to as_needed).
        expect((await env.records.list('medication')).map((m) => m.schedule)).toEqual([DAILY('08:00')]);
        let hist = await env.records.list('medsched');
        expect(hist).toHaveLength(1);
        expect(hist[0].recordId).toMatch(new RegExp(`^medsched-${id}-\\d+-base$`));
        expect(hist[0]).toMatchObject({ medication_id: id, schedule: DAILY('08:00'), tz_shift_policy: 'flexible' });

        await env.window.apiCall(`/api/medications/${id}`, 'POST', { ...edit(DAILY('08:00')), dosage: '850mg' });
        expect(await env.records.list('medsched')).toHaveLength(1);

        await env.window.apiCall(`/api/medications/${id}`, 'POST', { ...edit(DAILY('09:00')), dosage: '850mg' });
        await env.window.apiCall(`/api/medications/${id}`, 'POST', { ...edit(DAILY('09:00'), 'strict'), dosage: '850mg' });
        hist = sortByEffective(await env.records.list('medsched'), 'from');
        expect(hist.map((h) => [h.schedule, h.tz_shift_policy])).toEqual([
            [DAILY('08:00'), 'flexible'], [DAILY('09:00'), 'flexible'], [DAILY('09:00'), 'strict']
        ]);
        expect(hist.every((h) => String(h.medication_id) === String(id))).toBe(true);
    });

    it('the first edit of a med that predates history backfills its old generation at the clientTs floor', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [legacyMed()] } });
        await env.window.apiCall('/api/medications/7', 'POST', edit(DAILY('10:00')));
        const [base, change] = sortByEffective(await env.records.list('medsched'), 'from');
        expect(base).toMatchObject({
            recordId: `medsched-7-${Date.parse('2026-01-01T00:00:00Z') / 1000}-base`,
            clientTs: 0,
            schedule: DAILY('08:00'),
            from: '2026-01-01T00:00:00.000Z'
        });
        expect(change.schedule).toBe(DAILY('10:00'));
        expect(change.clientTs).toBeGreaterThan(0);
    });

    it('two devices editing in the same second both persist and order the same everywhere', async () => {
        const NOW = Date.parse('2026-07-01T09:00:00.000Z');
        const device = () => {
            const records = createInMemoryRecordsPort({ medication: [legacyMed()] });
            return { records, meds: createMedicationsDomain({ records, now: () => NOW, timeZone: 'UTC' }) };
        };
        const a = device();
        const b = device();
        await a.meds.update(7, edit(DAILY('10:00')));
        await b.meds.update(7, edit(DAILY('11:00')));
        const rowsA = await a.records.list('medsched');
        const rowsB = await b.records.list('medsched');
        // Union by recordId, the way sync merges them: the shared base row
        // collapses, both edits survive under their own ids.
        const union = (x, y) => [...new Map([...x, ...y].map((r) => [r.recordId, r])).values()];
        const ab = sortByEffective(union(rowsA, rowsB), 'from');
        const ba = sortByEffective(union(rowsB, rowsA), 'from');
        expect(ab).toHaveLength(3);
        expect(ab.map((r) => r.recordId)).toEqual(ba.map((r) => r.recordId));
        expect(ab.slice(1).map((r) => r.schedule).sort()).toEqual([DAILY('10:00'), DAILY('11:00')]);
    });

    it('deleting an archived med drops its history', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: { medication: [{ ...legacyMed(), archived: true }] } });
        await env.window.apiCall('/api/medications/7', 'POST', { ...edit(DAILY('10:00')), archived: true });
        expect(await env.records.list('medsched')).toHaveLength(2);
        await env.window.apiCall('/api/medications/7', 'DELETE');
        expect(await env.records.list('medsched')).toHaveLength(0);
    });
});

// bd med-wi09.13: stock is a ledger — the last count + refills since − doses
// taken since — and medication.inventory_count is a write-only mirror of it.
describe('stock ledger (bd med-wi09.13)', () => {
    const T = (hh) => Date.UTC(2026, 9, 20, hh, 0, 0);
    const iso = (ms) => new Date(ms).toISOString();
    const AS_NEEDED = JSON.stringify({ type: 'as_needed' });
    const med = (over = {}) => ({
        recordId: 1, clientTs: 1, deleted: false, name: 'Metformin', dosage: '500mg', schedule: AS_NEEDED,
        archived: false, supplement: false, inventory_count: 10, tz_shift_policy: 'flexible', created_at: iso(T(0)), ...over,
    });
    const audit = (count, atMs, id = 'a1') => ({
        recordId: `stock-1-${atMs}-${id}`, clientTs: atMs, deleted: false, medication_id: 1, kind: 'audit', count, at: iso(atMs),
    });
    const takenRow = (atMs, id = `intake-manual-${atMs}-1`) => ({
        recordId: id, clientTs: atMs, deleted: false, medication_id: 1, scheduled_at: iso(atMs), taken_at: iso(atMs),
        status: 'TAKEN', snoozed_until: null, source: 'schedule', rev: 1, via: 'app', acted_at: iso(atMs),
    });
    let env;
    let clock;
    const open = (seedRecords) => {
        env = loadCloudShimFrontendEnv({ seedRecords, now: () => clock, timeZone: 'UTC' });
        return env;
    };
    const derived = async (e = env) => (await e.window.apiCall('/api/medications'))[0].inventory_count;
    const mirror = async (e = env) => (await e.records.list('medication'))[0].inventory_count;

    // An undo reconciles the relay chain (bd med-lmd6): the refire POSTs need a fetch.
    beforeEach(() => { globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }); });
    afterEach(() => {
        if (env) env.cleanup();
        env = null;
        delete globalThis.fetch;
    });

    it('an offline dose at 11:00 and an online refill at 12:00 both land: 10 − 1 + 10 = 19', async () => {
        clock = T(12);
        open({ medication: [med()], stock: [audit(10, T(9))] });
        const res = await env.window.apiCall('/api/medications/1/restock', 'POST', { quantity: 10 });
        expect(res).toEqual({ status: 'restocked', quantity_added: 10, inventory_count: 20 });
        // The phone's dose syncs in after the refill.
        await env.records.put('intake', takenRow(T(11)));
        expect(await derived()).toBe(19);
        expect(await env.window.apiCall('/api/inventory/low', 'GET')).toEqual([]);
    });

    it('two concurrent refills from two devices both count', async () => {
        clock = T(12);
        const seed = () => ({ medication: [med()], stock: [audit(10, T(9))] });
        const a = loadCloudShimFrontendEnv({ seedRecords: seed(), now: () => clock, timeZone: 'UTC' });
        const b = loadCloudShimFrontendEnv({ seedRecords: seed(), now: () => clock, timeZone: 'UTC' });
        try {
            await a.window.apiCall('/api/medications/1/restock', 'POST', { quantity: 30 });
            await b.window.apiCall('/api/medications/1/restock', 'POST', { quantity: 30 });
            // Sync: each device receives the other's refill row (distinct ids).
            const rowsA = await a.records.list('stock');
            const rowsB = await b.records.list('stock');
            for (const r of rowsB) await a.records.put('stock', r);
            for (const r of rowsA) await b.records.put('stock', r);
            expect(await derived(a)).toBe(70);
            expect(await derived(b)).toBe(70);
        } finally {
            a.cleanup();
            b.cleanup();
        }
    });

    // bd med-vd9k: a pulled edit can land while the restock is being saved.
    it('an edit that lands inside the restock is kept as it is, and the refill shows', async () => {
        clock = T(12);
        open({ medication: [med()] });
        const edited = med({ dosage: '850mg', clientTs: T(11) });
        const cas = env.records.putIfUnchanged.bind(env.records);
        const spy = vi.spyOn(env.records, 'putIfUnchanged').mockImplementationOnce(async (...args) => {
            await env.records.put('medication', edited);
            return cas(...args);
        });
        const res = await env.window.apiCall('/api/medications/1/restock', 'POST', { quantity: 20 });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(res.inventory_count).toBe(30);
        expect((await env.records.list('medication'))[0]).toMatchObject({ dosage: '850mg', inventory_count: 10, clientTs: T(11) });
        expect(await derived()).toBe(30);
    });

    it('moving taken_at across a count changes the stock: a dose before the count is already in it', async () => {
        clock = T(12);
        open({ medication: [med()], stock: [audit(10, T(10))] });
        const dose = await env.window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(T(11)) });
        expect(await derived()).toBe(9);
        await env.window.apiCall('/api/doses/act', 'POST', { action: 'edit_time', occ_ids: [dose.id], taken_at: iso(T(9)) });
        expect(await derived()).toBe(10);
        // A time edit alone (TAKEN stays TAKEN) still refreshes the mirror.
        expect(await mirror()).toBe(10);
        await env.window.apiCall('/api/doses/act', 'POST', { action: 'edit_time', occ_ids: [dose.id], taken_at: iso(T(11) + 60000) });
        expect(await derived()).toBe(9);
        expect(await mirror()).toBe(9);
    });

    it('a count is the new starting point: later doses come off it, earlier ones are not rewritten', async () => {
        clock = T(12);
        open({ medication: [med()], stock: [audit(10, T(8))], intake: [takenRow(T(9))] });
        expect(await derived()).toBe(9);
        const res = await env.window.apiCall('/api/medications/1/stock-audit', 'POST', { count: 45 });
        expect(res).toEqual({ status: 'counted', inventory_count: 45 });
        clock = T(13);
        await env.window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(T(13)) });
        const [m] = await env.window.apiCall('/api/medications');
        expect(m.inventory_count).toBe(44);
        expect(m.stock).toMatchObject({ counted: 45, seed: false, refills: [], taken: 1 });
        expect(await mirror()).toBe(44);
        await expect(env.window.offlineAwareApiCall('/api/medications/1/stock-audit', 'POST', { count: -1 }))
            .rejects.toMatchObject({ status: 400 });
    });

    it('a med tracked before the ledger is seeded at its first move (floored, put-if-absent) and keeps its number', async () => {
        clock = T(12);
        // Old inventory 5, after a dose an old client already took off it.
        open({ medication: [med({ inventory_count: 5 })], intake: [takenRow(T(8))] });
        expect(await derived()).toBe(5);
        const dose = await env.window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(T(11)) });
        expect(await derived()).toBe(4);
        expect(await mirror()).toBe(4);
        const [seed] = await env.records.list('stock');
        // Back-projected over the evidence: 5 + the 1 dose already taken off it.
        expect(seed).toMatchObject({ recordId: `stock-1-${T(12)}-seed6`, clientTs: 0, kind: 'audit', count: 6, seed: true });
        // An undo of a dose from before the seed still gives it back.
        await env.window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: [takenRow(T(8)).recordId] });
        await env.window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: [dose.id] });
        expect(await derived()).toBe(6);
        expect(await mirror()).toBe(6);
        // An older client's write to the mirror is not read.
        await env.records.put('medication', { ...(await env.records.list('medication'))[0], inventory_count: 99 });
        expect(await derived()).toBe(6);
    });

    it('two devices seeding differently converge: the earliest seed wins, a real count beats any seed', async () => {
        clock = T(12);
        const seed = (atMs, count) => ({ ...audit(count, atMs, `seed${count}`), clientTs: 0, seed: true });
        open({ medication: [med()], stock: [seed(T(10), 12), seed(T(9), 11)], intake: [takenRow(T(8))] });
        // Seeds count every dose: 11 − 1.
        expect(await derived()).toBe(10);
        expect((await env.window.apiCall('/api/medications'))[0].stock).toMatchObject({ counted: 10, seed: true, taken: 0 });
        await env.records.put('stock', audit(30, T(7), 'real'));
        expect(await derived()).toBe(29);
    });

    it('a refill on a tracked med with no ledger yet seeds it first: derived and mirror = old + n', async () => {
        clock = T(12);
        // Old inventory 10, after a dose an old client already took off it.
        open({ medication: [med({ inventory_count: 10 })], intake: [takenRow(T(8))] });
        const res = await env.window.apiCall('/api/medications/1/restock', 'POST', { quantity: 5 });
        expect(res).toMatchObject({ status: 'restocked', inventory_count: 15 });
        const seed = (await env.records.list('stock')).find((r) => r.seed);
        expect(seed).toMatchObject({ kind: 'audit', count: 11, clientTs: 0 });
        expect(await derived()).toBe(15);
        expect(await mirror()).toBe(15);
    });

    it('an older client\'s restock row after the seed counts into derived stock and the next mirror', async () => {
        clock = T(12);
        const seed = { ...audit(10, T(9), 'seed10'), clientTs: 0, seed: true };
        open({ medication: [med({ inventory_count: 10 })], stock: [seed] });
        // An old bundle's POST /restock: a `restock` row (and its own mirror bump, ignored).
        await env.records.put('restock', {
            recordId: 'restock-old-1', clientTs: T(10), deleted: false, medication_id: 1, quantity: 5, restocked_at: iso(T(10)),
        });
        expect(await derived()).toBe(15);
        await env.window.apiCall('/api/medications/log-past', 'POST', { medication_id: 1, taken_at: iso(T(11)) });
        expect(await derived()).toBe(14);
        expect(await mirror()).toBe(14);
    });

    it('a batch of N dose writes reads the intake evidence a bounded number of times, not N (breakage F3)', async () => {
        clock = T(12);
        const rows = [7, 8, 9, 10, 11].map((h) => takenRow(T(h)));
        open({ medication: [med()], stock: [audit(10, T(6))], intake: rows });
        expect(await derived()).toBe(5);
        const list = vi.spyOn(env.records, 'list');
        const raw = env.records.listRaw ? vi.spyOn(env.records, 'listRaw') : null;
        const intakeReads = () => [...list.mock.calls, ...(raw ? raw.mock.calls : [])]
            .filter(([type]) => type === 'intake').length;
        const undo = async (ids) => {
            list.mockClear();
            if (raw) raw.mockClear();
            await env.window.apiCall('/api/doses/act', 'POST', { action: 'undo', occ_ids: ids });
            return intakeReads();
        };
        const one = await undo([rows[0].recordId]);
        const four = await undo(rows.slice(1).map((r) => r.recordId));
        expect(four).toBe(one);
        expect(await derived()).toBe(10);
        expect(await mirror()).toBe(10);
        // A write that moves no stock (a skip of a never-taken dose) reads no
        // evidence for the ledger at all.
        list.mockClear();
        await createIntakeDomain({ records: env.records, now: () => clock, timeZone: 'UTC' }).skip(rows[0].recordId);
        expect(list.mock.calls.filter(([type]) => type === 'stock')).toHaveLength(0);
    });

    it('pack_size is optional: kept when an update omits it, cleared by null', async () => {
        clock = T(12);
        open({ medication: [med()] });
        const base = { name: 'Metformin', dosage: '500mg', schedule: AS_NEEDED, inventory_count: 10 };
        await env.window.apiCall('/api/medications/1', 'POST', { ...base, pack_size: 28 });
        expect((await env.window.apiCall('/api/medications'))[0].pack_size).toBe(28);
        await env.window.apiCall('/api/medications/1', 'POST', base);
        expect((await env.window.apiCall('/api/medications'))[0].pack_size).toBe(28);
        // A tracked med's count is not set through the editor.
        await env.window.apiCall('/api/medications/1', 'POST', { ...base, inventory_count: 50, pack_size: null });
        const [m] = await env.window.apiCall('/api/medications');
        expect(m.pack_size).toBeUndefined();
        expect(m.inventory_count).toBe(10);
    });

    // bd med-f840 (testscenarios/common/assistant-changes-one-field.yaml).
    describe('an update changes only the fields it is sent', () => {
        const DATES = { start_date: '2026-06-01T00:00+00:00', end_date: '2026-09-01T23:59+00:00' };
        const stored = async () => (await env.records.list('medication')).find((m) => m.recordId === 1);
        const post = (body) => env.window.apiCall('/api/medications/1', 'POST', body);
        const history = async () => (await env.records.list('medsched')).length;
        const update = (body) => createMedicationsDomain({ records: env.records, now: () => clock, timeZone: 'UTC', rxnorm: null }).update(1, body);
        let before;
        beforeEach(async () => {
            clock = T(12);
            open({ medication: [med({ ...DATES, archived: false, supplement: true, pack_size: 28, tz_shift_policy: 'strict', rxcui: '', normalized_name: '' }), med({ recordId: 2, dosage: '850mg' })] });
            before = await stored();
        });

        it('the editor\'s full body is stored field by field, empties included', async () => {
            const body = { name: ' Metformin XR ', dosage: '', schedule: AS_NEEDED, archived: false, supplement: false, inventory_count: null, pack_size: null, tz_shift_policy: 'medium', start_date: null, end_date: null };
            await post(body);
            expect(await stored()).toEqual({ ...before, ...body, name: 'Metformin XR', clientTs: clock, sched_row: expect.stringMatching(/^medsched-1-/) });
        });

        it.each([
            ['nothing', {}],
            ['an empty name and schedule', { name: ' ', schedule: '' }],
            ['an empty start date', { start_date: '' }],
            ['an empty end date', { end_date: '' }],
            ['an empty pack size', { pack_size: '' }],
            ['an empty time-zone policy', { tz_shift_policy: '' }],
            ['null where null has no meaning', { name: null, dosage: null, schedule: null, archived: null, supplement: null, tz_shift_policy: null }],
        ])('%s keeps every field and writes no history', async (_name, body) => {
            const rows = await history();
            expect(await post(body)).toEqual({ status: 'updated', changed: [], inventory_count: 10 });
            expect(await stored()).toEqual({ ...before, clientTs: clock, sched_row: `medsched-1-${Date.parse(before.created_at) / 1000}-base` });
            expect(await history()).toBe(rows);
        });

        // bd med-8tj5: the domain refuses it, not only the operation's "required".
        it.each([[{}], [{ schedule: null }], [{ schedule: '' }]])('a new medicine without a schedule is refused: %j', async (body) => {
            const domain = createMedicationsDomain({ records: env.records, now: () => clock, timeZone: 'UTC', rxnorm: null });
            await expect(domain.create({ name: 'Zinc', dosage: '10mg', ...body })).rejects.toThrow(/^Nothing was saved: schedule must be/);
            expect(await env.records.list('medication')).toHaveLength(2);
        });

        it('an imported row with an unknown policy and no dates takes a new dosage', async () => {
            await env.records.put('medication', { recordId: 1, clientTs: 2, deleted: false, name: 'Metformin', schedule: AS_NEEDED, tz_shift_policy: 'odd', created_at: iso(T(0)) });
            const rows = await history();
            expect((await post({})).changed).toEqual([]);
            expect((await post({ dosage: '1g' })).changed).toEqual([{ field: 'dosage', old: null, new: '1g' }]);
            expect(await stored()).toMatchObject({ name: 'Metformin', dosage: '1g', tz_shift_policy: 'odd', archived: false, start_date: null, end_date: null });
            expect(await history()).toBe(rows);
        });

        it('a number starts the stock of an untracked medicine, and the answer has it', async () => {
            await post({ inventory_count: null });
            clock += 1000;
            expect(await post({ inventory_count: 30 })).toMatchObject({ changed: [{ field: 'inventory_count', old: null, new: 30 }], inventory_count: 30 });
            expect((await env.window.apiCall('/api/medications')).find((m) => m.id === 1).inventory_count).toBe(30);
        });

        it('an empty count starts no stock tracking', async () => {
            await post({ inventory_count: null });
            expect(await post({ inventory_count: '' })).toEqual({ status: 'updated', changed: [], inventory_count: null });
        });

        it('a started stock is answered as the app shows it, a dose stamped a little ahead included', async () => {
            await post({ inventory_count: null });
            await env.records.put('intake', takenRow(clock + 120_000));
            clock += 1000;
            const answer = await post({ inventory_count: 30 });
            expect(answer.inventory_count).toBe(29);
            expect((await env.window.apiCall('/api/medications')).find((m) => m.id === 1).inventory_count).toBe(29);
        });

        it.each([[{ type: 'daily', times: ['08:00'] }], [false], [0]])('a schedule that is not a string is refused: %j', async (schedule) => {
            await expect(update({ dosage: '1g', schedule })).rejects.toMatchObject({ status: 400 });
            expect(await stored()).toEqual(before);
        });

        it('the duplicate check reads the row as it would be stored', async () => {
            await expect(update({ dosage: '850mg' })).rejects.toMatchObject({ code: 'duplicate' });
            expect(await stored()).toEqual(before);
        });

        it('one date that does not fit the kept one is refused; both together are stored', async () => {
            await expect(update({ end_date: '2026-05-01' })).rejects.toThrow(/^Nothing was saved: the end date/);
            await expect(update({ start_date: '2026-10-01' })).rejects.toMatchObject({ status: 400 });
            expect(await stored()).toEqual(before);
            await update({ start_date: '2026-04-01', end_date: '2026-05-01' });
            expect((await stored()).end_date).toBe('2026-05-01T23:59+00:00');
        });
    });
});

// bd med-1kro — a Merge of two stores that lived in different time zones. Both
// stores are written by the real domains and the file goes through the real
// export and import, as cloud-boot.js importAll does; only the clock is fixed.
describe('Merge across time zones shows no dose that was never planned (bd med-1kro)', () => {
    const H = 3600_000;
    const DAY = 24 * H;
    const at = (s) => Date.parse(s);
    const BERLIN = 'Europe/Berlin';
    const TOKYO = 'Asia/Tokyo';
    const NEW_YORK = 'America/New_York';
    const NOON = at('2026-12-10T12:00:00Z');
    const effects = { scheduleReminderRecompute() {}, cancelMedRefire() {}, rearmMedRefire() {} };
    const TYPES = [
        'settings', 'medication', 'medsched', 'intake', 'stock', 'tzplan', 'tzhistory', 'tztransition', 'tzfloor', 'ledgercut',
    ];
    const daily = (...times) => JSON.stringify({ type: 'daily', times });
    // The ledger cut of medintake.js ensureLedgerCut (:781).
    const store = (cut = '2026-11-01T00:00:00Z') => createInMemoryRecordsPort({
        ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: cut }],
    });
    const dump = async (records) => (await Promise.all(TYPES.map((type) => records.listRaw(type)))).flat();
    const load = (rows) => createInMemoryRecordsPort(Object.fromEntries(
        TYPES.map((type) => [type, rows.filter((r) => r.recordType === type)])));
    const meds = (records, zone, now) => createMedicationsDomain({ records, now: () => now, timeZone: zone, rxnorm: null });
    // A medicine's id is its creation instant plus three random digits: on a clock
    // that stands still two stores drew the same id in 1 of 1000 runs, and the
    // Merge saw one medicine. Fixed digits: a pair at one instant fails every time.
    const addMed = async (records, zone, from, name, times, policy = 'flexible') => {
        const digits = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        try {
            return (await meds(records, zone, at(from)).create({
                name, dosage: '1', schedule: daily(...times), tz_shift_policy: policy,
            })).id;
        } finally {
            digits.mockRestore();
        }
    };
    const intake = (records, zone, now) => createIntakeDomain({ records, now: () => now, timeZone: zone });
    // Every dose that came due in the last 12 h is acted on at `now`, by the
    // projection's own ids.
    const act = async (records, zone, now, action = 'take') => {
        const due = await intake(records, zone, now).occurrences({ fromMs: now - 12 * H, toMs: now, states: ['due'] });
        const occIds = due.map((d) => d.occId);
        const res = await intake(records, zone, now).act({ occIds, action });
        expect(res).toMatchObject({ updated: occIds.length, failed: 0 });
        return occIds;
    };
    // Once a day at `hhmm` UTC, from one date to another, both included.
    const takeDaily = async (records, zone, from, to, hhmm) => {
        for (let t = at(`${from}T${hhmm}:00Z`); t <= at(`${to}T${hhmm}:00Z`); t += DAY) await act(records, zone, t);
    };
    const moveZone = async (records, now, zone) => createApiRouter({}, {
        records, win: {}, effects, now: () => now, timeZone: BERLIN,
    })('/api/settings', 'POST', { timezone: zone });
    const file = async (records, now) => vaultToRecords(JSON.parse(JSON.stringify(
        recordsToVault(await dump(records), { now }))), { now });
    const merge = async (here, phone, now, deviceTimeZone = BERLIN) => mergeRecords(
        await dump(here), await file(phone, now), { keepRegister: true, now, deviceTimeZone });
    const list = async (records, zone, now, from, to) => (await intake(records, zone, now)
        .occurrences({ fromMs: at(from), toMs: at(to) })).map((d) => `${d.name} ${d.plannedAt.slice(5, 16)} ${d.state}`);
    // `days` as 'MM-DD', each one row 'name MM-DDTHH:MM state'.
    const rows = (name, time, state, ...days) => days.map((d) => `${name} ${d}T${time} ${state}`);
    const of = (name, lines) => lines.filter((l) => l.startsWith(`${name} `));
    const instants = (all) => all.filter((r) => r.recordType === 'intake' && !r.deleted)
        .map((r) => `${r.recordId} ${r.scheduled_at} ${r.taken_at} ${r.status}`).sort();

    // The Berlin account: its own 09:00 medicine, taken daily up to 10 Dec.
    const berlinAccount = async () => {
        const account = store();
        await addMed(account, BERLIN, '2026-12-01T05:59:00Z', 'Account', ['09:00']);
        await takeDaily(account, BERLIN, '2026-12-01', '2026-12-10', '08:10');
        return account;
    };
    const EARLY = at('2026-12-11T05:00:00Z'); // next morning, before Berlin's 09:00
    const SPAN = ['2026-12-05T00:00:00Z', '2026-12-13T00:00:00Z'];
    const PAST = ['12-05', '12-06', '12-07', '12-08', '12-09', '12-10'];
    const NEXT = ['12-11', '12-12'];

    it('(a) the phone moved Berlin → Tokyo, its medicine always taken: one row a day, none due', async () => {
        const phone = store();
        await moveZone(phone, at('2026-11-20T06:00:00Z'), BERLIN);
        await addMed(phone, BERLIN, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, BERLIN, '2026-12-01', '2026-12-03', '08:10');
        await moveZone(phone, at('2026-12-04T10:00:00Z'), TOKYO);
        await act(phone, TOKYO, at('2026-12-04T11:00:00Z'));
        await takeDaily(phone, TOKYO, '2026-12-05', '2026-12-10', '00:10');
        const account = await berlinAccount();
        const merged = await merge(account, phone, NOON);
        const lines = await list(load(merged), BERLIN, NOON, ...SPAN);
        expect(of('Phone', lines)).toEqual([...rows('Phone', '00:00', 'taken', ...PAST), ...rows('Phone', '08:00', 'upcoming', ...NEXT)]);
        expect(of('Account', lines)).toEqual([...rows('Account', '08:00', 'taken', ...PAST), ...rows('Account', '08:00', 'upcoming', ...NEXT)]);
        expect(instants(merged)).toEqual(instants([...await dump(account), ...await file(phone, NOON)]));
        const next = await list(load(merged), BERLIN, EARLY, '2026-12-10T23:00:00Z', SPAN[1]);
        expect(next.sort()).toEqual([...rows('Account', '08:00', 'upcoming', ...NEXT), ...rows('Phone', '08:00', 'upcoming', ...NEXT)]);
    });

    const tokyoPhone = async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, TOKYO, '2026-12-02', '2026-12-10', '00:10');
        return phone;
    };

    it('(b) the phone always lived in Tokyo: one row a day, none due, with and without a zone change stored in the account', async () => {
        const moved = await berlinAccount();
        await moveZone(moved, at('2026-12-01T05:00:00Z'), NEW_YORK);
        await moveZone(moved, at('2026-12-01T05:30:00Z'), BERLIN);
        expect(await moved.list('tztransition')).toHaveLength(2);
        for (const account of [await berlinAccount(), moved]) {
            const lines = await list(load(await merge(account, await tokyoPhone(), NOON)), BERLIN, NOON, ...SPAN);
            expect(of('Phone', lines)).toEqual([...rows('Phone', '00:00', 'taken', ...PAST), ...rows('Phone', '08:00', 'upcoming', ...NEXT)]);
            expect(of('Account', lines)).toEqual([...rows('Account', '08:00', 'taken', ...PAST), ...rows('Account', '08:00', 'upcoming', ...NEXT)]);
        }
    });

    it('(c) the receiver\'s own medicine, no zone change stored on either side: unchanged, today and tomorrow included', async () => {
        const account = await berlinAccount();
        const merged = await merge(account, await tokyoPhone(), NOON);
        expect(merged.some((r) => r.recordType === 'tztransition')).toBe(false);
        for (const now of [NOON, EARLY]) {
            expect(of('Account', await list(load(merged), BERLIN, now, ...SPAN))).toEqual(await list(account, BERLIN, now, ...SPAN));
        }
    });

    it('(d) the same medicine on both sides: no false due, the receiver\'s own missed dose stays', async () => {
        const account = store();
        await addMed(account, BERLIN, '2026-12-01T06:00:00Z', 'Same', ['09:00']);
        await takeDaily(account, BERLIN, '2026-12-01', '2026-12-05', '08:10');
        const phone = load(await dump(account)); // restored from the account, then used in Tokyo; 6 Dec is missed
        await moveZone(phone, at('2026-12-06T20:00:00Z'), TOKYO);
        await takeDaily(phone, TOKYO, '2026-12-07', '2026-12-10', '00:10');
        const merged = load(await merge(account, phone, NOON));
        expect(await list(merged, BERLIN, NOON, ...SPAN)).toEqual([
            'Same 12-05T08:00 taken', 'Same 12-06T08:00 due',
            ...rows('Same', '00:00', 'taken', '12-07', '12-08', '12-09', '12-10'), ...rows('Same', '08:00', 'upcoming', ...NEXT),
        ]);
        expect(await list(merged, BERLIN, EARLY, '2026-12-10T23:00:00Z', SPAN[1])).toEqual(rows('Same', '08:00', 'upcoming', ...NEXT));
    });

    it('(e) a New York phone, 20:00, Merge at 21:00 Berlin before tonight\'s dose: it is due, not gone', async () => {
        const phone = store();
        await addMed(phone, NEW_YORK, '2026-12-01T12:00:00Z', 'Phone', ['20:00']);
        await takeDaily(phone, NEW_YORK, '2026-12-02', '2026-12-10', '01:10'); // the evenings of 1–9 Dec
        const now = at('2026-12-10T20:00:00Z');
        const lines = await list(load(await merge(await berlinAccount(), phone, now)), BERLIN, now, ...SPAN);
        expect(of('Phone', lines)).toEqual([
            ...rows('Phone', '01:00', 'taken', ...PAST), 'Phone 12-10T19:00 due', ...rows('Phone', '19:00', 'upcoming', ...NEXT),
        ]);
        expect(of('Account', lines)).toEqual([...rows('Account', '08:00', 'taken', ...PAST), ...rows('Account', '08:00', 'upcoming', ...NEXT)]);
    });

    it('(f) a same-zone Merge adds the file\'s rows and nothing else, missed doses included', async () => {
        const phone = store();
        await addMed(phone, BERLIN, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, BERLIN, '2026-12-01', '2026-12-07', '08:10');
        const account = await berlinAccount();
        const merged = await merge(account, phone, NOON);
        // The settings row follows its own rule (bd med-w6gx.37), tested above.
        const noSettings = (all) => all.filter((r) => r.recordType !== 'settings');
        expect(noSettings(merged)).toEqual(noSettings([...await dump(account), ...await file(phone, NOON)]));
        expect(of('Phone', await list(load(merged), BERLIN, NOON, ...SPAN))).toEqual([
            ...rows('Phone', '08:00', 'taken', '12-05', '12-06', '12-07'), ...rows('Phone', '08:00', 'due', '12-08', '12-09', '12-10'),
            ...rows('Phone', '08:00', 'upcoming', ...NEXT),
        ]);
    });

    it('(g) a medicine that arrives without its base medsched row keeps its schedule', async () => {
        const phone = await tokyoPhone();
        for (const r of await phone.listRaw('medsched')) phone.put('medsched', { ...r, deleted: true });
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        expect(of('Phone', await list(merged, BERLIN, NOON, '2026-12-10T23:00:00Z', SPAN[1]))).toEqual(rows('Phone', '08:00', 'upcoming', ...NEXT));
    });

    it('a DST night, both directions: 02:30 taken on the night Berlin skips it', async () => {
        const now = at('2026-03-29T12:00:00Z');
        const cut = '2026-03-01T00:00:00Z';
        for (const [here, there, taken] of [[BERLIN, TOKYO, '03-28T17:30'], [TOKYO, BERLIN, '03-29T01:30']]) {
            const account = store(cut);
            await addMed(account, here, '2026-03-20T00:00:00Z', 'Account', ['12:00']);
            await act(account, here, now);
            const phone = store(cut);
            await addMed(phone, there, '2026-03-28T06:00:00Z', 'Phone', ['02:30']);
            await act(phone, there, at(`2026-${taken}:00Z`) + 600_000);
            const merged = load(await merge(account, phone, now, here));
            expect(of('Phone', await list(merged, here, now, '2026-03-28T12:00:00Z', '2026-03-29T12:00:00Z')))
                .toEqual([`Phone ${taken} taken`]);
        }
    });

    // Merged at `now`: no line of `name` in `span` is due or upcoming but `open`.
    const openLines = async (merged, name, zone, now, span) => of(name, await list(merged, zone, now, ...span))
        .filter((l) => !l.endsWith('taken'));

    it('a dose logged minutes before the Merge, on both sides of either midnight, is never due again', async () => {
        // [phone zone, time, first and last logging (date, UTC time), Merge, what is still open to 13 Dec]
        const cases = [
            [TOKYO, '09:00', '2026-12-02', '2026-12-10', '00:10', '2026-12-10T00:12:00Z', ['12-11T08:00', '12-12T08:00']],
            // Tokyo is already on 11 Dec, Berlin still on 10 Dec, before and after 11 Dec's dose
            [TOKYO, '07:30', '2026-12-02', '2026-12-10', '22:35', '2026-12-10T22:40:00Z', ['12-12T06:30']],
            [TOKYO, '07:30', '2026-12-02', '2026-12-10', '22:35', '2026-12-10T23:10:00Z', ['12-12T06:30']],
            // Berlin is already on 11 Dec, New York still on 10 Dec
            [NEW_YORK, '20:00', '2026-12-02', '2026-12-11', '01:10', '2026-12-11T01:12:00Z', ['12-11T19:00', '12-12T19:00']],
        ];
        for (const [zone, time, from, to, hhmm, mergedAt, open] of cases) {
            const phone = store();
            await addMed(phone, zone, '2026-12-01T15:00:00Z', 'Phone', [time]);
            await takeDaily(phone, zone, from, to, hhmm);
            const now = at(mergedAt);
            const merged = load(await merge(await berlinAccount(), phone, now));
            expect(await openLines(merged, 'Phone', BERLIN, now, SPAN), mergedAt).toEqual(open.map((o) => `Phone ${o} upcoming`));
        }
    });

    it('(h) the phone\'s schedule changed on the merge day after its dose: nothing more is due today', async () => {
        const phone = await tokyoPhone();
        const [m] = await phone.list('medication');
        await meds(phone, TOKYO, at('2026-12-10T08:30:00Z')).update(m.recordId, { ...m, schedule: daily('11:00') });
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        expect(await openLines(merged, 'Phone', BERLIN, NOON, SPAN)).toEqual(rows('Phone', '10:00', 'upcoming', ...NEXT));
    });

    it('(i) the phone is already on the next date: its logged evening is neither due nor upcoming', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-01T06:00:00Z', 'Phone', ['20:00']);
        await takeDaily(phone, TOKYO, '2026-12-01', '2026-12-10', '11:10');
        const now = at('2026-12-10T17:00:00Z'); // 18:00 Berlin, 11 Dec 02:00 Tokyo
        const merged = load(await merge(await berlinAccount(), phone, now));
        expect(await openLines(merged, 'Phone', BERLIN, now, SPAN)).toEqual(rows('Phone', '19:00', 'upcoming', ...NEXT));
    });

    it('(k) one undone dose alone does not move a day of the account\'s medicine, and shows once', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-09T20:00:00Z', 'Phone', ['09:00']);
        const [id] = await act(phone, TOKYO, at('2026-12-10T00:10:00Z'));
        await intake(phone, TOKYO, at('2026-12-10T01:00:00Z')).act({ occIds: [id], action: 'undo' });
        const account = await berlinAccount();
        const merged = load(await merge(account, phone, NOON));
        expect(of('Account', await list(merged, BERLIN, NOON, ...SPAN))).toEqual(await list(account, BERLIN, NOON, ...SPAN));
        expect(await openLines(merged, 'Phone', BERLIN, NOON, SPAN)).toEqual(
            ['Phone 12-10T00:00 due', ...rows('Phone', '08:00', 'upcoming', ...NEXT)]);
    });

    it('(l) a merged account into a store in the same zone, and the same Merge run twice: no new medsched row', async () => {
        const phone = await tokyoPhone();
        const account = await berlinAccount();
        const merged = load(await merge(account, phone, NOON));
        const before = await list(merged, BERLIN, NOON, ...SPAN);
        const scheds = async (records) => (await records.list('medsched')).map((r) => r.recordId).sort();

        const again = load(await merge(merged, phone, NOON + H));
        expect(await scheds(again)).toEqual(await scheds(merged));
        expect(await list(again, BERLIN, NOON, ...SPAN)).toEqual(before);

        const other = store();
        const mine = String(await addMed(other, BERLIN, '2026-12-01T05:00:00Z', 'Other', ['12:00']));
        const copy = load(await merge(other, merged, NOON + H));
        expect((await scheds(copy)).filter((id) => !id.includes(mine))).toEqual(await scheds(merged));
        expect((await list(copy, BERLIN, NOON, ...SPAN)).filter((l) => !l.startsWith('Other '))).toEqual(before);
    });

    it('two doses a day whose times fall on each other\'s instants: only the untaken one is due', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-08T20:00:00Z', 'Phone', ['09:00', '17:00']); // 17:00 Tokyo is 09:00 Berlin
        await act(phone, TOKYO, at('2026-12-09T00:10:00Z'));
        await act(phone, TOKYO, at('2026-12-09T08:10:00Z'));
        await act(phone, TOKYO, at('2026-12-10T00:10:00Z'));
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        expect(await openLines(merged, 'Phone', BERLIN, NOON, SPAN)).toEqual([
            'Phone 12-10T16:00 upcoming', 'Phone 12-11T08:00 upcoming', 'Phone 12-11T16:00 upcoming', 'Phone 12-12T08:00 upcoming', 'Phone 12-12T16:00 upcoming',
        ]);
    });

    it('two doses a day, the morning missed, the evening logged off schedule: it settles the evening slot', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-08T20:00:00Z', 'Phone', ['09:00', '20:00']);
        // A plan step of 10 Dec at 18:40 Tokyo, taken: the row act() stores (medintake.js acted()).
        const [m] = await phone.list('medication');
        const t = at('2026-12-10T09:40:00Z');
        await phone.put('intake', {
            recordId: `intake-${m.recordId}-${t / 1000}`, clientTs: t, deleted: false, medication_id: m.recordId, status: 'TAKEN',
            scheduled_at: new Date(t).toISOString(), taken_at: new Date(t + 60_000).toISOString(), source: 'schedule', rev: 1, tz: TOKYO,
        });
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        expect(await openLines(merged, 'Phone', BERLIN, NOON, [SPAN[0], '2026-12-10T22:59:00Z'])).toEqual(['Phone 12-10T08:00 due']);
    });

    // When the reminders of a vault in `zone` fire from `now` on, 'MM-DDTHH:MM' UTC.
    const reminders = async (records, zone, now) => computeReminderHorizon({
        medications: await records.list('medication'), intakes: await records.listRaw('intake'), scheds: await records.list('medsched'),
        transitions: await records.list('tztransition'), cutMs: at('2026-11-01T00:00:00Z'), timeZone: zone, now, bps: [], weights: [],
    }).map((e) => new Date(e.fireAtUnix * 1000).toISOString().slice(5, 16));

    it('the reminders follow: nothing is sent for the slot of a logged dose', async () => {
        const now = at('2026-12-10T05:00:00Z');
        const account = store();
        await account.put('tzfloor', { recordId: 'tzfloor', clientTs: 0, deleted: false, timezone: BERLIN, at: 1 });
        const merged = load(await merge(account, await tokyoPhone(), now));
        const fires = await reminders(merged, BERLIN, now);
        expect(fires).toContain('12-11T08:00');
        expect(fires.filter((f) => f.startsWith('12-10'))).toEqual([]);
    });

    it('an app version that does not know the floor still shows no logged dose as due', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, TOKYO, '2026-12-02', '2026-12-08', '00:10');
        await takeDaily(phone, TOKYO, '2026-12-10', '2026-12-10', '00:10');
        const all = await merge(await berlinAccount(), phone, NOON);
        const old = load(all.map(({ regen_floor, ...r }) => r));
        expect(await openLines(old, 'Phone', BERLIN, NOON, SPAN)).toEqual(
            ['Phone 12-09T08:00 due', ...rows('Phone', '08:00', 'upcoming', ...NEXT)]); // the missed one
        expect(await openLines(load(all), 'Phone', BERLIN, NOON, SPAN)).toEqual(rows('Phone', '08:00', 'upcoming', ...NEXT));
    });

    it('P1 a gradual plan step taken today at an off-schedule hour', async () => {
        const phone = store();
        await moveZone(phone, at('2026-11-20T06:00:00Z'), BERLIN);
        await addMed(phone, BERLIN, '2026-12-01T06:00:00Z', 'Phone', ['09:00'], 'strict');
        await takeDaily(phone, BERLIN, '2026-12-01', '2026-12-08', '08:10');
        await moveZone(phone, at('2026-12-08T12:00:00Z'), TOKYO);
        await createApiRouter({}, { records: phone, win: {}, effects, now: () => at('2026-12-08T12:00:00Z'), timeZone: BERLIN })('/api/tz-plan/current/approve', 'POST', {});
        await takeDaily(phone, TOKYO, '2026-12-09', '2026-12-10', '08:10');
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        const lines = of('Phone', await list(merged, BERLIN, NOON, '2026-12-08T00:00:00Z', SPAN[1]));
        expect(lines.filter((l) => l.endsWith('due')), lines.join('\n')).toEqual([]);
    });

    it('P2 the schedule edited on the phone today, after today\'s dose', async () => {
        const phone = await tokyoPhone();
        const [m] = await phone.list('medication');
        await meds(phone, TOKYO, at('2026-12-10T01:00:00Z')).update(m.recordId, { ...m, schedule: daily('11:00') });
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        const lines = of('Phone', await list(merged, BERLIN, NOON, '2026-12-08T00:00:00Z', SPAN[1]));
        expect(lines.filter((l) => l.endsWith('due')), lines.join('\n')).toEqual([]);
    });

    it('P3 tonight\'s untaken dose when the receiver is already past midnight', async () => {
        const phone = store();
        await addMed(phone, NEW_YORK, '2026-12-01T12:00:00Z', 'Phone', ['20:00']);
        await takeDaily(phone, NEW_YORK, '2026-12-02', '2026-12-10', '01:10');
        const now = at('2026-12-10T23:30:00Z'); // 11 Dec 00:30 Berlin, 10 Dec 18:30 New York
        const merged = load(await merge(await berlinAccount(), phone, now));
        const lines = of('Phone', await list(merged, BERLIN, now, '2026-12-08T00:00:00Z', SPAN[1]));
        expect(lines, lines.join('\n')).toContain('Phone 12-10T19:00 due');
    });

    it('P4 no medicine and no zone in the account, an unpinned phone', async () => {
        const account = store();
        await account.put('tzfloor', { recordId: 'tzfloor', clientTs: 0, deleted: false, timezone: BERLIN, at: 1 });
        const merged = load(await merge(account, await tokyoPhone(), at('2026-12-10T05:00:00Z')));
        const lines = of('Phone', await list(merged, BERLIN, at('2026-12-10T05:00:00Z'), '2026-12-08T00:00:00Z', SPAN[1]));
        expect(lines, lines.join('\n')).not.toContain('Phone 12-10T08:00 upcoming');
    });

    it('P5 a dose undone on the phone today', async () => {
        const phone = await tokyoPhone();
        const [dose] = (await phone.list('intake')).filter((r) => r.scheduled_at.startsWith('2026-12-10'));
        await intake(phone, TOKYO, at('2026-12-10T01:00:00Z')).act({ occIds: [dose.recordId], action: 'undo' });
        const merged = load(await merge(await berlinAccount(), phone, NOON));
        const lines = of('Phone', await list(merged, BERLIN, NOON, '2026-12-10T00:00:00Z', '2026-12-10T23:00:00Z'));
        expect(lines, lines.join('\n')).toHaveLength(1);
    });

    it('P6 merge back: the phone keeps its own missed dose', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, TOKYO, '2026-12-02', '2026-12-07', '00:10');
        await takeDaily(phone, TOKYO, '2026-12-09', '2026-12-10', '00:10');
        const account = load(await merge(await berlinAccount(), phone, NOON));
        await takeDaily(account, BERLIN, '2026-12-11', '2026-12-11', '08:10');
        const now = at('2026-12-11T12:00:00Z');
        const back = load(await merge(phone, account, now, TOKYO));
        const lines = of('Phone', await list(back, TOKYO, now, '2026-12-07T00:00:00Z', SPAN[1]));
        expect(lines).toEqual([
            'Phone 12-07T00:00 taken', 'Phone 12-08T00:00 due', 'Phone 12-09T00:00 taken', 'Phone 12-10T00:00 taken',
            'Phone 12-11T08:00 taken', 'Phone 12-12T00:00 upcoming', 'Phone 12-13T00:00 upcoming',
        ]);
    });

    it('P7 a merged account merged again into a third zone', async () => {
        const account = load(await merge(await berlinAccount(), await tokyoPhone(), NOON));
        const third = store();
        await addMed(third, NEW_YORK, '2026-12-01T12:00:00Z', 'Third', ['09:00']);
        const now = at('2026-12-10T15:00:00Z');
        const merged = load(await merge(third, account, now, NEW_YORK));
        const lines = of('Phone', await list(merged, NEW_YORK, now, '2026-12-08T00:00:00Z', SPAN[1]));
        expect(lines.filter((l) => l.endsWith('due')), lines.join('\n')).toEqual([]);
    });

    it('a second Merge whose floor is the earlier instant: the newest row\'s floor counts, today\'s untaken dose is due', async () => {
        const SYDNEY = 'Australia/Sydney';
        const phone = store();
        await addMed(phone, SYDNEY, '2026-12-01T06:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, SYDNEY, '2026-12-01', '2026-12-08', '22:10'); // the mornings of 2–9 Dec
        const account = store();
        await addMed(account, TOKYO, '2026-12-01T05:59:00Z', 'Account', ['09:00']);
        const first = load(await merge(account, phone, at('2026-12-10T15:30:00Z'), TOKYO)); // 11 Dec in both zones
        const third = store();
        await addMed(third, NEW_YORK, '2026-12-01T12:00:00Z', 'Third', ['09:00']);
        const now = at('2026-12-10T16:00:00Z'); // still 10 Dec in New York
        const all = await merge(third, first, now, NEW_YORK);
        const [medicine] = all.filter((r) => r.recordType === 'medication' && r.name === 'Phone');
        expect(all.filter((r) => r.regen_floor && r.medication_id === medicine.recordId).map((r) => r.regen_floor).sort())
            .toEqual(['2026-12-10T05:00:00.000Z', '2026-12-10T15:00:00.000Z']);
        expect(await openLines(load(all), 'Phone', NEW_YORK, now, SPAN)).toEqual(
            ['Phone 12-10T14:00 due', ...rows('Phone', '14:00', 'upcoming', ...NEXT)]);
    });

    // bd med-sogi — an earlier boundary cancelled a slot into a logged dose; a
    // later edit the same day must not open that slot again.
    const edit = async (records, zone, now, name, ...times) => {
        const m = (await records.list('medication')).find((x) => x.name === name);
        await meds(records, zone, now).update(m.recordId, { ...m, schedule: daily(...times) });
    };

    it('the schedule edited later on the merge day does not bring the logged dose back', async () => {
        for (const times of [['09:00', '20:00'], ['10:00', '21:00']]) {
            const phone = store();
            await addMed(phone, TOKYO, '2026-12-08T20:00:00Z', 'Phone', ['09:00', '21:00']);
            await act(phone, TOKYO, at('2026-12-10T00:10:00Z'));
            const mergedAt = at('2026-12-10T05:00:00Z');
            const merged = load(await merge(await berlinAccount(), phone, mergedAt));
            await edit(merged, BERLIN, mergedAt + H, 'Phone', ...times);
            const today = await openLines(merged, 'Phone', BERLIN, mergedAt + H, ['2026-12-09T23:00:00Z', '2026-12-10T22:59:00Z']);
            const evening = `12-10T${Number(times[1].slice(0, 2)) - 1}:00`;
            expect(today, times.join()).toEqual([`Phone ${evening} upcoming`]);
            // One reminder is left that day (the account's own medicine is taken).
            expect((await reminders(merged, BERLIN, mergedAt + H)).filter((f) => f.startsWith('12-10')), times.join()).toEqual([evening]);
        }
    });

    // 10 Dec in New York, and 09:00 Berlin (08:00Z) logged before the move there.
    const NY_DAY = ['2026-12-10T05:00:00Z', '2026-12-11T04:59:00Z'];
    const movedToNewYork = async (taken) => {
        const phone = store();
        await addMed(phone, BERLIN, '2026-12-10T05:00:00Z', 'Phone', ['09:00', '21:00']);
        if (taken) await act(phone, BERLIN, at('2026-12-10T08:10:00Z'));
        await moveZone(phone, at('2026-12-10T09:00:00Z'), NEW_YORK);
        return phone;
    };

    it('a zone change, then a schedule edit the same day: the logged dose is not open again', async () => {
        const now = at('2026-12-10T10:00:00Z');
        for (const [times, evening] of [[['09:00', '20:00'], '12-11T01:00'], [['10:00', '21:00'], '12-11T02:00']]) {
            const phone = await movedToNewYork(true);
            await edit(phone, NEW_YORK, now, 'Phone', ...times);
            expect(await openLines(phone, 'Phone', NEW_YORK, now, NY_DAY), times.join()).toEqual([`Phone ${evening} upcoming`]);
            expect((await reminders(phone, NEW_YORK, now))[0], times.join()).toBe(evening);
        }
    });

    it('a new time at the logged dose\'s instant on another local date does not take that dose', async () => {
        // 09:00 Tokyo is the evening before in New York: 19:00 in winter, 20:00 in summer.
        for (const [eve, day, evening, nyDay, tonight] of [
            ['2026-12-09', '2026-12-10', '19:00', NY_DAY, '12-11T00:00'],
            ['2026-06-30', '2026-07-01', '20:00', ['2026-07-01T04:00:00Z', '2026-07-02T03:59:00Z'], '07-02T00:00'],
        ]) {
            const phone = store(`${eve}T00:00:00Z`);
            await phone.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: TOKYO });
            await addMed(phone, TOKYO, `${eve}T20:00:00Z`, 'Phone', ['09:00', '21:00']);
            await act(phone, TOKYO, at(`${day}T00:10:00Z`));
            await moveZone(phone, at(`${day}T09:00:00Z`), NEW_YORK);
            const now = at(`${day}T10:00:00Z`);
            await edit(phone, NEW_YORK, now, 'Phone', '09:00', evening);
            expect(await openLines(phone, 'Phone', NEW_YORK, now, nyDay), day).toEqual([`Phone ${tonight} upcoming`]);
            expect((await reminders(phone, NEW_YORK, now))[0], day).toBe(tonight);
        }
    });

    it('across the date line and back the same day: tomorrow\'s dose and its reminder stay', async () => {
        const APIA = 'Pacific/Apia'; // UTC+13; Pago Pago has the same clock a day behind
        const phone = store();
        await phone.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: APIA });
        await addMed(phone, APIA, '2026-12-09T20:00:00Z', 'Phone', ['11:00']);
        await act(phone, APIA, at('2026-12-09T22:10:00Z'));
        await moveZone(phone, at('2026-12-09T23:00:00Z'), 'Pacific/Pago_Pago');
        const now = at('2026-12-10T00:00:00Z');
        await moveZone(phone, now, APIA);
        expect(await openLines(phone, 'Phone', APIA, now, ['2026-12-09T11:00:00Z', '2026-12-11T10:59:00Z']))
            .toEqual(['Phone 12-10T22:00 upcoming']);
        expect((await reminders(phone, APIA, now))[0]).toBe('12-10T22:00');
    });

    it('the same with that dose taken 16 h early, then a third zone: the day after keeps its dose', async () => {
        const APIA = 'Pacific/Apia';
        const phone = store();
        await phone.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: APIA });
        await addMed(phone, APIA, '2026-12-09T00:00:00Z', 'Phone', ['11:00']);
        const early = at('2026-12-09T06:00:00Z');
        const [next] = await intake(phone, APIA, early).occurrences({ fromMs: early, toMs: early + 17 * H });
        expect(next.plannedAt.slice(5, 16)).toBe('12-09T22:00');
        await intake(phone, APIA, early).act({ occIds: [next.occId], action: 'take' });
        await moveZone(phone, early + H, 'Pacific/Pago_Pago');
        await moveZone(phone, early + 2 * H, APIA);
        const now = early + 6 * H;
        await moveZone(phone, now, TOKYO);
        expect(await openLines(phone, 'Phone', TOKYO, now, ['2026-12-09T12:00:00Z', '2026-12-12T00:00:00Z']))
            .toEqual(['Phone 12-11T02:00 upcoming']);
        expect((await reminders(phone, TOKYO, now))[0]).toBe('12-11T02:00');
    });

    it('the same with the dose untaken: it is still due after the edit', async () => {
        const now = at('2026-12-10T10:00:00Z');
        for (const times of [['09:00', '20:00'], ['10:00', '21:00']]) {
            const phone = await movedToNewYork(false);
            await edit(phone, NEW_YORK, now, 'Phone', ...times);
            expect(await openLines(phone, 'Phone', NEW_YORK, now, NY_DAY), times.join()).toContain('Phone 12-10T08:00 due');
        }
    });

    it('several schedule edits on one day after a take, no zone change: one dose less than planned is open', async () => {
        // 08:00 of 08:00/20:00 is taken at 08:10; then the edits, a minute apart
        // from 08:20 on, and what is open after the last one (Berlin times).
        const cases = [
            [['09:00', '20:00'], ['10:00', '20:00'], ['20:00 upcoming']],
            [['09:00', '20:00'], ['10:00', '20:00'], ['11:00', '20:00'], ['20:00 upcoming']],
            [['09:00', '20:00'], ['08:00', '20:00'], ['20:00 upcoming']],
            // 08:00 is planned again, so it takes the taken dose and 06:00 is open
            [['09:00', '20:00'], ['06:00', '08:00'], ['06:00 due']],
            // a slot more than before, at an instant an earlier edit cancelled
            [['09:00', '20:00'], ['08:00', '09:00', '20:00'], ['09:00 upcoming', '20:00 upcoming']],
            [['09:00', '20:00'], ['08:00', '09:00', '21:00'], ['09:00 upcoming', '21:00 upcoming']],
            [['09:00', '20:00'], ['10:00', '20:00'], ['09:00', '10:00', '20:00'], ['09:00 upcoming', '20:00 upcoming']],
        ];
        for (const steps of cases) {
            const open = steps[steps.length - 1];
            const phone = store();
            await addMed(phone, BERLIN, '2026-12-10T04:00:00Z', 'Phone', ['08:00', '20:00']);
            await act(phone, BERLIN, at('2026-12-10T07:10:00Z'));
            let now = at('2026-12-10T07:20:00Z');
            for (const times of steps.slice(0, -1)) await edit(phone, BERLIN, now += 60_000, 'Phone', ...times);
            const lines = await openLines(phone, 'Phone', BERLIN, now, ['2026-12-09T23:00:00Z', '2026-12-10T22:59:00Z']);
            expect(lines, JSON.stringify(steps)).toEqual(open.map((l) => `Phone 12-10T${String(Number(l.slice(0, 2)) - 1).padStart(2, '0')}${l.slice(2)}`));
            // One reminder per dose still ahead today, none for the taken one.
            expect((await reminders(phone, BERLIN, now)).filter((f) => f.startsWith('12-10')), JSON.stringify(steps))
                .toEqual(lines.filter((l) => l.endsWith('upcoming')).map((l) => l.split(' ')[1]));
        }
    });

    it('a time planned again after it has passed takes over the evening dose: both open doses are listed', async () => {
        const phone = store();
        await addMed(phone, BERLIN, '2026-12-10T04:00:00Z', 'Phone', ['08:00', '20:00']);
        await act(phone, BERLIN, at('2026-12-10T07:10:00Z'));
        await edit(phone, BERLIN, at('2026-12-10T07:20:00Z'), 'Phone', '09:00', '20:00');
        const now = at('2026-12-10T09:00:00Z'); // 10:00 in Berlin
        await edit(phone, BERLIN, now, 'Phone', '08:00', '09:00', '21:00');
        expect(await openLines(phone, 'Phone', BERLIN, now, ['2026-12-09T23:00:00Z', '2026-12-10T22:59:00Z']))
            .toEqual(['Phone 12-10T08:00 due', 'Phone 12-10T20:00 upcoming']);
        expect((await reminders(phone, BERLIN, now)).filter((f) => f.startsWith('12-10'))).toEqual(['12-10T20:00']);
    });

    // bd med-mvvg — after any run of edits and zone changes the list is the last
    // schedule minus what is logged. Each step is [UTC time, what, argument];
    // `open` is every due or upcoming dose of `span` right after the last step
    // (or at `now`), and the reminders must be exactly its upcoming ones.
    describe('several schedule edits: every planned dose is asked for once, a logged one never again (bd med-mvvg)', () => {
        const CUT = '2026-06-01T00:00:00Z';
        const weekly = (days, ...times) => JSON.stringify({ type: 'weekly', days, times });
        const full = (t) => at(`2026-${t}:00Z`);
        const save = async (records, zone, now, patch) => {
            const [m] = await records.list('medication');
            await meds(records, zone, now).update(m.recordId, { ...m, ...patch });
        };
        const step = async (records, zone, [t, what, arg]) => {
            const now = full(t);
            const before = await records.list('medication');
            if (what === 'zone') await moveZone(records, now, arg);
            else if (what === 'take') {
                const [dose] = await intake(records, zone, now).occurrences({ fromMs: full(arg), toMs: full(arg) });
                expect(await intake(records, zone, now).act({ occIds: [dose.occId], action: 'take' })).toMatchObject({ updated: 1 });
            } else await save(records, zone, now, what === 'save' ? arg : { schedule: daily(...arg.split(' ')) });
            if (what === 'old app') { // it called boundary() without the stored history
                const last = sortByEffective(await records.list('medsched'), 'from').pop();
                await records.put('medsched', { ...last, boundary: boundary({
                    oldGen: { timeZone: zone, medications: before }, newGen: { timeZone: zone, medications: await records.list('medication') },
                    switchAt: now, evidence: await records.listRaw('intake'),
                }) });
            }
            return what === 'zone' ? arg : zone;
        };
        const play = async (zone, times, steps) => {
            const records = store(CUT);
            await records.put('settings', { recordId: 'settings', clientTs: 1, deleted: false, timezone: zone });
            await addMed(records, zone, '2026-06-28T00:00:00Z', 'M', times.split(' '));
            let here = zone;
            for (const s of steps) here = await step(records, here, s);
            return { records, zone: here, now: full(steps[steps.length - 1][0]) };
        };
        const expectOpen = async ({ records, zone, now }, [from, to], open, label) => {
            const doses = await intake(records, zone, now).occurrences({ fromMs: full(from), toMs: full(to) });
            const lines = doses.filter((d) => ['due', 'upcoming'].includes(d.state)).map((d) => `${d.plannedAt.slice(5, 16)} ${d.state}`);
            expect(lines, label).toEqual(open);
            const fires = computeReminderHorizon({
                medications: await records.list('medication'), intakes: await records.listRaw('intake'), scheds: await records.list('medsched'),
                transitions: await records.list('tztransition'), cutMs: at(CUT), timeZone: zone, now, bps: [], weights: [],
            }).map((e) => new Date(e.fireAtUnix * 1000).toISOString().slice(5, 16)).filter((f) => f >= from && f <= to);
            expect(fires, `${label}: reminders`).toEqual(open.filter((l) => l.endsWith('upcoming')).map((l) => l.split(' ')[0]));
        };
        const TWO_DAYS = ['07-01T00:00', '07-02T23:59'];
        const wrongDays = weekly([5], '09:00'); // 1 July 2026 is a Wednesday
        const cases = [
            ['a time removed is not asked for', 'UTC', '08:00 20:00', [['07-01T10:00', 'edit', '08:00']], TWO_DAYS,
                ['07-01T08:00 due', '07-02T08:00 upcoming']],
            ['a time put back the same day is asked for again', 'UTC', '08:00 20:00',
                [['07-01T10:00', 'edit', '08:00'], ['07-01T10:01', 'edit', '08:00 20:00']], TWO_DAYS,
                ['07-01T08:00 due', '07-01T20:00 upcoming', '07-02T08:00 upcoming', '07-02T20:00 upcoming']],
            ['put back twice: one dose', 'UTC', '08:00 20:00',
                [['07-01T10:00', 'edit', '08:00'], ['07-01T10:01', 'edit', '08:00 20:00'], ['07-01T10:02', 'edit', '08:00'], ['07-01T10:03', 'edit', '08:00 20:00']],
                TWO_DAYS, ['07-01T08:00 due', '07-01T20:00 upcoming', '07-02T08:00 upcoming', '07-02T20:00 upcoming']],
            ['put back after a zone change', 'UTC', '20:00', [['07-01T10:00', 'edit', '08:00'], ['07-01T10:30', 'zone', BERLIN], ['07-01T11:00', 'edit', '20:00']],
                ['07-01T12:00', '07-02T23:59'], ['07-01T18:00 upcoming', '07-02T18:00 upcoming']],
            ['a time that never existed makes no earlier dose today', 'UTC', '20:00', [['07-01T10:00', 'edit', '08:00 20:00']], TWO_DAYS,
                ['07-01T20:00 upcoming', '07-02T08:00 upcoming', '07-02T20:00 upcoming']],
            ['a past time put back is due again', 'UTC', '08:00 20:00', [['07-01T10:00', 'edit', '20:00'], ['07-01T10:01', 'edit', '08:00 20:00']], TWO_DAYS,
                ['07-01T08:00 due', '07-01T20:00 upcoming', '07-02T08:00 upcoming', '07-02T20:00 upcoming']],
            ['a past time removed yesterday is not', 'UTC', '08:00 20:00', [['07-01T07:00', 'edit', '20:00'], ['07-02T10:00', 'edit', '08:00 20:00']], TWO_DAYS,
                ['07-01T20:00 due', '07-02T20:00 upcoming']],
            ['an evening time removed yesterday, put back today', 'UTC', '08:00 20:00', [['07-01T10:00', 'edit', '08:00'], ['07-02T10:00', 'edit', '08:00 20:00']], TWO_DAYS,
                ['07-01T08:00 due', '07-02T08:00 due', '07-02T20:00 upcoming']],
            ['a dose missed yesterday stays when its time is removed today', 'UTC', '08:00 14:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-02T10:00', 'edit', '08:00'], ['07-02T10:01', 'edit', '09:00']], TWO_DAYS,
                ['07-01T14:00 due', '07-02T09:00 due']],
            // On the day of the edit the new schedule counts for the whole day.
            ['a dose missed this morning goes when its time is removed at noon', 'UTC', '08:00 20:00', [['07-02T12:00', 'edit', '20:00']], TWO_DAYS,
                ['07-01T08:00 due', '07-01T20:00 due', '07-02T20:00 upcoming']],
            ['a dose missed yesterday stays when its time is moved today', 'UTC', '08:00 14:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-02T10:00', 'edit', '08:00 15:00'], ['07-02T10:01', 'edit', '08:00 16:00']], TWO_DAYS,
                ['07-01T14:00 due', '07-02T08:00 due', '07-02T16:00 upcoming']],
            ['three schedules a minute apart: tomorrow has all of the last one', 'UTC', '07:00 10:30 17:00',
                [['07-01T05:00', 'edit', '06:00 08:00 21:30'], ['07-01T05:01', 'edit', '06:00 07:00 18:00']], ['07-02T00:00', '07-02T23:59'],
                ['07-02T06:00 upcoming', '07-02T07:00 upcoming', '07-02T18:00 upcoming']],
            ['Kiritimati, New York and back: the next day is whole', 'Pacific/Kiritimati', '02:30 13:00 19:00',
                [['07-01T01:00', 'zone', NEW_YORK], ['07-01T02:00', 'zone', 'Pacific/Kiritimati']], ['07-02T10:00', '07-03T09:59'],
                ['07-02T12:30 upcoming', '07-02T23:00 upcoming', '07-03T05:00 upcoming']],
            ['a dose taken in Kiritimati, back in Berlin, then a new time', BERLIN, '08:00 22:00',
                [['07-01T17:05', 'zone', 'Pacific/Kiritimati'], ['07-01T17:35', 'take', '07-01T18:00'], ['07-01T18:35', 'zone', BERLIN], ['07-01T19:05', 'edit', '10:00']],
                ['07-01T22:00', '07-02T21:59'], ['07-02T08:00 upcoming']],
            ['a dose taken in Kiritimati, back in UTC, then a new time that day', 'UTC', '03:00 21:30 23:00',
                [['07-01T13:05', 'zone', 'Pacific/Kiritimati'], ['07-01T13:35', 'take', '07-02T03:00'], ['07-01T14:35', 'zone', 'UTC'], ['07-01T15:05', 'edit', '07:30']],
                ['07-01T12:00', '07-02T23:59'], ['07-02T07:30 upcoming']],
            ['Honolulu, Niue, Kiritimati: the next day is whole', 'Pacific/Honolulu', '01:00 14:00 17:00',
                [['07-01T13:00', 'zone', 'Pacific/Niue'], ['07-01T14:00', 'zone', 'Pacific/Kiritimati']], ['07-02T10:00', '07-03T09:59'],
                // 12:00Z is Niue's 01:00, which the trip keeps (bd med-tye1)
                ['07-02T11:00 upcoming', '07-02T12:00 upcoming', '07-03T00:00 upcoming', '07-03T03:00 upcoming']],
            ['taken, moved, wrong weekdays, corrected', 'UTC', '08:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-01T08:10', 'edit', '09:00'], ['07-01T08:11', 'save', { schedule: wrongDays }], ['07-01T08:12', 'edit', '09:00']],
                TWO_DAYS, ['07-02T09:00 upcoming']],
            ['taken, moved, as needed, corrected', 'UTC', '08:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-01T08:10', 'edit', '09:00'], ['07-01T08:11', 'save', { schedule: JSON.stringify({ type: 'as_needed' }) }], ['07-01T08:12', 'edit', '09:00']],
                TWO_DAYS, ['07-02T09:00 upcoming']],
            ['taken, moved, a later start date set and removed', 'UTC', '08:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-01T08:10', 'edit', '09:00'], ['07-01T08:11', 'save', { schedule: daily('10:00'), start_date: '2026-07-05T00:00:00Z' }],
                    ['07-01T08:12', 'save', { schedule: daily('09:00'), start_date: null }]], TWO_DAYS, ['07-02T09:00 upcoming']],
            ['taken, moved, archived, restored with an evening time', 'UTC', '08:00',
                [['07-01T08:05', 'take', '07-01T08:00'], ['07-01T08:10', 'edit', '09:00'], ['07-01T08:11', 'save', { archived: true }],
                    ['07-01T08:12', 'save', { archived: false, schedule: daily('09:00', '20:00') }]], TWO_DAYS,
                ['07-01T20:00 upcoming', '07-02T09:00 upcoming', '07-02T20:00 upcoming']],
            ['taken in Berlin, moved to New York, wrong weekdays, corrected', BERLIN, '08:00',
                [['07-01T06:05', 'take', '07-01T06:00'], ['07-01T07:00', 'zone', NEW_YORK], ['07-01T07:10', 'save', { schedule: weekly([5], '08:00') }], ['07-01T07:11', 'edit', '08:00']],
                ['07-01T04:00', '07-03T03:59'], ['07-02T12:00 upcoming']],
            // The older app itself still asks for 14:00 on 2 July here.
            ['edits saved by an older app: a time no longer planned goes, planned and missed doses stay', 'UTC', '14:00 18:00 21:00',
                [['07-01T05:00', 'old app', '14:00 18:00'], ['07-01T05:01', 'old app', '18:00 20:00'], ['07-01T05:02', 'old app', '12:00 21:00']],
                ['06-30T00:00', '07-02T23:59'], ['06-30T14:00 due', '06-30T18:00 due', '06-30T21:00 due',
                    '07-01T12:00 upcoming', '07-01T21:00 upcoming', '07-02T12:00 upcoming', '07-02T21:00 upcoming']],
            ['a link an older app left does not hide a due dose', 'UTC', '08:00',
                [['07-01T09:00', 'edit', '12:00'], ['07-01T10:00', 'old app', '08:00 12:00'], ['07-02T08:30', 'take', '07-02T12:00'], ['07-02T08:40', 'edit', '09:00 12:00']],
                ['07-02T00:00', '07-02T23:59'], ['07-02T09:00 upcoming']],
            ['the same for tomorrow\'s dose, with one taken early', 'UTC', '08:00 20:00',
                [['07-01T09:00', 'edit', '12:00 20:00'], ['07-01T10:00', 'old app', '08:00 12:00 20:00'], ['07-01T13:00', 'take', '07-02T12:00'], ['07-01T13:10', 'edit', '09:00 12:00 20:00']],
                ['07-02T00:00', '07-02T23:59'], ['07-02T09:00 upcoming', '07-02T20:00 upcoming']],
        ];
        it.each(cases)('%s', async (name, zone, times, steps, span, open) => {
            await expectOpen(await play(zone, times, steps), span, open, name);
        });

        it('the dose put back is due at its time, and taking it settles it', async () => {
            const { records } = await play('UTC', '08:00 20:00', [
                ['07-01T08:05', 'take', '07-01T08:00'], ['07-01T10:00', 'edit', '08:00'], ['07-01T10:01', 'edit', '08:00 20:00']]);
            const evening = { records, zone: 'UTC', now: full('07-01T20:30') };
            await expectOpen(evening, ['07-01T00:00', '07-01T23:59'], ['07-01T20:00 due'], 'at 20:30');
            await step(records, 'UTC', ['07-01T20:31', 'take', '07-01T20:00']);
            await expectOpen({ ...evening, now: full('07-01T20:32') }, TWO_DAYS, ['07-02T08:00 upcoming', '07-02T20:00 upcoming'], 'taken');
        });

        it('a taken dose removed and put back is taken once, and the stock does not move', async () => {
            const { records } = await play('UTC', '08:00 20:00', [['06-30T21:00', 'save', { inventory_count: 30 }], ['07-01T08:05', 'take', '07-01T08:00']]);
            const left = async () => (await meds(records, 'UTC', full('07-01T10:02')).list())[0].inventory_count;
            const before = await left();
            for (const s of [['07-01T10:00', 'edit', '20:00'], ['07-01T10:01', 'edit', '08:00 20:00']]) await step(records, 'UTC', s);
            expect(await list(records, 'UTC', full('07-01T10:02'), '2026-07-01T00:00:00Z', '2026-07-01T23:59:00Z')).toEqual(['M 07-01T08:00 taken', 'M 07-01T20:00 upcoming']);
            expect(await left()).toBe(before);
        });

        // Two devices that have not synced save a minute apart; the later one wins.
        const twoDevices = async (records, now, first, second) => {
            const other = load(await dump(records));
            await save(records, 'UTC', now, { schedule: daily(...first.split(' ')) });
            await save(other, 'UTC', now + 60_000, { schedule: daily(...second.split(' ')) });
            for (const r of await dump(other)) {
                const mine = (await records.listRaw(r.recordType)).find((x) => x.recordId === r.recordId);
                if (!mine || r.clientTs > mine.clientTs) await records.put(r.recordType, r);
            }
            return { records, zone: 'UTC', now: now + 120_000 };
        };

        // What the app does today, right or wrong, so that a later change of the
        // pairing shows here (bd med-is5q R19, med-z4uc F). The numbers are seeds
        // of lineage-trip-count.mjs and of the generators before it.
        const PAGO = 'Pacific/Pago_Pago';
        const APIA = 'Pacific/Apia'; // the clock of Pago Pago, a day ahead
        const LA = 'America/Los_Angeles';
        const LONDON = 'Europe/London';
        const TWICE = 'known limit med-z4uc F: the taken dose also hides';
        const STAYS = 'right today, lost by an earlier fix attempt:';
        const trips = [
            [`${TWICE} 2 July 03:00 (case A)`, PAGO, '03:00',
                [['07-01T14:05', 'take', '07-01T14:00'], ['07-01T15:00', 'zone', APIA], ['07-01T16:00', 'zone', PAGO]],
                ['07-01T12:00', '07-03T23:59'], ['07-03T14:00 upcoming']],
            [`${TWICE} 2 July 13:00 (153)`, PAGO, '09:00',
                [['07-01T12:34', 'take', '07-01T20:00'], ['07-01T12:35', 'zone', APIA], ['07-01T15:20', 'edit', '13:00 20:00'], ['07-01T15:42', 'zone', PAGO]],
                ['07-01T12:00', '07-03T12:00'], ['07-03T07:00 upcoming']],
            [`${TWICE} 2 July 01:00, and 1 July 01:00 is asked again (194)`, PAGO, '01:00 15:00',
                [['07-01T12:30', 'take', '07-01T12:00'], ['07-01T13:05', 'zone', APIA], ['07-01T13:46', 'zone', 'Pacific/Honolulu'], ['07-01T15:00', 'zone', PAGO]],
                ['07-01T10:00', '07-03T03:00'], ['07-01T11:00 due', '07-02T02:00 upcoming', '07-03T02:00 upcoming']],
            [`${TWICE} 2 July 09:00 (40)`, BERLIN, '08:00 13:00 22:00',
                [['07-01T13:50', 'take', '07-01T20:00'], ['07-01T13:51', 'zone', TOKYO], ['07-01T17:39', 'edit', '05:00 08:00 19:00'], ['07-01T18:35', 'edit', '09:00 15:00'],
                    ['07-01T22:11', 'zone', BERLIN]],
                ['07-01T12:00', '07-03T12:00'], ['07-02T13:00 upcoming', '07-03T07:00 upcoming']],
            [`${TWICE} 3 July 07:00 (26)`, LA, '07:00 22:00',
                [['07-02T23:33', 'zone', BERLIN], ['07-03T05:05', 'take', '07-03T05:00'], ['07-03T08:39', 'zone', LA]],
                ['07-03T00:00', '07-04T12:00'], ['07-04T05:00 upcoming']],
            [`${TWICE} 2 July 08:00 (2613)`, TOKYO, '09:00 21:00',
                [['07-01T12:05', 'take', '07-01T12:00'], ['07-02T00:05', 'take', '07-02T00:00'], ['07-02T02:23', 'zone', NEW_YORK], ['07-02T09:49', 'edit', '08:00 20:00']],
                ['07-01T06:00', '07-03T12:00'], ['07-03T00:00 upcoming', '07-03T12:00 upcoming']],
            [`${TWICE} 2 July 21:00 (150)`, LA, '06:00 14:00 22:00',
                [['07-01T05:05', 'take', '07-01T05:00'], ['07-01T13:05', 'take', '07-01T13:00'], ['07-01T21:05', 'take', '07-01T21:00'], ['07-02T04:00', 'zone', BERLIN],
                    ['07-02T04:05', 'take', '07-02T04:00'], ['07-02T05:05', 'take', '07-02T05:00'], ['07-02T08:55', 'zone', LA],
                    ['07-02T16:41', 'edit', '07:00 22:00'], ['07-02T16:44', 'edit', '21:00']],
                ['07-01T00:00', '07-04T12:00'], ['07-04T04:00 upcoming']],
            [`${TWICE} 3 July 21:00, and 2 July 12:00 is due, never planned (1598)`, LA, '13:00',
                [['07-02T20:05', 'take', '07-02T20:00'], ['07-02T23:38', 'zone', BERLIN], ['07-03T01:20', 'edit', '06:00 14:00 22:00'], ['07-03T04:05', 'take', '07-03T04:00'],
                    ['07-03T04:24', 'edit', '21:00'], ['07-03T08:26', 'zone', LA]],
                ['07-02T00:00', '07-05T12:00'], ['07-02T19:00 due', '07-05T04:00 upcoming']],
            [`${TWICE} 2 July 14:00 (81)`, LONDON, '09:00 21:00',
                [['07-01T21:03', 'take', '07-02T08:00'], ['07-02T00:19', 'edit', '06:00 14:00 22:00'], ['07-02T04:06', 'zone', TOKYO]],
                ['07-02T00:00', '07-02T23:59'], ['07-02T13:00 upcoming', '07-02T21:00 upcoming']],
            [`${STAYS} the missed 14:00 of 2 July (247)`, TOKYO, '06:00 14:00 22:00',
                [['07-01T15:37', 'take', '07-01T21:00'], ['07-02T13:33', 'zone', LONDON], ['07-02T21:51', 'zone', TOKYO]],
                ['07-02T00:00', '07-03T12:00'], ['07-02T05:00 due', '07-02T13:00 due', '07-03T05:00 upcoming']],
            [`${STAYS} the missed 22:00 of 2 July (1195)`, TOKYO, '06:00 14:00 22:00',
                [['07-01T18:30', 'take', '07-01T21:00'], ['07-02T17:09', 'zone', LA], ['07-03T03:20', 'zone', TOKYO]],
                ['07-02T00:00', '07-03T12:00'], ['07-02T05:00 due', '07-02T13:00 due', '07-03T05:00 upcoming']],
            [`${STAYS} the missed 09:00 of 30 June (918)`, PAGO, '09:00',
                [['07-01T12:40', 'take', '07-01T20:00'], ['07-01T12:41', 'zone', TOKYO], ['07-01T16:26', 'zone', APIA], ['07-01T18:49', 'zone', PAGO],
                    ['07-01T19:38', 'edit', '03:00 08:00 15:00']],
                ['06-30T12:00', '07-02T12:00'], ['06-30T20:00 due', '07-02T02:00 upcoming']],
            [`${STAYS} 21:00 of 2 July (499)`, NEW_YORK, '21:00',
                [['07-01T17:22', 'zone', TOKYO], ['07-01T20:29', 'zone', BERLIN], ['07-01T21:59', 'take', '07-02T01:00'], ['07-01T22:00', 'zone', NEW_YORK],
                    ['07-02T00:56', 'zone', BERLIN], ['07-02T03:44', 'zone', NEW_YORK]],
                ['07-01T20:00', '07-04T12:00'], ['07-03T01:00 upcoming', '07-04T01:00 upcoming']],
        ];
        it.each(trips)('trips: %s', async (label, zone, times, steps, range, open) => {
            await expectOpen(await play(zone, times, steps), range, open, label);
        });

        it('two devices edit at the same moment: the evening dose of the later edit stays', async () => {
            const { records } = await play('UTC', '08:00 20:00', [['07-01T08:05', 'take', '07-01T08:00'], ['07-01T08:10', 'edit', '20:00 21:00']]);
            const synced = await twoDevices(records, full('07-01T08:20'), '07:00 09:00', '08:00 20:00');
            await expectOpen(synced, ['07-01T12:00', '07-02T23:59'], ['07-01T20:00 upcoming', '07-02T08:00 upcoming', '07-02T20:00 upcoming'], 'after the sync');
            expect(sortByEffective(await records.list('medsched'), 'from').pop().boundary).not.toEqual([]);
        });

        it('a time put back, then dropped by a change that never saw it, is not asked for', async () => {
            const TOMORROW = ['07-02T00:00', '07-02T23:59'];
            const { records } = await play('UTC', '10:00', [['07-01T16:38', 'edit', '08:00 10:00'], ['07-01T17:42', 'edit', '10:00']]);
            await expectOpen(await twoDevices(records, full('07-01T18:39'), '08:00 10:00 20:00', '20:00'), TOMORROW, ['07-02T20:00 upcoming'], 'two devices');
            const restored = await play('UTC', '08:00 18:00', [
                ['07-01T11:10', 'edit', '07:00 09:00'], ['07-01T11:11', 'edit', '20:00'], ['07-01T12:30', 'edit', '07:00'],
                ['07-01T12:41', 'save', { archived: true }], ['07-01T13:34', 'save', { archived: false, schedule: daily('08:00', '18:00') }]]);
            await expectOpen(restored, TOMORROW, ['07-02T08:00 upcoming', '07-02T18:00 upcoming'], 'archived and restored');
        });
    });

    // bd med-9j4d — the file carries each dose's record id.
    // "Mark all taken" over what is due: the button's own requests, one per
    // planned instant and stamped with it (features/meds.js _tlBulkBatches :811).
    const markAllTaken = async (records, zone, now) => {
        const call = createApiRouter({}, { records, win: {}, effects, now: () => now, timeZone: zone });
        const due = await intake(records, zone, now).occurrences({ fromMs: now - 3 * DAY, toMs: now, states: ['due'] });
        for (const d of due) {
            expect(await call('/api/doses/act', 'POST', { action: 'take', occ_ids: [d.occId], taken_at: d.plannedAt })).toMatchObject({ updated: 1 });
        }
        return due.length;
    };
    const markedPhone = async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-08T20:00:00Z', 'Phone', ['09:00']);
        expect(await markAllTaken(phone, TOKYO, at('2026-12-10T01:00:00Z'))).toBe(2);
        return phone;
    };

    it('doses logged with "Mark all taken" are not due again after a Merge', async () => {
        const merged = load(await merge(await berlinAccount(), await markedPhone(), NOON));
        expect(of('Phone', await list(merged, BERLIN, NOON, ...SPAN))).toEqual(
            [...rows('Phone', '00:00', 'taken', '12-09', '12-10'), ...rows('Phone', '08:00', 'upcoming', ...NEXT)]);
    });

    it('doses logged with "Mark all taken" are not due again after a plain Restore in the same zone', async () => {
        const phone = await markedPhone();
        const restored = load([...await file(phone, NOON), ...(await phone.listRaw('ledgercut'))]);
        expect(await list(restored, TOKYO, NOON, ...SPAN)).toEqual(await list(phone, TOKYO, NOON, ...SPAN));
    });

    it('a second Merge of the same data adds no dose, manual logs included, in one zone and across zones', async () => {
        for (const zone of [TOKYO, BERLIN]) {
            const phone = await markedPhone();
            const [m] = await phone.list('medication');
            await meds(phone, TOKYO, at('2026-12-08T21:00:00Z')).update(m.recordId, { ...m, inventory_count: 30 });
            await intake(phone, TOKYO, at('2026-12-10T02:00:00Z')).logPast(m.recordId, at('2026-12-10T01:30:00Z'));
            const account = store();
            await addMed(account, zone, '2026-12-01T06:00:00Z', 'Account', ['09:00']);
            const once = load(await merge(account, phone, NOON, zone));
            const twice = load(await merge(once, phone, NOON + H, zone));
            expect(await twice.list('intake'), zone).toHaveLength((await once.list('intake')).length);
            const left = async (records) => (await meds(records, zone, NOON + H).list()).find((x) => x.name === 'Phone').inventory_count;
            expect(await left(once), zone).toEqual(expect.any(Number));
            expect(await left(twice), zone).toBe(await left(once));
        }
    });

    const correctedPhone = async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-09T20:00:00Z', 'Phone', ['09:00', '21:00']);
        await act(phone, TOKYO, at('2026-12-10T00:10:00Z'));
        const [m] = await phone.list('medication');
        const log = await intake(phone, TOKYO, at('2026-12-10T03:00:00Z')).logPast(m.recordId, at('2026-12-10T02:30:00Z'));
        const correct = () => intake(phone, TOKYO, at('2026-12-10T03:05:00Z')).act({ occIds: [log.id], action: 'edit_time', takenAt: '2026-12-10T02:45:00Z' });
        return { phone, log, correct };
    };
    // Merged as both importAll callers do it, from a file an older app wrote:
    // no intake names its record id.
    const mergeOldFile = async (here, phone, now, deviceTimeZone = BERLIN) => {
        const vault = JSON.parse(JSON.stringify(recordsToVault(await dump(phone), { now })));
        for (const i of vault.data.medications.intakes) delete i.record_id;
        const guessed = new Set();
        const theirs = vaultToRecords(vault, { now, guessed });
        return mergeRecords(await dump(here), theirs, { keepRegister: true, now, deviceTimeZone, guessed });
    };
    const MERGE_DAY = ['2026-12-09T23:00:00Z', '2026-12-10T22:59:00Z'];

    it('a hand log whose time was corrected does not cancel tonight\'s dose', async () => {
        const { phone, correct } = await correctedPhone();
        const seen = {};
        for (const edited of [false, true]) {
            if (edited) await correct();
            const mergedAt = at('2026-12-10T05:00:00Z');
            const merged = load(await merge(await berlinAccount(), phone, mergedAt));
            seen[edited] = await openLines(merged, 'Phone', BERLIN, mergedAt, MERGE_DAY);
        }
        expect(seen).toEqual({ false: ['Phone 12-10T20:00 upcoming'], true: ['Phone 12-10T20:00 upcoming'] });
    });

    it('an older file: a corrected hand log does not cancel a dose still ahead either', async () => {
        const { phone, correct } = await correctedPhone();
        await correct();
        const mergedAt = at('2026-12-10T05:00:00Z');
        const merged = load(await mergeOldFile(await berlinAccount(), phone, mergedAt));
        expect(await openLines(merged, 'Phone', BERLIN, mergedAt, MERGE_DAY)).toContain('Phone 12-10T20:00 upcoming');
    });

    it('09:00 Tokyo taken, Merge at 06:00 Berlin: 09:00 Berlin is upcoming again only from an older file; past days are clean in both', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-07T20:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, TOKYO, '2026-12-08', '2026-12-10', '00:10');
        const mergedAt = at('2026-12-10T05:00:00Z');
        const span = ['2026-12-07T00:00:00Z', MERGE_DAY[1]];
        const open = async (merged) => openLines(load(merged), 'Phone', BERLIN, mergedAt, span);
        expect(await open(await merge(await berlinAccount(), phone, mergedAt))).toEqual([]);
        expect(await open(await mergeOldFile(await berlinAccount(), phone, mergedAt))).toEqual(['Phone 12-10T08:00 upcoming']);
    });

    it('an older file whose only logged dose is this morning\'s: the unlogged days before the Merge still show nothing', async () => {
        const phone = store();
        await addMed(phone, TOKYO, '2026-12-07T20:00:00Z', 'Phone', ['09:00']);
        await takeDaily(phone, TOKYO, '2026-12-10', '2026-12-10', '00:10');
        const mergedAt = at('2026-12-10T05:00:00Z');
        const merged = load(await mergeOldFile(await berlinAccount(), phone, mergedAt));
        expect(of('Phone', await list(merged, BERLIN, mergedAt, '2026-12-07T00:00:00Z', MERGE_DAY[1])))
            .toEqual([...rows('Phone', '00:00', 'taken', '12-10'), ...rows('Phone', '08:00', 'upcoming', '12-10')]);
    });

    it('every taken dose is still a taken dose after a Restore and a Merge, with and without ids in the file', async () => {
        const { phone, correct } = await correctedPhone();
        await correct();
        await markAllTaken(phone, TOKYO, at('2026-12-10T12:30:00Z')); // 21:00 Tokyo, stamped with its planned time
        const now = at('2026-12-10T13:00:00Z');
        const taken = (all) => all.filter((r) => r.recordType === 'intake' && !r.deleted && r.status === 'TAKEN')
            .map((r) => `${r.scheduled_at} ${r.taken_at}`).sort();
        const want = taken(await dump(phone));
        expect(want).toHaveLength(3);
        const old = JSON.parse(JSON.stringify(recordsToVault(await dump(phone), { now })));
        for (const i of old.data.medications.intakes) delete i.record_id;
        expect(taken(await file(phone, now))).toEqual(want);
        expect(taken(vaultToRecords(old, { now }))).toEqual(want);
        for (const zone of [TOKYO, BERLIN]) {
            expect(taken(await merge(store(), phone, now, zone)), zone).toEqual(want);
            expect(taken(await mergeOldFile(store(), phone, now, zone)), zone).toEqual(want);
        }
    });

    it('a corrected hand log comes back as a hand log: its Undo works', async () => {
        const { phone, log, correct } = await correctedPhone();
        await correct();
        const restored = load(await file(phone, NOON));
        expect(await intake(restored, TOKYO, NOON).unlog(log.id)).toMatchObject({ status: 'deleted', id: log.id });
    });

    it('a hand log deleted in the account stays deleted after a second Merge', async () => {
        const { phone, log } = await correctedPhone();
        const account = load(await merge(await berlinAccount(), phone, NOON));
        await intake(account, BERLIN, NOON).unlog(log.id);
        const again = load(await merge(account, phone, NOON + H));
        expect((await again.list('intake')).some((r) => r.recordId.startsWith('intake-manual-'))).toBe(false);
    });

    describe('a dose both sides hold keeps the later answer (bd med-yhhj)', () => {
        const time = (hhmm) => at(`2026-12-10T${hhmm}:00Z`);
        const DAY_10 = ['2026-12-09T23:00:00Z', '2026-12-10T22:59:00Z'];
        // The same medicine, 30 pills, in an account and in a phone copied from it.
        const pair = async (zone = BERLIN) => {
            const account = store();
            const id = await addMed(account, zone, '2026-12-09T20:00:00Z', 'Same', ['09:00']);
            const [m] = await account.list('medication');
            await meds(account, zone, at('2026-12-09T20:01:00Z')).update(id, { ...m, inventory_count: 30 });
            return { account, phone: load(await dump(account)), id };
        };
        // 'take 10:00' and so on, on the dose at `slot`; "all" is the "Mark all
        // taken" button, "clear" the history editor's undo of a dose nobody took.
        const run = async (records, zone, slot, steps) => {
            for (const step of steps) {
                const [action, hhmm] = step.split(' ');
                const domain = intake(records, zone, time(hhmm));
                if (action === 'all') expect(await markAllTaken(records, zone, time(hhmm))).toBe(1);
                else if (action === 'clear') expect(await domain.updateIntakes([{ id: slot, status: 'PENDING' }])).toMatchObject({ updated: 1 });
                else expect(await domain.act({ occIds: [slot], action, minutes: 600 })).toMatchObject({ updated: 1 });
            }
        };
        const pills = async (records, zone, now) => (await meds(records, zone, now).list()).find((m) => m.name === 'Same').inventory_count;
        const ofMeds = (all) => all.filter((r) => ['medication', 'medsched', 'intake', 'stock'].includes(r.recordType));
        const slotAt = (id, hhmm) => `intake-${id}-${time(hhmm) / 1000}`;

        // Read both ways round: the later answer wins whichever side is merged into.
        it.each([
            ['planned / taken', [], ['take 10:00'], 'taken'],
            ['planned / Mark all taken', [], ['all 10:00'], 'taken'],
            ['snoozed / taken', ['snooze 08:30'], ['take 10:00'], 'taken'],
            ['snoozed later / taken', ['snooze 11:00'], ['take 10:00'], 'taken'],
            ['snoozed / Mark all taken', ['snooze 11:00'], ['all 10:00'], 'taken'],
            ['undone / taken later', ['take 08:05', 'undo 08:10'], ['take 10:00'], 'taken'],
            ['undone / Mark all taken later', ['take 08:05', 'undo 08:10'], ['all 10:00'], 'taken'],
            ['undone later / taken', ['take 08:05', 'undo 11:00'], ['take 10:00'], 'due'],
            ['undone later / Mark all taken', ['take 08:05', 'undo 11:00'], ['all 10:00'], 'due'],
            ['undone once, later / taken after three actions', ['clear 11:00'], ['take 08:05', 'undo 08:10', 'take 10:00'], 'due'],
            ['an open dose cleared earlier / taken', ['clear 08:10'], ['take 10:00'], 'taken'],
            ['skipped / taken later', ['skip 08:10'], ['take 10:00'], 'taken'],
            ['skipped later / taken', ['skip 11:00'], ['take 10:00'], 'taken'],
            ['skipped later / Mark all taken', ['skip 11:00'], ['all 10:00'], 'taken'],
            ['undone earlier, skipped later / taken in between', ['take 08:05', 'undo 08:10', 'skip 11:00'], ['take 10:00'], 'taken'],
            ['taken, time edited, corrected to skipped / taken', ['take 10:05', 'undo 11:00', 'skip 11:00'], ['take 10:00'], 'skipped'],
            ['skipped later / undone',['skip 11:00'], ['take 08:05', 'undo 10:00'], 'skipped'],
            ['skipped / undone later', ['skip 08:10'], ['take 08:05', 'undo 10:00'], 'due'],
            ['skipped / planned', ['skip 08:10'], [], 'skipped'],
            ['snoozed / planned', ['snooze 11:00'], [], 'snoozed'],
            ['taken / taken', ['take 08:10'], ['take 10:00'], 'taken'],
        ])('%s', async (_, mine, theirs, state) => {
            const { account, phone, id } = await pair();
            await run(account, BERLIN, slotAt(id, '08:00'), mine);
            await run(phone, BERLIN, slotAt(id, '08:00'), theirs);
            const left = state === 'taken' ? 29 : 30;
            for (const [here, there] of [[account, phone], [phone, account]]) {
                const once = await merge(here, there, NOON);
                const merged = load(once);
                const seen = async (records) => [await list(records, BERLIN, NOON, ...DAY_10), await pills(records, BERLIN, NOON)];
                expect(await seen(merged)).toEqual([[`Same 12-10T08:00 ${state}`], left]);
                // A second Merge changes nothing; a Merge back brings the other side to the same answer.
                expect(ofMeds(await merge(merged, there, NOON + 60_000))).toEqual(ofMeds(await dump(merged)));
                expect(await seen(load(await merge(there, merged, NOON + 60_000)))).toEqual([[`Same 12-10T08:00 ${state}`], left]);
            }
        });

        // bd med-2ss1: archiving deletes nothing, so the rule above decides here too.
        it.each([
            ['snoozed', ['snooze 08:30'], 'taken'],
            ['undone', ['take 08:05', 'undo 08:10'], 'taken'],
            ['undone after the phone took it', ['take 08:05', 'undo 10:30'], 'undone'],
            ['taken', ['take 08:05'], 'taken'],
            ['undone after the archive', ['take 08:05', 'archive 10:30', 'undo 11:00'], 'undone'],
        ])('%s in the account, whose medicine was then archived / taken on the phone', async (_, mine, state) => {
            const { account, phone, id } = await pair();
            const slot = slotAt(id, '08:00');
            const archive = async (hhmm) => meds(account, BERLIN, time(hhmm)).update(id, { ...(await account.list('medication'))[0], archived: true });
            for (const step of mine) {
                if (step.startsWith('archive')) await archive(step.split(' ')[1]);
                else await run(account, BERLIN, slot, [step]);
            }
            if (!mine.some((s) => s.startsWith('archive'))) await archive('11:00');
            await run(phone, BERLIN, slot, ['take 10:00']);
            for (const [here, there] of [[account, phone], [phone, account]]) {
                const once = await merge(here, there, NOON);
                const merged = load(once);
                const [dose] = (await merged.list('intake')).filter((i) => i.recordId === slot);
                expect(dose.status).toBe(state === 'taken' ? 'TAKEN' : 'UNTAKEN');
                // In the phone the medicine stays active: a Merge keeps the receiver's own.
                const active = here === phone;
                expect((await merged.list('medication')).find((m) => m.name === 'Same').archived).toBe(!active);
                if (state === 'taken') expect(await list(merged, BERLIN, NOON, ...DAY_10)).toEqual(['Same 12-10T08:00 taken']);
                else if (!active) expect(await list(merged, BERLIN, NOON, ...DAY_10)).toEqual([]);
                expect((await meds(merged, BERLIN, NOON).list({ archived: true })).find((m) => m.name === 'Same').inventory_count)
                    .toBe(state === 'taken' ? 29 : 30);
                expect(ofMeds(await merge(merged, there, NOON + 60_000))).toEqual(ofMeds(await dump(merged)));
                // The account's other device still holds the open row: the merged answer wins there too.
                if (state === 'taken' && here === account) {
                    const other = (await account.list('intake')).find((i) => i.recordId === slot);
                    expect(mergeIntake(other, dose)).toMatchObject({ status: 'TAKEN' });
                }
            }
        });

        // A strict medicine moved Berlin → Tokyo: an approved plan moves its next dose.
        const planPair = async () => {
            const account = store();
            await moveZone(account, at('2026-11-20T06:00:00Z'), BERLIN);
            const id = await addMed(account, BERLIN, '2026-12-08T09:00:00Z', 'Same', ['09:00'], 'strict');
            const now = at('2026-12-08T12:00:00Z');
            await moveZone(account, now, TOKYO);
            await createApiRouter({}, { records: account, win: {}, effects, now: () => now, timeZone: BERLIN })('/api/tz-plan/current/approve', 'POST', {});
            const [m] = await account.list('medication');
            await meds(account, TOKYO, now + 60_000).update(id, { ...m, inventory_count: 30 });
            const step = (await intake(account, TOKYO, now).occurrences({ fromMs: now, toMs: NOON })).find((d) => d.source === 'tz_step');
            return { account, phone: load(await dump(account)), step, slot: step.occId, planned: Date.parse(step.plannedAt) };
        };
        const answer = async (records, { slot, planned }, steps) => {
            for (const step of steps) {
                const [action, min] = step.split(' ');
                expect(await intake(records, TOKYO, planned + min * 60_000).act({ occIds: [slot], action, minutes: 600 })).toMatchObject({ updated: 1 });
            }
        };

        // The file as an import before med-i81p left it: the plan dose under the suffixed id.
        const suffixed = async (records, slot) => load((await dump(records)).map((r) => (r.recordId === slot ? { ...r, recordId: `${slot}-tz_step` } : r)));
        const PLAN_DAY = ['2026-12-08T12:00:00Z', '2026-12-10T00:00:00Z'];
        const planSeen = async (records, now) => [
            (await records.list('intake')).map((r) => r.recordId), await list(records, TOKYO, now, ...PLAN_DAY), await pills(records, TOKYO, now),
        ];

        // bd med-i81p
        it.each([
            ['taken / taken', ['take 1'], ['take 2'], 'taken'],
            ['snoozed / taken', ['snooze 1'], ['take 2'], 'taken'],
            ['undone later / taken', ['take 1', 'undo 30'], ['take 2'], 'due'],
            ['skipped / taken', ['skip 1'], ['take 2'], 'taken'],
            ['taken, corrected to skipped / taken', ['take 5', 'undo 30', 'skip 31'], ['take 2'], 'skipped'],
        ])('a dose of an approved zone plan is one dose, under either of its ids: %s', async (_, mine, theirs, state) => {
            const p = await planPair();
            await answer(p.account, p, mine);
            await answer(p.phone, p, theirs);
            expect((await p.account.list('intake')).map((r) => r.recordId)).toEqual([p.slot]);
            const now = p.planned + 3600_000;
            const forms = (records) => Promise.all([records, suffixed(records, p.slot)]);
            const doses = [`Same ${p.step.plannedAt.slice(5, 16)} ${state}`];
            for (const [a, b] of [[p.account, p.phone], [p.phone, p.account]]) {
                for (const here of await forms(a)) {
                    for (const there of await forms(b)) {
                        // The row that stays keeps the receiver's id.
                        const [id] = (await here.list('intake')).map((r) => r.recordId);
                        const merged = load(await merge(here, there, now, TOKYO));
                        const seen = [[id], doses, state === 'taken' ? 29 : 30];
                        expect(await planSeen(merged, now)).toEqual(seen);
                        expect(ofMeds(await merge(merged, there, now + 60_000, TOKYO))).toEqual(ofMeds(await dump(merged)));
                        const back = load(await merge(there, merged, now + 60_000, TOKYO));
                        expect((await planSeen(back, now)).slice(1)).toEqual(seen.slice(1));
                        expect(await back.list('intake')).toHaveLength(1);
                    }
                }
            }
        });

        it('a plan dose taken before a Restore, a move or a first Merge reads as in the store it came from', async () => {
            const p = await planPair();
            await answer(p.phone, p, ['take 1']);
            const now = p.planned + 3600_000;
            const want = await planSeen(p.phone, now);
            expect(want).toEqual([[p.slot], [`Same ${p.step.plannedAt.slice(5, 16)} taken`], 29]);
            const plan = async (records) => createApiRouter({}, { records, win: {}, effects, now: () => now, timeZone: TOKYO })('/api/tz-plan/current', 'GET');
            const restored = load([...await file(p.phone, now), ...(await p.phone.listRaw('ledgercut'))]);
            // The import's id for it, as before; it reads the same.
            expect((await planSeen(restored, now)).slice(1)).toEqual(want.slice(1));
            expect(JSON.stringify(await plan(p.phone))).toContain('APPROVED');
            expect(await plan(restored)).toEqual(await plan(p.phone));
            expect((await planSeen(load(await merge(store(), p.phone, now, TOKYO)), now)).slice(1)).toEqual(want.slice(1));
        });

        it('a plan dose undone or snoozed in the account, whose medicine was then archived, and taken on the phone: the later answer', async () => {
            for (const [mine, taken] of [[['take 1', 'undo 30'], false], [['take 0', 'undo 1'], true], [['snooze 1'], true]]) {
                const p = await planPair();
                await answer(p.account, p, mine);
                await answer(p.phone, p, ['take 2']);
                const now = p.planned + 3600_000;
                const { recordId, ...m } = (await p.account.list('medication'))[0];
                await meds(p.account, TOKYO, now).update(recordId, { ...m, archived: true });
                expect(await p.account.listRaw('intake')).toMatchObject([{ recordId: p.slot, deleted: false }]);
                const seen = async (records) => [
                    await list(records, TOKYO, now, ...PLAN_DAY),
                    (await meds(records, TOKYO, now).list({ archived: true })).find((x) => x.name === 'Same').inventory_count,
                ];
                // The phone's file names the slot id, or no id at all (an older app).
                for (const mergeIn of [merge, mergeOldFile]) {
                    const once = load(await mergeIn(p.account, p.phone, now, TOKYO));
                    expect(await seen(once), mine.join()).toEqual(taken ? [[`Same ${p.step.plannedAt.slice(5, 16)} taken`], 29] : [[], 30]);
                    expect(ofMeds(await mergeIn(once, p.phone, now + 60_000, TOKYO))).toEqual(ofMeds(await dump(once)));
                }
            }
        });

        it('a plan dose from another zone reads the same under either id', async () => {
            const p = await planPair();
            await answer(p.phone, p, ['take 1']);
            const now = p.planned + 3600_000;
            const seen = [];
            for (const phone of [p.phone, await suffixed(p.phone, p.slot)]) {
                const merged = load(await merge(await berlinAccount(), phone, now));
                expect(ofMeds(await merge(merged, phone, now + 60_000))).toEqual(ofMeds(await dump(merged)));
                seen.push([of('Same', await list(merged, BERLIN, now, ...PLAN_DAY)), await pills(merged, BERLIN, now)]);
            }
            expect(seen[0]).toEqual(seen[1]);
            expect(seen[0][0]).toContain(`Same ${p.step.plannedAt.slice(5, 16)} taken`);
            expect(seen[0][1]).toBe(29);
        });

        it('an older file without ids meets the plan dose the account holds, once', async () => {
            const p = await planPair();
            for (const side of [p.account, p.phone]) await answer(side, p, ['take 1']);
            const now = p.planned + 3600_000;
            for (const here of [p.account, await suffixed(p.account, p.slot)]) {
                const want = await planSeen(here, now);
                let merged = here;
                for (const n of [0, 1]) {
                    merged = load(await mergeOldFile(merged, p.phone, now + n, TOKYO));
                    expect(await planSeen(merged, now)).toEqual(want);
                }
            }
        });

        it('across zones: the phone\'s dose, merged once, then answered on both sides', async () => {
            for (const [mine, theirs, state] of [
                [[], ['take 02:00'], 'taken'],
                [['take 01:00', 'undo 01:10'], ['take 02:00'], 'taken'],
                [['take 01:00', 'undo 03:00'], ['take 02:00'], 'due'],
                [['take 02:00'], ['skip 01:00'], 'taken'],
            ]) {
                const phone = store();
                const id = await addMed(phone, TOKYO, '2026-12-09T20:00:00Z', 'Same', ['09:00']);
                const slot = slotAt(id, '00:00');
                await run(phone, TOKYO, slot, ['take 00:10', 'undo 00:20']);
                const account = load(await merge(await berlinAccount(), phone, time('00:30')));
                await run(account, BERLIN, slot, mine);
                await run(phone, TOKYO, slot, theirs);
                const merged = load(await merge(account, phone, NOON));
                const want = [`Same 12-10T00:00 ${state}`];
                expect(of('Same', await list(merged, BERLIN, NOON, ...DAY_10)), theirs.join()).toEqual(want);
                expect(ofMeds(await merge(merged, phone, NOON + 60_000))).toEqual(ofMeds(await dump(merged)));
                const back = load(await merge(phone, merged, NOON + 60_000, TOKYO));
                expect(of('Same', await list(back, TOKYO, NOON, ...DAY_10)), theirs.join()).toEqual(want);
            }
        });

        it('across zones: the account snoozed its own time of a dose the phone took', async () => {
            const { account, phone, id } = await pair();
            await moveZone(phone, at('2026-12-09T20:05:00Z'), TOKYO);
            await run(phone, TOKYO, slotAt(id, '00:00'), ['take 00:10']);
            await run(account, BERLIN, slotAt(id, '08:00'), ['snooze 08:30']);
            const merged = load(await merge(account, phone, NOON));
            expect(await list(merged, BERLIN, NOON, ...DAY_10)).toEqual(['Same 12-10T00:00 taken']);
            expect(await pills(merged, BERLIN, NOON)).toBe(29);
        });

        it('a Telegram Take counts from the tap, not from when the app applied it', async () => {
            for (const [undo, state] of [['11:00', 'due'], ['09:00', 'taken']]) {
                const { account, phone, id } = await pair();
                const slot = slotAt(id, '08:00');
                await run(account, BERLIN, slot, ['take 08:05', `undo ${undo}`]);
                await createIntakeDomain({ records: phone, now: () => time('11:30'), timeZone: BERLIN, via: 'telegram' }).confirm(slot, time('10:00'));
                for (const [here, there] of [[account, phone], [phone, account]]) {
                    expect(await list(load(await merge(here, there, NOON)), BERLIN, NOON, ...DAY_10)).toEqual([`Same 12-10T08:00 ${state}`]);
                }
            }
        });

        it('a dose corrected from Taken to Skipped in the edit sheet stays skipped when the same phone is merged again', async () => {
            const { account: empty, phone, id } = await pair();
            const slot = slotAt(id, '08:00');
            await run(phone, BERLIN, slot, ['take 08:10']);
            const account = load(await merge(empty, phone, time('08:30')));
            expect(await pills(account, BERLIN, NOON)).toBe(29);
            const env = loadCloudShimFrontendEnv({ records: account, now: () => NOON, timeZone: BERLIN });
            globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
            try {
                const { window, document } = env;
                installApiCache(window);
                window.Date.now = () => NOON;
                window.loadMeds = async () => {};
                await window.loadTimeline();
                document.querySelector(`#med-timeline-list .wg-timeline__row[data-occ-ids~="${slot}"]`).click();
                document.querySelector('#med-confirm-state [data-dose-state="skipped"]').click();
                await window.updateIntakeHistory();
                await materializationSettled();
            } finally {
                env.cleanup();
                delete globalThis.fetch;
            }
            expect((await account.list('intake')).find((r) => r.recordId === slot)).toMatchObject({ status: 'SKIPPED' });
            for (const [here, there] of [[account, phone], [phone, account]]) {
                const merged = load(await merge(here, there, NOON + 60_000));
                expect(await list(merged, BERLIN, NOON, ...DAY_10)).toEqual(['Same 12-10T08:00 skipped']);
                expect(await pills(merged, BERLIN, NOON)).toBe(30);
            }
        });

        it('a skip stored before `undone_at` corrects only the very take its note names', async () => {
            for (const [mine, theirs, state] of [
                [['take 10:00', 'undo 11:00', 'skip 11:00'], ['take 10:00'], 'skipped'],
                [['all 08:05', 'undo 08:10', 'skip 09:00'], ['all 10:00'], 'taken'],
                [['take 08:05', 'undo 08:10', 'skip 11:00'], ['take 10:00'], 'taken'],
            ]) {
                const { account, phone, id } = await pair();
                const slot = slotAt(id, '08:00');
                await run(account, BERLIN, slot, mine);
                await run(phone, BERLIN, slot, theirs);
                const { undone_at: undoneAt, ...old } = (await account.list('intake'))[0];
                expect(undoneAt).toBeTruthy();
                await account.put('intake', old);
                for (const [here, there] of [[account, phone], [phone, account]]) {
                    expect(await list(load(await merge(here, there, NOON)), BERLIN, NOON, ...DAY_10), mine.join()).toEqual([`Same 12-10T08:00 ${state}`]);
                }
            }
        });

        it('Taken set to Skipped in one write (/api/intakes/update) is a correction too', async () => {
            const { account, phone, id } = await pair();
            const slot = slotAt(id, '08:00');
            for (const side of [account, phone]) await run(side, BERLIN, slot, ['take 08:10']);
            await intake(account, BERLIN, time('11:00')).updateIntakes([{ id: slot, status: 'SKIPPED' }]);
            for (const [here, there] of [[account, phone], [phone, account]]) {
                expect(await list(load(await merge(here, there, NOON)), BERLIN, NOON, ...DAY_10)).toEqual(['Same 12-10T08:00 skipped']);
            }
        });

        it('a take of an old version, stored without an action time, counts from the time it was taken', async () => {
            for (const [undo, state] of [['09:00', 'taken'], ['11:00', 'due']]) {
                const { account, phone, id } = await pair();
                const slot = slotAt(id, '08:00');
                await account.put('intake', {
                    recordId: slot, clientTs: time('10:00'), deleted: false, medication_id: id, scheduled_at: '2026-12-10T08:00:00.000Z',
                    taken_at: '2026-12-10T10:00:00.000Z', status: 'TAKEN', snoozed_until: null, source: 'schedule',
                });
                await run(phone, BERLIN, slot, ['take 08:05', `undo ${undo}`]);
                for (const [here, there] of [[account, phone], [phone, account]]) {
                    expect(await list(load(await merge(here, there, NOON)), BERLIN, NOON, ...DAY_10), undo).toEqual([`Same 12-10T08:00 ${state}`]);
                }
            }
        });

        it('a Take from a reminder on a device that has not synced is kept over a dose the file only undid', async () => {
            for (const before of [['snooze 08:10'], []]) {
                const { account, phone, id } = await pair();
                const slot = slotAt(id, '08:00');
                await run(account, BERLIN, slot, before);
                const older = load(await dump(phone));
                await run(older, BERLIN, slot, ['take 08:15']);
                await run(phone, BERLIN, slot, ['take 08:05', 'undo 08:20']);
                const peer = load(await dump(account));
                const rowOf = async (records) => (await records.list('intake')).find((r) => r.recordId === slot);
                const all = load(await merge(account, phone, NOON));
                const merged = await rowOf(all);
                expect(merged).toMatchObject({ status: 'UNTAKEN', rev: 0 });
                const idle = await rowOf(peer);
                if (idle) expect(mergeIntake(idle, merged)).toMatchObject({ status: 'UNTAKEN' });
                await createIntakeDomain({ records: peer, now: () => time('13:00'), timeZone: BERLIN, via: 'native' }).confirm(slot, time('13:00'));
                for (const two of [[merged, await rowOf(peer)], [await rowOf(peer), merged]]) {
                    expect(mergeIntake(...two)).toMatchObject({ status: 'TAKEN' });
                }
                // The undo still stands against an earlier take of another file.
                expect(await list(load(await merge(all, older, NOON)), BERLIN, NOON, ...DAY_10)).toEqual(['Same 12-10T08:00 due']);
                expect(ofMeds(await merge(all, phone, NOON + 60_000))).toEqual(ofMeds(await dump(all)));
            }
        });

        it('another device of the account: its later action beats the file\'s dose, its old row does not', async () => {
            for (const before of [[], ['snooze 08:10'], ['take 08:05', 'undo 08:10']]) {
                const { account, phone, id } = await pair();
                const slot = slotAt(id, '08:00');
                await run(account, BERLIN, slot, before);
                await run(phone, BERLIN, slot, ['take 08:20', 'undo 08:30', 'take 10:00']); // three actions
                const peer = load(await dump(account));
                const rowOf = async (records) => (await records.list('intake')).find((r) => r.recordId === slot);
                const idle = await rowOf(peer);
                const merged = await rowOf(load(await merge(account, phone, NOON)));
                expect(merged).toMatchObject({ status: 'TAKEN', rev: (idle ? idle.rev : 0) + 1 });
                if (idle) expect(mergeIntake(merged, idle)).toMatchObject({ status: 'TAKEN' });
                await run(peer, BERLIN, slot, ['skip 13:00']);
                for (const pair2 of [[merged, await rowOf(peer)], [await rowOf(peer), merged]]) {
                    expect(mergeIntake(...pair2)).toMatchObject({ status: 'SKIPPED' });
                }
            }
        });
    });
});

// bd med-wi09.19 — an account with no pinned zone gets one: the first device
// to resolve it floors its own zone (tzfloor, clientTs 0, putIfAbsent), so a
// second device in another zone projects the same instants and occIds.
describe('account zone floor — one projection zone per account (bd med-wi09.19)', () => {
    const NOW = Date.UTC(2026, 2, 10, 5, 0); // 06:00 Berlin (CET), 01:00 New York (EDT)
    const iso = (ms) => new Date(ms).toISOString();
    const effects = { scheduleReminderRecompute() {}, cancelMedRefire() {}, rearmMedRefire() {} };
    const med = {
        recordId: 1, clientTs: 1, deleted: false, name: 'Metformin', dosage: '500mg',
        schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }), archived: false,
        start_date: null, end_date: null, inventory_count: null, tz_shift_policy: 'flexible',
        created_at: '2026-01-01T00:00:00.000Z',
    };
    const device = (records, timeZone, now = NOW) => createApiRouter({}, {
        records, win: {}, effects, now: () => now, timeZone,
    });
    // One pull: sync.js applyIncoming for every type this suite writes —
    // tzfloor through its reducer, the rest strict-> LWW.
    const sync = async (from, to) => {
        for (const type of ['medication', 'settings', 'tzfloor', 'intake']) {
            for (const r of await from.listRaw(type)) {
                const cur = (await to.listRaw(type)).find((x) => x.recordId === r.recordId);
                const won = type === 'tzfloor' ? mergeTzFloor(cur, r) : applyIncomingReplica(cur, r);
                if (won !== cur) await to.put(type, won);
            }
        }
    };
    // The boot floors once it has pulled (cloud-boot.js → floorTimeZone), never
    // a request; each read here stands in for a device's first open.
    const doses = async (call) => {
        await call.floorTimeZone();
        return call(`/api/doses?from=${iso(NOW)}&to=${iso(NOW + 24 * 3600_000)}`);
    };
    const floorOf = async (records) => (await records.list('tzfloor'))[0];

    it('device A floors its zone at clientTs 0; device B then projects A\'s instants and resolves A\'s occIds', async () => {
        const a = createInMemoryRecordsPort({ medication: [med] });
        const onA = await doses(device(a, 'Europe/Berlin'));
        expect(await floorOf(a)).toMatchObject({ timezone: 'Europe/Berlin', clientTs: 0, at: NOW });
        expect(await a.list('settings')).toEqual([]); // the pin stays unset
        expect(onA.map((d) => d.plannedAt)).toEqual([iso(Date.UTC(2026, 2, 10, 7, 0))]); // 08:00 Berlin

        const b = createInMemoryRecordsPort();
        await sync(a, b);
        const callB = device(b, 'America/New_York');
        expect((await doses(callB)).map((d) => d.occId)).toEqual(onA.map((d) => d.occId));
        expect((await floorOf(b)).timezone).toBe('Europe/Berlin'); // B wrote no floor of its own
        expect((await callB('/api/doses/act', 'POST', { occ_ids: [onA[0].occId], action: 'take' })).updated).toBe(1);
        expect((await callB('/api/settings')).timezone_source).toBe('floor');
    });

    // bd med-w6gx.37 (Archie 86023): a zone filled in by a Merge is a pin and
    // beats the floor, so it would move the doses with no plan or approval.
    it('Merge: the phone\'s pinned zone stays out while the account holds a live medication, and comes in without one', async () => {
        const row = (recordType, rec) => ({ recordType, clientTs: 5, deleted: false, ...rec });
        const phone = [row('settings', {
            recordId: 'settings', timezone: 'Asia/Tokyo', dismissed_tz_suggestion: 'UTC', dismissed_tz_suggestions: ['UTC'],
            height_cm: 180, height_unit: 'cm', show_bmi: false,
        })];
        const floor = row('tzfloor', { recordId: 'tzfloor', clientTs: 0, timezone: 'Europe/Berlin', at: 1 });
        const merged = async (here) => {
            const byType = {};
            for (const r of mergeRecords(here, phone)) (byType[r.recordType] = byType[r.recordType] || []).push(r);
            const records = createInMemoryRecordsPort(byType);
            const settings = (await records.list('settings'))[0];
            return { settings, planned: (await doses(device(records, 'Europe/Berlin'))).map((d) => d.plannedAt) };
        };
        const berlin8 = [iso(Date.UTC(2026, 2, 10, 7, 0))];
        const own = row('settings', { recordId: 'settings', height_unit: 'ftin' });
        for (const here of [[own], []]) { // with and without a settings row
            const { settings, planned } = await merged([...here, floor, row('medication', med)]);
            for (const k of ['timezone', 'dismissed_tz_suggestion', 'dismissed_tz_suggestions']) expect(settings).not.toHaveProperty(k);
            expect(settings).toMatchObject({ height_cm: 180, height_unit: here.length ? 'ftin' : 'cm', show_bmi: false });
            expect(planned).toEqual(berlin8);

            // No live medication (a deleted one does not count): the phone's zone comes in.
            const gone = await merged([...here, floor, row('medication', { recordId: 1, deleted: true })]);
            expect(gone.settings).toMatchObject({ timezone: 'Asia/Tokyo', dismissed_tz_suggestion: 'UTC', height_cm: 180 });
        }
    });

    // bd med-w6gx.37 (Archie 86087): the breakage pass's three probes, over the
    // real domains; now is 10 Dec 12:00Z, every medicine is daily at 09:00.
    describe('Merge: the phone\'s zone changes come in only together with its zone', () => {
        const MERGED_AT = Date.parse('2026-12-10T12:00:00Z');
        const TYPES = ['settings', 'medication', 'medsched', 'intake', 'tzplan', 'tzhistory', 'tztransition', 'ledgercut'];
        const dump = async (records) => (await Promise.all(TYPES.map(async (type) => (
            (await records.listRaw(type)).map((r) => ({ ...r, recordType: type })))))).flat();
        const load = (rows) => createInMemoryRecordsPort(Object.fromEntries(
            TYPES.map((type) => [type, rows.filter((r) => r.recordType === type)])));
        const addMed = (records, at, name, tz_shift_policy) => createMedicationsDomain({
            records, now: () => at, timeZone: 'Europe/Berlin', rxnorm: null,
        }).create({ name, dosage: '1', schedule: JSON.stringify({ type: 'daily', times: ['09:00'] }), tz_shift_policy });
        const planned = async (records, from, to, timeZone = 'Europe/Berlin') => (await createIntakeDomain({
            records, now: () => MERGED_AT, timeZone,
        }).occurrences({ fromMs: Date.parse(from), toMs: Date.parse(to) }))
            .map((d) => `${d.medId} ${d.plannedAt.slice(5, 16)} ${d.state}`).sort();
        // A phone pinned to Berlin that moves to Tokyo at `movedAt`, plan approved.
        const phoneTo = async (movedAt, medFrom) => {
            const records = createInMemoryRecordsPort();
            await device(records, 'Europe/Berlin', movedAt - 10 * 86400_000)('/api/settings', 'POST', { timezone: 'Europe/Berlin' });
            if (medFrom) await addMed(records, medFrom, 'Phone', 'strict');
            const call = device(records, 'Europe/Berlin', movedAt);
            const { planCreated } = await call('/api/settings', 'POST', { timezone: 'Asia/Tokyo' });
            if (planCreated) await call('/api/tz-plan/current/approve', 'POST', {});
            return dump(records);
        };

        it('an account with its own zone or floor and a daily medicine taken: no extra due dose, today\'s stays 08:00Z', async () => {
            const start = Date.parse('2026-11-05T06:00:00Z');
            const phone = await phoneTo(Date.parse('2026-11-20T06:00:00Z'));
            expect(phone.map((r) => r.recordType)).toContain('tztransition');
            const account = createInMemoryRecordsPort({
                ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-11-01T00:00:00Z' }],
            });
            await addMed(account, start, 'Account', 'flexible');
            for (const day of ['2026-12-08', '2026-12-09']) {
                const at = Date.parse(`${day}T08:10:00Z`);
                const doseDomain = createIntakeDomain({ records: account, now: () => at, timeZone: 'Europe/Berlin' });
                const due = await doseDomain.occurrences({ fromMs: at - 3600_000, toMs: at });
                expect(due).toHaveLength(1);
                await doseDomain.act({ occIds: due.map((d) => d.occId), action: 'take', takenAt: iso(at) });
            }
            const here = await dump(account);
            const window = ['2026-12-08T00:00:00Z', '2026-12-12T23:00:00Z'];
            const before = await planned(load(here), ...window);
            expect(before.map((d) => d.split(' ').slice(1).join(' '))).toEqual([
                '12-08T08:00 taken', '12-09T08:00 taken', '12-10T08:00 due', '12-11T08:00 upcoming', '12-12T08:00 upcoming',
            ]);
            const settings = (timezone) => ({ recordType: 'settings', recordId: 'settings', clientTs: 5, deleted: false, ...timezone });
            for (const own of [[settings({ timezone: 'Europe/Berlin' })], [settings({ height_cm: 170 })], []]) {
                const merged = mergeRecords([...here, ...own], phone, { keepRegister: true });
                expect(await planned(load(merged), ...window)).toEqual(before);
            }
        });

        it('a medicine but no settings record, the phone\'s approved plan still running: one dose a day per medicine', async () => {
            const start = Date.parse('2026-12-05T06:00:00Z');
            const phone = await phoneTo(Date.parse('2026-12-09T12:00:00Z'), start);
            expect(phone.find((r) => r.recordId === 'tzplan-current')).toMatchObject({ status: 'APPROVED' });
            const account = createInMemoryRecordsPort();
            await addMed(account, start + 60_000, 'Account', 'strict');
            const merged = load(mergeRecords(await dump(account), phone, { keepRegister: true }));
            const meds = (await merged.list('medication')).map((m) => String(m.recordId)).sort();
            expect(meds).toHaveLength(2);
            const coming = await planned(merged, '2026-12-10T12:00:00Z', '2026-12-13T00:00:00Z');
            expect(coming).toEqual(meds.flatMap((m) => [`${m} 12-11T08:00 upcoming`, `${m} 12-12T08:00 upcoming`]));
        });

        it('no medicine and no zone in the account: zone, transitions and plan all come in', async () => {
            const phone = await phoneTo(Date.parse('2026-12-09T12:00:00Z'), Date.parse('2026-12-05T06:00:00Z'));
            const merged = mergeRecords([{
                recordType: 'settings', recordId: 'settings', clientTs: 5, deleted: false, med_register: 'eu',
            }], phone, { keepRegister: true });
            expect(merged.find((r) => r.recordType === 'settings')).toMatchObject({ med_register: 'eu', timezone: 'Asia/Tokyo' });
            const zoneRows = phone.filter((r) => ['tzplan', 'tztransition'].includes(r.recordType));
            expect(zoneRows.map((r) => r.recordType).sort()).toEqual(['tzplan', 'tztransition']);
            expect(merged).toEqual(expect.arrayContaining(zoneRows));
            const window = ['2026-12-08T00:00:00Z', '2026-12-13T00:00:00Z', 'Asia/Tokyo'];
            expect(await planned(load(merged), ...window)).toEqual(await planned(load(phone), ...window));

            // A file that names no zone brings none, so its zone changes stay out (bd med-1kro).
            for (const timezone of ['', undefined]) {
                const unpinned = phone.map((r) => (r.recordType === 'settings' ? { ...r, timezone } : r));
                expect(mergeRecords([], unpinned, { keepRegister: true, now: MERGED_AT, deviceTimeZone: 'Europe/Berlin' })
                    .filter((r) => ['tzplan', 'tztransition', 'tzhistory'].includes(r.recordType))).toEqual([]);
            }
        });
    });

    it('an explicit pick on B replaces the floor on A after sync', async () => {
        const a = createInMemoryRecordsPort({ medication: [med] });
        await doses(device(a, 'Europe/Berlin'));
        const b = createInMemoryRecordsPort();
        await sync(a, b);
        const callB = device(b, 'America/New_York', NOW + 60_000);
        expect(await callB('/api/settings', 'POST', { timezone: 'America/New_York' })).toEqual({ changed: true, planCreated: false });
        await sync(b, a);
        const callA = device(a, 'Europe/Berlin', NOW + 120_000);
        expect(await callA('/api/settings')).toMatchObject({ timezone: 'America/New_York', timezone_source: 'pinned' });
        expect((await doses(callA)).map((d) => d.plannedAt)).toEqual([iso(Date.UTC(2026, 2, 10, 12, 0))]); // 08:00 New York (EDT since Mar 8)
    });

    it('two devices that floor before seeing each other converge on the earlier floor', async () => {
        const a = createInMemoryRecordsPort({ medication: [med] });
        const b = createInMemoryRecordsPort({ medication: [med] });
        await doses(device(b, 'America/New_York', NOW + 5_000));
        await doses(device(a, 'Europe/Berlin', NOW));
        await sync(a, b);
        await sync(b, a);
        expect((await floorOf(a)).timezone).toBe('Europe/Berlin');
        expect((await floorOf(b)).timezone).toBe('Europe/Berlin');
        expect((await doses(device(b, 'America/New_York'))).map((d) => d.occId))
            .toEqual((await doses(device(a, 'Europe/Berlin'))).map((d) => d.occId));
    });

    it('never floors over a pinned zone, and local-only mode never floors', async () => {
        const pinned = createInMemoryRecordsPort({
            medication: [med], settings: [{ recordId: 'settings', clientTs: NOW, deleted: false, timezone: 'Asia/Tokyo' }],
        });
        const callPinned = device(pinned, 'Europe/Berlin');
        expect(await callPinned.floorTimeZone()).toBe(false);
        expect(await callPinned('/api/settings')).toMatchObject({ timezone: 'Asia/Tokyo', timezone_source: 'pinned' });
        expect(await pinned.list('tzfloor')).toEqual([]);

        const local = createInMemoryRecordsPort({ medication: [med] });
        const callLocal = createApiRouter({}, {
            recordsPort: () => local, win: {}, effects, now: () => NOW, timeZone: 'Europe/Berlin',
        });
        expect(await callLocal.floorTimeZone()).toBe(false);
        expect(await callLocal('/api/settings')).toMatchObject({ timezone: 'Europe/Berlin', timezone_source: 'device' });
        expect(await local.list('tzfloor')).toEqual([]);
    });

    // Breakage F1 (Archie 5889): the floor takes the zone the dose evidence is
    // in, so a device whose last logged dose is New York-stamped does not
    // switch today's slots to Berlin (a reminder at 02:00 NY that vanishes as
    // "out of date", and the 08:00 NY dose due with no reminder).
    it('floors the zone of the last logged dose, not the flooring device\'s own', async () => {
        const yesterdayNY = Date.UTC(2026, 2, 9, 12, 0); // 08:00 New York (EDT)
        const taken = {
            recordId: `intake-1-${yesterdayNY / 1000}`, clientTs: yesterdayNY, deleted: false, medication_id: 1,
            scheduled_at: iso(yesterdayNY), taken_at: iso(yesterdayNY), status: 'TAKEN', snoozed_until: null,
            source: 'schedule', tz: 'America/New_York', rev: 1,
        };
        const a = createInMemoryRecordsPort({ medication: [med], intake: [taken] });
        const onA = await doses(device(a, 'Europe/Berlin'));
        expect(await floorOf(a)).toMatchObject({ timezone: 'America/New_York', clientTs: 0 });
        expect(onA.map((d) => d.plannedAt)).toEqual([iso(Date.UTC(2026, 2, 10, 12, 0))]); // 08:00 NY, not 07:00Z

        const b = createInMemoryRecordsPort();
        await sync(a, b);
        const callB = device(b, 'America/New_York', NOW + 2 * 3600_000); // 07:00Z: past 08:00 Berlin
        expect((await doses(callB)).map((d) => [d.occId, d.state])).toEqual(onA.map((d) => [d.occId, 'upcoming']));
    });

    it('a zone this engine cannot read is skipped, keeps its source, and is never floored over', async () => {
        const pinned = createInMemoryRecordsPort({
            medication: [med], settings: [{ recordId: 'settings', clientTs: NOW, deleted: false, timezone: 'Mars/Olympus_Mons' }],
        });
        const callUnreadable = device(pinned, 'Europe/Berlin');
        expect(await callUnreadable.floorTimeZone()).toBe(false);
        expect(await callUnreadable('/api/settings')).toMatchObject({ timezone: 'Europe/Berlin', timezone_source: 'pinned' });
        expect(await pinned.list('tzfloor')).toEqual([]);

        const floored = createInMemoryRecordsPort({
            medication: [med], tzfloor: [{ recordId: 'tzfloor', clientTs: 0, deleted: false, timezone: 'Mars/Olympus_Mons', at: 1 }],
        });
        expect(await device(floored, 'Asia/Tokyo')('/api/settings')).toMatchObject({ timezone: 'Asia/Tokyo', timezone_source: 'floor' });
    });

    // Argus r1 (2), kept per Miles 5887: a device in another zone now gets the
    // launch travel prompt; a dismissal sticks for that detected zone.
    it('the launch prompt fires on a device off the floored zone, and a dismissal sticks', async () => {
        const a = createInMemoryRecordsPort({ medication: [med] });
        await doses(device(a, 'Europe/Berlin'));
        const b = createInMemoryRecordsPort();
        await sync(a, b);
        const callB = device(b, 'America/New_York');
        const ask = () => callB(`/api/tz-suggestion/should-prompt?detected_tz=${encodeURIComponent('America/New_York')}`);
        expect(await ask()).toMatchObject({ prompt: true, current_tz: 'Europe/Berlin' });
        await callB('/api/tz-suggestion/dismiss', 'POST', { detected_tz: 'America/New_York' });
        expect((await ask()).prompt).toBe(false);
        expect(await callB('/api/settings')).toMatchObject({ timezone: 'Europe/Berlin', timezone_source: 'floor' });
    });

    it('a router told not to floor (the inbox applier) never writes one', async () => {
        const records = createInMemoryRecordsPort({ medication: [med] });
        const call = createApiRouter({}, {
            records, win: {}, effects, now: () => NOW, timeZone: 'Europe/Berlin', canFloor: async () => false,
        });
        expect((await call('/api/settings')).timezone_source).toBe('device');
        await doses(call);
        expect(await records.list('tzfloor')).toEqual([]);
    });

    it('a request never floors: only the boot\'s floorTimeZone does (GET /api/brief reads its sections only)', async () => {
        const records = createInMemoryRecordsPort({ medication: [med] });
        const call = device(records, 'Europe/Berlin');
        await call(`/api/doses?from=${iso(NOW)}&to=${iso(NOW + 24 * 3600_000)}`);
        expect(await call('/api/settings')).toMatchObject({ timezone: 'Europe/Berlin', timezone_source: 'device' });
        expect(await records.list('tzfloor')).toEqual([]);
    });

    it('floorTimeZone waits for canFloor, then floors once', async () => {
        const records = createInMemoryRecordsPort({ medication: [med] });
        let up = false;
        const call = createApiRouter({}, {
            records, win: {}, effects, now: () => NOW, timeZone: 'Europe/Berlin', caughtUp: async () => up,
        });
        expect(await call.floorTimeZone()).toBe(false);
        expect((await call('/api/settings')).timezone_source).toBe('device');
        expect(await records.list('tzfloor')).toEqual([]);
        up = true;
        expect(await call.floorTimeZone()).toBe(true);
        expect((await call('/api/settings')).timezone_source).toBe('floor');
        expect(await call.floorTimeZone()).toBe(false); // once
    });
});

// bd med-2l38 — five doses of one 08:20 Tbilisi slot stored UNTAKEN rev 2 (taken
// and undone the night before, the raw rows of the report). Today's take sheet
// for four, then Focus Take for the last: every write lands, and the Timeline
// and Today's pending set agree after each, with no reload. (The card holds
// the whole slot since bd med-ry7b.8, so the sheet goes first to leave it one.)
describe('acting on undone doses from Focus and Today (bd med-2l38)', () => {
    const TZ = 'Asia/Tbilisi';
    const SLOT = 1792988400; // 2026-10-26 08:20 Tbilisi
    const NOW = Date.parse('2026-10-26T09:45:00.000Z');
    const MED_IDS = [2, 4, 7, 9, 16];
    const occ = (id) => `intake-${id}-${SLOT}`;
    const seed = () => ({
        medication: MED_IDS.map((id) => ({
            recordId: id, clientTs: 1, deleted: false, name: `Med ${id}`, dosage: '10mg',
            schedule: JSON.stringify({ type: 'daily', times: ['08:20'] }), archived: false,
            start_date: null, end_date: null, inventory_count: null, tz_shift_policy: 'flexible',
            created_at: '2026-09-01T00:00:00.000Z',
        })),
        ledgercut: [{ recordId: 'ledgercut', clientTs: 0, deleted: false, at: '2026-10-26T01:00:00.000Z' }],
        intake: MED_IDS.map((id) => ({
            recordId: occ(id), clientTs: 1792964412818, deleted: false, medication_id: id,
            scheduled_at: new Date(SLOT * 1000).toISOString(), taken_at: null, status: 'UNTAKEN',
            snoozed_until: null, source: 'schedule', rev: 2, acted_at: '2026-10-25T21:40:12.818Z',
            via: 'app', tz: TZ, note: 'Undone; was taken at 2026-10-25T21:40:00.802Z',
        })),
    });

    let env;
    afterEach(async () => {
        await materializationSettled();
        env.cleanup();
        env = null;
        delete globalThis.fetch;
    });

    it('the slot sheet for four, then Focus Take for the last: every write lands, Timeline and Today agree after each, no reload', async () => {
        env = loadCloudShimFrontendEnv({ seedRecords: seed(), now: () => NOW, timeZone: TZ });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }); // the take's relay cancel-refire
        const { window, document } = env;
        installApiCache(window);
        window.Date.now = () => NOW;
        window.loadMeds = async () => {};
        window.medications = MED_IDS.map((id) => ({ id, name: `Med ${id}`, dosage: '10mg' }));
        window.eval(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../features/today.js'), 'utf8'));
        const tapPause = holdTapPause(window);
        const acts = [];
        const realApiCall = window.apiCall;
        window.apiCall = async (p, method, body) => {
            const res = await realApiCall(p, method, body);
            if (p === '/api/doses/act') acts.push(res);
            return res;
        };
        const features = { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false };
        const medications = await realApiCall('/api/medications');
        const root = document.createElement('div');
        document.body.appendChild(root);
        // Today's Next up, painted from the pending cache it reads.
        const todayDue = async () => {
            const state = window.TodayDashboard.aggregateToday(
                { features, medications, intake_history: await window.readCachedPendingDoses() }, {}, NOW);
            window.TodayDashboard.renderToday(state, root, { now: NOW });
            return state.missedDoses.value.flatMap((g) => g.intakeIds).sort();
        };
        const focusRow = () => document.querySelector('#med-timeline-list .wg-tl-focus .wg-timeline__row');
        const timelineDue = () => Array.from(document.querySelectorAll('#med-timeline-list .wg-timeline__row[data-state="due"]'))
            .flatMap((r) => r.dataset.occIds.split(' ')).sort();
        const stored = async () => (await env.records.list('intake')).filter((i) => i.status === 'TAKEN').map((i) => i.recordId).sort();

        await window.loadTimeline();
        expect(timelineDue()).toEqual(MED_IDS.map(occ).sort());
        expect(await todayDue()).toEqual(MED_IDS.map(occ).sort());

        // The card holds the whole slot: one row, Take 5.
        expect(focusRow().dataset.occIds.split(' ').sort()).toEqual(MED_IDS.map(occ).sort());
        expect(focusRow().querySelector('.wg-btn--primary').textContent.trim()).toBe('Take 5');

        // Today folds the five missed doses (kit TD3); the slot's sheet (the
        // card row's tap) with one dose unticked: four land (UNTAKEN acts like
        // PENDING — no refusal), and both surfaces keep the same one.
        expect(root.querySelector('[data-next="med-missed-fold"] .wg-row__title').textContent).toBe('5 missed doses');
        focusRow().querySelector('.wg-row__title').click();
        await vi.waitFor(() => expect(document.querySelectorAll('#med-confirm-list .med-confirm-check')).toHaveLength(5));
        document.querySelector('#med-confirm-list .med-confirm-check').click();
        await vi.waitFor(() => expect(document.querySelectorAll('#med-confirm-list .med-confirm-check[aria-checked="true"]')).toHaveLength(4));
        document.getElementById('med-confirm-action-btn').dispatchEvent(new window.Event('click', { bubbles: true }));
        await vi.waitFor(() => expect(acts).toHaveLength(1));
        expect(acts[0]).toMatchObject({ updated: 4, failed: 0 });
        await vi.waitFor(async () => expect(await stored()).toHaveLength(4));
        const taken = await stored();
        const rest = MED_IDS.map(occ).filter((id) => !taken.includes(id));
        expect(rest).toHaveLength(1);
        await vi.waitFor(() => expect(timelineDue()).toEqual(rest));
        expect(await todayDue()).toEqual(rest);

        // Focus now holds the last dose: its Take writes that one; both
        // surfaces empty, the Focus card is done.
        await vi.waitFor(() => expect(focusRow().dataset.occIds).toBe(rest[0]));
        await vi.waitFor(() => expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(true));
        tapPause.end();
        focusRow().querySelector('.wg-btn--primary').click();
        await vi.waitFor(() => expect(acts).toHaveLength(2));
        expect(acts[1]).toMatchObject({ updated: 1, failed: 0 });
        await vi.waitFor(async () => expect(await stored()).toEqual(MED_IDS.map(occ).sort()));
        await vi.waitFor(() => expect(timelineDue()).toEqual([]));
        expect(await todayDue()).toEqual([]);
        await materializationSettled();
        await window.loadTimeline();
        expect(timelineDue()).toEqual([]);
        expect(focusRow()).toBeNull();
    });
});

// The meds release flows of testscenarios/, end to end on one account store:
// the real editor, Today as today-loader paints it, Meds → Timeline, and a
// reload as a fresh page over the same store.
describe('testscenarios: meds release flows (editor → Today → Timeline)', () => {
    const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const at = (h, m) => new Date(2026, 9, 26, h, m).getTime(); // device-local wall clock
    const TODAY_JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../features/today.js');
    let env;
    let clock;

    const boot = (records, opts = {}) => {
        const e = loadCloudShimFrontendEnv({ records, now: () => clock, timeZone: TZ, ...opts });
        installApiCache(e.window);
        e.window.Date.now = () => clock;
        e.window.featureSettings = { medication: true, bp: false, weight: false, food: false, workout: false, health: false, gamification: false };
        e.window.featureSettingsLoaded = true;
        e.window.eval(fs.readFileSync(TODAY_JS, 'utf8'));
        e.tapPause = holdTapPause(e.window);
        return e;
    };
    // Today's Next up rows for the med, as the page shows them now.
    const nextUp = (w) => {
        expect(w.document.querySelector('#today-content [data-section="next-up"]')).not.toBeNull();
        return [...w.document.querySelectorAll('#today-content [data-section="next-up"] .wg-row')]
            .filter((r) => r.querySelector('.wg-row__title')?.textContent === 'Metformin');
    };
    // Open the Today tab (loadToday: cache paint, refetch, repaint); it stays current.
    // Coming back to it is later than a tap pause (bd med-jr5c).
    const openToday = async (w) => {
        env.tapPause.end();
        w.AppStore.set('currentTab', 'today');
        await w.loadToday();        return nextUp(w);
    };
    // The Timeline's taken rows: [in Today's section (bd med-5y49 layout:
    // Later today folded on top, the focus card, then Pending / Done), chip].
    const takenChips = (w) => [...w.document.querySelectorAll('#med-timeline-list .wg-timeline__row[data-state="taken"]')]
        .map((r) => [r.closest('.wg-timeline__today') !== null, r.querySelector('.wg-chip')?.textContent]);
    const focusDone = (w) => w.document.querySelector('#med-timeline-list .wg-timeline__today .wg-tl-focus--done') !== null;

    afterEach(async () => {
        await materializationSettled();
        if (env) env.cleanup();
        env = null;
        delete globalThis.fetch;
    });

    // testscenarios/common/med-dose-taken.yaml
    it('the due dose shows with Take; one tap drops it from Next up at once; Timeline says Taken HH:MM, also after a reload', async () => {
        clock = at(8, 59);
        env = boot();
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }); // the take's relay cancel-refire
        let { window, document } = env;

        // Meds → Add: the editor, a daily 09:00 dose.
        window.showAddModal();
        document.getElementById('med-name').value = 'Metformin';
        document.getElementById('med-dosage').value = '500mg';
        document.querySelector('#med-modal [data-schedule-type="daily"]').click();
        document.querySelector('#time-inputs .med-time-input').value = '09:00';
        document.getElementById('med-modal-save-btn').click();
        await vi.waitFor(async () => expect(await env.records.list('medication')).toHaveLength(1));

        // A pack of 10 on hand.
        const stock = async () => (await window.apiCall('/api/medications'))[0].inventory_count;
        const [{ id: medId }] = await window.apiCall('/api/medications');
        await window.apiCall(`/api/medications/${medId}/restock`, 'POST', { quantity: 10 });
        expect(await stock()).toBe(10);

        // 09:01: the dose is due. Today lists it with Take.
        clock = at(9, 1);
        await window.readPendingDoses(clock);
        const [row] = await openToday(window);
        expect(row).toBeTruthy();
        const take = row.querySelector('[data-action="take"]');
        expect(take.textContent.trim()).toBe('Take');

        // One tap (kit TD1, no sheet), with the write held in flight: the open
        // Today screen drops the dose on its own (no forced render, no reload)
        // before the write lands.
        const realApiCall = window.apiCall;
        let release;
        const held = new Promise((r) => { release = r; });
        const acts = [];
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') { acts.push(body); await held; }
            if (p === '/api/today/start-here' && holdDrawing) { const wait = holdDrawing; holdDrawing = null; await wait; }
            return realApiCall(p, method, body, ...rest);
        };
        // A drawing of Today begun with the dose still due; it ends last, after
        // take, Undo and take again (bd med-4g8q).
        let endOldDrawing;
        let holdDrawing = new Promise((r) => { endOldDrawing = r; });
        const oldDrawing = window.TodayLoader._todayRender(window.todayFoodKey(new Date(clock)));
        await vi.waitFor(() => expect(holdDrawing).toBeNull());
        const toast = vi.spyOn(window, 'safeToast');
        take.click();
        await vi.waitFor(() => expect(acts).toHaveLength(1));
        expect(acts[0]).toMatchObject({ action: 'take' });
        expect(acts[0].occ_ids).toHaveLength(1);
        expect(acts[0].taken_at).toBeUndefined();
        expect(document.querySelectorAll('#med-confirm-list .med-confirm-check')).toHaveLength(0);
        await vi.waitFor(() => expect(nextUp(window)).toHaveLength(0));
        expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(0);
        release();
        await vi.waitFor(async () => expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1));
        await materializationSettled();
        expect(nextUp(window)).toHaveLength(0);
        expect(await stock()).toBe(9);

        // TD2: the toast names the dose and when; its Undo puts the dose
        // back on Today and returns the stock (Miles 24966).
        const [msg, type, opts] = await vi.waitFor(() => {
            const call = toast.mock.calls.find(([m]) => m === 'Metformin taken');
            expect(call).toBeTruthy();
            return call;
        });
        expect(type).toBe('success');
        expect(opts).toMatchObject({ detail: '09:00 dose · logged 09:01', duration: 8000, tapPause: true, action: { label: 'Undo' } });
        expect(msg).toBe('Metformin taken');
        await opts.action.onClick();
        expect(acts.at(-1)).toMatchObject({ action: 'undo', occ_ids: acts[0].occ_ids });
        await materializationSettled();
        expect(await stock()).toBe(10);
        await window.readPendingDoses(clock);
        expect(await openToday(window)).toHaveLength(1);
        expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(0);

        // Take again for the rest of the flow.
        (await openToday(window))[0].querySelector('[data-action="take"]').click();
        await vi.waitFor(async () => expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1));
        await materializationSettled();
        await vi.waitFor(() => expect(nextUp(window)).toHaveLength(0));
        endOldDrawing();
        await oldDrawing;
        expect(nextUp(window)).toHaveLength(0);
        expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1);
        expect(await stock()).toBe(9);
        await materializationSettled();
        expect(await stock()).toBe(9);
        window.apiCall = realApiCall;

        // Meds → Timeline: "Taken 09:01".
        await materializationSettled();
        await window.loadTimeline({ anchor: true });
        expect(takenChips(window)).toEqual([[true, 'Taken 09:01']]);
        expect(focusDone(window)).toBe(true);

        // Reload: a fresh page over the same store.
        const { records } = env;
        env.cleanup();
        env = boot(records);
        ({ window, document } = env);
        await window.loadTimeline({ anchor: true });
        expect(takenChips(window)).toEqual([[true, 'Taken 09:01']]);
        expect(focusDone(window)).toBe(true);
        await window.readPendingDoses(clock);
        expect(await openToday(window)).toHaveLength(0);
    });

    // testscenarios/common/med-second-tap.yaml (bd med-jr5c): after a Take the
    // whole of Next up moves up under the finger, a workout's Start included.
    it.each(['Take', 'Skip all', 'Mark all taken'])('after %s the whole of Next up ignores taps for a moment, across its redraws', async (first) => {
        clock = at(8, 50);
        env = boot();
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const { window, document, tapPause } = env;
        window.featureSettings.workout = true;
        const start = vi.fn();
        window.WorkoutSessions = { start };
        for (const [name, time] of [['Aspirin', '09:00'], ['Ibuprofen', '09:10'], ['Metformin', '09:57'], ['Zinc', '09:58']]) {
            await window.apiCall('/api/medications', 'POST', { name, dosage: '1mg', schedule: JSON.stringify({ type: 'daily', times: [time] }) });
        }
        const realApiCall = window.apiCall;
        const acts = [];
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') acts.push(body);
            return realApiCall(p, method, body, ...rest);
        };
        await window.DataStore.setCachedWithTags('workout_next', {
            group_name: 'Legs', group_id: 1, variant_id: 1,
            session: { id: 7, status: 'pending', is_today: true, scheduled_date: '2026-10-26', scheduled_time: '10:30' },
        }, ['workout']);
        clock = at(10, 0);
        await window.readPendingDoses(clock);
        await openToday(window);
        const section = () => document.querySelector('#today-content [data-section="next-up"]');
        const titles = () => [...section().querySelectorAll('.wg-row__title')].map((t) => t.textContent);
        const buttons = () => [...section().querySelectorAll('.wg-btn')];
        const by = (label) => buttons().find((b) => b.textContent.trim() === label);
        await vi.waitFor(() => expect(titles()).toEqual(['2 missed doses', 'Metformin', 'Zinc', 'Legs']));
        expect(buttons().some((b) => b.hasAttribute('aria-disabled'))).toBe(false);
        const toast = vi.spyOn(window, 'safeToast');
        by(first).click();
        await vi.waitFor(() => expect(titles()).toHaveLength(3));
        await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1)); // the write landed
        const written = acts.length;
        await window.loadToday(); // a redraw of its own meanwhile
        const starts = tapPause.starts();
        expect(buttons().length).toBeGreaterThan(2);
        expect(buttons().every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(true);
        section().querySelectorAll('.wg-row, .wg-btn').forEach((el) => {
            el.click();
            el.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await materializationSettled();
        expect(acts).toHaveLength(written);
        expect(start).not.toHaveBeenCalled();
        expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(true);
        expect(tapPause.starts()).toBe(starts);

        tapPause.end();
        expect(buttons().some((b) => b.hasAttribute('aria-disabled'))).toBe(false);
        by('Start').click();
        expect(start).toHaveBeenCalledTimes(1);
        by('Take').click();
        await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
        expect(acts).toHaveLength(written + 1);
        // Undo (dead for its own first moment, offline-ui.test.js) puts it back.
        toast.mock.calls.at(-1)[2].action.onClick();
        await vi.waitFor(() => expect(acts.at(-1)).toMatchObject({ action: 'undo', occ_ids: acts[written].occ_ids.map(String) }));
        await materializationSettled();
    });

    // testscenarios/web/today-offline-take-grouped.yaml (bd med-s2q8): a card
    // grouping Aspirin 10:00 + Metformin 10:05 (Metformin's own 10:00 already
    // taken) — one tap writes each dose at its own instant, and the cleared
    // card the schedule fallback reads offline never hands Metformin 10:05 back,
    // while Aspirin's own 10:08 (never on the card) still shows.
    // Aspirin 10:00/10:08 + Metformin 10:00/10:05/12:00 with Metformin's
    // 10:00 already taken: at 09:58 next-intake groups Aspirin 10:00 +
    // Metformin 10:05. Today read it once online through cachedFetch, then
    // the device goes offline (next-intake fails; cachedFetch serves cache).
    const groupedOffline = async () => {
        clock = at(9, 50);
        env = boot(undefined, { wrapApiCallDirect: true });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const { window } = env;
        window.eval(fs.readFileSync(path.resolve(path.dirname(TODAY_JS), '../cached-fetch.js'), 'utf8'));
        const daily = (...times) => JSON.stringify({ type: 'daily', times });
        // Aspirin's own 10:08 is inside the window but never on the card (one
        // row per med): it is what shows next once the card is cleared.
        await window.apiCall('/api/medications', 'POST', { name: 'Aspirin', dosage: '100mg', schedule: daily('10:00', '10:08') });
        await window.apiCall('/api/medications', 'POST', { name: 'Metformin', dosage: '500mg', schedule: daily('10:00', '10:05', '12:00') });
        const meds = await window.apiCall('/api/medications');
        const idOf = (name) => meds.find((m) => m.name === name).id;
        const occ = (name, h, m) => `intake-${idOf(name)}-${Math.floor(at(h, m) / 1000)}`;
        await window.apiCall('/api/doses/act', 'POST', { action: 'take', occ_ids: [occ('Metformin', 10, 0)] });
        await materializationSettled();

        clock = at(9, 58);
        expect(await window.apiCall('/api/medications/next-intake')).toEqual({
            scheduled_at: new Date(at(10, 0)).toISOString(),
            medication_ids: [idOf('Aspirin'), idOf('Metformin')],
            medication_names: ['Aspirin', 'Metformin'],
            medication_scheduled_at: [new Date(at(10, 0)).toISOString(), new Date(at(10, 5)).toISOString()],
        });
        await window.readPendingDoses(clock);
        await openToday(window);
        expect(await window.DataStore.getCached('next_intake')).toMatchObject({ scheduled_at: new Date(at(10, 0)).toISOString() });
        const realDirect = window.apiCallDirect;
        window.apiCallDirect = (endpoint, ...rest) => (String(endpoint).startsWith('/api/medications/next-intake')
            ? Promise.reject(new Error('Failed to fetch'))
            : realDirect(endpoint, ...rest));
        const acts = [];
        const realApiCall = window.apiCall;
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') acts.push(body);
            return realApiCall(p, method, body, ...rest);
        };
        // Next up's med rows that offer Take, as [title, row].
        const takeRows = () => [...window.document.querySelectorAll('#today-content [data-section="next-up"] .wg-row')]
            .filter((r) => r.querySelector('[data-action="take"]'))
            .map((r) => [r.querySelector('.wg-row__title')?.textContent, r]);
        const taken = async () => (await env.records.list('intake'))
            .filter((i) => i.status === 'TAKEN').map((i) => i.recordId).sort();
        return { window, idOf, occ, acts, takeRows, taken };
    };

    // After the grouped Take, offline: Next up never hands Metformin 10:05
    // back, shows Aspirin's own 10:08, and that one's Take clears it too.
    const expectClearedOffline = async ({ window, occ, acts, takeRows, taken }) => {
        await materializationSettled();
        await openToday(window);
        // Offline: Today painted from the cleared card, nothing refetched it.
        expect(await window.DataStore.getCached('next_intake')).toMatchObject({
            scheduled_at: null,
            cleared_doses: [
                { scheduled_at: new Date(at(10, 0)).toISOString() },
                { scheduled_at: new Date(at(10, 5)).toISOString() },
            ],
        });
        expect(takeRows().map(([t]) => t)).toEqual(['Aspirin']);
        expect(window.document.querySelector('#today-content [data-section="next-up"]').textContent).not.toContain('Metformin');
        takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(acts).toHaveLength(2));
        expect(acts[1].occ_ids).toEqual([occ('Aspirin', 10, 8)]);
        await vi.waitFor(async () => expect(await taken()).toContain(occ('Aspirin', 10, 8)));
        await materializationSettled();
        await openToday(window);
        expect(takeRows()).toEqual([]);
        // 10:03: the next untaken dose is Metformin 12:00, now inside the 2 h
        // lookahead — not its 10:05.
        clock = at(10, 3);
        await openToday(window);
        expect(takeRows().map(([t, r]) => [t, r.querySelector('.wg-row__meta').textContent.slice(0, 5)]))
            .toEqual([['Metformin', '12:00']]);
    };

    it('a grouped Next up Take writes each dose at its own instant; offline the cleared card skips exactly those', async () => {
        const g = await groupedOffline();
        const [[, row]] = g.takeRows();
        row.querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(g.acts).toHaveLength(1));
        expect([...g.acts[0].occ_ids].sort()).toEqual([g.occ('Aspirin', 10, 0), g.occ('Metformin', 10, 5)].sort());
        await vi.waitFor(async () => expect(await g.taken())
            .toEqual([g.occ('Aspirin', 10, 0), g.occ('Metformin', 10, 0), g.occ('Metformin', 10, 5)].sort()));
        await expectClearedOffline(g);
    });

    it('offline, Undo of a grouped Take puts both doses back on Next up; taking again clears them again', async () => {
        const g = await groupedOffline();
        const toast = vi.spyOn(g.window, 'safeToast');
        g.takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(g.acts).toHaveLength(1));
        const [, , opts] = await vi.waitFor(() => {
            const call = toast.mock.calls.find(([m]) => m === 'Aspirin, Metformin taken');
            expect(call).toBeTruthy();
            return call;
        });
        await materializationSettled();
        await opts.action.onClick();
        expect(g.acts.at(-1)).toMatchObject({ action: 'undo' });
        await vi.waitFor(async () => expect(await g.taken()).toEqual([g.occ('Metformin', 10, 0)]));
        await materializationSettled();
        // The card is back as it was fetched, by each dose's own instant.
        expect(await g.window.DataStore.getCached('next_intake')).toMatchObject({
            scheduled_at: new Date(at(10, 0)).toISOString(),
            medication_names: ['Aspirin', 'Metformin'],
            medication_scheduled_at: [new Date(at(10, 0)).toISOString(), new Date(at(10, 5)).toISOString()],
        });
        await openToday(g.window);
        expect(g.takeRows()).toHaveLength(1);
        g.takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(g.acts).toHaveLength(3));
        expect([...g.acts[2].occ_ids].sort()).toEqual([g.occ('Aspirin', 10, 0), g.occ('Metformin', 10, 5)].sort());
        g.acts.splice(0, 2);
        await expectClearedOffline(g);
    });

    // Argus: undone doses rebuild the card the domain's way — one dose per
    // med, the earliest — not every undone occurrence at once.
    it('offline, undoing doses back onto the card keeps one dose per med: the earliest', async () => {
        const g = await groupedOffline();
        const { window } = g;
        g.takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(async () => expect(await g.taken()).toHaveLength(3));
        await materializationSettled();
        await openToday(window);
        expect(g.takeRows().map(([t]) => t)).toEqual(['Aspirin']);
        g.takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(async () => expect(await g.taken()).toContain(g.occ('Aspirin', 10, 8)));
        await materializationSettled();
        await window._tlAct('undo', [{ occIds: [g.occ('Aspirin', 10, 8)] }]);
        await window._tlAct('undo', [{ occIds: [g.occ('Aspirin', 10, 0)] }]);
        await vi.waitFor(async () => expect(await g.taken()).toEqual([g.occ('Metformin', 10, 0), g.occ('Metformin', 10, 5)]));
        await materializationSettled();
        expect(await window.DataStore.getCached('next_intake')).toEqual({
            scheduled_at: new Date(at(10, 0)).toISOString(),
            medication_ids: [g.idOf('Aspirin')],
            medication_names: ['Aspirin'],
            medication_scheduled_at: [new Date(at(10, 0)).toISOString()],
            cleared_doses: [expect.objectContaining({ scheduled_at: new Date(at(10, 5)).toISOString() })],
        });
        await openToday(window);
        expect(g.takeRows().map(([t]) => t)).toEqual(['Aspirin']);
        g.acts.length = 0;
        g.takeRows()[0][1].querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(g.acts).toHaveLength(1));
        expect(g.acts[0].occ_ids).toEqual([g.occ('Aspirin', 10, 0)]);
        await vi.waitFor(async () => expect(await g.taken()).toContain(g.occ('Aspirin', 10, 0)));
        await materializationSettled();
        await openToday(window);
        expect(g.takeRows().map(([t, r]) => [t, r.querySelector('.wg-row__meta').textContent.slice(0, 5)]))
            .toEqual([['Aspirin', '10:08']]);
    });

    it('the grouped card\'s take sheet (row tap) confirms each dose at its own instant; offline the card stays cleared', async () => {
        const g = await groupedOffline();
        const [[, row]] = g.takeRows();
        row.click();
        const { document } = g.window;
        await vi.waitFor(() => expect(document.querySelectorAll('#med-confirm-list .med-confirm-check')).toHaveLength(2));
        document.getElementById('med-confirm-action-btn').dispatchEvent(new g.window.Event('click', { bubbles: true }));
        await vi.waitFor(() => expect(g.acts).toHaveLength(1));
        expect([...g.acts[0].occ_ids].sort()).toEqual([g.occ('Aspirin', 10, 0), g.occ('Metformin', 10, 5)].sort());
        await vi.waitFor(async () => expect(await g.taken())
            .toEqual([g.occ('Aspirin', 10, 0), g.occ('Metformin', 10, 0), g.occ('Metformin', 10, 5)].sort()));
        await expectClearedOffline(g);
    });

    // testscenarios/common/med-dose-taken.yaml: a Take ahead of the slot (in
    // the hour) when the next dose is over 12 h out, so next-intake answers
    // null. The cleared card is a known "nothing next", not a missing one: the
    // schedule fallback must not put the taken 09:00 back (visual
    // today-doses-undo kept "09:00 · in 2m [Take]" under its Undo toast).
    it('a Take ahead of the slot leaves Next up and stays gone; Undo puts it back', async () => {
        clock = at(8, 30);
        env = boot(undefined, { wrapApiCallDirect: true });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const { window, document } = env;
        // Today reads next-intake through cachedFetch (apiCallDirect), as
        // index.html and cloud-boot.js wire it.
        window.eval(fs.readFileSync(path.resolve(path.dirname(TODAY_JS), '../cached-fetch.js'), 'utf8'));
        window.showAddModal();
        document.getElementById('med-name').value = 'Metformin';
        document.querySelector('#med-modal [data-schedule-type="daily"]').click();
        document.querySelector('#time-inputs .med-time-input').value = '09:00';
        document.getElementById('med-modal-save-btn').click();
        await vi.waitFor(async () => expect(await env.records.list('medication')).toHaveLength(1));

        clock = at(8, 58);
        await window.readPendingDoses(clock);
        const [row] = await openToday(window);
        expect(row.querySelector('.wg-row__meta, .wg-row__sub')?.textContent || row.textContent).toContain('in 2m');
        const toast = vi.spyOn(window, 'safeToast');
        row.querySelector('[data-action="take"]').click();
        await vi.waitFor(async () => expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1));
        await materializationSettled();
        await vi.waitFor(() => expect(nextUp(window)).toHaveLength(0));
        expect(await openToday(window)).toHaveLength(0);
        // The cleared card evicted (a history write): the refetch's null is
        // cached as the empty card too.
        await window.DataStore.invalidateTags(['history']);
        expect(await openToday(window)).toHaveLength(0);

        const [, , opts] = await vi.waitFor(() => {
            const call = toast.mock.calls.find(([m]) => m === 'Metformin taken');
            expect(call).toBeTruthy();
            return call;
        });
        expect(opts.detail).toBe('09:00 dose · logged 08:58');
        await opts.action.onClick();
        await materializationSettled();
        await window.readPendingDoses(clock);
        const back = await openToday(window);
        expect(back).toHaveLength(1);
        expect(back[0].querySelector('[data-action="take"]')).not.toBeNull();
    });

    // testscenarios/web/today-next-intake-freshness.yaml (bd med-5igh): the
    // "nothing next" card fetched at 01:00 rules out slots up to 13:00 only. A
    // Take at 11:00 patches the card locally — that is no fetch, so the window
    // stays 01:00 + 12 h and the 14:00 dose shows from the schedule, offline.
    it('a dose write keeps the next-intake card\'s fetch time: the 14:00 dose shows after 13:00 offline', async () => {
        clock = at(0, 0);
        env = boot(undefined, { wrapApiCallDirect: true });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const { window } = env;
        window.eval(fs.readFileSync(path.resolve(path.dirname(TODAY_JS), '../cached-fetch.js'), 'utf8'));
        await window.apiCall('/api/medications', 'POST', { name: 'Metformin', dosage: '500mg', schedule: JSON.stringify({ type: 'daily', times: ['00:30', '14:00'] }) });
        const [{ id: medId }] = await window.apiCall('/api/medications');
        const fetchedAt = async () => (await window.MedTrackerDB.ApiCache.getWithMeta('next_intake')).timestamp;

        // 01:00: 14:00 is 13 h out, so next-intake answers "nothing next".
        clock = at(1, 0);
        await window.readPendingDoses(clock);
        await openToday(window);
        expect(await window.DataStore.getCached('next_intake')).toMatchObject({ scheduled_at: null });
        expect(await fetchedAt()).toBe(at(1, 0));
        const realDirect = window.apiCallDirect;
        window.apiCallDirect = (endpoint, ...rest) => (String(endpoint).startsWith('/api/medications/next-intake')
            ? Promise.reject(new Error('Failed to fetch'))
            : realDirect(endpoint, ...rest));

        // 11:00, offline: the missed 00:30 dose taken late.
        clock = at(11, 0);
        // Today's missed row hands its own dose, as its Take does.
        const occId = `intake-${medId}-${Math.floor(at(0, 30) / 1000)}`;
        await window._tlAct('take', [{ occIds: [occId] }], [{ occId, medId, plannedAt: new Date(at(0, 30)).toISOString() }]);
        await vi.waitFor(async () => expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1));
        await materializationSettled();
        expect(await fetchedAt()).toBe(at(1, 0));

        clock = at(13, 0);
        await window.readPendingDoses(clock);
        const rows = await openToday(window);
        expect(rows.map((r) => r.querySelector('.wg-row__meta').textContent.slice(0, 5))).toEqual(['14:00']);
    });

    // testscenarios/common/med-second-tap.yaml (bd med-4kmt.20): without an
    // account the next dose may not be cached when the second write starts.
    it('without an account, two doses taken in a row: no error at any paint; a read that fails afterwards shows it', async () => {
        clock = at(8, 50);
        env = boot(undefined, { wrapApiCallDirect: true });
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        const { window, document, tapPause } = env;
        window.eval(fs.readFileSync(path.resolve(path.dirname(TODAY_JS), '../cached-fetch.js'), 'utf8'));
        document.documentElement.classList.add('wg-local-vault');
        for (const [name, time] of [['Metformin', '09:57'], ['Zinc', '09:58']]) {
            await window.apiCall('/api/medications', 'POST', { name, dosage: '1mg', schedule: JSON.stringify({ type: 'daily', times: [time] }) });
        }
        const realApiCall = window.apiCall;
        const realDirect = window.apiCallDirect;
        const acts = [];
        let gate = null;
        let broken = false;
        const failing = (p) => broken && /next-intake|\/api\/doses\?/.test(p);
        window.apiCall = async (p, method, ...rest) => {
            if (failing(p)) return null;
            if (p === '/api/doses/act') { acts.push(p); await gate; }
            return realApiCall(p, method, ...rest);
        };
        window.apiCallDirect = async (p, ...rest) => {
            if (failing(p)) throw new Error('read failed');
            return realDirect(p, ...rest);
        };
        const errors = [];
        const realRender = window.TodayDashboard.renderToday;
        window.TodayDashboard.renderToday = (state, root, opts) => {
            const out = realRender(state, root, opts);
            errors.push(root.querySelector('.wg-error')?.textContent ?? null);
            return out;
        };
        const takes = () => [...document.querySelectorAll('#today-content [data-section="next-up"] [data-action="take"]')];
        clock = at(10, 0);
        await openToday(window);
        expect(takes()).toHaveLength(2);

        takes()[0].click();
        await vi.waitFor(() => expect(tapPause.running()).toBe(true));
        await vi.waitFor(() => expect(window.DataStore.hasPendingOptimistic('next_intake')).toBe(false));
        await window.loadToday();
        expect(takes()).toHaveLength(1);
        // Evicted by the first write's own invalidation; the second starts before a reload.
        await window.DataStore.invalidateKey('next_intake');
        let release;
        gate = new Promise((resolve) => { release = resolve; });
        tapPause.end();
        takes()[0].click();
        await vi.waitFor(() => expect(acts).toHaveLength(2));
        expect(window.DataStore.hasPendingOptimistic('next_intake')).toBe(true);
        expect(await window.DataStore.getCached('next_intake')).toBeNull();
        await window.loadToday(); // the optimistic change's own refresh
        release();
        await vi.waitFor(() => expect(window.DataStore.hasPendingOptimistic('next_intake')).toBe(false));
        await materializationSettled();
        await window.loadToday();
        expect(takes()).toHaveLength(0);
        expect(errors.length).toBeGreaterThan(5);
        expect(errors.filter(Boolean)).toEqual([]);

        broken = true;
        await window.DataStore.invalidateKey('next_intake');
        await window.loadToday();
        expect(document.querySelector('#today-content .wg-error').textContent).toBe('Couldn’t load your day.Retry');
    });

    // testscenarios/common/today-missed-fold.yaml + med-dose-taken.yaml (kit
    // TD1–TD4): two missed days fold into one row whose Mark all taken stamps
    // each dose at its planned time and Skip all skips them, each with one
    // Undo; the 09:00 dose is the early sheet at 07:30 and one tap at 08:30.
    it('missed doses fold with Mark all taken / Skip all + Undo; a dose ahead is the early sheet, then one tap', async () => {
        const day = (d, h, m) => new Date(2026, 9, d, h, m).getTime();
        clock = day(24, 8, 0);
        env = boot();
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
        let { window, document } = env;
        window.showAddModal();
        document.getElementById('med-name').value = 'Metformin';
        document.getElementById('med-dosage').value = '500mg';
        document.querySelector('#med-modal [data-schedule-type="daily"]').click();
        document.querySelector('#time-inputs .med-time-input').value = '09:00';
        document.getElementById('med-modal-save-btn').click();
        await vi.waitFor(async () => expect(await env.records.list('medication')).toHaveLength(1));
        const stock = async () => (await window.apiCall('/api/medications'))[0].inventory_count;
        const [{ id: medId }] = await window.apiCall('/api/medications');
        await window.apiCall(`/api/medications/${medId}/restock`, 'POST', { quantity: 10 });

        const realApiCall = window.apiCall;
        const acts = [];
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') acts.push(body);
            return realApiCall(p, method, body, ...rest);
        };
        const toast = vi.spyOn(window, 'safeToast');
        const lastToast = () => toast.mock.calls.at(-1);
        const fold = () => document.querySelector('#today-content [data-next="med-missed-fold"]');
        const bulk = (ghost) => document.querySelector(`#today-content [data-section="next-up"] .wg-timeline__bulk .wg-btn${ghost ? '.wg-btn--ghost' : ':not(.wg-btn--ghost)'}`);
        const iso = (ms) => new Date(ms).toISOString();

        // 26 Oct 07:30: the 24th's and 25th's 09:00 missed, today's 90 min ahead.
        clock = day(26, 7, 30);
        await window.readPendingDoses(clock);
        let [row] = await openToday(window);
        expect(fold().querySelector('.wg-row__title').textContent).toBe('2 missed doses');
        expect(fold().querySelector('.wg-chip--danger').textContent).toBe('Since 09:00 · 2 days ago');
        expect(bulk(false).textContent).toBe('Mark all taken');
        expect(bulk(true).textContent).toBe('Skip all');
        // The dose ahead keeps the sun; its Take opens the early sheet, no write.
        expect(row.querySelector('[data-action="take"]').classList.contains('wg-btn--primary')).toBe(true);
        row.querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(document.querySelector('#med-confirm-hint [data-early-take]')).not.toBeNull());
        expect(document.querySelector('#med-confirm-hint').textContent).toBe('Due at 09:00. Mark taken now?');
        expect(acts).toHaveLength(0);
        window.closeMedicationConfirmModal();

        // Mark all taken: one batch per planned instant, stamped with it.
        bulk(false).click();
        await vi.waitFor(() => expect(lastToast()?.[0]).toBe('2 doses marked taken'));
        const occIds = [...acts[0].occ_ids, ...acts[1].occ_ids];
        expect(acts.map((a) => [a.action, a.taken_at, a.occ_ids.length])).toEqual([
            ['take', iso(day(24, 9, 0)), 1], ['take', iso(day(25, 9, 0)), 1],
        ]);
        expect(lastToast()[2]).toMatchObject({ detail: 'At their planned times', duration: 8000, tapPause: true, action: { label: 'Undo' } });
        await vi.waitFor(() => expect(fold()).toBeNull());
        await materializationSettled();
        expect(await stock()).toBe(8);
        // Undo restores exactly those doses, and their stock.
        await lastToast()[2].action.onClick();
        expect(acts.at(-1)).toMatchObject({ action: 'undo', occ_ids: occIds });
        await materializationSettled();
        expect(await stock()).toBe(10);
        await window.readPendingDoses(clock);
        await openToday(window);
        expect(fold().querySelector('.wg-row__title').textContent).toBe('2 missed doses');

        // Skip all: one skip batch; Undo brings them back.
        acts.length = 0;
        bulk(true).click();
        await vi.waitFor(() => expect(lastToast()?.[0]).toBe('2 doses skipped'));
        expect(acts).toEqual([expect.objectContaining({ action: 'skip', occ_ids: occIds })]);
        await vi.waitFor(() => expect(fold()).toBeNull());
        await lastToast()[2].action.onClick();
        expect(acts.at(-1)).toMatchObject({ action: 'undo', occ_ids: occIds });
        await materializationSettled();
        expect(await stock()).toBe(10);

        // A partial failure (the 25th's batch refused): the 24th's dose
        // stays taken, and the toast's Undo covers exactly it.
        acts.length = 0;
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') {
                acts.push(body);
                if (body.taken_at === iso(day(25, 9, 0))) throw new Error('offline');
            }
            return realApiCall(p, method, body, ...rest);
        };
        await window.readPendingDoses(clock);
        await openToday(window);
        bulk(false).click();
        await vi.waitFor(() => expect(lastToast()?.[0]).toBe('1 dose marked taken'));
        await materializationSettled();
        expect(await stock()).toBe(9);
        await lastToast()[2].action.onClick();
        expect(acts.at(-1)).toMatchObject({ action: 'undo', occ_ids: [String(acts[0].occ_ids[0])] });
        await materializationSettled();
        expect(await stock()).toBe(10);

        // 08:30, a fresh page: today's 09:00 is inside the hour — one tap.
        // Not in the pending set and no Timeline read on this page, so the
        // next-intake clear runs on Today's own doses (_tlAct's doses argument).
        const { records } = env;
        env.cleanup();
        clock = day(26, 8, 30);
        env = boot(records);
        ({ window, document } = env);
        await window.readPendingDoses(clock);
        // next_intake as the unlock bootstrap caches it (auth-bootstrap.js).
        await window.DataStore.fetchFresh('next_intake', window.fetchNextIntakePayload, ['history', 'medications']);
        await openToday(window);
        [row] = await vi.waitFor(() => {
            const rows = nextUp(window);
            expect(rows).toHaveLength(1);
            return rows;
        });
        const realApiCall2 = window.apiCall;
        const toast2 = vi.spyOn(window, 'safeToast');
        let release;
        const held = new Promise((r) => { release = r; });
        window.apiCall = async (p, method, body, ...rest) => {
            if (p === '/api/doses/act') { acts.push(body); await held; }
            return realApiCall2(p, method, body, ...rest);
        };
        acts.length = 0;
        row.querySelector('[data-action="take"]').click();
        await vi.waitFor(() => expect(acts).toHaveLength(1));
        await vi.waitFor(() => expect(nextUp(window)).toHaveLength(0));
        expect(acts[0].action).toBe('take');
        release();
        await vi.waitFor(() => expect(toast2.mock.calls.at(-1)?.[0]).toBe('Metformin taken'));
        await materializationSettled();
        window.apiCall = realApiCall2;
    });

    // testscenarios/common/medication-schedule-edit.yaml (the pairing rule,
    // bd med-wi09.12 / #1352): 08:00 + 20:00, edited at 10:00 to 09:00 + 21:00
    // in the editor; Meds → Timeline's Today, Later today unfolded.
    describe('editing a twice-daily schedule mid-day', () => {
        const todayRows = (w) => {
            const fold = w.document.querySelector('#med-timeline-list .wg-timeline__today .wg-tl-day');
            if (fold && fold.getAttribute('aria-expanded') !== 'true') fold.click();
            return [...w.document.querySelectorAll('#med-timeline-list .wg-timeline__today .wg-timeline__row')]
                .map((r) => `${r.querySelector('.wg-row__title').textContent} ${r.dataset.state}`).sort();
        };
        const setup = async ({ takeFirst }) => {
            clock = at(7, 0);
            env = boot();
            globalThis.fetch = vi.fn().mockResolvedValue({ ok: true });
            const { window, document } = env;
            window.showAddModal();
            document.getElementById('med-name').value = 'Metformin';
            document.getElementById('med-dosage').value = '500mg';
            document.querySelector('#med-modal [data-schedule-type="daily"]').click();
            document.getElementById('add-time-btn').click();
            const [t1, t2] = document.querySelectorAll('#time-inputs .med-time-input');
            t1.value = '08:00';
            t2.value = '20:00';
            document.getElementById('med-modal-save-btn').click();
            await vi.waitFor(async () => expect(await env.records.list('medication')).toHaveLength(1));

            if (takeFirst) {
                // 08:05: the focus card's Take on the 08:00 dose.
                clock = at(8, 5);
                await window.loadTimeline({ anchor: true });
                document.querySelector('#med-timeline-list .wg-tl-focus .wg-timeline__row .wg-btn--primary').click();
                await vi.waitFor(async () => expect((await env.records.list('intake')).filter((i) => i.status === 'TAKEN')).toHaveLength(1));
                await materializationSettled();
            }

            // 10:00: Edit → 09:00 and 21:00 → Save.
            clock = at(10, 0);
            await window.loadMeds();
            window.showEditModal(window.medications[0].id);
            const [e1, e2] = document.querySelectorAll('#time-inputs .med-time-input');
            expect([e1.value, e2.value]).toEqual(['08:00', '20:00']);
            e1.value = '09:00';
            e2.value = '21:00';
            document.getElementById('med-modal-save-btn').click();
            await vi.waitFor(async () => expect(JSON.parse((await env.records.list('medication'))[0].schedule).times).toEqual(['09:00', '21:00']));
            await materializationSettled();
            await window.loadTimeline({ anchor: true });
            return window;
        };

        it('taken 08:00 stays taken, no 09:00 today; 21:00 replaces 20:00', async () => {
            const window = await setup({ takeFirst: true });
            expect(todayRows(window)).toEqual(['08:00 taken', '21:00 upcoming']);
            expect(takenChips(window)).toEqual([[true, 'Taken 08:05']]);
        });

        it('untaken 08:00 instead: 09:00 replaces it though already past; 21:00 replaces 20:00', async () => {
            const window = await setup({ takeFirst: false });
            expect(todayRows(window)).toEqual(['09:00 due', '21:00 upcoming']);
        });
    });
});

// bd med-69lj (testscenarios/common/meds-course-last-day-in-full.yaml): the form
// saved a picked day as 00:00 UTC, so a course lost every dose of its last day,
// and west of UTC began an evening early.
describe('a course\'s first and last day are planned in full', () => {
    const DAILY = JSON.stringify({ type: 'daily', times: ['08:00', '21:00'] });
    const ZONES = [['Europe/Berlin', '+01:00'], ['America/New_York', '-05:00']];
    const local = (ms, timeZone) => new Date(ms).toLocaleString('sv', { timeZone }).slice(5, 16);

    describe('medications.create / update', () => {
        const open = (timeZone) => {
            const records = createInMemoryRecordsPort();
            return { records, meds: createMedicationsDomain({ records, now: () => Date.parse('2026-12-24T12:00:00Z'), timeZone, rxnorm: null }) };
        };
        const stored = async (records) => {
            const [{ start_date, end_date }] = await records.list('medication');
            return [start_date, end_date];
        };
        const med = { name: 'Amoxicillin', dosage: '500mg', schedule: DAILY };

        it.each(ZONES)('bare days are the first and the last minute in %s, and the plan has every dose between', async (timeZone, offset) => {
            const { records, meds } = open(timeZone);
            const want = [`2026-12-29T00:00${offset}`, `2026-12-31T23:59${offset}`];
            const { id } = await meds.create({ ...med, start_date: '2026-12-29', end_date: '2026-12-31' });
            expect(await stored(records)).toEqual(want);
            await meds.update(id, { ...med });
            expect(await stored(records)).toEqual(want); // left out = kept (bd med-f840)
            await meds.update(id, { ...med, start_date: null, end_date: null });
            expect(await stored(records)).toEqual([null, null]);
            await meds.update(id, { ...med, start_date: '2026-12-29', end_date: '2026-12-31' });
            expect(await stored(records)).toEqual(want);

            const doses = new Set();
            for (let now = Date.parse('2026-12-27T00:00Z'); now < Date.parse('2027-01-03T00:00Z'); now += 86400000) {
                planDoses({ medications: await records.list('medication'), timeZone, now, window: 86400000 })
                    .forEach((d) => doses.add(local(d.scheduledAtMs, timeZone)));
            }
            expect([...doses].sort()).toEqual(['12-29 08:00', '12-29 21:00', '12-30 08:00', '12-30 21:00', '12-31 08:00', '12-31 21:00']);
        });

        it.each([
            ['Europe/Berlin', '2027-03-28', 'T00:00+01:00', 'T23:59+02:00'],
            ['Europe/Berlin', '2026-10-25', 'T00:00+02:00', 'T23:59+01:00'],
            ['Asia/Kolkata', '2026-12-31', 'T00:00+05:30', 'T23:59+05:30'],
            ['UTC', '2026-12-31', 'T00:00+00:00', 'T23:59+00:00'],
            // Midnight is skipped: 00:00 -> 01:00 that day (tzdata: Egypt, last Friday of April).
            ['Africa/Cairo', '2026-04-24', 'T01:00+03:00', 'T23:59+03:00'],
        ])('each end has its own offset when the clocks change: %s %s', async (timeZone, day, start, end) => {
            const { records, meds } = open(timeZone);
            await meds.create({ ...med, start_date: day, end_date: day });
            expect(await stored(records)).toEqual([day + start, day + end]);
        });

        it.each([
            '2026-12-31T00:00:00.000Z', '2026-12-31T23:59-05:00', '2026-12-31T12:00', '2026-12-31T23:59:59Z', ' 2026-12-31', '2026-13-45',
        ])('anything but a bare day is stored as sent: "%s"', async (value) => {
            const { records, meds } = open('Europe/Berlin');
            const { id } = await meds.create({ ...med, start_date: value, end_date: value });
            expect(await stored(records)).toEqual([value, value]);
            await meds.update(id, { ...med, start_date: value, end_date: value });
            expect(await stored(records)).toEqual([value, value]);
        });
    });

    // bd med-8tj5: such a row looked like any other, and never rang.
    describe('a stored schedule the app cannot plan', () => {
        const json = (type, times, days) => JSON.stringify({ type, times, days });
        const DAY = 86400000;
        const day = (n) => new Date(Date.now() + n * DAY).toISOString();
        let env;
        const open = async (rows, intake = []) => {
            env = loadCloudShimFrontendEnv({
                now: () => Date.now(), timeZone: 'UTC',
                seedRecords: {
                    medication: rows.map((row, i) => ({
                        recordId: i + 1, clientTs: 1, deleted: false, name: `Med ${i + 1}`, dosage: '10 mg', archived: false, inventory_count: 30, created_at: day(-90), ...row,
                    })),
                    intake,
                },
            });
            installApiCache(env.window);
            env.window.safeAlert = vi.fn();
            await env.window.loadMeds();
        };
        afterEach(() => { env.cleanup(); env = null; });
        const row = (id) => env.document.querySelector(`#med-list .wg-meds-row[data-med-id="${id}"]`);
        const shown = (id) => [
            row(id).closest('[data-group]').dataset.group,
            row(id).querySelector('.wg-meds-row__schedule').textContent,
            Array.from(row(id).querySelectorAll('.wg-chip--warn, .wg-chip--danger')).map((c) => c.textContent),
        ];

        it('its row says what rings: nothing, or something else than was meant', async () => {
            const NOTHING = ['scheduled', 'Set when you take it · 30 left', ['No reminders']];
            const check = (text) => ['scheduled', `${text} · 30 left`, ['Check schedule']];
            const cases = [
                ...[null, json('daily', [{ toString: null }]), '', '08:00, 20:00', '9:00', '09:00:00', 'null', '5', json('daily'), json('daily', []), json('daily', ['9:00', '9pm']), json('daily', '09:00'),
                    json('weekly', ['09:00']), json('weekly', ['09:00'], ['Mon', '4', 7])].map((s) => [s, NOTHING]),
                ...['25:00', json('daily', ['25:00']), json('daily', ['09:75'])].map((s) => [s, check('Set when you take it')]),
                [json('daily', ['09:00', '9pm']), check('09:00')],
                ...[[1, 4], ['Mon'], {}].map((days) => [json('daily', ['09:00'], days), check('Every day 09:00')]),
                [json('monthly', ['09:00']), check('Every day 09:00')],
                [json(undefined, ['09:00']), check('Every day 09:00')],
                ...[json('weekly', ['09:00', '25:00'], [1, 'Thu']), json('weekly', ['09:00'], [1, 7])].map((s) => [s, check('Mondays 09:00')]),
                // Nothing wrong with these.
                ['09:00', ['scheduled', '09:00 · 30 left · lasts 30 days', []]],
                [json('daily', ['09:00'], [0, 1, 2, 3, 4, 5, 6]), ['scheduled', '09:00 · 30 left · lasts 30 days', []]],
                [json('weekly', ['09:00'], [1, 4]), ['scheduled', 'Mon, Thu 09:00 · 30 left · lasts 105 days', []]],
                [json('as_needed', ['09:00']), ['as-needed', '30 left', []]],
            ];
            await open(cases.map(([schedule]) => ({ schedule, ...(schedule?.includes('as_needed') ? { created_at: day(-1) } : {}) })));
            expect(cases.map(([schedule], i) => [schedule, shown(i + 1)])).toEqual(cases);
        });

        it('taken when needed is no fault, times or not: the list answer carries no warning', async () => {
            await open([{ schedule: json('as_needed', ['09:00']) }, { schedule: json('as_needed') }, { schedule: '9:00' }]);
            const list = await env.window.apiCall('/api/medications');
            expect(Object.fromEntries(list.map((m) => [m.id, m.schedule_warning]))).toEqual({ 1: undefined, 2: undefined, 3: 'no_reminders' });
        });

        it('the stock sheet says no use a day and no days left while the schedule is in doubt', async () => {
            await open([{ schedule: json('daily', ['09:00', '9pm']) }, { schedule: '9:00' }, { schedule: '09:00' }]);
            const has = (id) => {
                env.window.openStockSheet(env.window.medications.find((m) => m.id === id));
                return env.document.querySelector('#stock-sheet .wg-meds-stocksheet__has').textContent;
            };
            expect([1, 2, 3].map(has)).toEqual(['App has 30', 'App has 30', 'App has 30 · 1 a day · lasts 30 days']);
        });

        it('low or out of stock: before that chip, and Update stays; an ended course and an untracked one', async () => {
            await open([
                { schedule: '9:00', inventory_count: 0 },
                { schedule: json('daily', ['09:00', '9pm']), inventory_count: 2 },
                { schedule: '9:00', end_date: day(-3) },
                { schedule: '9:00', inventory_count: null, start_date: day(20) },
                { schedule: '09:00', start_date: day(20) },
                { schedule: '9:00', archived: true },
            ], [{ recordId: 'intake-manual-1', clientTs: 1, deleted: false, medication_id: 3, source: 'manual', status: 'TAKEN', scheduled_at: day(-4), taken_at: day(-4) }]);
            expect(shown(1)).toEqual(['refill', 'Set when you take it', ['No reminders', 'Out']]);
            expect(shown(2)).toEqual(['refill', '09:00 · 2 left', ['Check schedule', 'Low']]);
            [1, 2].forEach((id) => expect(row(id).querySelector('.wg-meds-stock__update')).not.toBeNull());
            expect(shown(3)[2]).toEqual([]);
            expect(shown(4)).toEqual(['scheduled', 'Set when you take it · stock not tracked', ['No reminders']]);
            expect(shown(5)[2]).toEqual([]);
            expect(row(6).querySelector('.wg-chip--warn')).toBeNull();
        });

        const field = (id) => env.document.getElementById(id);
        const times = () => Array.from(env.document.querySelectorAll('.med-time-input')).map((i) => i.value);
        const save = async () => { await env.window.saveMedication(); await new Promise((r) => { setTimeout(r, 20); }); };
        const stored = async () => (await env.records.list('medication'))[0].schedule;

        it.each([
            ['an unknown type', json('monthly', ['09:00'])],
            ['no type', json(undefined, ['09:00'])],
            ['seconds', json('daily', ['09:00:00'])],
            ['seconds, bare', '09:00:00'],
            ['daily with only some days', json('daily', ['09:00'], [1, 4])],
        ])('%s: the editor opens it as Daily at 09:00, and Save repairs it', async (_name, schedule) => {
            await open([{ schedule }]);
            row(1).click();
            expect(env.document.querySelector('[data-schedule-type="daily"]').getAttribute('aria-pressed')).toBe('true');
            expect(times()).toEqual(['09:00']);
            await save();
            expect(await stored()).toBe('{"type":"daily","times":["09:00"]}');
            expect(shown(1)).toEqual(['scheduled', '09:00 · 30 left · lasts 30 days', []]);
        });

        it('Save takes the chip away at once, before the answer is in', async () => {
            await open([{ schedule: json('monthly', ['09:00']) }]);
            expect(shown(1)[2]).toEqual(['Check schedule']);
            row(1).click();
            const real = env.window.offlineAwareApiCall;
            let answer;
            const held = new Promise((r) => { answer = r; });
            const sent = vi.fn();
            env.window.offlineAwareApiCall = async (path, method, ...rest) => {
                if (method === 'POST') { sent(path); await held; }
                return real(path, method, ...rest);
            };
            const saving = save();
            await vi.waitFor(() => expect(sent).toHaveBeenCalledWith('/api/medications/1'));
            expect(await stored()).toBe(json('monthly', ['09:00']));
            await env.window.loadMeds(); // the open tab's own repaint on datastore:changed
            expect(shown(1)).toEqual(['scheduled', '09:00 · 30 left · lasts 30 days', []]);
            answer();
            await saving;
            expect(await stored()).toBe('{"type":"daily","times":["09:00"]}');
        });

        it.each([null, '', '08:00, 20:00', '9:00', 'null', '5', json('daily', '09:00'), json('daily', [900]), json('daily', [{ toString: null }])])('unreadable times: the editor opens it with no time, asks for one, and Save repairs it: %j', async (schedule) => {
            await open([{ schedule }]);
            row(1).click();
            expect(times()).toEqual(['']);
            await save();
            expect(env.window.safeAlert).toHaveBeenCalledWith('At least one time is required!');
            expect(await stored()).toBe(schedule);
            env.document.querySelector('.med-time-input').value = '10:00';
            await save();
            expect(await stored()).toBe('{"type":"daily","times":["10:00"]}');
            expect(shown(1)[2]).toEqual([]);
        });

        it('unreadable days: the editor opens it as Weekly with none picked, asks for one, and Save repairs it', async () => {
            // "4" never rang on a Thursday, so Save must not start it there.
            await open([{ schedule: json('weekly', ['09:00'], ['Mon', null, '4']) }]);
            row(1).click();
            expect([field('schedule-type').value, times()]).toEqual(['weekly', ['09:00']]);
            await save();
            expect(env.window.safeAlert).toHaveBeenCalledWith('Select at least one day!');
            env.document.querySelector('#days-container .wg-pick[data-day="1"]').click();
            await save();
            expect(JSON.parse(await stored())).toEqual({ type: 'weekly', times: ['09:00'], days: [1] });
            expect(shown(1)).toEqual(['scheduled', 'Mondays 09:00 · 30 left · lasts 210 days', []]);
        });
    });

    describe('the medicine editor', () => {
        const NOW = Date.parse('2099-12-28T17:00:00Z'); // My meds goes by the real clock: a course far ahead has not ended
        const settle = () => new Promise((r) => { setTimeout(r, 20); });
        let env;
        let clock;
        const open = (timeZone, at = NOW) => {
            clock = at;
            env = loadCloudShimFrontendEnv({ now: () => clock, timeZone });
            installApiCache(env.window);
            env.window.safeAlert = vi.fn();
            return env;
        };
        afterEach(() => { env.cleanup(); env = null; });

        const stored = async () => {
            const [{ start_date, end_date }] = await env.records.list('medication');
            return [start_date, end_date];
        };
        const doses = async (timeZone) => (await env.window.apiCall('/api/medications/upcoming?days=7'))
            .map((d) => local(Date.parse(d.scheduled_at), timeZone));
        const LAST_DAYS = ['12-30 08:00', '12-30 21:00', '12-31 08:00', '12-31 21:00'];

        it.each(ZONES)('Add with a start and an end day: every dose of both days, "until" the picked day (%s)', async (timeZone, offset) => {
            const { window, document } = open(timeZone);
            const sent = vi.spyOn(window, 'offlineAwareApiCall');
            window.showAddModal();
            document.getElementById('med-name').value = 'Amoxicillin';
            document.getElementById('schedule-type').value = 'daily';
            document.querySelectorAll('.time-row').forEach((row) => row.remove());
            ['08:00', '21:00'].forEach((t) => window.addTimeInput(t));
            document.getElementById('med-start-date').value = '2099-12-30';
            document.getElementById('med-end-date').value = '2099-12-31';
            await window.saveMedication();
            await settle();

            expect(sent.mock.calls.find(([path, method]) => path === '/api/medications' && method === 'POST')[2])
                .toMatchObject({ start_date: '2099-12-30', end_date: '2099-12-31' });
            expect(await stored()).toEqual([`2099-12-30T00:00${offset}`, `2099-12-31T23:59${offset}`]);
            expect(await doses(timeZone)).toEqual(LAST_DAYS);
            const reminders = computeReminderHorizon({ medications: await env.records.list('medication'), timeZone, now: NOW });
            expect(reminders.filter((e) => e.kind === 'medication').map((e) => local(e.fireAtUnix * 1000, timeZone))).toEqual(LAST_DAYS);
            await window.loadMeds();
            const day = (d) => new Date(2099, 11, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
            expect(document.querySelector('.wg-section[data-group="scheduled"]').textContent).toContain(`${day(30)} – ${day(31)}`);
        });

        it.each(ZONES.flatMap(([timeZone, offset]) => [
            [timeZone, 'a new value', offset, `2099-12-30T00:00${offset}`, `2099-12-31T23:59${offset}`],
            [timeZone, 'an older record', offset, '2099-12-30T00:00:00.000Z', '2099-12-31T00:00:00.000Z'],
        ]))('Edit and Save with nothing changed keeps both days (%s, %s)', async (timeZone, _, offset, start, end) => {
            const { window, document } = open(timeZone);
            const { id } = await window.apiCall('/api/medications', 'POST', { name: 'Amoxicillin', dosage: '', schedule: DAILY, start_date: start, end_date: end });
            expect(await stored()).toEqual([start, end]);
            await window.loadMeds();
            window.showEditModal(id);
            expect(['med-start-date', 'med-end-date'].map((i) => document.getElementById(i).value)).toEqual(['2099-12-30', '2099-12-31']);
            await window.saveMedication();
            await settle();
            expect(await stored()).toEqual([`2099-12-30T00:00${offset}`, `2099-12-31T23:59${offset}`]);
            expect(await doses(timeZone)).toEqual(LAST_DAYS);
        });

        // Opens `stored` in the editor and saves; what changed in the dose rows.
        const resave = async (timeZone, now, { start = null, end }, edit = () => {}, pinned = null, raw = false) => {
            const { window, document } = open(timeZone, Date.parse('2026-12-28T05:00:00Z')); // when it is added
            if (pinned) await env.records.put('settings', { recordId: 'settings', clientTs: now, deleted: false, timezone: pinned });
            vi.spyOn(window.Date, 'now').mockReturnValue(now); // the page's own clock
            const { id } = await window.apiCall('/api/medications', 'POST', { name: 'Amoxicillin', dosage: '', schedule: DAILY, start_date: start, end_date: end });
            if (raw) { // as stored then: create() makes a bare day a moment now
                const [med] = await env.records.list('medication');
                await env.records.put('medication', { ...med, start_date: start, end_date: end, clientTs: med.clientTs + 1 });
            }
            clock = now;
            const rows = async () => {
                const got = await window.apiCall(`/api/doses?from=${new Date(now - 4 * 86400000).toISOString()}&to=${new Date(now + 3 * 86400000).toISOString()}`);
                return (got.items || got.doses || got).map((r) => `${local(Date.parse(r.plannedAt), timeZone)} ${r.state}`).sort();
            };
            const before = await rows();
            await window.loadMeds();
            window.showEditModal(id);
            edit(document);
            await window.saveMedication();
            await settle();
            const after = await rows();
            return { before, after, added: after.filter((r) => !before.includes(r)), removed: before.filter((r) => !after.includes(r)) };
        };

        it.each(ZONES)('an old course that has ended: Save with nothing changed keeps its bytes and adds no due dose (%s)', async (timeZone) => {
            const course = { start: '2026-12-29T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z' };
            const got = await resave(timeZone, Date.parse('2027-01-01T17:00:00Z'), course);
            expect(await stored()).toEqual([course.start, course.end]);
            expect(got.before.length).toBeGreaterThan(0);
            expect(got.after).toEqual(got.before);
        });

        it('an end an assistant wrote as a moment stays that moment', async () => {
            const got = await resave('America/New_York', Date.parse('2026-12-30T17:00:00Z'), { end: '2027-01-01T04:59:59Z' });
            expect(await stored()).toEqual([null, '2027-01-01T04:59:59Z']);
            expect(got.before).toContain('12-31 21:00 upcoming');
            expect(got.after).toEqual(got.before);
        });

        it.each(ZONES)('an old course still running gets its whole last day, its past start stays (%s)', async (timeZone, offset) => {
            const got = await resave(timeZone, Date.parse('2026-12-30T17:00:00Z'), { start: '2026-12-29T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z' });
            expect(await stored()).toEqual(['2026-12-29T00:00:00.000Z', `2026-12-31T23:59${offset}`]);
            expect(got.removed).toEqual([]);
            expect(got.added.filter((r) => !r.endsWith('upcoming'))).toEqual([]);
            expect(got.after.slice(-2)).toEqual(['12-31 08:00 upcoming', '12-31 21:00 upcoming']);
        });

        it.each(ZONES)('a one-day course: the timeline has both its doses, none the day before or after (%s)', async (timeZone) => {
            await resave(timeZone, Date.parse('2027-01-01T17:00:00Z'), { start: '2026-12-31', end: '2026-12-31' });
            await env.window.loadTimeline({ anchor: true });
            const rows = [...env.document.querySelectorAll('#med-timeline-list .wg-timeline__row')];
            expect(rows.map((r) => local(Number(r.dataset.occIds.split('-').pop()) * 1000, timeZone)).sort()).toEqual(['12-31 08:00', '12-31 21:00']);
        });

        it.each(ZONES)('on its last day an old course gets the rest of that day too (%s)', async (timeZone, offset) => {
            const got = await resave(timeZone, Date.parse('2026-12-31T17:00:00Z'), { start: '2026-12-29T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z' });
            expect((await stored())[1]).toBe(`2026-12-31T23:59${offset}`);
            expect(got.removed).toEqual([]);
            // West of UTC the old end was already the evening before (19:00), so that evening's dose comes back too.
            expect(got.added).toEqual([...(offset === '-05:00' ? ['12-30 21:00 due'] : []), '12-31 08:00 due', '12-31 21:00 upcoming']);
        });

        it('an old start still ahead becomes the picked day', async () => {
            await resave('America/New_York', Date.parse('2026-12-30T17:00:00Z'), { start: '2026-12-31T00:00:00Z', end: '2027-01-02T00:00:00.000Z' });
            expect(await stored()).toEqual(['2026-12-31T00:00-05:00', '2027-01-02T23:59-05:00']);
        });

        it('"today" is the tracked zone\'s, not the device\'s', async () => {
            // 31 Dec in New York and Berlin, 1 Jan already in Auckland: the course has ended.
            const end = '2026-12-31T00:00:00.000Z';
            await resave('America/New_York', Date.parse('2026-12-31T17:00:00Z'), { end }, () => {}, 'Pacific/Auckland');
            expect(await stored()).toEqual([null, end]);
        });

        // An assistant stored bare days before bd med-ls9g.
        it.each(ZONES)('a bare end day already over is kept by every save, one still ahead becomes the whole day (%s)', async (timeZone, offset) => {
            const times = (document) => { document.querySelector('.med-time-input').value = '08:30'; };
            for (const [now, edit, want] of [
                ['2027-01-01T17:00:00Z', undefined, '2026-12-31'],
                ['2027-01-01T17:00:00Z', times, '2026-12-31'],
                ['2026-12-31T17:00:00Z', undefined, `2026-12-31T23:59${offset}`],
            ]) {
                const got = await resave(timeZone, Date.parse(now), { end: '2026-12-31' }, edit, null, true);
                expect((await stored())[1]).toBe(want);
                if (want === '2026-12-31') expect(got.added).toEqual([]);
                env.cleanup();
            }
            open(timeZone);
        });

        it('Save on one medicine, then another opened before it is through: each keeps its own', async () => {
            const { window, document } = open('Europe/Berlin');
            const add = async (name) => (await window.apiCall('/api/medications', 'POST',
                { name, dosage: '1mg', schedule: DAILY, end_date: '2099-12-31T00:00:00.000Z' })).id;
            const [a, b] = [await add('Amoxicillin'), await add('Bisoprolol')];
            await window.loadMeds();

            const real = window.apiCall;
            let answer;
            const held = new Promise((r) => { answer = r; });
            window.apiCall = async (path, ...rest) => { if (path === '/api/settings') await held; return real(path, ...rest); };

            window.showEditModal(a);
            document.getElementById('med-dosage').value = '2mg';
            const saving = window.saveMedication();
            window.showEditModal(b);
            document.getElementById('med-dosage').value = '9mg'; // typed, not saved
            document.getElementById('med-end-date').value = '2099-12-30';
            answer();
            await saving;
            await settle();

            const meds = Object.fromEntries((await env.records.list('medication')).map((m) => [m.recordId, [m.name, m.dosage, m.end_date]]));
            expect(meds[a]).toEqual(['Amoxicillin', '2mg', '2099-12-31T23:59+01:00']);
            expect(meds[b]).toEqual(['Bisoprolol', '1mg', '2099-12-31T00:00:00.000Z']);
            expect(document.getElementById('med-modal').classList.contains('hidden')).toBe(false);
            expect(document.getElementById('med-dosage').value).toBe('9mg');
        });

        it('a value stored in another zone keeps its bytes when nothing changed', async () => {
            const [start, end] = ['2026-12-29T00:00+01:00', '2026-12-31T23:59+01:00'];
            const got = await resave('America/New_York', Date.parse('2026-12-30T17:00:00Z'), { start, end });
            expect(await stored()).toEqual([start, end]);
            expect(got.after).toEqual(got.before);
        });

        it.each(ZONES)('an end day picked anew is stored also when it is already over (%s)', async (timeZone, offset) => {
            await resave(timeZone, Date.parse('2026-12-30T17:00:00Z'), { end: '2027-01-02T00:00:00.000Z' }, (document) => {
                document.getElementById('med-end-date').value = '2026-12-29';
            });
            expect(await stored()).toEqual([null, `2026-12-29T23:59${offset}`]);
        });

        it.each(ZONES)('a day picked anew is the whole day, whatever was stored (%s)', async (timeZone, offset) => {
            let sent;
            await resave(timeZone, Date.parse('2026-12-30T17:00:00Z'), { start: '2026-12-29T00:00:00.000Z', end: '2027-01-01T04:59:59Z' }, (document) => {
                sent = vi.spyOn(env.window, 'offlineAwareApiCall');
                document.getElementById('med-start-date').value = '2026-12-28';
                document.getElementById('med-end-date').value = '2027-01-02';
            });
            expect(sent.mock.calls.find(([path, method]) => path.startsWith('/api/medications/') && method === 'POST')[2])
                .toMatchObject({ start_date: '2026-12-28', end_date: '2027-01-02' });
            expect(await stored()).toEqual([`2026-12-28T00:00${offset}`, `2027-01-02T23:59${offset}`]);
        });
    });
});
