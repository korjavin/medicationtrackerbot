// food.exif-eaten-at.test.js
//
// Verifies the EXIF DateTimeOriginal extraction for food-photo uploads and
// that the photo's own time (EXIF, else lastModified, else now) becomes the
// Add sheet's time — no prompt: the review's time chip shows it and the user
// can change it before logging (med-xso6.17).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadFrontendEnv, setPageClock } from './helpers/frontend-harness.js';

// Build a minimal JPEG (SOI + APP1/EXIF + EOI) with the given EXIF strings.
// Layout uses little-endian TIFF; DateTime lives in IFD0, DateTimeOriginal +
// OffsetTimeOriginal in the Exif sub-IFD addressed by ExifIFDPointer (0x8769).
function buildJpegWithExif({
    dateTime = '2024:01:15 10:30:00',
    dateTimeOriginal = '2024:01:14 14:00:00',
    offsetTime = null,
} = {}) {
    const writeStr = (arr, at, s, len) => {
        for (let i = 0; i < Math.min(s.length, len - 1); i++) arr[at + i] = s.charCodeAt(i);
    };

    const dtLen = 20;
    const dtOrigLen = 20;
    const offLen = offsetTime ? 7 : 0;
    const exifEntries = offsetTime ? 2 : 1;
    const exifIfdSize = 2 + exifEntries * 12 + 4;

    const ifd0Start = 8;
    const ifd0Size = 2 + 2 * 12 + 4; // 30
    const dtDataAt = ifd0Start + ifd0Size;            // 38
    const exifIfdAt = dtDataAt + dtLen;               // 58
    const dtOrigAt = exifIfdAt + exifIfdSize;         // 88 or 76
    const offAt = dtOrigAt + dtOrigLen;
    const tiffSize = offsetTime ? offAt + offLen : dtOrigAt + dtOrigLen;

    const tiff = new Uint8Array(tiffSize);
    const dv = new DataView(tiff.buffer);

    // TIFF header: II 0x002A IFD0Offset=8 (all little-endian)
    tiff[0] = 0x49; tiff[1] = 0x49;
    dv.setUint16(2, 0x002A, true);
    dv.setUint32(4, ifd0Start, true);

    // IFD0: 2 entries [DateTime, ExifIFDPointer]
    dv.setUint16(ifd0Start, 2, true);
    // DateTime (0x0132), ASCII (2), count=20, valueOffset=dtDataAt
    dv.setUint16(ifd0Start + 2, 0x0132, true);
    dv.setUint16(ifd0Start + 4, 2, true);
    dv.setUint32(ifd0Start + 6, dtLen, true);
    dv.setUint32(ifd0Start + 10, dtDataAt, true);
    // ExifIFDPointer (0x8769), LONG (4), count=1, value=exifIfdAt
    dv.setUint16(ifd0Start + 14, 0x8769, true);
    dv.setUint16(ifd0Start + 16, 4, true);
    dv.setUint32(ifd0Start + 18, 1, true);
    dv.setUint32(ifd0Start + 22, exifIfdAt, true);
    dv.setUint32(ifd0Start + 26, 0, true); // next IFD = none
    writeStr(tiff, dtDataAt, dateTime, dtLen);

    // Exif sub-IFD
    dv.setUint16(exifIfdAt, exifEntries, true);
    // DateTimeOriginal (0x9003), ASCII (2), count=20, valueOffset=dtOrigAt
    dv.setUint16(exifIfdAt + 2, 0x9003, true);
    dv.setUint16(exifIfdAt + 4, 2, true);
    dv.setUint32(exifIfdAt + 6, dtOrigLen, true);
    dv.setUint32(exifIfdAt + 10, dtOrigAt, true);
    if (offsetTime) {
        // OffsetTimeOriginal (0x9011), ASCII (2), count=7, valueOffset=offAt
        dv.setUint16(exifIfdAt + 14, 0x9011, true);
        dv.setUint16(exifIfdAt + 16, 2, true);
        dv.setUint32(exifIfdAt + 18, offLen, true);
        dv.setUint32(exifIfdAt + 22, offAt, true);
        dv.setUint32(exifIfdAt + 26, 0, true);
    } else {
        dv.setUint32(exifIfdAt + 14, 0, true);
    }
    writeStr(tiff, dtOrigAt, dateTimeOriginal, dtOrigLen);
    if (offsetTime) writeStr(tiff, offAt, offsetTime, offLen);

    // Wrap in JPEG: SOI + APP1 + "Exif\0\0" + TIFF + EOI
    const exifHeaderLen = 6;
    const segLen = 2 + exifHeaderLen + tiffSize; // includes the 2-byte length field
    const out = new Uint8Array(2 + 2 + segLen + 2);
    out[0] = 0xFF; out[1] = 0xD8;     // SOI
    out[2] = 0xFF; out[3] = 0xE1;     // APP1 marker
    new DataView(out.buffer).setUint16(4, segLen, false); // length (BE)
    out[6] = 0x45; out[7] = 0x78; out[8] = 0x69; out[9] = 0x66; // "Exif"
    out[10] = 0x00; out[11] = 0x00;
    out.set(tiff, 12);
    out[out.length - 2] = 0xFF;
    out[out.length - 1] = 0xD9;       // EOI

    return out.buffer;
}

function makeFakeFile(env, buffer, { type = 'image/jpeg', name = 'food.jpg' } = {}) {
    // FormData.append requires a real Blob; jsdom enforces this. Build a Blob
    // in the env's window so it's recognised by the env's FormData impl.
    const blob = new env.window.Blob([buffer], { type });
    blob.name = name;
    blob.arrayBuffer = async () => buffer;
    return blob;
}

describe('readFoodPhotoExifDateFromBuffer', () => {
    let env;
    beforeEach(() => { env = loadFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; });

    it('returns null for too-small / non-JPEG input', () => {
        expect(env.window.readFoodPhotoExifDateFromBuffer(new ArrayBuffer(0))).toBeNull();
        const tiny = new Uint8Array([0x00, 0x00, 0x00, 0x00]).buffer;
        expect(env.window.readFoodPhotoExifDateFromBuffer(tiny)).toBeNull();
    });

    it('returns null for a JPEG without an APP1/EXIF segment', () => {
        const noExif = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]).buffer;
        expect(env.window.readFoodPhotoExifDateFromBuffer(noExif)).toBeNull();
    });

    it('parses DateTimeOriginal with explicit OffsetTimeOriginal', () => {
        const buf = buildJpegWithExif({
            dateTimeOriginal: '2024:01:14 14:00:00',
            offsetTime: '+02:00',
        });
        const dt = env.window.readFoodPhotoExifDateFromBuffer(buf);
        expect(dt).not.toBeNull();
        // 14:00 +02:00 == 12:00 UTC
        expect(dt.toISOString()).toBe('2024-01-14T12:00:00.000Z');
    });

    it('parses DateTimeOriginal as local time when no offset is present', () => {
        const buf = buildJpegWithExif({
            dateTimeOriginal: '2024:01:14 14:00:00',
            offsetTime: null,
        });
        const dt = env.window.readFoodPhotoExifDateFromBuffer(buf);
        expect(dt).not.toBeNull();
        expect(dt.getFullYear()).toBe(2024);
        expect(dt.getMonth()).toBe(0);
        expect(dt.getDate()).toBe(14);
        expect(dt.getHours()).toBe(14);
        expect(dt.getMinutes()).toBe(0);
    });

    it('rejects clearly out-of-range dates', () => {
        const buf = buildJpegWithExif({ dateTimeOriginal: '1970:01:01 00:00:00' });
        expect(env.window.readFoodPhotoExifDateFromBuffer(buf)).toBeNull();
    });
});

describe('resolveFoodPhotoEatenAt', () => {
    let env;
    let confirmCalls;
    beforeEach(() => {
        env = loadFrontendEnv();
        confirmCalls = 0;
        env.window.safeConfirm = async () => { confirmCalls++; return true; };
    });
    afterEach(() => { env.cleanup(); env = null; });

    it('falls back to "now" when no EXIF date and no lastModified are present', async () => {
        env.window.readFoodPhotoExifDate = async () => null;
        const now = new Date('2024-06-01T12:00:00Z');
        const got = await env.window.resolveFoodPhotoEatenAt({}, now);
        expect(got.getTime()).toBe(now.getTime());
        expect(confirmCalls).toBe(0);
    });

    it('falls back to file.lastModified when EXIF is missing (HEIC / stripped metadata)', async () => {
        env.window.readFoodPhotoExifDate = async () => null;
        const lastModified = new Date('2024-05-30T18:00:00Z').getTime();
        const now = new Date('2024-06-01T12:00:00Z');
        const got = await env.window.resolveFoodPhotoEatenAt({ lastModified }, now);
        expect(got.getTime()).toBe(lastModified);
        expect(confirmCalls).toBe(0);
    });

    it('ignores zero / nonsensical lastModified values', async () => {
        env.window.readFoodPhotoExifDate = async () => null;
        const now = new Date('2024-06-01T12:00:00Z');
        const got = await env.window.resolveFoodPhotoEatenAt({ lastModified: 0 }, now);
        expect(got.getTime()).toBe(now.getTime());
    });

    it('uses the EXIF photo time over lastModified, without a prompt, however old', async () => {
        const photoTime = new Date('2024-05-30T18:00:00Z');
        const now = new Date('2024-06-01T12:00:00Z');
        env.window.readFoodPhotoExifDate = async () => photoTime;
        const got = await env.window.resolveFoodPhotoEatenAt({ lastModified: now.getTime() }, now);
        expect(got.getTime()).toBe(photoTime.getTime());
        expect(confirmCalls).toBe(0);
    });
});

describe('uploadFoodPhoto puts the resolved time on the Add sheet review', () => {
    let env;
    beforeEach(() => { env = loadFrontendEnv(); });
    afterEach(() => { env.cleanup(); env = null; });

    async function captureUpload({ photoTime } = {}) {
        env.window.readFoodPhotoExifDate = async () => photoTime;
        env.window.safeAlert = () => {};
        env.window.apiCall = async () => [];

        let parseOpts = null;
        env.window.CloudFoodAI = {
            parseMealFromPhoto: async (_file, opts) => {
                parseOpts = opts;
                return { status: 'parsed', items: [] };
            },
        };

        const buffer = buildJpegWithExif();
        const file = makeFakeFile(env, buffer);
        await env.window.uploadFoodPhoto({ files: [file], value: '' });
        expect(parseOpts).toMatchObject({ dryRun: true });
        return env.window.FoodLog.addSheet.state.eatenAt;
    }

    const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

    it('uses the EXIF photo time and shows it on the time chip', async () => {
        const photoTime = new Date(Date.now() - 30 * 60 * 1000);
        const eatenAt = await captureUpload({ photoTime });
        // Realm-safe Date check (constructed inside the JSDOM window).
        expect(typeof eatenAt.toISOString).toBe('function');
        expect(eatenAt.toISOString()).toBe(photoTime.toISOString());
        expect(env.document.getElementById('food-add-time-label').textContent).toContain(hhmm(photoTime));
    });

    it('keeps an old photo time (no prompt) — the sheet names its day', async () => {
        const photoTime = new Date('2024-01-01T08:00:00Z');
        let confirmCalls = 0;
        env.window.safeConfirm = async () => { confirmCalls++; return false; };
        const eatenAt = await captureUpload({ photoTime });
        expect(eatenAt.toISOString()).toBe(photoTime.toISOString());
        expect(confirmCalls).toBe(0);
        const dd = String(photoTime.getDate()).padStart(2, '0');
        const mm = String(photoTime.getMonth() + 1).padStart(2, '0');
        expect(env.document.getElementById('food-add-title').textContent).toContain(`${dd}.${mm}`);
        expect(env.document.getElementById('food-add-time-label').textContent).toBe(hhmm(photoTime));
    });

    it('falls back to "now" when no EXIF data is available', async () => {
        const before = Date.now();
        const eatenAt = await captureUpload({ photoTime: null });
        const after = Date.now();
        expect(eatenAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(eatenAt.getTime()).toBeLessThanOrEqual(after);
    });
});

// Kit FD5 (med-26wb): on an earlier day only a photo of that day brings its
// own time. Today is Wednesday 23.12.2026, 12:58; Monday is on screen.
describe('a photo for the day on the Food page', () => {
    let env;
    let file;
    const byId = (id) => env.document.getElementById(id);
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => { setTimeout(r, 0); }); };
    const at = () => {
        const d = env.window.FoodLog.addSheet.state.eatenAt;
        const two = (n) => String(n).padStart(2, '0');
        return `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
    };
    const emptyDayPhoto = async () => {
        const card = env.window.renderFoodEmptyDay('2026-12-21');
        env.document.body.appendChild(card);
        Array.from(card.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Photo').click();
        await settle();
    };
    const fromSheet = (btn, before) => async () => {
        byId('add-food-inline-btn').click();
        await settle();
        if (before) before();
        byId(btn).click();
        await settle();
    };

    beforeEach(() => {
        env = loadFrontendEnv();
        setPageClock(env.window, '2026-12-23T12:58');
        env.window.apiCall = async () => [];
        env.window.CloudFoodAI = { parseMealFromPhoto: async () => ({ items: [] }) };
        env.window.MediaCapture = { pickPhoto: async () => file };
        file = { type: 'image/jpeg', lastModified: 0 };
        byId('food-date-filter').value = '2026-12-21';
    });
    afterEach(() => { env.cleanup(); env = null; });

    const photo = (exif, modified) => {
        env.window.readFoodPhotoExifDate = async () => (exif ? new env.window.Date(exif) : null);
        file = { type: 'image/jpeg', lastModified: modified ? new Date(modified).getTime() : 0 };
    };

    it.each([
        ['the empty day', () => emptyDayPhoto],
        ['the sheet, Photo', () => fromSheet('food-add-photo-btn')],
        ['the sheet, Gallery', () => fromSheet('food-add-gallery-btn')],
    ])('%s: a time of that day counts, any other goes to the day at the start time', async (_from, way) => {
        for (const [exif, modified, want] of [
            ['2026-12-21T08:10', null, '21.12 08:10'],
            [null, '2026-12-21T18:20', '21.12 18:20'],
            ['2026-12-23T12:40', null, '21.12 12:58'],
            ['2026-12-20T08:10', null, '21.12 12:58'],
            [null, '2026-12-23T12:57', '21.12 12:58'],
            [null, null, '21.12 12:58'],
        ]) {
            photo(exif, modified);
            await way()();
            expect(at()).toBe(want);
            expect(byId('food-add-title').textContent).toBe('Mon 21.12');
            env.window.FoodLog.addSheet.close();
        }
    });

    it('a photo of another day keeps the time picked in the sheet', async () => {
        photo('2026-12-23T12:40');
        await fromSheet('food-add-photo-btn', () => byId('food-add-day-picks').querySelector('[data-meal="Dinner"]').click())();
        expect(at()).toBe('21.12 19:00');
    });

    it('a cancelled picker leaves nothing behind: the next photo from Today is of today', async () => {
        file = null;
        await emptyDayPhoto();
        photo('2026-12-23T12:40');
        env.window.showAddFoodModal({ from: 'today' });
        await settle();
        byId('food-add-photo-btn').click();
        await settle();
        expect(at()).toBe('23.12 12:40');
    });

    it('today on screen: the photo keeps its own day and time', async () => {
        byId('food-date-filter').value = '2026-12-23';
        photo('2026-12-20T08:10');
        await emptyDayPhoto();
        expect(at()).toBe('20.12 08:10');
    });
});
