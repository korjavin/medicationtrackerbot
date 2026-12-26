// bd med-76c.2 — client half of the sealed mailbox foundation: the inbox
// keypair lives in the vault (so every device can drain), only its public half
// reaches the server, and the mailbox transport opens what the Go server sealed.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ackInboxEvent, claimInboxEvent, deleteUnopenable, drainInbox, ensureInboxKey, getUnopenableIds, inboxHeldError, INBOX_CLAIM_TTL_MS, INBOX_UNOPENABLE, listInboxEvents, readInboxKey, startInboxEventStream, startInboxPolling } from '../inbox.js';
import { createInboxApplier } from '../inbox-apply.js';
import { openDb } from '../localdb.js';
import { flushConfirmed, pullOnOpen, recordsPort, resetLocalSync, retryStoppedSync, watchReset } from '../sync.js';
import { TRIALCONSENT_VERSIONS } from '../../../domain/settings.js';
import { inboxPublicFromPrivate, fromBase64, toBase64 } from '../crypto.js';
import { device, fixtureAccount, medicineOnTwoDevices, STOCK_SLOT, syncServer } from './helpers/two-devices.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const VECTOR = JSON.parse(fs.readFileSync(
    path.resolve(REPO_ROOT, 'internal/cloudserver/testdata/inbox_sealed_vector.json'),
    'utf-8',
));

// Minimal records port: the vault surface inbox.js actually uses.
function fakeRecords(seed = {}, log = []) {
    const store = { ...seed };
    return {
        log,
        list: async (type) => (store[type] || []).slice(),
        put: async (type, record) => {
            log.push(`put:${type}`);
            store[type] = [record];
            return record;
        },
        putIfAbsent: async (type, record) => {
            if (store[type]?.length) return store[type][0];
            log.push(`put:${type}`);
            store[type] = [record];
            return record;
        },
        del: async () => {},
    };
}

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

describe('inbox.js — key provisioning', () => {
    const ctx = { accountId: 'acct-1' };

    it('generates a keypair, stores the private half in the vault, publishes the public half', async () => {
        const records = fakeRecords();
        const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 }));

        const priv = await ensureInboxKey(ctx, { records, fetchImpl });
        expect(priv).toBeInstanceOf(Uint8Array);

        const [url, opts] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/inbox/key');
        expect(opts.method).toBe('PUT');

        // What we published must be the public half of what we stored.
        const published = fromBase64(JSON.parse(opts.body).public_key);
        expect(Array.from(published)).toEqual(Array.from(await inboxPublicFromPrivate(priv)));

        // And the private key is now readable from the vault.
        const fromVault = await readInboxKey(ctx, { records });
        expect(Array.from(fromVault)).toEqual(Array.from(priv));
    });

    it('writes the private key to the vault BEFORE publishing the public key', async () => {
        // Publishing first would let the server seal to a key a crash could stop
        // us from ever persisting, stranding those events permanently.
        const log = [];
        const records = fakeRecords({}, log);
        const fetchImpl = vi.fn(async () => { log.push('publish'); return { ok: true, status: 204 }; });

        await ensureInboxKey(ctx, { records, fetchImpl });

        expect(log).toEqual(['put:inboxkey', 'publish']);
    });

    it('reuses the vault key on later unlocks instead of rotating it', async () => {
        const records = fakeRecords();
        const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 }));

        const first = await ensureInboxKey(ctx, { records, fetchImpl });
        records.log.length = 0;
        const second = await ensureInboxKey(ctx, { records, fetchImpl });

        expect(Array.from(second)).toEqual(Array.from(first));
        expect(records.log).not.toContain('put:inboxkey'); // no rotation
        expect(fetchImpl).toHaveBeenCalledTimes(1); // once per page load

        // Another device's key arrived: that one is published now.
        const other = fakeRecords();
        const third = await ensureInboxKey(ctx, { records: other, fetchImpl });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(fromBase64(JSON.parse(fetchImpl.mock.calls[1][1].body).public_key)).toEqual(await inboxPublicFromPrivate(third));
    });

    it('takes the key another tab saved in the same moment', async () => {
        const records = fakeRecords();
        const theirs = await ensureInboxKey(ctx, { records, fetchImpl: async () => ({ ok: true }) });
        const real = records.list;
        records.list = async () => { records.list = real; return []; }; // read just before the other tab wrote
        expect(await ensureInboxKey(ctx, { records, fetchImpl: async () => ({ ok: true }) })).toEqual(theirs);
    });

    it('surfaces a failed publish rather than pretending the mailbox works', async () => {
        const records = fakeRecords();
        const fetchImpl = vi.fn(async () => ({ ok: false, status: 500 }));
        await expect(ensureInboxKey(ctx, { records, fetchImpl })).rejects.toThrow(/could not publish/);
    });
});

// bd med-rm4d: a second key is a loss, because what waits under the first cannot
// be opened any more. Real sync.js and crypto, one IndexedDB per device.
describe('inbox.js — one mailbox key per account', () => {
    let server;
    let ctx;
    let mailbox;
    beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        ctx = { ...(await fixtureAccount()), accountId: VECTOR.account_id };
        server = syncServer();
        mailbox = { publicKey: null, puts: 0, uploads: true, waiting: [{ id: 41, created_at_unix: 1, ct: VECTOR.sealed_b64 }] };
        const sync = server.fetch;
        server.fetch = async (url, init = {}) => {
            const path = new URL(String(url), 'https://x.test').pathname;
            if (path === '/api/inbox/key') {
                mailbox.puts += 1;
                mailbox.publicKey = JSON.parse(init.body).public_key;
                return new Response(null, { status: 204 });
            }
            if (path === '/api/inbox') return new Response(JSON.stringify({ events: mailbox.waiting }));
            if (path.startsWith('/api/inbox/')) {
                mailbox.waiting = mailbox.waiting.filter((e) => e.id !== Number(path.split('/').pop()));
                return new Response(null, { status: 204 });
            }
            if (path === '/api/sync/ops' && init.method === 'POST' && !mailbox.uploads) {
                server.requests.push('POST ops');
                return new Response('', { status: mailbox.refusal || 503 });
            }
            return sync(url, init);
        };
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.restoreAllMocks(); });

    const open = async (idb) => {
        const d = await device(server, ctx, idb);
        const inbox = await import('../inbox.js');
        return Object.assign(d, {
            pull: () => { d.use(); return d.sync.pullOnOpen(ctx); },
            ensure: () => { d.use(); return inbox.ensureInboxKey(ctx); },
            drain: (apply) => { d.use(); return inbox.drainInbox(ctx, { apply }); },
            key: async () => { d.use(); const k = await inbox.readInboxKey(ctx); return k && toBase64(k); },
        });
    };
    const publicOf = async (key) => toBase64(await inboxPublicFromPrivate(fromBase64(key)));
    // The account's saved state has no key; the key came with a later change.
    const accountWithKey = async ({ inSnapshot = false } = {}) => {
        const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
        const { uploadStore } = await import('./helpers/two-devices.js');
        const a = await open();
        await a.pull();
        if (!inSnapshot) await uploadStore(a.sync, ctx);
        const key = toBase64(await rawX25519PrivateToPkcs8(fromBase64(VECTOR.recipient_private_b64)));
        await a.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 1, deleted: false, privateKey: key });
        expect(await a.sync.flushConfirmed(ctx)).toBe(true);
        if (inSnapshot) await uploadStore(a.sync, ctx);
        return key;
    };

    // med-vd9k: the tap also moves the stock, on the medicine's own record.
    it('a Confirm tap applied while a medicine edit is still being pulled keeps the edit, the dose and the stock', async () => {
        const { phone, laptop, settle } = await medicineOnTwoDevices(server, ctx);
        const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
        const key = toBase64(await rawX25519PrivateToPkcs8(fromBase64(VECTOR.recipient_private_b64)));
        await laptop.edit();
        phone.use();
        await phone.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 1, deleted: false, privateKey: key }, undefined, { flush: false });
        const applier = createInboxApplier(ctx, {
            records: phone.sync.recordsPort(ctx), now: () => Date.now(), rearmRefire: () => {}, cancelRefire: () => {},
        });
        // The pull has asked for the changes and waits for the answer.
        const real = server.fetch;
        let go;
        const waiting = new Promise((asked) => {
            vi.stubGlobal('fetch', async (url, init) => {
                if (!go && !init?.method && String(url).startsWith('/api/sync/ops')) await new Promise((r) => { go = r; asked(); });
                return real(url, init);
            });
        });
        const pull = phone.pull();
        await waiting;
        await applier({ kind: 'intake_slot_action', action: 'confirm', slot_unix: STOCK_SLOT, at_unix: STOCK_SLOT + 600, medication_ids: ['1'] }, 41);
        go();
        await pull;
        const all = { dosage: '200mg', times: 2, stock: 29, dose: 'TAKEN' };
        expect(await settle()).toEqual([all, all]);
    }, 30000);

    it('a device whose changes did not load makes no key; the drain pulls again and applies the waiting tap once', async () => {
        const key = await accountWithKey();
        server.opsDown = true;
        const b = await open();
        const apply = vi.fn(async () => {});
        await b.pull();
        expect(await b.ensure()).toBeNull();
        expect(await b.drain(apply)).toEqual({ applied: 0, failed: 0, stalled: true }); // the poller backs off
        expect([await b.key(), mailbox.puts, apply.mock.calls.length, mailbox.waiting.length]).toEqual([null, 0, 0, 1]);

        server.opsDown = false;
        expect(await b.drain(apply)).toEqual({ applied: 1, failed: 0 }); // no other pull in between
        expect(await b.drain(apply)).toEqual({ applied: 0, failed: 0 });
        expect(apply).toHaveBeenCalledTimes(1);
        await b.ensure();
        expect([await b.key(), mailbox.publicKey]).toEqual([key, await publicOf(key)]);
    });

    // Every key change so far reaches a pulling device damaged.
    const garbleKeyChanges = () => {
        const good = server.fetch;
        server.fetch = async (url, init) => {
            const res = await good(url, init);
            if (!String(url).includes('/api/sync/ops') || init?.method === 'POST') return res;
            const body = await res.json();
            body.ops.forEach((op) => { if (op.record_type_tag.startsWith('inboxkey:')) op.ct = btoa('garbled ciphertext'); });
            return new Response(JSON.stringify(body));
        };
        return () => { server.fetch = good; vi.stubGlobal('fetch', good); };
    };
    const writeWeights = async (d, n, from = 0) => {
        d.use();
        for (let i = from; i < from + n; i += 1) {
            await d.sync.writeRecord(ctx, 'weight', { recordId: `w-${i}`, clientTs: 1 + i, deleted: false, weight: 70 }, undefined, { flush: false });
        }
    };

    it('a key in a change that cannot be read is not known, so no other one is made', async () => {
        await accountWithKey();
        garbleKeyChanges();
        const b = await open();
        await b.pull();
        expect(await b.ensure()).toBeNull();
        expect([await b.key(), mailbox.puts]).toEqual([null, 0]);

        // Nor does this device make its store the account's saved state.
        const had = server.snapshots.length;
        await writeWeights(b, 510);
        await b.pull();
        await b.pull();
        expect(await b.ensure()).toBeNull();
        expect([server.snapshots.length, mailbox.puts]).toEqual([had, 0]);

        // 2000 changes after it, not 1999, it counts as lost: one saved state, then a new key.
        await writeWeights(b, 1489, 510);
        await b.pull();
        expect(server.snapshots).toHaveLength(had);
        await writeWeights(b, 1, 1999);
        await b.pull();
        expect(server.snapshots).toHaveLength(had + 1);
        await b.pull();
        await b.ensure();
        expect([mailbox.puts, mailbox.publicKey]).toEqual([1, await publicOf(await b.key())]);
    }, 30000);

    it('a device that holds the key compacts, also after a key change it could not read', async () => {
        const key = await accountWithKey();
        const b = await open();
        await b.pull();
        expect(await b.key()).toBe(key);
        const c = await open();
        await c.pull();
        await c.sync.writeRecord(ctx, 'inboxkey', { recordId: 'inboxkey', clientTs: 2, deleted: false, privateKey: key });
        expect(await c.sync.flushConfirmed(ctx)).toBe(true);
        const repair = garbleKeyChanges();
        vi.stubGlobal('fetch', server.fetch);
        await b.pull();
        expect((await b.sync.getSyncStatus(ctx)).inboxKeyUnread).toBe(true);
        repair();
        const had = server.snapshots.length;
        await writeWeights(b, 510);
        await b.pull();
        expect(server.snapshots).toHaveLength(had + 1);
    }, 30000);

    it('a restore on that device lifts the wait: it makes a key and compacts again', async () => {
        await accountWithKey();
        garbleKeyChanges();
        const b = await open();
        await b.pull();
        expect(await b.ensure()).toBeNull();
        const { uploadStore } = await import('./helpers/two-devices.js');
        expect(await uploadStore(b.sync, ctx)).toBe('synced');
        await b.pull();
        const had = server.snapshots.length;
        await writeWeights(b, 510);
        const later = Date.now() + 24 * 3600_000; // past the pause between two saved states
        vi.spyOn(Date, 'now').mockReturnValue(later);
        await b.pull(); // still without a key, so only the restore can have lifted it
        expect(server.snapshots).toHaveLength(had + 1);
        await b.ensure();
        expect([mailbox.puts, mailbox.publicKey]).toEqual([1, await publicOf(await b.key())]);
    }, 30000);

    it.each([['smallest', 0], ['largest', 1 - 2 ** -53]])('a new key never ties with the whole number of an older build (%s fraction)', async (_what, random) => {
        const at = Date.parse('2026-12-01T08:00:00Z');
        vi.spyOn(Date, 'now').mockReturnValue(at);
        vi.spyOn(Math, 'random').mockReturnValue(random);
        const records = fakeRecords();
        await ensureInboxKey(ctx, { records, fetchImpl: async () => ({ ok: true }) });
        const [{ clientTs }] = await records.list('inboxkey');
        expect(clientTs).toBeGreaterThan(at);
        expect(clientTs).toBeLessThan(at + 1);
    });

    it('two keys made in the same millisecond: both devices keep the same one', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T08:00:00Z'));
        vi.spyOn(Math, 'random').mockReturnValueOnce(0.5).mockReturnValueOnce(0.25);
        const a = await open();
        await a.pull();
        const b = await open();
        await b.pull();
        await a.ensure();
        const first = await a.key();
        await b.ensure();
        await a.pull();
        await a.ensure();
        expect([await a.key(), await b.key(), mailbox.publicKey]).toEqual([first, first, await publicOf(first)]);
    });

    it('after "Reset local sync" on an open page the key is unknown again, not missing', async () => {
        const key = await accountWithKey();
        const b = await open();
        await b.pull(); // this page load has pulled everything once
        server.opsDown = true;
        await b.sync.resetLocalSync(ctx);
        expect(await b.ensure()).toBeNull();
        expect(mailbox.puts).toBe(0);
        server.opsDown = false;
        await b.pull();
        await b.ensure();
        expect(await b.key()).toBe(key);
    });

    it('a device that could not read the saved state makes no key', async () => {
        const key = await accountWithKey({ inSnapshot: true });
        server.snapshotGarbled = true;
        const b = await open();
        await b.pull();
        expect(await b.ensure()).toBeNull();
        server.snapshotGarbled = false;
        const reloaded = await open(b.idb);
        await reloaded.pull();
        await reloaded.ensure();
        expect([await reloaded.key(), mailbox.puts, mailbox.publicKey]).toEqual([key, 1, await publicOf(key)]);
    });

    it('a stored copy from an earlier visit publishes nothing before this visit has pulled', async () => {
        await accountWithKey();
        const b = await open();
        await b.pull();
        server.opsDown = true;
        const reloaded = await open(b.idb);
        await reloaded.pull();
        expect(await reloaded.ensure()).toBeNull();
        expect(mailbox.puts).toBe(0);
    });

    it('a new account gets its key right after the first complete pull, an empty one', async () => {
        server.opsDown = true;
        const a = await open();
        await a.pull();
        expect(await a.ensure()).toBeNull();
        server.opsDown = false;
        await a.pull();
        expect(await a.ensure()).toBeInstanceOf(Uint8Array);
        expect(mailbox.publicKey).toBe(await publicOf(await a.key()));
        expect(server.tags()).toHaveLength(1); // and the private half is on the server
    });

    it('a key that could not be uploaded is not published; the same key is, once it is up', async () => {
        const a = await open();
        await a.pull();
        mailbox.uploads = false;
        expect(await a.ensure()).toBeNull();
        const key = await a.key();
        expect([typeof key, mailbox.puts]).toEqual(['string', 0]);
        mailbox.uploads = true;
        await a.pull();
        await a.ensure();
        expect([await a.key(), mailbox.publicKey]).toEqual([key, await publicOf(key)]);
    });

    it('two devices starting together end up with one key, the one the server seals to', async () => {
        const a = await open();
        await a.pull();
        const b = await open();
        await b.pull();
        await a.ensure();
        await b.ensure(); // has not seen the key of a
        await a.pull();
        await a.ensure();
        expect(await a.key()).toBe(await b.key());
        expect(mailbox.publicKey).toBe(await publicOf(await a.key()));
    });

    it('publishes the key the account settled on when its own upload brings a later one', async () => {
        const now = vi.spyOn(Date, 'now');
        const at = Date.parse('2026-12-01T08:00:00Z');
        const [a, b] = [await open(), await open()];
        await a.pull();
        await b.pull();
        now.mockReturnValue(at + 1000);
        await a.ensure();
        const settled = await a.key();
        now.mockReturnValue(at);
        await b.ensure();
        expect([await b.key(), mailbox.publicKey]).toEqual([settled, await publicOf(settled)]);
    });

    it('sends nothing more while the server refuses this device\'s changes', async () => {
        const a = await open();
        await a.pull();
        mailbox.uploads = false;
        mailbox.refusal = 413; // the account is full
        await a.sync.writeRecord(ctx, 'note', { recordId: 'note-1', clientTs: 1, deleted: false, content: 'x' });
        await a.pull();
        const posts = server.requests.length;
        expect(await a.ensure()).toBeNull();
        expect(server.requests).toHaveLength(posts); // each refused try counts towards pausing sync
    });

    // bd med-ggsf: three refusals stop sync until somebody taps Try again.
    describe('on a device whose sync has stopped', () => {
        const stop = async (d) => {
            d.use();
            mailbox.uploads = false;
            mailbox.refusal = 413;
            await writeWeights(d, 1);
            for (let i = 0; i < 3; i += 1) await d.sync.flushConfirmed(ctx);
            expect((await d.sync.getSyncStatus(ctx)).wedged).toBe(true);
        };
        const tryAgain = async (d) => {
            d.use();
            mailbox.uploads = true;
            expect(await d.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, pendingCount: 0 });
            await d.sync.requestFreshDrain(ctx);
        };

        it('a key made there waits with the entries; Try again uploads that one, then it is published', async () => {
            const a = await open();
            await a.pull();
            mailbox.uploads = false; // 503: the key is made, but not uploaded
            expect(await a.ensure()).toBeNull();
            const key = await a.key();
            await stop(a);
            expect([await a.ensure(), mailbox.puts]).toEqual([null, 0]);
            await tryAgain(a);
            await a.ensure();
            expect([await a.key(), mailbox.publicKey, mailbox.puts]).toEqual([key, await publicOf(key), 1]);
        });

        it('a key change it could not read stays unknown after Try again: no new key, no saved state without it', async () => {
            const key = await accountWithKey();
            const readable = garbleKeyChanges();
            const b = await open();
            await b.pull();
            await stop(b);
            expect(await b.ensure()).toBeNull();
            const states = server.snapshots.length;
            await tryAgain(b);
            await writeWeights(b, 600, 1); // enough for a saved state otherwise
            expect(await b.sync.flushConfirmed(ctx)).toBe(true);
            expect([await b.ensure(), await b.key(), mailbox.puts, server.snapshots.length]).toEqual([null, null, 0, states]);
            readable();
            const c = await open(); // the key is still in the account
            await c.pull();
            expect([await c.key(), (await c.ids(/^w-/)).length]).toEqual([key, 601]);
        }, 30000);

        it('after a reload whose first pull broke off: nothing is fetched while stopped; after Try again the drain pulls and applies the tap once', async () => {
            const key = await accountWithKey();
            const first = await open();
            server.opsDown = true;
            await first.pull(); // the saved state, not the key change
            await stop(first);
            const b = await open(first.idb);
            await b.pull();
            const apply = vi.fn(async () => {});
            server.requests.length = 0;
            expect(await b.drain(apply)).toEqual({ applied: 0, failed: 0, wedged: true });
            expect(server.requests).toEqual([]);
            expect(await b.key()).toBeNull();
            server.opsDown = false;
            mailbox.uploads = true;
            expect(await b.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false, pendingCount: 0 });
            expect(await b.drain(apply)).toEqual({ applied: 1, failed: 0 });
            expect(await b.drain(apply)).toEqual({ applied: 0, failed: 0 });
            expect(apply).toHaveBeenCalledTimes(1);
            await b.ensure();
            expect([await b.key(), mailbox.publicKey]).toEqual([key, await publicOf(key)]);
        });
    });

    // bd med-gkfu: the dose the waiting Confirm names was moved on another device.
    describe('a Confirm for a dose another device has moved', () => {
        const SLOT = 1767225600; // the slot of the vector's Confirm tap
        const HOUR = 3600;
        const daily = (time) => ({ name: 'Aspirin', dosage: '100mg', schedule: JSON.stringify({ type: 'daily', times: [time] }), inventory_count: 30 });
        const OPEN_AT_TWO = { doses: [['02:00', 'PENDING']], stock: 30 };
        let replies;
        // A page with the real applier and domains, three hours after the tap.
        const page = async (idb) => {
            const d = await open(idb);
            const { createInboxApplier } = await import('../inbox-apply.js');
            const { createIntakeDomain } = await import('../../../domain/medintake.js');
            const { createMedicationsDomain } = await import('../../../domain/medications.js');
            const records = d.sync.recordsPort(ctx);
            const now = () => (SLOT + 3 * HOUR) * 1000;
            const apply = createInboxApplier(ctx, { now, rearmRefire: vi.fn(), cancelRefire: vi.fn(), onOutOfDate: vi.fn(), editReply: async (_id, text) => { replies.push(text); } });
            return Object.assign(d, {
                records,
                collect: () => d.drain((event, id) => apply({ ...event, medication_ids: ['med-a'] }, id)),
                move: async () => {
                    d.use();
                    await createMedicationsDomain({ records, now: () => (SLOT - HOUR) * 1000, timeZone: 'UTC' }).update('med-a', daily('02:00'));
                    expect(await d.sync.flushConfirmed(ctx)).toBe(true);
                },
                state: async () => {
                    d.use();
                    const intake = createIntakeDomain({ records, now, timeZone: 'UTC' });
                    const rows = await intake.occurrences({ fromMs: SLOT * 1000, toMs: now() });
                    const [med] = await records.list('medication');
                    return { doses: await Promise.all(rows.map(async (r) => [new Date(r.occId.split('-').pop() * 1000).toISOString().slice(11, 16), (await intake.getIntake(r.occId)).status])), stock: med.inventory_count };
                },
            });
        };
        // The next answer to a pull is held back; its content is from before the call that follows.
        const holdNextPull = () => {
            const good = server.fetch;
            let release;
            const answered = new Promise((resolve) => {
                server.fetch = async (url, init) => {
                    const res = await good(url, init);
                    if (release || !String(url).includes('/api/sync/ops') || init?.method === 'POST') return res;
                    const held = new Promise((go) => { release = go; });
                    resolve();
                    await held;
                    return res;
                };
            });
            vi.stubGlobal('fetch', server.fetch);
            return { answered, release: () => release() };
        };
        const setUp = async () => {
            replies = [];
            await accountWithKey();
            const peer = await page();
            await peer.pull();
            await peer.records.put('ledgercut', { recordId: 'ledgercut', clientTs: 0, deleted: false, at: new Date((SLOT - 24 * HOUR) * 1000).toISOString() });
            await peer.records.put('medication', { recordId: 'med-a', clientTs: 1, deleted: false, ...daily('00:00') });
            expect(await peer.sync.flushConfirmed(ctx)).toBe(true);
            const a = await page();
            await a.pull();
            expect(await a.state()).toEqual({ doses: [['00:00', 'PENDING']], stock: 30 });
            return { peer, a };
        };
        // Who collects: the page itself, after Try again, after a restart, a second tab.
        const callers = {
            poll: async (a) => a,
            'Try again': async (a) => { await stop(a); mailbox.uploads = true; expect(await a.sync.retryStoppedSync(ctx)).toMatchObject({ wedged: false }); return a; },
            restart: async (a) => page(a.idb),
            'a second tab': async (a) => { const tab = await page(a.idb); await tab.pull(); return tab; },
        };
        const stop = async (d) => {
            d.use();
            mailbox.uploads = false;
            mailbox.refusal = 413;
            await writeWeights(d, 1);
            for (let i = 0; i < 3; i += 1) await d.sync.flushConfirmed(ctx);
        };
        const collected = async (...devices) => {
            expect([mailbox.waiting.length, replies]).toEqual([0, ['⚠️ Not recorded. This reminder no longer matches your schedule. Check your log in the app.']]);
            for (const d of devices) { await d.pull(); expect(await d.state()).toEqual(OPEN_AT_TWO); }
        };

        it.each(Object.keys(callers))('%s: a pull that fails applies and acks nothing; the next round answers out of date and logs nothing', async (who) => {
            const { peer, a } = await setUp();
            const d = await callers[who](a);
            await peer.move();
            server.opsDown = true;
            expect(await d.collect()).toEqual({ applied: 0, failed: 0, stalled: true });
            expect([mailbox.waiting.length, replies, await d.state()]).toEqual([1, [], { doses: [['00:00', 'PENDING']], stock: 30 }]);
            server.opsDown = false;
            expect(await d.collect()).toEqual({ applied: 1, failed: 0 });
            await collected(d, peer);
        });

        it.each(Object.keys(callers))('%s: waits for a delayed pull, and does not take one asked before the move for its own', async (who) => {
            const { peer, a } = await setUp();
            const d = await callers[who](a);
            const early = holdNextPull();
            d.use();
            const running = d.sync.requestDrain(ctx);
            await early.answered;
            await peer.move();
            const own = holdNextPull();
            const collecting = d.collect();
            early.release();
            await own.answered;
            expect([mailbox.waiting.length, replies]).toEqual([1, []]);
            own.release();
            await running;
            expect(await collecting).toEqual({ applied: 1, failed: 0 });
            await collected(d, peer);
        });

        it('a pull asked earlier that ends after the own one does not hold the tap back', async () => {
            const { peer, a } = await setUp();
            await peer.move();
            a.use();
            const early = holdNextPull(); // the write meets the move, so its flush pulls
            const written = a.records.put('note', { recordId: 'n', clientTs: 2, deleted: false, content: 'x' });
            await early.answered;
            const collecting = a.collect();
            await vi.waitFor(async () => expect((await a.records.list('medication'))[0].schedule).toContain('02:00'));
            await new Promise((r) => setTimeout(r, 100)); // the own pull has ended
            early.release();
            await written;
            expect(await collecting).toEqual({ applied: 1, failed: 0 });
            await collected(a, peer);
        });

        it('pulls once for several taps, and not at all for an empty mailbox or messages it cannot open', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const { a } = await setUp();
            const pulls = () => server.requests.filter((r) => /GET .*ops/.test(r)).length;
            const apply = vi.fn(async () => {});
            const [tap] = mailbox.waiting;
            for (const [waiting, applied, pulled] of [[[tap, { ...tap, id: 42 }, { ...tap, id: 43 }], 3, 1], [[], 0, 0], [[{ ...tap, ct: btoa('sealed to another key') }], 0, 0]]) {
                mailbox.waiting = waiting;
                const before = pulls();
                expect((await a.drain(apply)).applied).toBe(applied);
                expect(pulls() - before).toBe(pulled);
            }
        });

        // Straight into the device's sync_meta; a function gets what is stored now.
        const mark = async (d, marks) => {
            const db = await new Promise((resolve) => { const r = d.idb.open('medtracker-cloud'); r.onsuccess = () => resolve(r.result); });
            const tx = db.transaction('sync_meta', 'readwrite');
            const store = tx.objectStore('sync_meta');
            const [gen, cursor] = await Promise.all(['syncGen', 'localLastSeq'].map((key) => new Promise((resolve) => { const r = store.get(key); r.onsuccess = () => resolve(r.result); })));
            for (const [key, value] of Object.entries(typeof marks === 'function' ? marks({ gen: gen ?? 0, cursor }) : marks)) store.put(value, key);
            await new Promise((resolve) => { tx.oncomplete = resolve; });
            db.close();
        };

        // bd med-pzc6: syncing goes on beside a refused restore, so the account's state can be pulled.
        const refusedUpload = { importRejected: true, snapshotError: { status: 413, at: 1 }, importGen: 'g2', importHonest: 'g2' };
        it('beside a restore the server refused: pulls first, and answers out of date', async () => {
            const { peer, a } = await setUp();
            await mark(a, refusedUpload);
            await peer.move();
            expect(await a.collect()).toEqual({ applied: 1, failed: 0 });
            await collected(a, peer);
        });

        it('that pull pauses syncing over the refused restore: the tap stays in the mailbox, and is not fetched again', async () => {
            const { uploadStore } = await import('./helpers/two-devices.js');
            const { peer, a } = await setUp();
            await mark(a, refusedUpload);
            await peer.move();
            peer.use();
            await uploadStore(peer.sync, ctx);
            const untouched = async () => expect([mailbox.waiting.length, replies, await a.state()]).toEqual([1, [], { doses: [['00:00', 'PENDING']], stock: 30 }]);
            expect(await a.collect()).toEqual({ applied: 0, failed: 0, stalled: true });
            await untouched();
            const good = server.fetch;
            const asked = [];
            server.fetch = async (url, init) => { asked.push(String(url)); return good(url, init); };
            vi.stubGlobal('fetch', server.fetch);
            expect(await a.collect()).toEqual({ applied: 0, failed: 0, wedged: true });
            expect(asked).toEqual([]);
            await untouched();
        });

        it('another tab pauses syncing over a refused restore while the mailbox is read: the tap stays there', async () => {
            const { a } = await setUp();
            await mark(a, { ...refusedUpload, forceSnapshotPending: true });
            const good = server.fetch;
            server.fetch = async (url, init) => {
                if (new URL(String(url), 'https://x.test').pathname === '/api/inbox') await mark(a, (at) => ({ restoreBlocked: at, syncWedged: true }));
                return good(url, init);
            };
            vi.stubGlobal('fetch', server.fetch);
            expect(await a.collect()).toEqual({ applied: 0, failed: 0, stalled: true });
            expect([mailbox.waiting.length, replies, await a.state()]).toEqual([1, [], { doses: [['00:00', 'PENDING']], stock: 30 }]);
        });

        it('another tab pauses syncing over a refused restore between two messages: the second stays in the mailbox', async () => {
            const { a } = await setUp();
            await mark(a, { ...refusedUpload, forceSnapshotPending: true });
            mailbox.waiting.push({ ...mailbox.waiting[0], id: 42 });
            const good = server.fetch;
            server.fetch = async (url, init) => {
                const res = await good(url, init);
                if (/\/api\/inbox\/41$/.test(String(url))) await mark(a, (at) => ({ restoreBlocked: at, syncWedged: true }));
                return res;
            };
            vi.stubGlobal('fetch', server.fetch);
            const apply = vi.fn(async () => {});
            expect(await a.drain(apply)).toEqual({ applied: 1, failed: 0, stalled: true });
            expect([apply.mock.calls.map(([, id]) => id), mailbox.waiting.map((e) => e.id)]).toEqual([[41], [42]]);
        });

        // This store is to replace the account's, and may never finish a pull: no waiting for one.
        const refusedByOlder = { forceSnapshotPending: true, integrityErrors: 1, importRejected: true, importGen: 'g2' };
        const waiting = { forceSnapshotPending: true, importGen: 'g2', importHonest: 'g2' };
        it.each([
            ['refused, by an older build, on an incomplete store', refusedByOlder],
            ['refused, by this build', { ...refusedByOlder, importHonest: 'g2' }],
            ['waiting', waiting],
            ['waiting, over a saved state that is gone', { ...waiting, importSent: 0 }],
        ])('a restore the server does not have (%s): the tap is applied without a pull', async (_what, marks) => {
            const { a } = await setUp();
            await mark(a, marks);
            server.requests.length = 0;
            expect(await a.collect()).toEqual({ applied: 1, failed: 0 });
            expect(server.requests.some((r) => /GET .*ops/.test(r))).toBe(false);
            expect([mailbox.waiting.length, await a.state()]).toEqual([0, { doses: [['00:00', 'TAKEN']], stock: 29 }]);
        });
    });

    it.each([['right', 0], ['an hour fast', 3600_000]])('a key that waited on one device loses to the one in use since (its clock is %s)', async (_what, fast) => {
        const now = vi.spyOn(Date, 'now');
        let time = Date.parse('2026-12-01T08:00:00Z');
        const answer = server.fetch;
        server.fetch = async (...args) => {
            const res = await answer(...args);
            res.headers.set('Date', new Date(time).toUTCString());
            return res;
        };
        now.mockImplementation(() => time + fast);
        const a = await open();
        await a.pull();
        mailbox.uploads = false;
        await a.ensure();
        mailbox.uploads = true;
        time += 60_000;
        now.mockImplementation(() => time);
        const b = await open();
        await b.pull();
        await b.ensure();
        const inUse = await b.key();
        time += 60_000;
        now.mockImplementation(() => time + fast);
        await a.pull();
        await a.ensure();
        expect([await a.key(), mailbox.publicKey]).toEqual([inUse, await publicOf(inUse)]);
    });
});

describe('inbox.js — mailbox transport', () => {
    const ctx = { accountId: VECTOR.account_id };
    const privRaw = fromBase64(VECTOR.recipient_private_b64);

    // The vault stores PKCS#8; the Go vector carries a raw scalar.
    async function vaultPrivateKey() {
        const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
        return rawX25519PrivateToPkcs8(privRaw);
    }

    it('lists and opens the events the Go server sealed', async () => {
        const priv = await vaultPrivateKey();
        const fetchImpl = vi.fn(async () => okJson({
            events: [{ id: 7, created_at_unix: 1767225600, ct: VECTOR.sealed_b64 }],
        }));

        const events = await listInboxEvents(ctx, priv, { fetchImpl });

        expect(events).toHaveLength(1);
        expect(events[0].id).toBe(7);
        expect(events[0].event).toEqual(JSON.parse(VECTOR.plaintext));
    });

    // med-3q8.3: an un-openable seal is reported PER EVENT and never thrown out
    // of the page. It used to throw, which killed the whole drain before it
    // reached the events it could apply — every later Telegram command then sat
    // at "⏳ Queued" forever. It is still never silently dropped (the caller
    // leaves it queued, so a device holding the matching key can drain it).
    it('reports an event it cannot open without dropping it or aborting the page', async () => {
        const priv = await vaultPrivateKey();
        const tampered = fromBase64(VECTOR.sealed_b64);
        tampered[tampered.length - 1] ^= 0x01;
        const fetchImpl = vi.fn(async () => okJson({
            events: [
                { id: 1, created_at_unix: 1, ct: toBase64(tampered) },
                { id: 2, created_at_unix: 2, ct: VECTOR.sealed_b64 },
            ],
        }));

        const events = await listInboxEvents(ctx, priv, { fetchImpl });

        expect(events).toHaveLength(2);
        expect(events[0]).toMatchObject({ id: 1 });
        expect(events[0].error).toBeInstanceOf(Error);
        expect(events[0].event).toBeUndefined();
        // The good event behind it still came back opened.
        expect(events[1].event).toEqual(JSON.parse(VECTOR.plaintext));
    });

    it('an empty mailbox is not an error', async () => {
        const priv = await vaultPrivateKey();
        const fetchImpl = vi.fn(async () => okJson({}));
        await expect(listInboxEvents(ctx, priv, { fetchImpl })).resolves.toEqual([]);
    });

    it('ack DELETEs the event by id and surfaces a failed ack', async () => {
        const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 }));
        await ackInboxEvent(7, { fetchImpl });
        const [url, opts] = fetchImpl.mock.calls[0];
        expect(url).toBe('/api/inbox/7');
        expect(opts.method).toBe('DELETE');
        // med-2yl: every mailbox call carries a deadline, in the ordinary
        // options object the real fetch takes.
        expect(opts.signal).toBeInstanceOf(AbortSignal);

        const failing = vi.fn(async () => ({ ok: false, status: 500 }));
        await expect(ackInboxEvent(7, { fetchImpl: failing })).rejects.toThrow(/could not ack/);
    });

    // bd med-w6gx.62. The bodies are what internal/cloudserver TestInbox_Claim pins.
    it('claim POSTs one holder per page load and returns the state the server names', async () => {
        const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ state: 'mine' }) }));
        expect(await claimInboxEvent(7, { fetchImpl })).toBe('mine');
        expect(await claimInboxEvent(7, { fetchImpl, closed: true })).toBe('mine');
        const [[url, opts], [, second]] = fetchImpl.mock.calls;
        expect([url, opts.method]).toEqual(['/api/inbox/7/claim', 'POST']);
        expect(opts.signal).toBeInstanceOf(AbortSignal);
        const { holder, ...rest } = JSON.parse(opts.body);
        expect(holder).toMatch(/^[\w-]{20,64}$/);
        expect(rest).toEqual({});
        expect(JSON.parse(second.body)).toEqual({ holder, closed: true });

        const answer = (status, json, version = async () => ({ build_id: 'dev' })) => claimInboxEvent(7, {
            fetchImpl: async (u) => (u === '/api/version' ? { ok: true, status: 200, json: version } : { ok: status < 300, status, json }),
        });
        const notJSON = async () => { throw new SyntaxError('not json'); };
        expect(await answer(409, async () => ({ state: 'held' }))).toBe('held');
        expect(await answer(410, async () => ({ state: 'abandoned' }))).toBe('abandoned');
        expect(await answer(404, async () => ({ state: 'gone' }))).toBe('gone');
        expect(await answer(404, notJSON)).toBe('unsupported'); // a server without the route
        expect(await answer(405, notJSON)).toBe('unsupported');
        // The proxy's 404: a 200 for the version that is not our own JSON does not count.
        await expect(answer(404, notJSON, notJSON)).rejects.toThrow(/could not claim/);
        await expect(answer(404, notJSON, async () => ({ error: 'x' }))).rejects.toThrow(/could not claim/);
        await expect(answer(502, notJSON)).rejects.toThrow(/could not claim/);
        await expect(answer(200, notJSON)).rejects.toThrow(/could not claim/);
    });

    it('trusts a claim for as long as the server keeps it', () => {
        const go = fs.readFileSync(path.resolve(REPO_ROOT, 'internal/cloudserver/inbox.go'), 'utf-8');
        expect(Number(go.match(/inboxClaimTTL = (\d+) \* time\.Second/)[1]) * 1000).toBe(INBOX_CLAIM_TTL_MS);
    });
});

// bd med-76c.2 part 2 — the drain. These pin the four binding rules from
// docs/cloud-mode.md → "Drain protocol"; each one is a correctness rule whose
// violation loses or duplicates something the user actually tapped.
describe('inbox.js — drainInbox', () => {
    const ctx = { accountId: VECTOR.account_id };

    // The vault holds the private key; the mailbox returns Go-sealed bytes.
    async function seededRecords() {
        const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
        const priv = await rawX25519PrivateToPkcs8(fromBase64(VECTOR.recipient_private_b64));
        return fakeRecords({ inboxkey: [{ recordId: 'inboxkey', deleted: false, privateKey: toBase64(priv) }] });
    }

    // events: [{id, ct}] → a fetch stub serving GET /api/inbox then DELETEs.
    function mailbox(events) {
        const deleted = [];
        const fetchImpl = vi.fn(async (url, opts) => {
            if (opts && opts.method === 'DELETE') {
                deleted.push(Number(url.split('/').pop()));
                return { ok: true, status: 204 };
            }
            return okJson({ events });
        });
        return { fetchImpl, deleted };
    }

    it('applies an event, then acks it only after the flush barrier confirms', async () => {
        const records = await seededRecords();
        const { fetchImpl, deleted } = mailbox([{ id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);
        const order = [];
        const apply = vi.fn(async () => { order.push('apply'); });
        const flush = vi.fn(async () => { order.push('flush'); return true; });

        const res = await drainInbox(ctx, { apply, records, fetchImpl, flush });

        expect(res).toEqual({ applied: 1, failed: 0 });
        // The mailbox event id rides along so appliers can derive a deterministic
        // record id from it (drain rule 2).
        expect(apply).toHaveBeenCalledWith(JSON.parse(VECTOR.plaintext), 7);
        expect(deleted).toEqual([7]);
        // Rule 1: apply → flush → ack. Never ack ahead of the barrier.
        expect(order).toEqual(['apply', 'flush']);
    });

    // Rule 1, the failure that this whole design exists to prevent: an event
    // marked processed whose write never reached the vault.
    it('does NOT ack when the flush is unconfirmed', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const records = await seededRecords();
        const { fetchImpl, deleted } = mailbox([{ id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);

        const res = await drainInbox(ctx, {
            apply: vi.fn(async () => {}), records, fetchImpl, flush: async () => false,
        });

        // A leading flush-false aborts the drain and flags stalled (med-eas.51).
        expect(res).toEqual({ applied: 0, failed: 1, stalled: true });
        expect(deleted).toEqual([]); // still queued for the next drain
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('does NOT ack when apply throws, and keeps draining the other events', async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const records = await seededRecords();
        const { fetchImpl, deleted } = mailbox([
            { id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 },
            { id: 8, created_at_unix: 1, ct: VECTOR.sealed_b64 },
        ]);
        const apply = vi.fn()
            .mockImplementationOnce(async () => { throw new Error('vault write failed'); })
            .mockImplementationOnce(async () => {});

        const res = await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => true });

        expect(res).toEqual({ applied: 1, failed: 1 });
        expect(deleted).toEqual([8]); // 7 stays queued; one bad event strands nothing else
        expect(err).toHaveBeenCalled();
        err.mockRestore();
    });

    // bd med-w6gx.62: a tap passes a message another page works on (inbox-apply
    // has every kind). The barrier holds for it as for any other event, and the
    // pass still counts the seals this device can't open.
    it('a tap behind a held message is acked only once its write is flushed', async () => {
        const records = await seededRecords();
        const { fetchImpl, deleted } = mailbox([
            { id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 },
            { id: 8, created_at_unix: 1, ct: VECTOR.sealed_b64 },
            { id: 9, created_at_unix: 1, ct: VECTOR.sealed_b64 },
            { id: 10, created_at_unix: 1, ct: 'AAAA' },
        ]);
        const apply = vi.fn(async (_event, id) => { if (id === 8) throw inboxHeldError(); });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const answers = [true, false];

        expect(await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => answers.shift() })).toEqual({ applied: 1, failed: 2, unopenable: 1, held: true });
        expect(apply.mock.calls.map(([, id]) => id)).toEqual([7, 8, 9]);
        expect(deleted).toEqual([7]);
        expect(getUnopenableIds()).toEqual([10]);
    });

    // Rule 4: apply in SERVER-timestamp order, not mailbox arrival order. Event
    // id 1 arrives first but was tapped LATER, so it must be applied second —
    // otherwise a Snooze tapped at 09:00 would overwrite a Confirm tapped 09:10.
    it('applies events in sealed server-timestamp order, not arrival order', async () => {
        const records = await seededRecords();
        const later = JSON.parse(VECTOR.plaintext);
        const earlier = JSON.parse(VECTOR.plaintext_earlier);
        expect(earlier.at_unix).toBeLessThan(later.at_unix);

        const { fetchImpl, deleted } = mailbox([
            { id: 1, created_at_unix: 1, ct: VECTOR.sealed_b64 },          // later tap, arrived first
            { id: 2, created_at_unix: 2, ct: VECTOR.sealed_earlier_b64 },  // earlier tap, arrived second
        ]);
        const seen = [];
        const res = await drainInbox(ctx, {
            apply: async (e) => { seen.push(e.at_unix); }, records, fetchImpl, flush: async () => true,
        });

        expect(res).toEqual({ applied: 2, failed: 0 });
        expect(seen).toEqual([earlier.at_unix, later.at_unix]);
        expect(deleted).toEqual([2, 1]);
    });

    // med-eas.51: when sync is wedged flushConfirmed can never resolve true, so
    // no event could ever ack. The drain must NOT even fetch — re-pulling a
    // ~160MB backlog every poll is the self-DoS this guard stops.
    it('pauses with ZERO GET /api/inbox fetches when sync is wedged', async () => {
        const records = await seededRecords();
        const { fetchImpl } = mailbox([{ id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);
        const apply = vi.fn();

        const res = await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => true, wedged: async () => true });

        expect(res).toEqual({ applied: 0, failed: 0, wedged: true });
        expect(apply).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled(); // not even the GET
    });

    // med-eas.51: a LEADING flush-false means sync can't confirm anything —
    // abort the whole drain instead of apply+failing every remaining event.
    it('aborts after the first flush-false, applying only the first event and acking none', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const records = await seededRecords();
        const { fetchImpl, deleted } = mailbox([
            { id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 },
            { id: 8, created_at_unix: 2, ct: VECTOR.sealed_b64 },
        ]);
        const apply = vi.fn(async () => {});

        const res = await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => false });

        expect(res).toEqual({ applied: 0, failed: 1, stalled: true });
        expect(apply).toHaveBeenCalledTimes(1); // event 8 never applied — we bailed
        expect(deleted).toEqual([]); // nothing acked
        warn.mockRestore();
    });

    // med-3q8.3, the reported bug: one permanently un-openable seal (e.g. sealed
    // to an inbox public key a concurrent device's LWW PUT superseded) used to
    // throw out of listInboxEvents and abort the whole drain, so every Telegram
    // command queued behind it stayed "⏳ Queued" while the app was open.
    it('skips an un-openable event and still applies + acks the ones behind it', async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const records = await seededRecords();
        const tampered = fromBase64(VECTOR.sealed_b64);
        tampered[tampered.length - 1] ^= 0x01;
        const { fetchImpl, deleted } = mailbox([
            { id: 7, created_at_unix: 1, ct: toBase64(tampered) },
            { id: 8, created_at_unix: 2, ct: VECTOR.sealed_b64 },
        ]);
        const apply = vi.fn(async () => {});

        const res = await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => true });

        expect(res).toEqual({ applied: 1, failed: 1, unopenable: 1 });
        expect(apply).toHaveBeenCalledTimes(1);
        expect(deleted).toEqual([8]); // the good one acked, the poison one kept queued
        err.mockRestore();
    });

    // med-0tp: the last drain's un-openable seal count is surfaced in Settings
    // (above the reset escape hatch) so a "Queued" command stuck on a
    // superseded device key is visible instead of silent.
    describe('un-openable count for Settings', () => {
        async function poisonMailbox() {
            const records = await seededRecords();
            const tampered = fromBase64(VECTOR.sealed_b64);
            tampered[tampered.length - 1] ^= 0x01;
            return { records, ...mailbox([{ id: 70, created_at_unix: 1, ct: toBase64(tampered) }]) };
        }

        it('records the un-openable count from a completed drain', async () => {
            const err = vi.spyOn(console, 'error').mockImplementation(() => {});
            const { records, fetchImpl } = await poisonMailbox();
            const res = await drainInbox(ctx, { apply: vi.fn(), records, fetchImpl, flush: async () => true });
            expect(res.unopenable).toBe(1);
            expect(getUnopenableIds()).toEqual([70]);
            err.mockRestore();
        });

        it('resets to 0 on an empty mailbox', async () => {
            const err = vi.spyOn(console, 'error').mockImplementation(() => {});
            const poisoned = await poisonMailbox();
            await drainInbox(ctx, { apply: vi.fn(), records: poisoned.records, fetchImpl: poisoned.fetchImpl, flush: async () => true });
            expect(getUnopenableIds()).toEqual([70]);
            const { fetchImpl } = mailbox([]);
            const res = await drainInbox(ctx, { apply: vi.fn(), records: await seededRecords(), fetchImpl, flush: async () => true });
            expect(res).toEqual({ applied: 0, failed: 0 });
            expect(getUnopenableIds()).toEqual([]);
            err.mockRestore();
        });

        it('leaves the count untouched when the drain never lists (wedged)', async () => {
            const err = vi.spyOn(console, 'error').mockImplementation(() => {});
            const poisoned = await poisonMailbox();
            await drainInbox(ctx, { apply: vi.fn(), records: poisoned.records, fetchImpl: poisoned.fetchImpl, flush: async () => true });
            expect(getUnopenableIds()).toEqual([70]);
            const { fetchImpl } = mailbox([]);
            const res = await drainInbox(ctx, { apply: vi.fn(), records: await seededRecords(), fetchImpl, flush: async () => true, wedged: async () => true });
            expect(res.wedged).toBe(true);
            expect(getUnopenableIds()).toEqual([70]); // unknown, not none
            err.mockRestore();
        });

        it('follows the listing on a leading stall too', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const err = vi.spyOn(console, 'error').mockImplementation(() => {});
            const poisoned = await poisonMailbox();
            await drainInbox(ctx, { apply: vi.fn(), records: poisoned.records, fetchImpl: poisoned.fetchImpl, flush: async () => true });
            expect(getUnopenableIds()).toEqual([70]);
            // A good event whose flush never confirms aborts the drain; the
            // listing already said that 70 is gone and 71 can't be opened.
            const { fetchImpl } = mailbox([{ id: 8, created_at_unix: 2, ct: VECTOR.sealed_b64 }, { id: 71,created_at_unix: 2, ct: 'AAAA' }]);
            const res = await drainInbox(ctx, { apply: vi.fn(async () => {}), records: await seededRecords(), fetchImpl, flush: async () => false });
            expect(res.stalled).toBe(true);
            expect(getUnopenableIds()).toEqual([71]);
            warn.mockRestore();
            err.mockRestore();
        });

        // bd med-rxhu: Settings deletes the messages it counted, one by one.
        const unopenable = (...ids) => ids.map((id) => ({ id, created_at_unix: 1, ct: 'AAAA' }));
        const drained = async (fetchImpl) => drainInbox(ctx, { apply: vi.fn(), records: await seededRecords(), fetchImpl, flush: async () => true });

        it('deletes only the given messages this device still cannot open', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            await drained(mailbox(unopenable(20, 21, 22, 23)).fetchImpl);
            const records = await seededRecords();
            const { fetchImpl, deleted } = mailbox(unopenable(21, 22, 23)); // 20 was handled by another device
            await expect(deleteUnopenable(ctx, [20, 21, 22], { records, fetchImpl })).resolves.toBe(2);
            expect(deleted).toEqual([21, 22]);
            expect(getUnopenableIds()).toEqual([23]);
        });

        // The key for 41 arrives while the dialog is open, and a drain is saving 41 when Delete is pressed.
        it('never deletes a message this device can open now, nor during the drain that applies it', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            await drained(mailbox(unopenable(41, 42)).fetchImpl);
            expect(getUnopenableIds()).toEqual([41, 42]);
            const records = await seededRecords();
            const { fetchImpl, deleted } = mailbox([{ id: 41, created_at_unix: 1, ct: VECTOR.sealed_b64 }, ...unopenable(42)]);
            // Before any drain has seen the new key:
            await expect(deleteUnopenable(ctx, [41], { records, fetchImpl })).resolves.toBe(0);
            let saved;
            const drain = drainInbox(ctx, { apply: () => new Promise((resolve) => { saved = resolve; }), records, fetchImpl, flush: async () => false });
            await vi.waitFor(() => expect(saved).toBeTypeOf('function'));
            expect(getUnopenableIds()).toEqual([42]);
            const removal = deleteUnopenable(ctx, [41, 42], { records, fetchImpl });
            await new Promise((resolve) => { setTimeout(resolve, 20); });
            expect(deleted).toEqual([]); // it waits for the drain
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            saved();
            await drain; // its flush failed: 41 has to be there for the next one
            await expect(removal).resolves.toBe(1);
            expect(deleted).toEqual([42]);
        });

        const oldKeyRecords = async () => {
            const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
            return fakeRecords({ inboxkey: [{ recordId: 'inboxkey', deleted: false, privateKey: toBase64(await rawX25519PrivateToPkcs8(new Uint8Array(32).fill(9))) }] });
        };

        it('keeps a message whose key arrives while the delete is listing; no drain runs meanwhile', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const records = await oldKeyRecords();
            const { fetchImpl, deleted } = mailbox([{ id: 61, created_at_unix: 1, ct: VECTOR.sealed_b64 }, ...unopenable(62)]);
            await drainInbox(ctx, { apply: vi.fn(), records, fetchImpl, flush: async () => true });
            expect(getUnopenableIds()).toEqual([61, 62]);

            let answer;
            const slow = vi.fn(async (url, opts) => {
                if (url === '/api/inbox') await new Promise((resolve) => { answer = resolve; });
                return fetchImpl(url, opts);
            });
            const removal = deleteUnopenable(ctx, [61, 62], { records, fetchImpl: slow });
            await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
            const [arrived] = await (await seededRecords()).list('inboxkey');
            await records.put('inboxkey', arrived);
            expect(await drainInbox(ctx, { apply: vi.fn(), records, fetchImpl, flush: async () => true })).toMatchObject({ skipped: true });
            answer();
            await expect(removal).resolves.toBe(1);
            expect(deleted).toEqual([62]);
            expect(getUnopenableIds()).toEqual([]);
        });

        it('names a message again that it could open once, when the key was replaced since', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const { fetchImpl } = mailbox([{ id: 63, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);
            await drainInbox(ctx, { apply: vi.fn(), records: await seededRecords(), fetchImpl, flush: async () => false });
            expect(getUnopenableIds()).toEqual([]);
            await drainInbox(ctx, { apply: vi.fn(), records: await oldKeyRecords(), fetchImpl, flush: async () => true });
            expect(getUnopenableIds()).toEqual([63]);
        });

        it('throws when the server does not delete one, and keeps what is left', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const box = mailbox(unopenable(31, 32));
            const fetchImpl = vi.fn(async (url, opts) => (url.endsWith('/32') ? { ok: false, status: 500 } : box.fetchImpl(url, opts)));
            await expect(deleteUnopenable(ctx, [31, 32], { records: await seededRecords(), fetchImpl })).rejects.toThrow(/500/);
            expect(getUnopenableIds()).toEqual([32]);
        });

        it('says so on document when the list changes, and only then', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            await drained(mailbox([]).fetchImpl);
            const target = new EventTarget();
            const heard = vi.fn();
            target.addEventListener(INBOX_UNOPENABLE, heard);
            vi.stubGlobal('document', target);
            try {
                const { fetchImpl } = mailbox(unopenable(51));
                await drained(fetchImpl);
                await drained(fetchImpl);
                expect(heard).toHaveBeenCalledTimes(1);
                await drained(mailbox([]).fetchImpl);
                expect(heard).toHaveBeenCalledTimes(2);
            } finally { vi.unstubAllGlobals(); }
        });
    });

    // bd med-rxhu, on the real store and applier: "Reset local sync" leaves the
    // mailbox alone, and a reset in the middle of a drain does not ack a message
    // whose record it wiped (with nothing pending a flush says true).
    describe('Reset local sync and the waiting messages', () => {
        const SLOT = 1767225600; // the slot of the vector's Confirm tap
        const slotIso = new Date(SLOT * 1000).toISOString();
        let vaultCtx;
        let server;
        const taken = async () => (await recordsPort(vaultCtx).list('intake')).filter((r) => r.status === 'TAKEN');
        const drain = (after = async () => {}) => {
            const apply = createInboxApplier(vaultCtx, { now: () => (SLOT + 3600) * 1000, rearmRefire: vi.fn(), cancelRefire: vi.fn() });
            return drainInbox(vaultCtx, { apply: async (event, id) => { await apply({ ...event, medication_ids: ['med-a'] }, id); await after(); } });
        };
        const otherTabReset = async () => {
            const db = await openDb();
            const tx = db.transaction(['records', 'pending', 'sync_meta'], 'readwrite');
            for (const store of ['records', 'pending', 'sync_meta']) tx.objectStore(store).clear();
            tx.objectStore('sync_meta').put(crypto.randomUUID(), 'syncGen');
            await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
            db.close();
        };

        beforeEach(async () => {
            await new Promise((resolve, reject) => {
                const req = indexedDB.deleteDatabase('medtracker-cloud');
                req.onsuccess = resolve;
                req.onerror = () => reject(req.error);
            });
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            server = { ops: [], inbox: [{ id: 41, created_at_unix: 1, ct: VECTOR.sealed_b64 }], takesOps: true };
            Object.assign(server, { script: [], replies: [], onReply: async () => {}, hangs: '', hung: 0, claim: { holder: null, closed: false }, claimExpired: false });
            vi.stubGlobal('fetch', vi.fn(async (input, { method = 'GET', body, signal } = {}) => {
                const url = new URL(String(input), 'https://x.test');
                const json = (value) => new Response(JSON.stringify(value), { status: 200 });
                if (url.pathname === server.hangs) {
                    server.hung++;
                    return new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); });
                }
                if (url.pathname.endsWith('/claim')) { // ClaimInboxEvent (cloudstore); `claimExpired` stands for its clock
                    const { holder, closed = false } = JSON.parse(body);
                    const { claim } = server;
                    const mine = claim.holder === holder;
                    if (mine || (!closed && (!claim.holder || (server.claimExpired && !claim.closed)))) {
                        server.claim = { holder, closed: closed || (mine && claim.closed) };
                        server.claimExpired = false;
                        return json({ state: 'mine' });
                    }
                    return server.claimExpired && claim.closed && !closed
                        ? new Response('{"state":"abandoned"}', { status: 410 }) : new Response('{"state":"held"}', { status: 409 });
                }
                if (url.pathname === '/api/telegram/reply-edit') {
                    await server.onReply();
                    server.replies.push(JSON.parse(body).text);
                }
                if (body && Array.isArray(JSON.parse(body).messages)) {
                    let next = server.script.shift();
                    while (typeof next === 'function') { await next(); next = server.script.shift(); }
                    return json({ choices: [{ message: { role: 'assistant', ...next } }] });
                }
                if (url.pathname === '/api/sync/snapshot') return new Response(null, { status: 204 });
                if (url.pathname === '/api/sync/ops' && method === 'POST') {
                    if (!server.takesOps) return new Response('', { status: server.refusal || 503 });
                    return json({ assigned: JSON.parse(body).ops.map((op) => server.ops.push({ ...op, seq: server.ops.length + 1 })) });
                }
                if (url.pathname === '/api/sync/ops') return json({ ops: server.ops.filter((op) => op.seq > Number(url.searchParams.get('since'))), next: false });
                if (url.pathname === '/api/inbox') return json({ events: server.inbox });
                if (url.pathname.startsWith('/api/inbox/') && method === 'DELETE') {
                    server.inbox = server.inbox.filter((row) => row.id !== Number(url.pathname.split('/').pop()));
                    return new Response(null, { status: 204 });
                }
                return json({});
            }));
            const { rawX25519PrivateToPkcs8, deriveDataKeys, generateDEK } = await import('../crypto.js');
            vaultCtx = { accountId: VECTOR.account_id, ...(await deriveDataKeys(generateDEK())) };
            await pullOnOpen(vaultCtx);
            const records = recordsPort(vaultCtx);
            await records.put('inboxkey', { recordId: 'inboxkey', clientTs: 1, deleted: false, privateKey: toBase64(await rawX25519PrivateToPkcs8(privRaw())) });
            await records.put('medication', { recordId: 'med-a', clientTs: 1, deleted: false, name: 'Aspirin', dosage: '100mg', schedule: '', inventory_count: 30 });
            await records.put('intake', { recordId: `intake-med-a-${SLOT}`, clientTs: 1, deleted: false, medication_id: 'med-a', scheduled_at: slotIso, status: 'PENDING', taken_at: null, snoozed_until: null, source: 'schedule' });
            await flushConfirmed(vaultCtx);
        });
        const privRaw = () => fromBase64(VECTOR.recipient_private_b64);

        // bd med-ggsf: what Today's note says about doses confirmed in Telegram.
        it('while sync has stopped the tap waits and the dose stays due; after Try again it is logged once', async () => {
            const dose = async () => (await recordsPort(vaultCtx).list('intake')).map((r) => r.status);
            const stock = async () => (await recordsPort(vaultCtx).list('medication'))[0].inventory_count;
            Object.assign(server, { takesOps: false, refusal: 413 });
            await recordsPort(vaultCtx).put('note', { recordId: 'note-1', clientTs: 1, deleted: false, content: 'x' });
            for (let i = 0; i < 3; i += 1) await flushConfirmed(vaultCtx);
            expect(await drain()).toEqual({ applied: 0, failed: 0, wedged: true });
            await pullOnOpen(vaultCtx); // opening the app again does not bring it either
            expect(await drain()).toEqual({ applied: 0, failed: 0, wedged: true });
            expect([await dose(), await stock(), server.inbox.length]).toEqual([['PENDING'], 30, 1]);

            server.takesOps = true;
            expect(await retryStoppedSync(vaultCtx)).toMatchObject({ wedged: false, pendingCount: 0 });
            expect(await drain()).toEqual({ applied: 1, failed: 0 });
            expect(await drain()).toEqual({ applied: 0, failed: 0 });
            expect([await dose(), await stock(), server.inbox.length]).toEqual([['TAKEN'], 29, 0]);
        });

        it('while sync has stopped a Take from a phone notification is logged on this device at once', async () => {
            Object.assign(server, { takesOps: false, refusal: 413 });
            await recordsPort(vaultCtx).put('note', { recordId: 'note-1', clientTs: 1, deleted: false, content: 'x' });
            for (let i = 0; i < 3; i += 1) await flushConfirmed(vaultCtx);
            expect(await drain()).toEqual({ applied: 0, failed: 0, wedged: true });
            const { drainNotificationActions } = await import('../notification-actions.js');
            const ackActions = vi.fn(async () => {});
            const actions = async () => [{ id: 'press-1', action: 'take', slotUnix: SLOT, atUnix: SLOT + 60, medIds: ['med-a'] }];
            await drainNotificationActions(vaultCtx, { local: { actions, ackActions }, now: () => (SLOT + 3600) * 1000 });
            expect(await taken()).toHaveLength(1);
            expect(ackActions).toHaveBeenCalledWith(['press-1']);
            expect(await drain()).toEqual({ applied: 0, failed: 0, wedged: true }); // still stopped
        });

        it('a reset keeps the waiting tap, and the dose is logged once afterwards', async () => {
            await resetLocalSync(vaultCtx);
            expect(server.inbox).toHaveLength(1);
            expect(await drain()).toEqual({ applied: 1, failed: 0 });
            expect(await drain()).toEqual({ applied: 0, failed: 0 });
            expect(await taken()).toHaveLength(1);
            expect((await recordsPort(vaultCtx).list('medication'))[0].inventory_count).toBe(29);
            expect(server.inbox).toEqual([]);
        });

        it.each([
            ['this tab', () => resetLocalSync(vaultCtx)],
            ['another tab', otherTabReset],
        ])('a reset in %s between saving and uploading leaves the tap queued; it is logged once later', async (_name, reset) => {
            server.takesOps = false;
            const report = await drain(async () => {
                expect(await taken()).toHaveLength(1);
                await reset();
                server.takesOps = true;
            });
            expect(report).toEqual({ applied: 0, failed: 1, stalled: true });
            expect(server.inbox).toHaveLength(1);

            await resetLocalSync(vaultCtx); // the reload after a reset: this page's store is the server's again
            expect(await taken()).toHaveLength(0);
            expect(await drain()).toEqual({ applied: 1, failed: 0 });
            expect(await taken()).toHaveLength(1);
            expect((await recordsPort(vaultCtx).list('medication'))[0].inventory_count).toBe(29);
            expect(server.inbox).toEqual([]);
        });

        it.each([
            ['is held', () => inboxHeldError(), { applied: 0, failed: 1, stalled: true, held: true }],
            ['fails', () => new Error('boom'), { applied: 0, failed: 2, stalled: true }],
        ])('a reset while a message %s: the tap behind it is not applied to the wiped store', async (_name, error, report) => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            server.inbox.push({ id: 40, created_at_unix: 1, ct: VECTOR.sealed_earlier_b64 }); // sent earlier, so first
            const apply = vi.fn(async () => {
                await otherTabReset();
                throw error();
            });
            expect(await drainInbox(vaultCtx, { apply })).toEqual(report);
            expect(apply.mock.calls.map(([, id]) => id)).toEqual([40]);
            expect(server.inbox).toHaveLength(2);
        });

        it('a reset whose loading breaks off handles nothing yet; the next drain loads the rest and takes the dose once', async () => {
            const answers = fetch.getMockImplementation();
            fetch.mockImplementation(async (...args) => (String(args[0]).startsWith('/api/sync/ops') ? new Response('', { status: 503 }) : answers(...args)));
            await resetLocalSync(vaultCtx);
            expect(await ensureInboxKey(vaultCtx)).toBeNull();
            fetch.mockClear();
            expect(await drain()).toEqual({ applied: 0, failed: 0, stalled: true });
            expect(fetch.mock.calls.filter(([url]) => !String(url).startsWith('/api/sync/'))).toEqual([]);
            fetch.mockImplementation(answers);
            expect(await drain()).toEqual({ applied: 1, failed: 0 });
            expect((await taken()).map((r) => Date.parse(r.taken_at))).toEqual([SLOT * 1000]); // the tap, an hour before the drain
            expect((await recordsPort(vaultCtx).list('medication'))[0].inventory_count).toBe(29);
            expect(await drain()).toEqual({ applied: 0, failed: 0 });
        });

        // The real assistant loop; `script` holds the model's answers, a function
        // among them runs while the model is thinking.
        describe('a message the assistant works on', () => {
            const DONE = '✅ Done.';
            const UNSURE = 'This may not have been saved. Check the app before you send it again.';
            const HELD = { applied: 0, failed: 0, held: true };
            const save = (content) => ({ content: null, tool_calls: [{ id: 'c', function: { name: 'mcp_call', arguments: JSON.stringify({ operation_id: 'health.notes.create', body: { content }, mode: 'write', intent: 'log it' }) } }] });
            const both = () => [save('one'), save('two'), { content: 'Noted' }];
            const notes = async () => (await recordsPort(vaultCtx).list('note')).map((r) => r.content).sort();
            const read = (script, { minutes = 0, ...ports } = {}) => {
                server.script = script;
                const apply = createInboxApplier(vaultCtx, { now: () => (SLOT + 60 * minutes) * 1000, ...ports });
                return drainInbox(vaultCtx, { apply: (_event, id) => apply({ kind: 'tg_text', text: 'two notes', at_unix: SLOT, reply_message_id: 500 }, id) });
            };

            beforeEach(async () => {
                vi.stubGlobal('document', { querySelector: (q) => (q === 'meta[name="medtracker-trial-ai"]' ? { content: '1' } : null) });
                const records = recordsPort(vaultCtx);
                await records.put('trialconsent', { recordId: 'trialconsent', clientTs: 1, deleted: false, ai: true, voice: null, tg: true, anon: null, updated_at: 1, agreed: { ...TRIALCONSENT_VERSIONS } });
                await records.put('reminderdeliverypref', { recordId: 'reminderdeliverypref', clientTs: 1, deleted: false, delivery: 'telegram', verbosity: 'generic' });
                await flushConfirmed(vaultCtx);
            });

            it.each([
                ['this tab', 'the first save', 1, () => resetLocalSync(vaultCtx)],
                ['this tab', 'both saves', 2, () => resetLocalSync(vaultCtx)],
                ['another tab', 'the first save', 1, otherTabReset],
                ['another tab', 'both saves', 2, otherTabReset],
            ])('a reset in %s after %s: no answer yet, and the next pass saves both once', async (_tab, _when, saves, reset) => {
                const script = both();
                script.splice(saves, 0, async () => {
                    expect(await notes()).toHaveLength(saves);
                    await reset();
                });
                expect(await read(script)).toEqual(HELD);
                expect(server.replies).toEqual([]);
                expect(server.inbox).toHaveLength(1);

                await resetLocalSync(vaultCtx); // as above: the store is the server's again
                expect(await notes()).toEqual([]);
                expect(await read(both())).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(['one', 'two']);
                expect(server.replies).toEqual([DONE]);
                expect(server.inbox).toEqual([]);
            });

            // A reload makes a new page: the claim of the old one has to run out.
            const reloaded = { claim: (id, opts) => claimInboxEvent(id, { ...opts, holder: 'reloaded' }) };
            it.each([
                ['before the first save: the reloaded page runs it all', 0, ['one', 'two'], DONE],
                ['after the first save: the reloaded page says to check', 1, [], UNSURE],
            ])('a reset and a reload %s', async (_when, saves, kept, answer) => {
                const script = both();
                script.splice(saves, 0, () => resetLocalSync(vaultCtx));
                expect(await read(script)).toEqual(HELD);
                expect(await read(both(), reloaded)).toEqual(HELD);
                server.claimExpired = true;
                expect(await read(both(), reloaded)).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(kept);
                expect(server.replies).toEqual([answer]);
            });

            it('a reset while "Done" is on its way: the readings are on the server already', async () => {
                server.onReply = otherTabReset;
                await read(both());
                server.onReply = async () => {};
                await resetLocalSync(vaultCtx);
                expect(await notes()).toEqual(['one', 'two']);
                await read(both(), { minutes: 3 });
                expect(await notes()).toEqual(['one', 'two']);
                expect(server.replies).toEqual([DONE, UNSURE]); // the stored answer was wiped with the reset
                expect(server.inbox).toEqual([]);
            });

            it('an upload that takes only a part, then a reset: never "Done" for the rest', async () => {
                server.takesOps = false;
                expect(await read(both())).toEqual({ applied: 0, failed: 0, stalled: true });
                // The marker sits in an earlier batch than the notes, and only that one lands.
                const marker = (await recordsPort(vaultCtx).list('tgagentrun'))[0];
                expect(marker).toMatchObject({ wrote: true });
                expect(marker.reply).toBeUndefined();
                await resetLocalSync(vaultCtx);
                server.takesOps = true;
                await recordsPort(vaultCtx).put('tgagentrun', marker);
                expect(await read(both(), { minutes: 3 })).toEqual(HELD); // the kept answer is dropped
                expect(await read(both(), { minutes: 3 })).toEqual({ applied: 1, failed: 0 });
                expect(server.replies).toEqual([UNSURE]);
            });

            it('an answer that was stored but not sent does not wait for other uploads', async () => {
                await recordsPort(vaultCtx).put('tgagentrun', { recordId: 'tgtext-41', clientTs: 1, deleted: false, reply: 'Your last weight is 81 kg.', replyScope: '' });
                server.takesOps = false;
                await recordsPort(vaultCtx, undefined, { deferFlush: true }).put('note', { recordId: 'n', clientTs: 1, deleted: false, content: 'x' });
                await read([]);
                expect(server.replies).toEqual(['Your last weight is 81 kg.']);
            });

            it('no "Done" while the readings are not on the server; the next pass uploads them and answers', async () => {
                server.takesOps = false;
                expect(await read(both())).toEqual({ applied: 0, failed: 0, stalled: true });
                expect(server.replies).toEqual([]);
                server.takesOps = true;
                expect(await read(both())).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(['one', 'two']);
                expect(server.replies).toEqual([DONE]);
                expect(server.script).toHaveLength(3);
            });

            it('a save that reached the server before the reset stays, once, and the answer says to check', async () => {
                const script = both();
                script.splice(1, 0, async () => {
                    await flushConfirmed(vaultCtx);
                    await resetLocalSync(vaultCtx);
                });
                expect(await read(script)).toEqual(HELD);
                expect(await notes()).toEqual(['one']);
                expect(await read(both(), { minutes: 3 })).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(['one']);
                expect(server.replies).toEqual([UNSURE]);
                expect(server.script).toHaveLength(3); // the model was not asked again
            });

            it('a reset between the run\'s mark and its first save saves nothing; the next pass saves both once', async () => {
                const port = recordsPort(vaultCtx, undefined, { deferFlush: true });
                let resets = 0;
                const put = async (type, record) => {
                    const row = await port.put(type, record);
                    if (type === 'tgagentrun' && record.wrote && (resets += 1) === 1) await resetLocalSync(vaultCtx);
                    return row;
                };
                expect(await read(both(), { records: { ...port, put }, watch: watchReset })).toEqual(HELD);
                expect(await notes()).toEqual([]);
                expect(await read(both())).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(['one', 'two']);
                expect(server.replies).toEqual([DONE]);
            });

            it('a save that lands in the new store while the reset runs is not saved a second time', async () => {
                const port = recordsPort(vaultCtx, undefined, { deferFlush: true });
                const put = async (type, record) => {
                    if (type === 'note') await resetLocalSync(vaultCtx);
                    return port.put(type, record);
                };
                expect(await read(both(), { records: { ...port, put }, watch: watchReset })).toEqual(HELD);
                expect(await notes()).toEqual(['one']);
                expect(await read(both(), { minutes: 3 })).toEqual({ applied: 1, failed: 0 });
                expect(await notes()).toEqual(['one']);
                expect(server.replies).toEqual([UNSURE]);
            });

            it.each([
                ['the Telegram reply', '/api/telegram/reply-edit', (id, apply) => apply({ kind: 'tg_command', command: 'note', text: '/note dizzy', args: 'dizzy', at_unix: SLOT, reply_message_id: 500 }, id)],
                ['the photo', '/api/telegram/photo', (id, apply) => apply({ kind: 'tg_photo', file_id: 'f', mime: 'image/jpeg', at_unix: SLOT, reply_message_id: 500 }, id)],
            ])('%s never answers: the drain ends at the deadline and frees the mailbox', async (_name, path_, act) => {
                const realTimeout = AbortSignal.timeout.bind(AbortSignal);
                const deadlines = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50));
                server.hangs = path_;
                const apply = createInboxApplier(vaultCtx, { now: () => SLOT * 1000 });
                expect(await drainInbox(vaultCtx, { apply: (_event, id) => act(id, apply) })).toEqual({ applied: 1, failed: 0 });
                expect(server.hung).toBe(1);
                expect(deadlines).toHaveBeenCalledWith(15000);
                expect(await drainInbox(vaultCtx, { apply })).toEqual({ applied: 0, failed: 0 });
            });
        });
    });

    it('is a no-op when this account has no inbox key yet', async () => {
        const records = fakeRecords();
        const fetchImpl = vi.fn();
        const res = await drainInbox(ctx, { apply: vi.fn(), records, fetchImpl, flush: async () => true });
        expect(res).toEqual({ applied: 0, failed: 0 });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    // med-2yl, the reported bug: a mailbox fetch that never settles (a phone
    // handing off networks) used to park the per-account drain lock for the LIFE
    // OF THE PAGE — drainInbox releases it in a `finally` the hung await never
    // reaches — so every later poll tick AND every wake drain silently returned
    // {skipped:true} and "⏳ Queued" only cleared on a reload. The fetches now
    // carry a deadline, so the hung call rejects and the lock frees.
    it('does not strand the drain lock on a mailbox fetch that never settles', async () => {
        // AbortSignal.timeout is scheduled off an internal timer that fake timers
        // cannot advance, so shorten the REAL deadline rather than fake time.
        // restoreMocks (vitest.config.mjs) puts it back before the next test.
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5));

        const records = await seededRecords();
        // Settles only when the deadline aborts it — exactly like a real fetch.
        const hung = vi.fn((url, opts) => new Promise((_, reject) => {
            opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
        }));
        await expect(drainInbox(ctx, {
            apply: vi.fn(), records, fetchImpl: hung, flush: async () => true,
        })).rejects.toThrow(/abort/i);

        // The lock is free again: the next drain really runs (pre-fix this came
        // back {skipped:true}, forever).
        const { fetchImpl, deleted } = mailbox([{ id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);
        const res = await drainInbox(ctx, {
            apply: vi.fn(async () => {}), records, fetchImpl, flush: async () => true,
        });
        expect(res).toEqual({ applied: 1, failed: 0 });
        expect(deleted).toEqual([7]);
    });

    // Rule 3 is handled server-side (delete is idempotent), but a second drain
    // inside ONE tab is pure waste and races its own ack.
    it('refuses to run two drains concurrently for the same account', async () => {
        const records = await seededRecords();
        const { fetchImpl } = mailbox([{ id: 7, created_at_unix: 1, ct: VECTOR.sealed_b64 }]);
        let release;
        let started;
        const applyStarted = new Promise((r) => { started = r; });
        const apply = vi.fn(() => new Promise((r) => { release = r; started(); }));

        const first = drainInbox(ctx, { apply, records, fetchImpl, flush: async () => true });
        await applyStarted; // the first drain now holds the lock

        const second = await drainInbox(ctx, { apply, records, fetchImpl, flush: async () => true });
        expect(second.skipped).toBe(true);

        release();
        await first;
        expect(apply).toHaveBeenCalledTimes(1);
    });
});

// bd med-eas.29.2 — nothing else in cloud mode polls (no SSE, no change stream),
// so without this a command texted to the bot sits unapplied until the next full
// page load, and its "⏳ Queued" reply never becomes "✅ Recorded".
describe('startInboxPolling', () => {
    const ctx = { accountId: VECTOR.account_id };

    async function pollRecords() {
        const { rawX25519PrivateToPkcs8 } = await import('../crypto.js');
        const priv = await rawX25519PrivateToPkcs8(fromBase64(VECTOR.recipient_private_b64));
        return fakeRecords({ inboxkey: [{ recordId: 'inboxkey', deleted: false, privateKey: toBase64(priv) }] });
    }

    function emptyMailbox() {
        return vi.fn(async () => okJson({ events: [] }));
    }

    function fakeDoc(state = 'visible') {
        const listeners = {};
        return {
            visibilityState: state,
            addEventListener: (ev, fn) => { listeners[ev] = fn; },
            removeEventListener: (ev) => { delete listeners[ev]; },
            fire: (ev) => listeners[ev] && listeners[ev](),
        };
    }

    // med-eas.51: a poison event that never applies (apply/decode keeps failing)
    // is no-progress too — the poller must back off, not re-fetch it every tick.
    // Inject a deterministic fake drain: the real drainInbox opens the event with
    // WebCrypto, whose async races the fake timers — that slop leaks the drain's
    // expected error log into the next test and skews the drain count. The fake
    // isolates exactly the poller's backoff gate (the med-eas.51 code under test).
    it('backs off when every drain fails to apply, not just on flush-false', async () => {
        vi.useFakeTimers();
        const doc = fakeDoc('visible');
        const drain = vi.fn(async () => ({ applied: 0, failed: 1 })); // every drain fails to apply

        const stop = startInboxPolling(ctx, { apply: () => {}, intervalMs: 1000, doc, drain });

        await vi.advanceTimersByTimeAsync(6000);
        // Without backoff this would drain on all 6 ticks; the gate throttles it.
        expect(drain.mock.calls.length).toBeGreaterThan(0);
        expect(drain.mock.calls.length).toBeLessThan(6);

        stop();
        vi.useRealTimers();
    });

    // med-3q8.3 — the reported bug, at the poller. A permanently un-openable
    // seal parked in the mailbox is no-progress, but it is NOT the bricked
    // mailbox med-eas.51 throttles: it is skipped client-side after a fetch the
    // byte cap already bounds. Throttling on it pinned the poll at ~60s, so a
    // command texted with the app open sat at "⏳ Queued" for a minute.
    it('keeps full cadence when the only failures are seals it can never open', async () => {
        vi.useFakeTimers();
        const doc = fakeDoc('visible');
        let report = { applied: 0, failed: 1, unopenable: 1 };
        const drain = vi.fn(async () => report);
        const onApplied = vi.fn();

        const stop = startInboxPolling(ctx, { apply: () => {}, intervalMs: 1000, doc, drain, onApplied });

        await vi.advanceTimersByTimeAsync(4000);
        expect(drain.mock.calls.length).toBe(4); // every tick drained — nothing skipped
        expect(onApplied).not.toHaveBeenCalled();

        // The user texts the bot: the very next tick applies it, so the "Queued"
        // placeholder becomes the real answer within one interval.
        report = { applied: 1, failed: 1, unopenable: 1 };
        await vi.advanceTimersByTimeAsync(1100);
        expect(onApplied).toHaveBeenCalledTimes(1);

        stop();
        vi.useRealTimers();
    });

    // bd med-w6gx.62: another page is working on the first message. It is free
    // again within minutes, so the poll keeps its pace. A tap or import behind it
    // that fails or can't be flushed still backs it off, like without a held one.
    it.each([
        ['nothing else', { failed: 0 }, 4],
        ['only seals it cannot open', { failed: 1, unopenable: 1 }, 4],
        ['a failed event', { failed: 1 }, 2],
        ['a stalled flush', { failed: 1, stalled: true }, 2],
    ])('polling while another page holds a message, next to %s', async (_name, extra, polls) => {
        vi.useFakeTimers();
        const drain = vi.fn(async () => ({ applied: 0, held: true, ...extra }));
        const stop = startInboxPolling(ctx, { apply: () => {}, intervalMs: 1000, doc: fakeDoc('visible'), drain });
        await vi.advanceTimersByTimeAsync(4000);
        expect(drain).toHaveBeenCalledTimes(polls);
        stop();
        vi.useRealTimers();
    });

    // med-9y9 — onApplied is the reminder-horizon recompute, and the poller now
    // awaits it so drain and recompute are ordered rather than racing a tab the
    // browser may freeze between them. Its failure is NOT the drain's failure:
    // events were applied, so the poll must keep full cadence instead of arming
    // the no-progress backoff.
    it('awaits the applied-drain hook and keeps full cadence when it fails', async () => {
        vi.useFakeTimers();
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const doc = fakeDoc('visible');
        const drain = vi.fn(async () => ({ applied: 1 }));
        const onApplied = vi.fn(async () => { throw new Error('schedule PUT failed'); });

        const stop = startInboxPolling(ctx, { apply: () => {}, intervalMs: 1000, doc, drain, onApplied });

        await vi.advanceTimersByTimeAsync(4000);
        expect(drain.mock.calls.length).toBe(4); // no backoff armed
        expect(onApplied).toHaveBeenCalledTimes(4);

        stop();
        err.mockRestore();
        vi.useRealTimers();
    });

    it('drains on an interval while the tab is visible', async () => {
        vi.useFakeTimers();
        const fetchImpl = emptyMailbox();
        const doc = fakeDoc('visible');
        const stop = startInboxPolling(ctx, {
            apply: vi.fn(), intervalMs: 1000, doc, fetchImpl, records: await pollRecords(),
        });

        await vi.advanceTimersByTimeAsync(3100);
        expect(fetchImpl).toHaveBeenCalled();
        stop();

        const calls = fetchImpl.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5000);
        expect(fetchImpl.mock.calls.length).toBe(calls); // stop() really stops
        vi.useRealTimers();
    });

    // med-d15 — the hidden tab IS the case that matters: while the user types in
    // Telegram, this tab is backgrounded by definition. Skipping the timer there
    // made the mailbox silent for exactly that window, so the ✅ only ever landed
    // the moment they switched back. Browsers already clamp background timers to
    // ~1/min, so the cost is one empty GET per minute, not one per interval.
    it('polls a hidden tab — the user is in Telegram exactly while this tab is hidden', async () => {
        vi.useFakeTimers();
        const fetchImpl = emptyMailbox();
        const doc = fakeDoc('hidden');
        const stop = startInboxPolling(ctx, {
            apply: vi.fn(), intervalMs: 1000, doc, fetchImpl, records: await pollRecords(),
        });

        await vi.advanceTimersByTimeAsync(3100);
        expect(fetchImpl).toHaveBeenCalled(); // scheduled ticks drain while hidden

        // ...and coming back still drains immediately, without waiting out the
        // rest of the interval.
        const whileHidden = fetchImpl.mock.calls.length;
        doc.visibilityState = 'visible';
        doc.fire('visibilitychange');
        await vi.advanceTimersByTimeAsync(200);
        expect(fetchImpl.mock.calls.length).toBeGreaterThan(whileHidden);
        stop();
        vi.useRealTimers();
    });

    // med-eas.51: a wedged/stalled account must stop hammering GET /api/inbox
    // every interval, but resume the normal cadence the moment it recovers.
    // Fake drain (see the poison-backoff test above): stalls while flushOk is
    // false, makes progress once it flips. Real drainInbox's WebCrypto open would
    // race the fake timers and skew the drain count under parallel-suite load.
    it('backs off after consecutive stalls and resumes the normal cadence on progress', async () => {
        vi.useFakeTimers();
        const doc = fakeDoc('visible');
        let flushOk = false;
        const drain = vi.fn(async () => (flushOk
            ? { applied: 1, failed: 0 }
            : { applied: 0, failed: 1, stalled: true }));
        const drains = () => drain.mock.calls.length;

        const stop = startInboxPolling(ctx, { apply: () => {}, intervalMs: 1000, doc, drain });

        // Sustained stall: 6 ticks fire but the backoff gate throttles the actual
        // drains, so we drain far fewer times than we tick.
        await vi.advanceTimersByTimeAsync(6000);
        const throttled = drains();
        expect(throttled).toBeGreaterThan(0);
        expect(throttled).toBeLessThan(6);

        // Recovery: a drain now makes progress, which resets the backoff.
        flushOk = true;
        await vi.advanceTimersByTimeAsync(6000);
        const afterRecovery = drains();
        expect(afterRecovery).toBeGreaterThan(throttled); // recovery drains ran

        await vi.advanceTimersByTimeAsync(3000);
        // Full cadence restored: with the backoff reset, ~1 drain per tick.
        expect(drains()).toBeGreaterThanOrEqual(afterRecovery + 2);

        stop();
        vi.useRealTimers();
    });
});

describe('startInboxEventStream', () => {
    // med-j0tc: the server fans every durable append out as a content-free
    // `inbox-ready` SSE nudge, so an open tab drains in ~1s instead of at the
    // poller's next tick (throttled to ~1/min hidden, frozen when discarded).
    const ctx = { accountId: VECTOR.account_id };
    const flush = () => new Promise((r) => setTimeout(r, 0));

    // Minimal EventSource stand-in: records instances, fires listeners on demand.
    function makeEventSourceHarness() {
        const instances = [];
        class FakeEventSource {
            constructor(url) {
                this.url = url;
                this.listeners = {};
                this.closed = false;
                instances.push(this);
            }

            addEventListener(type, fn) {
                (this.listeners[type] = this.listeners[type] || []).push(fn);
            }

            close() {
                this.closed = true;
            }

            emit(type, event = {}) {
                for (const fn of this.listeners[type] || []) fn(event);
            }
        }
        return { instances, FakeEventSource };
    }

    it('subscribes to /api/inbox/events and drains once on open, closing the subscribe/append race', async () => {
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const apply = () => {};
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));

        const stop = startInboxEventStream(ctx, { apply, drain, EventSourceImpl: FakeEventSource });

        expect(instances).toHaveLength(1);
        expect(instances[0].url).toBe('/api/inbox/events');
        expect(drain).not.toHaveBeenCalled();

        // An event appended (and fanned out) between our last poll and this
        // subscribe already had its wake go out — the open drain picks it up.
        instances[0].emit('open');
        await flush();
        expect(drain).toHaveBeenCalledTimes(1);
        expect(drain.mock.calls[0][0]).toBe(ctx);
        expect(drain.mock.calls[0][1].apply).toBe(apply);
        stop();
    });

    it('drains on every inbox-ready wake', async () => {
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));

        const stop = startInboxEventStream(ctx, { apply: () => {}, drain, EventSourceImpl: FakeEventSource });
        instances[0].emit('open');
        await flush();
        instances[0].emit('inbox-ready');
        instances[0].emit('inbox-ready');
        await flush();

        expect(drain).toHaveBeenCalledTimes(3); // open + two wakes
        stop();
    });

    it('passes drain options through and runs the applied-drain hook after an applied wake drain', async () => {
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 1, failed: 0 }));
        const onApplied = vi.fn();
        const fetchImpl = vi.fn();

        const stop = startInboxEventStream(ctx, { apply: () => {}, drain, onApplied, fetchImpl, EventSourceImpl: FakeEventSource });
        instances[0].emit('open');
        await flush();

        expect(drain.mock.calls[0][1].fetchImpl).toBe(fetchImpl);
        expect(onApplied).toHaveBeenCalledTimes(1); // the open drain applied
        expect(onApplied.mock.calls[0][0]).toEqual({ applied: 1, failed: 0 });

        instances[0].emit('inbox-ready');
        await flush();
        expect(onApplied).toHaveBeenCalledTimes(2);
        stop();
    });

    it('reconnects with exponential backoff after errors and resets on a healthy connect', async () => {
        vi.useFakeTimers();
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));

        const stop = startInboxEventStream(ctx, {
            apply: () => {}, drain, EventSourceImpl: FakeEventSource, baseDelayMs: 1000, maxDelayMs: 4000,
            random: () => 0.5, // centers the ±50% jitter exactly on the backoff step
        });
        expect(instances).toHaveLength(1);

        instances[0].emit('error');
        // Closed before reconnecting, so the native auto-reconnect can't stack
        // a second stream under the manual one.
        expect(instances[0].closed).toBe(true);
        expect(instances).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(instances).toHaveLength(2); // first retry after the 1s base

        instances[1].emit('error');
        await vi.advanceTimersByTimeAsync(1999);
        expect(instances).toHaveLength(2); // doubled: nothing before 2s
        await vi.advanceTimersByTimeAsync(1);
        expect(instances).toHaveLength(3);

        // Capped at maxDelayMs rather than doubling to 8s.
        instances[2].emit('error');
        await vi.advanceTimersByTimeAsync(3999);
        expect(instances).toHaveLength(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(instances).toHaveLength(4);

        // A healthy connect resets the backoff to the base delay.
        instances[3].emit('open');
        instances[3].emit('error');
        await vi.advanceTimersByTimeAsync(1000);
        expect(instances).toHaveLength(5);

        stop();
        vi.useRealTimers();
    });

    it('jitters the reconnect delay ±50% so tabs do not reconnect in lockstep', async () => {
        vi.useFakeTimers();
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));
        const opts = (random) => ({
            apply: () => {}, drain, EventSourceImpl: FakeEventSource, baseDelayMs: 1000, random,
        });

        const stopEarly = startInboxEventStream(ctx, opts(() => 0)); // 0.5x the step
        const stopLate = startInboxEventStream(ctx, opts(() => 0.9999)); // ~1.5x the step
        instances[0].emit('error');
        instances[1].emit('error');

        await vi.advanceTimersByTimeAsync(500);
        expect(instances).toHaveLength(3); // the 0.5x tab reconnected...
        await vi.advanceTimersByTimeAsync(999);
        expect(instances).toHaveLength(3); // ...while the ~1.5x tab still waits
        await vi.advanceTimersByTimeAsync(1);
        expect(instances).toHaveLength(4);

        stopEarly();
        stopLate();
        vi.useRealTimers();
    });

    it('stop() closes the stream and cancels a pending reconnect', async () => {
        vi.useFakeTimers();
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));

        const stop = startInboxEventStream(ctx, { apply: () => {}, drain, EventSourceImpl: FakeEventSource });
        instances[0].emit('error');
        stop();

        await vi.advanceTimersByTimeAsync(60000);
        expect(instances).toHaveLength(1); // no reconnect after stop
        expect(instances[0].closed).toBe(true);
        vi.useRealTimers();
    });

    it('sync-ready wakes the oplog pull (and open catches up), never the inbox drain (bd med-eas.9)', async () => {
        const { instances, FakeEventSource } = makeEventSourceHarness();
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));
        const onSyncReady = vi.fn();

        const stop = startInboxEventStream(ctx, { apply: () => {}, drain, onSyncReady, EventSourceImpl: FakeEventSource });
        expect(onSyncReady).not.toHaveBeenCalled();
        // A reconnect may have missed sync wakes: open pulls whatever landed.
        instances[0].emit('open');
        await flush();
        expect(onSyncReady).toHaveBeenCalledTimes(1);
        expect(drain).toHaveBeenCalledTimes(1);

        instances[0].emit('sync-ready');
        instances[0].emit('sync-ready');
        await flush();
        expect(onSyncReady).toHaveBeenCalledTimes(3); // coalescing is requestDrain's job
        expect(drain).toHaveBeenCalledTimes(1); // inbox drain untouched by sync wakes

        instances[0].emit('inbox-ready');
        await flush();
        expect(onSyncReady).toHaveBeenCalledTimes(3); // and vice versa
        expect(drain).toHaveBeenCalledTimes(2);

        stop();
        instances[0].emit('sync-ready');
        expect(onSyncReady).toHaveBeenCalledTimes(3); // nothing after stop
    });

    it('falls back to polling (no stream, no crash) when EventSource is unavailable', async () => {
        const drain = vi.fn(async () => ({ applied: 0, failed: 0 }));
        const stop = startInboxEventStream(ctx, { apply: () => {}, drain, EventSourceImpl: null });
        await flush();
        expect(drain).not.toHaveBeenCalled();
        stop(); // a no-op that must not throw
    });
});
