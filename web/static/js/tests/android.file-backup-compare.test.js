// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { content, equal } from '../../../../android/qa/scenarios/file-backup.mjs';
import { recordsToVault, vaultToRecords } from '../../../domain/vault.js';

// The golden vault has no health readings, and the emulator scenario restores only that vault.
const seed = JSON.parse(readFileSync(resolve(__dirname, '../../../../tests/fixtures/vault-v1.json'), 'utf8'));
const health = { source: 'apple_health', source_id: '0a1b2c3d-0000-4000-8000-000000000001' };
for (const rows of [seed.data.bp.readings, seed.data.weight.logs]) rows.push({ ...rows[0], ...health });
const restore = (vault, now) => recordsToVault(vaultToRecords(vault, { now }), { now });

describe('Android file-backup comparison (bd med-nt9p.79)', () => {
    const before = restore(seed, Date.parse('2026-07-10T00:00:00Z'));

    it('passes a real restore, which re-mints the manual ids', () => {
        const after = restore(before, Date.parse('2026-07-11T00:00:00Z'));
        const manualId = (v) => v.data.bp.readings.find((r) => !r.source_id).record_id;
        expect(manualId(after)).not.toBe(manualId(before));
        expect(content(after)).toEqual(content(before));
    });

    it.each([
        ['medications', (d) => d.medications.restocks[0]],
        ['trackers', (d) => d.trackers.logs.find((l) => l.date)],
        ['bp', (d) => d.bp.readings.find((r) => r.source_id)],
        ['weight', (d) => d.weight.logs.find((r) => r.source_id)],
    ])('fails on a changed kept id and names %s', (section, row) => {
        const after = structuredClone(before);
        expect(row(after.data).record_id).toBeTruthy();
        row(after.data).record_id += '9';
        expect(() => equal(after, before, 'restored')).toThrow(`restored: semantic differences in ${section};`);
    });
});
