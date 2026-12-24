// Food Add sheet (kit F4–F5, med-xso6.17): one .wg-sheet behind every Add
// (Food app bar, Today's Log food, empty-day shortcuts) with search, the
// Scan / Photo / Describe tiles and a Recent list. Recent re-logs in one
// write; a search result logs its starting portion with a +, a row tap shows
// the adaptive chips + grams field (PS1–PS6) and an "Add <g> g · <kcal> kcal"
// primary; a scanned barcode with no match falls back to the manual form.
// The Photo / Describe review flow is covered by food.ai-mode.test.js.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv, nestedControls, setPageClock } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';

async function settle(n = 5) {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

const RECENT_GROUPS = [
    {
        name: 'Breakfast',
        logs: [
            { id: 'l1', name: 'Greek yogurt', product_id: 'p-yog', weight: 170, carbs: 7, protein: 17, fat: 0, calories: 98, eaten_at: '2026-10-08T08:00:00Z' },
            { id: 'l2', name: 'Greek yogurt', product_id: 'p-yog', weight: 120, carbs: 5, protein: 12, fat: 0, calories: 68, eaten_at: '2026-10-07T08:00:00Z' },
            { id: 'l3', name: 'Banana', weight: 120, carbs: 27, protein: 1, fat: 0, calories: 112, eaten_at: '2026-10-08T07:00:00Z' },
        ],
    },
];

describe('Food Add sheet', () => {
    let env;
    let apiCall;

    beforeEach(() => {
        allowConsoleNoise();
        env = loadFrontendEnv();
        const { window } = env;
        apiCall = vi.fn(async (url, method) => {
            if ((method || 'GET') === 'GET' && String(url).startsWith('/api/food/log?')) return RECENT_GROUPS;
            if (method === 'POST') return { id: 'new-log' };
            return null;
        });
        window.apiCall = apiCall;
        window.loadFoodLogs = vi.fn();
        window.initFoodProductsCache = vi.fn().mockResolvedValue(undefined);
        window.safeToast = vi.fn();
        window.CloudFoodSearch = {
            search: vi.fn(async () => []),
            remoteConfigured: vi.fn(async () => false),
        };
        const video = env.document.getElementById('food-scanner-video');
        if (video) {
            video.pause = vi.fn();
            video.srcObject = null;
        }
    });

    afterEach(() => {
        try { env.window.localStorage.clear(); } catch (_) { /* ignore */ }
        env.cleanup();
        env = null;
    });

    const posts = () => apiCall.mock.calls.filter(([, m]) => m === 'POST');
    const sheet = () => env.document.getElementById('food-add-sheet');

    it('Add opens one .wg-sheet with search, Scan / Photo / Describe tiles and a Recent list', async () => {
        const { window, document } = env;
        window.showAddFoodModal();
        await settle();

        expect(sheet().classList.contains('hidden')).toBe(false);
        expect(sheet().classList.contains('wg-sheet')).toBe(true);
        expect(document.querySelectorAll('mt-modal.wg-sheet:not(.hidden)')).toHaveLength(1);
        expect(document.getElementById('food-add-search')).not.toBeNull();
        const tiles = Array.from(document.querySelectorAll('#food-add-tiles .wg-action .wg-action__label')).map((n) => n.textContent);
        expect(tiles).toEqual(['Scan', 'Photo', 'Gallery', 'Describe']);

        // Recent: newest first, one row per product (the older yogurt dedupes).
        expect(document.getElementById('food-add-recent-section').classList.contains('hidden')).toBe(false);
        const titles = Array.from(document.querySelectorAll('#food-add-recent .wg-row__title')).map((n) => n.textContent);
        expect(titles).toEqual(['Greek yogurt', 'Banana']);
        expect(document.querySelector('#food-add-recent .wg-row__meta').textContent).toContain('170 g · 98 kcal');
    });

    it('a Recent + tap logs that food with its last portion in exactly one write, then closes', async () => {
        const { window, document } = env;
        window.FoodLog.addSheet.open();
        await settle();

        document.querySelector('#food-add-recent button[aria-label="Add Greek yogurt 170 g"]').click();
        await settle(10);

        expect(posts()).toHaveLength(1);
        expect(posts()[0][0]).toBe('/api/food/log');
        expect(posts()[0][2]).toEqual(expect.objectContaining({
            name: 'Greek yogurt', product_id: 'p-yog', weight: 170, calories: 98, per_100g: false,
        }));
        expect(sheet().classList.contains('hidden')).toBe(true);
        expect(window.safeToast).toHaveBeenCalledWith(expect.stringContaining('Greek yogurt'), 'success');
    });

    // Food portions (kit PS1–PS6, med-8npm.2). The fake search mirrors the
    // real CloudFoodSearch.search = food.search (web/domain/food.js): every
    // result carries `portions: { start_g, chips: [{ g, label? }] }` from
    // portionsFor (web/domain/foodportion.js) — three chips ascending, start_g
    // one of them, label 'pack' only on a pack chip. A food-DB hit has no id.
    const OAT = {
        id: 'p-oat', name: 'Oat flakes', carbs_100g: 60, protein_100g: 12, fat_100g: 7, energy_kcal_100g: 360,
        portions: { start_g: 60, chips: [{ g: 30 }, { g: 60 }, { g: 90 }] },
    };
    const searchFor = async (rows) => {
        const { window, document } = env;
        window.CloudFoodSearch.search = vi.fn(async () => rows.map((r) => ({ ...r })));
        window.FoodLog.addSheet.open();
        await settle();
        document.getElementById('food-add-search').value = 'oat';
        await window.FoodLog.addSheet.runSearch('oat', false);
        return document.getElementById('food-add-results');
    };
    const chips = (root) => Array.from(root.querySelectorAll('.wg-food-add__portions .wg-pick'));
    const pressed = (root) => chips(root).map((b) => b.getAttribute('aria-pressed'));
    const field = (root) => root.querySelector('.wg-food-add__portions .wg-pickfield input');
    const type = (input, value) => {
        input.value = value;
        input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
    };

    it('PS1: a result shows its starting portion and kcal with a +; the + logs exactly that in one write, then closes', async () => {
        const { window, document } = env;
        const results = await searchFor([OAT]);
        expect(results.classList.contains('hidden')).toBe(false);
        expect(document.getElementById('food-add-recent-section').classList.contains('hidden')).toBe(true);
        expect(document.getElementById('food-add-foot').classList.contains('hidden')).toBe(true);
        const row = results.querySelector('.wg-food-add__result');
        expect(row.querySelector('.wg-row__meta').textContent).toBe('60 g · 216 kcal' + 'Mine');
        expect(nestedControls(sheet())).toEqual([]); // bd med-su2q

        row.querySelector('button[aria-label="Add Oat flakes 60 g"]').click();
        await settle(10);

        expect(posts()).toHaveLength(1);
        expect(posts()[0][2]).toEqual(expect.objectContaining({
            name: 'Oat flakes', product_id: 'p-oat', weight: 60, carbs: 36, protein: 7, fat: 4, calories: 216, per_100g: false,
        }));
        expect(sheet().classList.contains('hidden')).toBe(true);
        expect(window.safeToast).toHaveBeenCalledWith('Logged Oat flakes · 60 g', 'success');
    });

    it('PS2: a row tap shows the payload\'s three chips with the start selected, an empty grams field and the primary; a chip then writes once', async () => {
        const { document } = env;
        const results = await searchFor([OAT]);
        results.querySelector('.wg-food-add__result').click();

        expect(chips(results).map((b) => b.dataset.grams)).toEqual(['30', '60', '90']);
        expect(pressed(results)).toEqual(['false', 'true', 'false']);
        expect(results.querySelector('.wg-food-add__result .wg-row__meta').textContent).toBe('360 kcal / 100 g' + 'Mine');
        expect(field(results).value).toBe('');
        expect(field(results).placeholder).toBe('other');
        expect(field(results).inputMode).toBe('decimal');
        const primary = document.getElementById('food-add-primary-btn');
        expect(document.getElementById('food-add-foot').classList.contains('hidden')).toBe(false);
        expect(primary.textContent).toBe('Add 60 g · 216 kcal');

        results.querySelector('.wg-pick[data-grams="90"]').click();
        expect(primary.textContent).toBe('Add 90 g · 324 kcal');
        primary.click();
        await settle(10);

        expect(posts()).toHaveLength(1);
        expect(posts()[0][2]).toEqual(expect.objectContaining({
            name: 'Oat flakes', product_id: 'p-oat', weight: 90, carbs: 54, protein: 11, fat: 6, calories: 324,
        }));
        expect(sheet().classList.contains('hidden')).toBe(true);
    });

    it('PS3: typing any amount updates the primary and never writes; empty or 0 → "Enter grams" disabled; a chip re-selects and the field keeps its text; no dialog', async () => {
        const { window, document } = env;
        // The dialog the old "Other" chip opened (core/utils.js safePrompt).
        window.safePrompt = vi.fn(async () => null);
        const results = await searchFor([OAT]);
        results.querySelector('.wg-food-add__result').click();
        const primary = document.getElementById('food-add-primary-btn');

        type(field(results), '45');
        expect(primary.textContent).toBe('Add 45 g · 162 kcal');
        expect(primary.disabled).toBe(false);
        expect(pressed(results)).toEqual(['false', 'false', 'false']);
        expect(field(results).closest('.wg-pickfield').classList.contains('wg-pickfield--on')).toBe(true);
        // Enter / Done only closes the pad.
        field(results).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        type(field(results), '52,5');
        expect(primary.textContent).toBe('Add 53 g · 191 kcal');

        type(field(results), '');
        expect(primary.textContent).toBe('Enter grams');
        expect(primary.disabled).toBe(true);
        type(field(results), '0');
        expect(primary.disabled).toBe(true);
        primary.click();
        await settle(10);
        expect(posts()).toHaveLength(0);

        type(field(results), '45');
        results.querySelector('.wg-pick[data-grams="30"]').click();
        expect(pressed(results)).toEqual(['true', 'false', 'false']);
        expect(field(results).value).toBe('45');
        expect(field(results).closest('.wg-pickfield').classList.contains('wg-pickfield--on')).toBe(false);
        expect(primary.textContent).toBe('Add 30 g · 108 kcal');
        expect(primary.disabled).toBe(false);
        expect(posts()).toHaveLength(0);
        expect(window.safePrompt).not.toHaveBeenCalled();
    });

    it('PS3: Recent landing late keeps the grams field the user is typing in (Argus 29824)', async () => {
        const { window, document } = env;
        // apiCall's GET /api/food/log (loadRecent) answers after the pick.
        let answerRecent;
        apiCall.mockImplementation((url, method) => {
            if ((method || 'GET') === 'GET' && String(url).startsWith('/api/food/log?')) {
                return new Promise((resolve) => { answerRecent = () => resolve(RECENT_GROUPS); });
            }
            return Promise.resolve(null);
        });
        window.CloudFoodSearch.search = vi.fn(async () => [{ ...OAT }]);
        window.FoodLog.addSheet.open();
        document.getElementById('food-add-search').value = 'oat';
        await window.FoodLog.addSheet.runSearch('oat', false);
        const results = document.getElementById('food-add-results');
        results.querySelector('.wg-food-add__result').click();
        const input = field(results);
        input.focus();
        type(input, '45');

        answerRecent();
        await settle();
        expect(field(results)).toBe(input);
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('45');
        expect(document.getElementById('food-add-recent').children.length).toBeGreaterThan(0);
    });

    it('PS4: a pack chip reads "g pack"; a food-DB hit says so in the meta', async () => {
        const results = await searchFor([{
            name: 'Greek yogurt 2% - Fage - 150 g', carbs_100g: 4, protein_100g: 9, fat_100g: 2, energy_kcal_100g: 73,
            portions: { start_g: 150, chips: [{ g: 80 }, { g: 150, label: 'pack' }, { g: 300 }] },
        }]);
        expect(results.querySelector('.wg-food-add__result .wg-row__meta').textContent).toBe('150 g · 110 kcal · Food database');
        results.querySelector('.wg-food-add__result').click();
        expect(chips(results).map((b) => b.querySelector('small').textContent)).toEqual(['g', 'g pack', 'g']);
        expect(pressed(results)).toEqual(['false', 'true', 'false']);
        expect(env.document.getElementById('food-add-primary-btn').textContent).toBe('Add 150 g · 110 kcal');
    });

    it('an older payload without portions starts at 100 g with that one chip', async () => {
        const bare = { ...OAT };
        delete bare.portions;
        const results = await searchFor([bare]);
        expect(results.querySelector('.wg-food-add__result .wg-row__meta').textContent).toBe('100 g · 360 kcal' + 'Mine');
        results.querySelector('.wg-food-add__result').click();
        expect(chips(results).map((b) => b.dataset.grams)).toEqual(['100']);
        expect(env.document.getElementById('food-add-primary-btn').textContent).toBe('Add 100 g · 360 kcal');
    });

    it('the search field is pinned above the scrolling body; typing hides the tiles, clearing brings them back; off-home views hide the search', async () => {
        const { window, document } = env;
        window.CloudFoodSearch.search = vi.fn(async () => Array.from({ length: 35 }, (_, i) => ({
            id: `p-${i}`, name: `Oat product ${i}`, carbs_100g: 60, protein_100g: 12, fat_100g: 7, energy_kcal_100g: 360,
        })));
        window.FoodLog.addSheet.open();
        await settle();

        const search = document.getElementById('food-add-search');
        const bar = document.getElementById('food-add-search-bar');
        const body = sheet().querySelector('.wg-sheet__body');
        expect(body.contains(search)).toBe(false);
        expect(bar.contains(search)).toBe(true);
        expect(bar.compareDocumentPosition(body) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(bar.previousElementSibling.tagName).toBe('HEADER');

        const tiles = document.getElementById('food-add-tiles');
        const recent = document.getElementById('food-add-recent-section');
        expect(tiles.classList.contains('hidden')).toBe(false);
        expect(recent.classList.contains('hidden')).toBe(false);

        search.value = 'oat';
        await window.FoodLog.addSheet.runSearch('oat', false);
        expect(document.querySelectorAll('#food-add-results .wg-food-add__result').length).toBeLessThanOrEqual(30);
        expect(document.querySelectorAll('#food-add-results .wg-food-add__result').length).toBeGreaterThan(0);
        expect(tiles.classList.contains('hidden')).toBe(true);
        expect(recent.classList.contains('hidden')).toBe(true);

        search.value = '';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(tiles.classList.contains('hidden')).toBe(false);
        expect(recent.classList.contains('hidden')).toBe(false);

        search.value = 'oat';
        window.FoodLog.addSheet.openDescribe();
        expect(bar.classList.contains('hidden')).toBe(true);
        window.FoodLog.addSheet.back();
        expect(bar.classList.contains('hidden')).toBe(false);
        expect(search.value).toBe('oat');
    });

    it('typing with the iOS keyboard up docks the sheet to the visual viewport, so header + search stay in view (med-pe9g)', async () => {
        const { window, document } = env;
        window.FoodLog.addSheet.open();
        await settle();
        const root = document.documentElement;
        // iOS: the layout viewport keeps 800px under a 336px keyboard, and
        // scrolling pans the visual viewport 150px down over it.
        Object.defineProperty(root, 'clientHeight', { value: 800, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: 464, configurable: true, writable: true });
        Object.defineProperty(window, 'visualViewport', {
            value: { height: 464, offsetTop: 150, scale: 1 }, configurable: true, writable: true,
        });
        window.WGSheet.dock();

        // The sheet's CSS top is --wg-vv-top + --wg-vv-h lifted by its own
        // height, max-height --wg-vv-h minus a gap: it spans 150..614 at most.
        expect(root.style.getPropertyValue('--wg-vv-top')).toBe('150px');
        expect(root.style.getPropertyValue('--wg-vv-h')).toBe('464px');
        expect(sheet().classList.contains('wg-scrim--kb')).toBe(true);
        // Only the results scroll: header and search sit outside .wg-sheet__body.
        const body = sheet().querySelector('.wg-sheet__body');
        expect(body.contains(document.getElementById('food-add-results'))).toBe(true);
        expect(body.contains(document.getElementById('food-add-search'))).toBe(false);
        expect(body.contains(sheet().querySelector('.wg-sheethead'))).toBe(false);
    });

    it('a scanned barcode with no match opens the manual form prefilled with it', async () => {
        const { window, document } = env;
        window.FoodLog.addSheet.open();
        await settle();

        // The scanner (opened from the Scan tile) hands the decode to the sheet.
        expect(window.handleDecodedValue('4600000000001')).toBe(true);
        await settle(10);

        expect(sheet().classList.contains('hidden')).toBe(true);
        expect(document.getElementById('food-modal').classList.contains('hidden')).toBe(false);
        expect(document.getElementById('food-barcode').value).toBe('4600000000001');
        expect(document.getElementById('food-modal-more').open).toBe(true);
        expect(posts()).toHaveLength(0);
        // No food database to ask: the miss says why, not "No product found".
        expect(window.safeToast).toHaveBeenCalledWith('Barcode lookup needs the food database, which isn’t available right now.', 'info');
    });

    it('a miss with a food database configured keeps "No product found"; a remoteHint replaces the not-configured copy', async () => {
        const { window } = env;
        window.CloudFoodSearch.remoteConfigured = vi.fn(async () => true);
        window.FoodLog.addSheet.open();
        await settle();
        window.handleDecodedValue('4600000000002');
        await settle(10);
        expect(window.safeToast).toHaveBeenCalledWith('No product found for that barcode. Enter it once and it will be found next time.', 'info');

        window.CloudFoodSearch.remoteConfigured = vi.fn(async () => false);
        window.CloudFoodSearch.remoteHint = vi.fn(async () => 'Food lookups paused until tomorrow.');
        window.FoodLog.addSheet.open();
        await settle();
        await window.FoodLog.addSheet.runSearch('oats', true);
        expect(env.document.getElementById('food-add-search-status').textContent).toBe('Food lookups paused until tomorrow.');
    });

    describe('a scanned staple you already have (kit FC1, med-5jq.7)', () => {
        const SCANNED = { name: 'Broccoli - K-Classic - 450 g', barcode: '4600000000116', carbs_100g: 3, protein_100g: 3, fat_100g: 0, energy_kcal_100g: 28 };
        const MINE = { id: 'p-broc', name: 'Broccoli', carbs_100g: 7, protein_100g: 3, fat_100g: 0, energy_kcal_100g: 34 };
        // food.stapleOffer returns the product with its portions, the same
        // payload search gives it (web/domain/food.js withPortions).
        const MINE_PORTIONS = { start_g: 150, chips: [{ g: 80 }, { g: 150 }, { g: 300 }] };
        const scan = async (mine) => {
            const { window } = env;
            window.CloudFoodSearch.remoteConfigured = vi.fn(async () => true);
            window.CloudFoodSearch.search = vi.fn(async (q, o) => (o && o.remote ? [{ ...SCANNED }] : []));
            window.CloudFoodSearch.stapleOffer = vi.fn(async () => mine);
            window.FoodLog.addSheet.open();
            await settle();
            window.handleDecodedValue(SCANNED.barcode);
            await settle(10);
        };
        const choices = () => Array.from(env.document.querySelectorAll('#food-add-offer-choices .wg-choice'));

        it('two choices replace the picked row, your food preselected; logging links the barcode to it', async () => {
            const { window, document } = env;
            await scan({ ...MINE, portions: MINE_PORTIONS });
            expect(window.CloudFoodSearch.stapleOffer).toHaveBeenCalledWith(SCANNED.name, SCANNED.barcode);
            expect(document.getElementById('food-add-offer').classList.contains('hidden')).toBe(false);
            expect(document.querySelector('#food-add-offer .wg-section__head').textContent).toBe('Scannedlog it as');
            expect(document.getElementById('food-add-results').classList.contains('hidden')).toBe(true);
            expect(choices().map((c) => c.textContent)).toEqual([
                'BroccoliYour food · 34 kcal / 100 g', 'Broccoli - K-Classic - 450 gNew food · 28 kcal / 100 g',
            ]);
            expect(choices().map((c) => c.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
            const primary = document.getElementById('food-add-primary-btn');
            // Your food's own chips (its search row's portions), the start selected.
            const offerChips = Array.from(document.querySelectorAll('#food-add-offer-portions .wg-pick'));
            expect(offerChips.map((b) => b.dataset.grams)).toEqual(['80', '150', '300']);
            expect(offerChips.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
            expect(document.querySelector('#food-add-offer-portions .wg-pickfield input')).not.toBeNull();
            expect(primary.textContent).toBe('Add 150 g · 51 kcal');
            document.querySelector('#food-add-offer-portions .wg-pick[data-grams="300"]').click();
            expect(primary.textContent).toBe('Add 300 g · 102 kcal');

            primary.click();
            await settle(10);
            expect(posts()).toHaveLength(1);
            expect(posts()[0][2]).toEqual(expect.objectContaining({
                name: 'Broccoli', product_id: 'p-broc', barcode: SCANNED.barcode, scanned_name: SCANNED.name, weight: 300,
            }));
        });

        it('"New food" logs the scanned product as a first scan; portions and the primary follow it', async () => {
            const { document } = env;
            await scan({ ...MINE });
            choices()[1].click();
            expect(choices().map((c) => c.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
            const primary = document.getElementById('food-add-primary-btn');
            expect(primary.textContent).toBe('Add 100 g · 28 kcal');

            primary.click();
            await settle(10);
            expect(posts()).toHaveLength(1);
            const payload = posts()[0][2];
            expect(payload).toEqual(expect.objectContaining({ name: SCANNED.name, barcode: SCANNED.barcode, weight: 100 }));
            expect(payload.product_id).toBeUndefined();
            expect(payload.scanned_name).toBeUndefined();
        });

        it('a text scan after an offer drops it: its results show and the old primary goes (Argus 16177)', async () => {
            const { window, document } = env;
            await scan({ ...MINE });
            window.CloudFoodSearch.search = vi.fn(async () => [{ id: 'p-milk', name: 'Milk', energy_kcal_100g: 64 }]);
            window.FoodLog.addSheet.onScan('Milk', '');
            await settle(10);
            expect(document.getElementById('food-add-offer').classList.contains('hidden')).toBe(true);
            expect(Array.from(document.querySelectorAll('#food-add-results .wg-food-add__result .wg-row__title')).map((n) => n.textContent)).toEqual(['Milk']);
            expect(document.getElementById('food-add-foot').classList.contains('hidden')).toBe(true);
        });

        it('no offer (a branded product, no match) → the single picked row as before', async () => {
            const { document } = env;
            await scan(null);
            expect(document.getElementById('food-add-offer').classList.contains('hidden')).toBe(true);
            expect(document.querySelectorAll('#food-add-results .wg-food-add__result')).toHaveLength(1);
            expect(document.getElementById('food-add-primary-btn').textContent).toBe('Add 100 g · 28 kcal');
        });
    });

    it('Esc closes the sheet', async () => {
        const { window } = env;
        window.FoodLog.addSheet.open();
        await settle();
        expect(sheet().classList.contains('hidden')).toBe(false);

        const e = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        window.document.body.dispatchEvent(e);

        expect(sheet().classList.contains('hidden')).toBe(true);
        expect(window.FoodLog.addSheet.isOpen()).toBe(false);
    });

    it('the time chip reveals its input when there is no programmatic picker, and re-hides it on the next open', async () => {
        const { window, document } = env;
        window.FoodLog.addSheet.open();
        await settle();
        const input = document.getElementById('food-add-datetime');
        input.showPicker = undefined;

        document.getElementById('food-add-time-btn').click();
        expect(input.classList.contains('hidden')).toBe(false);
        expect(input.value).not.toBe('');

        window.FoodLog.addSheet.close();
        window.FoodLog.addSheet.open();
        await settle();
        expect(input.classList.contains('hidden')).toBe(true);
    });

    // One Log sheet (kit LS1–LS4, med-aa18.4): Today's Log opens this sheet
    // with the other kinds (today.js logKinds, covered by today.render.test.js).
    describe('One Log sheet', () => {
        const asNeeded = JSON.stringify({ type: 'as_needed' });
        const MEDS = [
            { id: 2, name: 'Paracetamol', dosage: '500 mg', schedule: asNeeded, inventory_count: 20, archived: false, created_at: new Date().toISOString() },
            { id: 1, name: 'Ibuprofen', dosage: '400 mg', schedule: asNeeded, inventory_count: 12, archived: false, last_taken_at: new Date(new Date().setHours(0, 0, 0, 0)).toISOString() },
            { id: 3, name: 'Metformin', dosage: '850 mg', schedule: JSON.stringify({ type: 'daily', times: ['08:00'] }), archived: false },
            { id: 4, name: 'Cetirizine', dosage: '10 mg', schedule: asNeeded, archived: true },
        ];
        const fromToday = (extra) => {
            const runs = { bp: vi.fn(), weight: vi.fn(), note: vi.fn() };
            const kinds = [
                { id: 'bp', icon: 'activity', label: 'BP', run: runs.bp },
                { id: 'weight', icon: 'scale', label: 'Weight', run: runs.weight },
                { id: 'med', icon: 'pill', label: 'Med' },
                { id: 'note', icon: 'note', label: 'Note', run: runs.note },
            ];
            env.window.showAddFoodModal({ from: 'today', food: true, kinds, view: 'home', ...extra });
            return runs;
        };
        const title = () => env.document.getElementById('food-add-title').textContent;
        const hidden = (id) => env.document.getElementById(id).classList.contains('hidden');
        const also = () => Array.from(env.document.querySelectorAll('#food-add-also-row [data-log]')).map((b) => b.textContent);

        beforeEach(() => {
            env.window.medications = MEDS.map((m) => ({ ...m }));
        });

        it('LS1: from Today it is titled "Log" with an Also log row under the food paths, above Recent', async () => {
            const { document } = env;
            fromToday();
            await settle();
            expect(title()).toBe('Log');
            expect(hidden('food-add-also')).toBe(false);
            expect(also()).toEqual(['BP', 'Weight', 'Med', 'Note']);
            expect(document.querySelectorAll('#food-add-also-row .wg-btn.wg-btn--sm')).toHaveLength(4);
            const pane = Array.from(document.querySelector('[data-pane="home"]').children).map((n) => n.id);
            expect(pane.indexOf('food-add-tiles')).toBeLessThan(pane.indexOf('food-add-also'));
            expect(pane.indexOf('food-add-also')).toBeLessThan(pane.indexOf('food-add-recent-section'));
            expect(hidden('food-add-search-bar')).toBe(false);
            expect(hidden('food-add-time-btn')).toBe(false);
            expect(hidden('food-add-recent-section')).toBe(false);
        });

        it('each Also log button closes the sheet and runs its opener', async () => {
            const { document } = env;
            for (const id of ['bp', 'weight', 'note']) {
                const runs = fromToday();
                await settle();
                document.querySelector(`#food-add-also-row [data-log="${id}"]`).click();
                expect(sheet().classList.contains('hidden')).toBe(true);
                expect(runs[id]).toHaveBeenCalledTimes(1);
            }
        });

        it("LS4: Food's + has no row and keeps \"Log food\", even after a Today open", async () => {
            const { window, document } = env;
            fromToday();
            await settle();
            window.FoodLog.addSheet.close();
            document.getElementById('add-food-inline-btn').click();
            await settle();
            expect(sheet().classList.contains('hidden')).toBe(false);
            expect(title()).toBe('Log food');
            expect(hidden('food-add-also')).toBe(true);
            expect(document.querySelectorAll('#food-add-also-row [data-log]')).toHaveLength(0);
        });

        it('LS3: Food off → the kinds are the tiles; no search, food tiles, Recent, manual entry or time chip', async () => {
            const { document } = env;
            fromToday({ food: false });
            await settle();
            expect(title()).toBe('Log');
            expect(document.getElementById('food-add-eyebrow').textContent).toMatch(/^Now · \d\d:\d\d$/);
            const tiles = Array.from(document.querySelectorAll('#food-add-kinds .wg-action .wg-action__label')).map((n) => n.textContent);
            expect(tiles).toEqual(['BP', 'Weight', 'Med', 'Note']);
            expect(document.getElementById('food-add-kinds').classList.contains('wg-actions--4')).toBe(true);
            for (const id of ['food-add-search-bar', 'food-add-tiles', 'food-add-recent-section', 'food-add-manual-btn', 'food-add-time-btn', 'food-add-also']) {
                expect(hidden(id), id).toBe(true);
            }
            expect(apiCall.mock.calls.some(([url]) => String(url).startsWith('/api/food/log?'))).toBe(false);
        });

        it('LS2: Med lists only the When needed group, in My meds order, with stock and last dose', async () => {
            const { document } = env;
            // Pin the app window's clock (its own Date realm; the window is discarded per test) to local noon,
            // so the fixture and the render share one local day even if the real clock crosses midnight.
            const RealDate = env.window.Date;
            const noon = new RealDate(new RealDate().setHours(12, 0, 0, 0)).getTime();
            env.window.Date = class extends RealDate {
                constructor(...a) { if (a.length) super(...a); else super(noon); }
                static now() { return noon; }
            };
            env.window.medications.find((m) => m.id === 1).last_taken_at = new RealDate(new RealDate(noon).setHours(0, 0, 0, 0)).toISOString();
            fromToday();
            await settle();
            document.querySelector('#food-add-also-row [data-log="med"]').click();
            expect(sheet().classList.contains('hidden')).toBe(false);
            expect(title()).toBe('Log a med');
            expect(document.getElementById('food-add-eyebrow').textContent).toBe('When needed');
            expect(hidden('food-add-back-btn')).toBe(false);
            expect(document.getElementById('food-add-back-label').textContent).toBe('Log');
            expect(hidden('food-add-search-bar')).toBe(true);
            expect(hidden('food-add-time-btn')).toBe(true);
            const rows = Array.from(document.querySelectorAll('#food-add-med-list .wg-row'));
            expect(nestedControls(sheet())).toEqual([]);
            expect(rows.map((r) => r.querySelector('.wg-row__title').textContent)).toEqual(['Ibuprofen · 400 mg', 'Paracetamol · 500 mg']);
            expect(rows[0].querySelector('.wg-row__meta').textContent).toMatch(/^12 left · last \d\d:\d\d$/);
            expect(rows[1].querySelector('.wg-row__meta').textContent).toBe('20 left');

            document.getElementById('food-add-back-btn').click();
            expect(title()).toBe('Log');
            expect(hidden('food-add-also')).toBe(false);
        });

        it('LS2 Take: one log-past write at now, the sheet closed first, toast with the re-read count and an 8 s Undo', async () => {
            const { window, document } = env;
            let openAtPost = null;
            apiCall.mockImplementation(async (url, method) => {
                if (url === '/api/medications/log-past' && method === 'POST') {
                    openAtPost = !sheet().classList.contains('hidden');
                    return { id: 'intake-manual-1', status: 'TAKEN' };
                }
                if (String(url).startsWith('/api/medications')) {
                    return MEDS.map((m) => (m.id === 1 ? { ...m, inventory_count: 11, last_taken_at: new Date().toISOString() } : m));
                }
                if (String(url).startsWith('/api/food/log?')) return RECENT_GROUPS;
                return null;
            });
            fromToday();
            await settle();
            document.querySelector('#food-add-also-row [data-log="med"]').click();
            const before = Date.now();
            document.querySelector('#food-add-med-list .wg-row[data-med-id="1"] .wg-btn').click();
            await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalledWith('Ibuprofen taken', 'success', expect.any(Object)));

            const writes = apiCall.mock.calls.filter(([u, m]) => u === '/api/medications/log-past' && m === 'POST');
            expect(writes).toHaveLength(1);
            expect(writes[0][2].medication_id).toBe(1);
            expect(Math.abs(Date.parse(writes[0][2].taken_at) - before)).toBeLessThan(5000);
            expect(openAtPost).toBe(false);
            const opts = window.safeToast.mock.calls.find(([m]) => m === 'Ibuprofen taken')[2];
            expect(opts.detail).toMatch(/^Logged \d\d:\d\d · 11 left$/);
            expect(opts.action.label).toBe('Undo');
            expect(opts).toMatchObject({ duration: 8000, tapPause: true });
            expect(apiCall.mock.calls.some(([u]) => String(u).startsWith('/api/doses/act'))).toBe(false);
        });

        it('LS2 Undo: removes exactly the logged intake by its id, then toasts the restored count (bd med-aa18.5)', async () => {
            const { window, document } = env;
            let undone = false;
            // Fakes apishim: POST /log-past answers the new manual intake (medintake.js
            // logPast → toResponse), DELETE /log-past/:id answers unlog's
            // { status: 'deleted', id }, and GET /api/medications the derived stock.
            apiCall.mockImplementation(async (url, method) => {
                if (url === '/api/medications/log-past' && method === 'POST') return { id: 'intake-manual-7-1', status: 'TAKEN' };
                if (url === '/api/medications/log-past/intake-manual-7-1' && method === 'DELETE') {
                    undone = true;
                    return { status: 'deleted', id: 'intake-manual-7-1' };
                }
                if (String(url).startsWith('/api/medications')) {
                    return MEDS.map((m) => (m.id === 1 && !undone ? { ...m, inventory_count: 11, last_taken_at: new Date().toISOString() } : m));
                }
                if (String(url).startsWith('/api/food/log?')) return RECENT_GROUPS;
                return null;
            });
            fromToday();
            await settle();
            document.querySelector('#food-add-also-row [data-log="med"]').click();
            document.querySelector('#food-add-med-list .wg-row[data-med-id="1"] .wg-btn').click();
            await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalledWith('Ibuprofen taken', 'success', expect.any(Object)));
            window.safeToast.mock.calls.find(([m]) => m === 'Ibuprofen taken')[2].action.onClick();
            await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalledWith('Ibuprofen dose removed', 'info', { detail: '12 left' }));
            const deletes = apiCall.mock.calls.filter(([, m]) => m === 'DELETE');
            expect(deletes.map(([u]) => u)).toEqual(['/api/medications/log-past/intake-manual-7-1']);
        });

        it('LS2 Take: a refresh that fails after the write still reads as taken, with no unconfirmed count', async () => {
            const { window, document } = env;
            apiCall.mockImplementation(async (url, method) => {
                if (url === '/api/medications/log-past' && method === 'POST') return { id: 'intake-manual-2', status: 'TAKEN' };
                if (String(url).startsWith('/api/medications') || String(url).startsWith('/api/doses')) throw new Error('offline');
                if (String(url).startsWith('/api/food/log?')) return RECENT_GROUPS;
                return null;
            });
            fromToday();
            await settle();
            document.querySelector('#food-add-also-row [data-log="med"]').click();
            document.querySelector('#food-add-med-list .wg-row[data-med-id="1"] .wg-btn').click();
            await vi.waitFor(() => expect(window.safeToast).toHaveBeenCalledWith('Ibuprofen taken', 'success', expect.any(Object)));
            const opts = window.safeToast.mock.calls.find(([m]) => m === 'Ibuprofen taken')[2];
            expect(opts.detail).toMatch(/^Logged \d\d:\d\d$/);
            expect(window.safeToast.mock.calls.some(([, type]) => type === 'error')).toBe(false);
        });

        it('LS2 row tap → the log_past sheet for another time', async () => {
            const { window, document } = env;
            window.logMedicationPast = vi.fn();
            fromToday();
            await settle();
            document.querySelector('#food-add-also-row [data-log="med"]').click();
            document.querySelector('#food-add-med-list .wg-row[data-med-id="2"] .wg-row__title').click();
            expect(sheet().classList.contains('hidden')).toBe(true);
            expect(window.logMedicationPast).toHaveBeenCalledWith(2, 'Paracetamol');
            expect(apiCall.mock.calls.some(([, m]) => m === 'POST')).toBe(false);
        });

        it('Food off with Med the one kind: the Med pane is the sheet, no Back', async () => {
            fromToday({ food: false, kinds: [{ id: 'med', icon: 'pill', label: 'Med' }], view: 'med' });
            await settle();
            expect(title()).toBe('Log a med');
            expect(hidden('food-add-back-btn')).toBe(true);
            expect(env.document.querySelectorAll('#food-add-med-list .wg-row')).toHaveLength(2);
        });
    });

    // Add on the day on screen (kit FD1–FD7, med-26wb). Today is Wednesday 23.12.2026, 12:58.
    describe('an earlier day on the Food page', () => {
        const MON = '2026-12-21';
        const byId = (id) => env.document.getElementById(id);
        const text = (id) => byId(id).textContent;
        const hidden = (id) => byId(id).classList.contains('hidden');
        const iconOf = (id) => byId(id).querySelector('.wg-ico').dataset.icon;
        const clock = (at, opts) => setPageClock(env.window, at, opts);
        const add = () => byId('add-food-inline-btn').click();
        const show = (day) => { byId('food-date-filter').value = day; };
        const on = async (day) => { show(day); add(); await settle(); };
        const meal = (name, row = 'food-add-day-picks') => byId(row).querySelector(`[data-meal="${name}"]`);
        const local = (iso) => {
            const d = new Date(iso);
            const two = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
        };
        const saved = () => posts().map(([, , body]) => local(body.eaten_at));
        const relogYogurt = async () => {
            env.document.querySelector('#food-add-recent button[aria-label="Add Greek yogurt 170 g"]').click();
            await settle(10);
        };
        const lastToast = () => env.window.safeToast.mock.calls.at(-1);
        const setSheetTime = (value) => {
            byId('food-add-datetime').value = value;
            byId('food-add-datetime').dispatchEvent(new env.window.Event('change'));
        };
        const emptyDay = async (label) => {
            const card = env.window.renderFoodEmptyDay(byId('food-date-filter').value);
            env.document.body.appendChild(card);
            Array.from(card.querySelectorAll('button')).find((b) => b.textContent.trim() === label).click();
            await settle();
        };

        beforeEach(() => clock('2026-12-23T12:58'));

        it('FD2/FD4: Add names Monday with the clock time and the meal row, saves there, and the page stays', async () => {
            await on(MON);
            expect(text('food-add-eyebrow')).toBe('Log food');
            expect(text('food-add-title')).toBe('Mon 21.12');
            expect(text('food-add-time-label')).toBe('12:58');
            expect(iconOf('food-add-time-btn')).toBe('calendar');
            expect(hidden('food-add-day-picks')).toBe(false);
            expect(meal('Lunch').getAttribute('aria-pressed')).toBe('true');

            await relogYogurt();
            expect(saved()).toEqual(['2026-12-21 12:58']);
            expect(byId('food-date-filter').value).toBe(MON);
            expect(lastToast()).toEqual(['Logged Greek yogurt · 170 g', 'success', { detail: 'Mon 21.12 · Lunch' }]);
        });

        it('FD3: Dinner is 19:00; the next Add on that day starts there, another day and a reload start at the clock', async () => {
            await on(MON);
            meal('Dinner').click();
            expect(text('food-add-time-label')).toBe('19:00');
            expect(meal('Dinner').getAttribute('aria-pressed')).toBe('true');
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-21 19:00']);

            await on(MON);
            expect(text('food-add-time-label')).toBe('19:00');
            env.window.FoodLog.addSheet.close();
            await on('2026-12-22');
            expect(text('food-add-title')).toBe('Yesterday');
            expect(text('food-add-time-label')).toBe('12:58');

            env.cleanup();
            env = loadFrontendEnv();
            clock('2026-12-23T12:58');
            env.window.apiCall = vi.fn(async () => []);
            await on(MON);
            expect(text('food-add-time-label')).toBe('12:58');
        });

        it('a time is remembered only once the save went through', async () => {
            await on(MON);
            meal('Dinner').click();
            apiCall.mockImplementation(async () => null);
            await env.window.FoodLog.addSheet.relog({ name: 'Banana', weight: 120 });
            env.window.FoodLog.addSheet.close();
            await on(MON);
            expect(text('food-add-time-label')).toBe('12:58');
        });

        it('between 00:00 and 05:00 an earlier day starts at 22:00', async () => {
            for (const [now, time] of [['00:00', '22:00'], ['00:30', '22:00'], ['04:59', '22:00'], ['05:00', '05:00']]) {
                clock(`2026-12-23T${now}`);
                await on('2026-12-22');
                expect([text('food-add-title'), text('food-add-time-label')]).toEqual(['Yesterday', time]);
                env.window.FoodLog.addSheet.close();
            }
        });

        it('a clock change that removes the time never moves the entry to the day after', async () => {
            clock('2026-12-23T23:30', { skippedHour: 23 });
            await on(MON);
            expect(text('food-add-title')).toBe('Mon 21.12');
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-21 22:00']);
            // Removed in the middle of the day it only moves on by the hour.
            env.window.FoodLog.addSheet.close();
            clock('2026-12-23T12:58', { skippedHour: 12 });
            await on('2026-12-20');
            expect(text('food-add-time-label')).toBe('13:58');
        });

        it('FD7: today, and Log on Today with an earlier day in Food, open as now without the meal row', async () => {
            for (const open of [() => on('2026-12-23'), () => on(''), async () => {
                show(MON);
                env.window.showAddFoodModal({ from: 'today' });
                await settle();
            }]) {
                await open();
                expect(text('food-add-eyebrow')).toBe('Lunch');
                expect(text('food-add-title')).toMatch(/^Log( food)?$/);
                expect(text('food-add-time-label')).toBe('Now 12:58');
                expect(iconOf('food-add-time-btn')).toBe('clock');
                expect(hidden('food-add-day-picks')).toBe(true);
                await relogYogurt();
                expect(lastToast()).toEqual(['Logged Greek yogurt · 170 g', 'success']);
            }
            expect(saved()).toEqual(Array(3).fill('2026-12-23 12:58'));
        });

        it('a day changed inside the sheet: the look follows it both ways, the page stays, the message names the day', async () => {
            await on('2026-12-23');
            setSheetTime('2026-12-21T08:15');
            expect(text('food-add-title')).toBe('Mon 21.12');
            expect(hidden('food-add-day-picks')).toBe(false);
            setSheetTime('2026-12-23T09:00');
            expect(text('food-add-title')).toBe('Log food');
            expect(text('food-add-time-label')).toBe('Today 09:00');
            expect(iconOf('food-add-time-btn')).toBe('clock');
            expect(hidden('food-add-day-picks')).toBe(true);
            setSheetTime('2026-12-21T08:15');
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-21 08:15']);
            expect(byId('food-date-filter').value).toBe('2026-12-23');
            expect(lastToast()[2]).toEqual({ detail: 'Mon 21.12 · Breakfast' });
        });

        it('a sheet opened on Monday and set to today says so in the message', async () => {
            await on(MON);
            setSheetTime('2026-12-23T12:30');
            await relogYogurt();
            expect(lastToast()[2]).toEqual({ detail: 'Today · Lunch' });
        });

        it('a day after today on screen: Add means now, and the message says Today', async () => {
            await on('2026-12-24');
            expect(text('food-add-title')).toBe('Log food');
            expect(text('food-add-time-label')).toBe('Now 12:58');
            expect(hidden('food-add-day-picks')).toBe(true);
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-23 12:58']);
            expect(byId('food-date-filter').value).toBe('2026-12-24');
            expect(lastToast()[2]).toEqual({ detail: 'Today · Lunch' });
        });

        it('midnight: a sheet that names a day keeps it, a Now sheet means the new now', async () => {
            clock('2026-12-23T23:58');
            await on(MON);
            clock('2026-12-24T00:03');
            await relogYogurt();
            await on('2026-12-24');
            env.window.FoodLog.addSheet.close();
            clock('2026-12-23T23:58');
            await on('2026-12-23');
            clock('2026-12-24T00:03');
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-21 23:58', '2026-12-24 00:03']);
        });

        it('the page left open overnight: Add names Yesterday and saves to the day on screen', async () => {
            show('2026-12-23');
            clock('2026-12-24T12:58');
            add();
            await settle();
            expect(text('food-add-title')).toBe('Yesterday');
            await relogYogurt();
            expect(saved()).toEqual(['2026-12-23 12:58']);
        });

        it('empty day: Search and Scan keep the day through results and a scanned product', async () => {
            show(MON);
            env.window.CloudFoodSearch.search = vi.fn(async () => [{ ...OAT, barcode: '4600000000001' }]);
            await emptyDay('Search');
            byId('food-add-search').value = 'oat';
            await env.window.FoodLog.addSheet.runSearch('oat', false);
            expect(text('food-add-title')).toBe('Mon 21.12');
            env.document.querySelector('#food-add-results button[aria-label="Add Oat flakes 60 g"]').click();
            await settle(10);

            const scanner = vi.spyOn(env.window.ModalManager.foodScanner, 'open').mockImplementation(() => {});
            await emptyDay('Scan');
            expect(scanner).toHaveBeenCalledTimes(1);
            await env.window.FoodLog.addSheet.onScan('4600000000001', '4600000000001');
            expect(text('food-add-title')).toBe('Mon 21.12');
            byId('food-add-primary-btn').click();
            await settle(10);
            expect(saved()).toEqual(['2026-12-21 12:58', '2026-12-21 12:58']);
        });

        it('FD5: Describe keeps the day in describe and review; the summary names day and meal', async () => {
            const items = [{ name: 'Rice', weight: 100, carbs: 28, protein: 3, fat: 0, calories: 130, carbs_100g: 28, protein_100g: 3, fat_100g: 0 }];
            const ai = {
                parseMealFromDescription: vi.fn(async () => ({ items })),
                logParsedItems: vi.fn(async () => ({ items: [{ id: 1, ...items[0] }], failed: 0 })),
            };
            env.window.CloudFoodAI = ai;
            const summary = vi.fn();
            env.window.showFoodPhotoSummary = summary;
            show(MON);
            await emptyDay('Describe');
            expect([text('food-add-eyebrow'), text('food-add-title')]).toEqual(['Describe · AI', 'Mon 21.12']);
            meal('Dinner', 'food-add-meal-picks').click();
            byId('food-add-describe-text').value = 'rice';
            byId('food-add-primary-btn').click();
            await settle(10);
            expect([text('food-add-eyebrow'), text('food-add-title'), text('food-add-time-label')]).toEqual(['Review · 1 item', 'Mon 21.12', '19:00']);
            byId('food-add-primary-btn').click();
            await vi.waitFor(() => expect(summary).toHaveBeenCalledTimes(1));
            expect(local(ai.logParsedItems.mock.calls[0][1].eatenAt)).toBe('2026-12-21 19:00');
            expect(summary.mock.calls[0][0].day).toBe('Mon 21.12 · Dinner');
            await on(MON);
            expect(text('food-add-time-label')).toBe('19:00');
        });

        const saveManual = async () => {
            byId('food-name').value = 'Goulash';
            byId('food-weight').value = '350';
            byId('food-modal-save-btn').click();
            await settle(10);
        };

        it('FD6: the manual form from a Monday sheet has the day as title and in When, and saves there', async () => {
            await on(MON);
            meal('Dinner').click();
            byId('food-add-manual-btn').click();
            expect(byId('food-modal-title').innerText).toBe('Manual entry');
            expect(text('food-modal-day')).toBe('Mon 21.12');
            expect(text('food-datetime-label')).toBe('Mon 21.12 19:00');
            expect(iconOf('food-datetime-btn')).toBe('calendar');
            await saveManual();
            expect(saved()).toEqual(['2026-12-21 19:00']);
            expect(lastToast()).toEqual(['Logged Goulash · 350 g', 'success', { detail: 'Mon 21.12 · Dinner' }]);
            await on(MON);
            expect(text('food-add-time-label')).toBe('19:00');
        });

        it('the manual form on today is as before, without a message', async () => {
            await on('2026-12-23');
            byId('food-add-manual-btn').click();
            expect(text('food-modal-day')).toBe('Food');
            expect(text('food-datetime-label')).toBe('Today 12:58');
            expect(iconOf('food-datetime-btn')).toBe('clock');
            await saveManual();
            expect(saved()).toEqual(['2026-12-23 12:58']);
            expect(env.window.safeToast).not.toHaveBeenCalled();
        });

        it('Edit entry gets the weekday in When and nothing else', () => {
            env.window.FoodLog.setCurrent({ 7: { id: 7, name: 'Oatmeal', weight: 200, eaten_at: new Date('2026-12-21T08:15').toISOString() } });
            env.window.editFoodLog(7);
            expect(text('food-datetime-label')).toBe('Mon 21.12 08:15');
            expect(text('food-modal-day')).toBe('Food');
            expect(iconOf('food-datetime-btn')).toBe('clock');
        });
    });
});
