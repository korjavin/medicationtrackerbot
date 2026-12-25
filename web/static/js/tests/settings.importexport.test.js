// Settings → Import/Export section (C2e Task 6). Pin the contract:
//
//   - export reads the vault via window.CloudVault.exportAll and downloads
//     a Blob whose JSON parses to { format: "medtracker-vault" }
//   - import happy path dispatches the backup JSON to
//     window.CloudVault.importAll only after the destructive confirm
//     resolves true
//   - neither path touches /api export/import routes

import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';
import { allowConsoleNoise } from './helpers/setup.js';
import { deriveDataKeys, generateDEK } from '../../../cloud/js/crypto.js';

// A minimal well-formed vault the export endpoint / CloudVault returns.
const SAMPLE_VAULT = {
    format: 'medtracker-vault',
    version: 1,
    exported_at: '2026-07-08T00:00:00Z',
    data: { diary: { notes: [] } }
};

// jsdom's Blob has no .text(); read it back through the env's FileReader
// (FileReader is a window global, not a Node one). location.reload is a
// jsdom navigation no-op, so the import success path needs no stubbing.
function blobBytes(window, blob) {
    return new Promise((resolve, reject) => {
        const r = new window.FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsArrayBuffer(blob);
    });
}

function blobText(window, blob) {
    return new Promise((resolve, reject) => {
        const r = new window.FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsText(blob);
    });
}

function setFile(window, input, name, jsonString) {
    // Use the env's File so the module's jsdom FileReader can read it back.
    const file = new window.File([jsonString], name, { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
}

describe('Settings → Import/Export section', () => {
    let env;

    beforeEach(() => {
        // The import success path calls location.reload(), which jsdom logs as a
        // "Not implemented: navigation" console.error — expected, not a failure.
        allowConsoleNoise();
        env = loadFrontendEnv();
        // Keep the real gzip/decode helpers (the export and import paths run
        // through them); stub only the age crypto. isAgeFile(false) by default —
        // tests drive plaintext .json files.
        env.window.BackupCrypto = {
            ...env.window.BackupCrypto,
            isAgeFile: vi.fn(() => false),
            encryptBackup: vi.fn(),
            decryptBackup: vi.fn()
        };
        env.safeConfirm = env.window.safeConfirm; // the real dialog
        env.window.safeConfirm = vi.fn(async () => true);
    });

    afterEach(() => {
        env.cleanup();
        env = null;
    });

    it('renders the section and exposes SettingsImportExport', () => {
        const { window, document } = env;
        expect(document.getElementById('settings-importexport')).not.toBeNull();
        expect(document.getElementById('importexport-export-btn')).not.toBeNull();
        expect(document.getElementById('importexport-import-file')).not.toBeNull();
        expect(typeof window.SettingsImportExport.export).toBe('function');
        expect(typeof window.SettingsImportExport.import).toBe('function');
    });

    it('the file picker accepts every shape export writes', () => {
        // Regression: accept=".json,.age" made the picker refuse the .json.gz
        // that an unencrypted export produces — the backup was unimportable.
        const accept = env.document.getElementById('importexport-import-file').getAttribute('accept');
        for (const ext of ['.gz', '.age', '.json']) expect(accept).toContain(ext);
    });

    it('the picker also accepts application/octet-stream so iOS leaves .age selectable', () => {
        // iOS maps accept to UTIs; .age has none and greys out. octet-stream
        // maps to public.data (any file); wrong picks are rejected after reading.
        expect(env.document.getElementById('importexport-import-file').getAttribute('accept')).toContain('application/octet-stream');
    });

    it('a wrong file is rejected with a clear toast, nothing is replaced', async () => {
        const { window, document } = env;
        window.SyncManager = { showToast: vi.fn() };
        window.CloudVault = { exportAll: vi.fn(), hasUserContent: async () => false,
            importAll: vi.fn(async () => { throw new Error('Not a medtracker-vault v1 backup (got format "x", version 1)'); }) };
        setFile(window, document.getElementById('importexport-import-file'), 'photo.json', '{"format":"x","version":1}');
        await window.SettingsImportExport.import();
        expect(window.SyncManager.showToast).toHaveBeenCalledWith(expect.stringMatching(/Not a medtracker-vault/), 'error');
    });

    // bd med-w614: refused because the account could not be loaded first.
    it('a refusal with a title is a dialog, not a toast', async () => {
        const { window, document } = env;
        window.SyncManager = { showToast: vi.fn() };
        window.safeAlert = vi.fn(async () => {});
        window.CloudVault = { exportAll: vi.fn(), hasUserContent: async () => false,
            importAll: vi.fn(async () => { throw Object.assign(new Error('Nothing was replaced.'), { alertTitle: 'Backup not restored' }); }) };
        setFile(window, document.getElementById('importexport-import-file'), 'vault.json', JSON.stringify(SAMPLE_VAULT));
        await window.SettingsImportExport.import();
        expect(window.safeAlert).toHaveBeenCalledWith('Nothing was replaced.', { title: 'Backup not restored' });
        expect(window.SyncManager.showToast).not.toHaveBeenCalled();
    });

    it('include-secrets checkbox is checked by default', () => {
        expect(env.document.getElementById('importexport-include-secrets').checked).toBe(true);
    });

    // med-c2b: the import passphrase is an answer to a question we can ask the
    // file itself. Kit S7 (bd med-ckm5.7): it is asked in a docked sheet over
    // the page (shot 09), and only for an age archive.
    describe('import passphrase sheet', () => {
        const sheet = () => env.document.getElementById('importexport-import-sheet');
        const open = () => !sheet().classList.contains('hidden');

        function pick(name, contents) {
            const input = env.document.getElementById('importexport-import-file');
            setFile(env.window, input, name, contents);
            input.dispatchEvent(new env.window.Event('change'));
        }

        it('no passphrase field lives on the page', () => {
            const pass = env.document.getElementById('importexport-import-passphrase');
            expect(pass.closest('.wg-settings-page')).toBeNull();
            expect(pass.closest('#importexport-import-sheet')).not.toBeNull();
        });

        it('a plaintext archive restores without asking', async () => {
            const { window } = env;
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}), hasUserContent: async () => false };
            pick('vault.json', JSON.stringify(SAMPLE_VAULT));
            await window.SettingsImportExport.import();
            expect(open()).toBe(false);
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        });

        it('an age archive says encrypted on the picker', async () => {
            env.window.BackupCrypto.isAgeFile = vi.fn(() => true);
            pick('vault.json.gz.age', 'age-encryption.org/v1\n');
            const meta = env.document.querySelector('[data-file-input="importexport-import-file"] .wg-file__meta');
            await vi.waitFor(() => expect(meta.textContent).toMatch(/· encrypted$/));
        });

        it('an age archive asks in the sheet, decrypts with the typed passphrase, then clears it', async () => {
            const { window, document } = env;
            window.BackupCrypto.isAgeFile = vi.fn(() => true);
            window.BackupCrypto.decryptBackup = vi.fn(async () => new TextEncoder().encode(JSON.stringify(SAMPLE_VAULT)));
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}), hasUserContent: async () => false };
            pick('vault.json.gz.age', 'age-encryption.org/v1\n');
            const done = window.SettingsImportExport.import();
            await vi.waitFor(() => expect(open()).toBe(true));
            expect(document.getElementById('importexport-sheet-backdrop').hidden).toBe(false);
            // An empty Decrypt keeps the sheet open.
            document.getElementById('importexport-import-decrypt').click();
            expect(open()).toBe(true);
            const pass = document.getElementById('importexport-import-passphrase');
            pass.value = 'pw';
            document.getElementById('importexport-import-decrypt').click();
            await done;
            expect(open()).toBe(false);
            expect(document.getElementById('importexport-sheet-backdrop').hidden).toBe(true);
            expect(window.BackupCrypto.decryptBackup).toHaveBeenCalledWith(expect.anything(), 'pw');
            expect(pass.value).toBe('');
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        });

        it('closing the sheet restores nothing and frees Restore', async () => {
            const { window, document } = env;
            window.BackupCrypto.isAgeFile = vi.fn(() => true);
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}), hasUserContent: async () => false };
            pick('vault.json.gz.age', 'age-encryption.org/v1\n');
            const done = window.SettingsImportExport.import();
            await vi.waitFor(() => expect(open()).toBe(true));
            sheet().querySelector('[data-sheet-close]').click();
            await done;
            expect(window.BackupCrypto.decryptBackup).not.toHaveBeenCalled();
            expect(window.CloudVault.importAll).not.toHaveBeenCalled();
            // The re-entry guard is released: Restore asks again.
            const again = window.SettingsImportExport.import();
            await vi.waitFor(() => expect(open()).toBe(true));
            document.getElementById('importexport-sheet-backdrop').click();
            await again;
            expect(open()).toBe(false);
        });

        // The kit's display rules outrank the UA [hidden] rule; pin the guards
        // that keep [hidden] authoritative on the page and in the sheets.
        it('has CSS rules making [hidden] actually hide', async () => {
            const { readFile } = await import('node:fs/promises');
            const css = await readFile(
                new URL('../../css/styles.css', import.meta.url), 'utf8');
            expect(css).toMatch(/\.wg-settings-page \[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
            expect(css).toMatch(/\.wg-importexport-sheet \[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
            // Over the pushed page (--z-modal), on the backdrop's layer.
            expect(css).toMatch(/\.wg-importexport-sheet\s*\{[^}]*z-index:\s*var\(--z-confirm\)/);
            expect(css).toMatch(/\.wg-importexport-backdrop\s*\{[^}]*z-index:\s*var\(--z-confirm\)/);
            // Not the in-page dialog's class: its presence means a dialog is open.
            expect(env.document.querySelector('.mt-confirm-backdrop')).toBeNull();
        });
    });

    // Kit S7 (bd med-ckm5.7) as the W5 page (bd med-ta2n.5): Back up, Restore,
    // Sync (local; it replaced Move), Danger in that order, one sun on the page.
    it('lays the page out as Back up, Restore, Sync, Danger', () => {
        const { document } = env;
        const heads = [...document.querySelectorAll('#settings-importexport > .wg-section > .wg-section__head .wg-eyebrow')]
            .map((e) => e.textContent);
        expect(heads.filter((h) => ['Back up', 'Restore', 'Sync', 'Danger'].includes(h)))
            .toEqual(['Back up', 'Restore', 'Sync', 'Danger']);
        expect(heads).not.toContain('Move to a cloud account');
        expect(document.querySelectorAll('[data-settings-page="backup"] .wg-btn--primary')).toHaveLength(1);
        expect(document.getElementById('importexport-export-btn').textContent).toBe('Save a backup');
        const erase = document.getElementById('importexport-local-erase-btn');
        expect(erase.classList.contains('wg-setting--boxed')).toBe(true);
        expect(erase.closest('section').querySelector('.wg-eyebrow--danger')).not.toBeNull();
    });

    // med-xso6.24 (kit S3): the native file input is hidden behind a kit
    // .wg-file picker whose Choose button opens it and whose row shows the file.
    describe('restore file picker', () => {
        function picker() {
            return env.document.querySelector('#settings-importexport .wg-file[data-file-input="importexport-import-file"]');
        }

        it('hides the native input and shows the empty picker', () => {
            const input = env.document.getElementById('importexport-import-file');
            expect(input.hidden).toBe(true);
            const p = picker();
            expect(p).not.toBeNull();
            expect(p.classList.contains('wg-file--filled')).toBe(false);
            expect(p.querySelector('[data-file-clear]').hidden).toBe(true);
            expect(p.querySelector('[data-file-choose]').hidden).toBe(false);
        });

        // med-5jsn: the name/meta spans must stack, or the meta runs inline
        // after the name and under the Choose button. jsdom has no layout,
        // so pin the kit rule itself.
        it('stacks the picker name above its meta line', async () => {
            const fs = await import('node:fs');
            const css = fs.readFileSync(new URL('../../css/components.css', import.meta.url), 'utf8');
            expect(css).toMatch(/\.wg-file__name,\.wg-file__meta\{display:block\}/);
        });

        // med-5jsn: opening the page by tap focuses Back without a ring;
        // a keyboard opener (focus-visible) keeps it.
        it('opens the page with Back focused but no ring after a tap', () => {
            const { window, document } = env;
            const focus = vi.spyOn(window.HTMLElement.prototype, 'focus');
            const page = window.SettingsView.openSettingsPage('backup');
            const back = page.el.querySelector('.wg-back');
            expect(focus.mock.contexts).toContain(back);
            const call = focus.mock.calls[focus.mock.contexts.indexOf(back)];
            expect(call[0]).toEqual({ focusVisible: false });
            expect(document.activeElement).toBe(back);
        });

        it('Choose opens the native input', () => {
            const input = env.document.getElementById('importexport-import-file');
            const click = vi.spyOn(input, 'click').mockImplementation(() => {});
            picker().querySelector('[data-file-choose]').click();
            expect(click).toHaveBeenCalledTimes(1);
        });

        it('fills with the file name on pick and clears back to empty', async () => {
            const input = env.document.getElementById('importexport-import-file');
            setFile(env.window, input, 'vault.json.gz', JSON.stringify(SAMPLE_VAULT));
            input.dispatchEvent(new env.window.Event('change'));
            const p = picker();
            await vi.waitFor(() => expect(p.classList.contains('wg-file--filled')).toBe(true));
            expect(p.textContent).toContain('vault.json.gz');
            expect(p.querySelector('[data-file-clear]').hidden).toBe(false);

            Object.defineProperty(input, 'files', { configurable: true, value: [] });
            p.querySelector('[data-file-clear]').click();
            await vi.waitFor(() => expect(p.classList.contains('wg-file--filled')).toBe(false));
            expect(p.textContent).toContain('Choose a backup file');
        });
    });

    // med-xso6.24: replacing the vault is the one irreversible action here —
    // it goes through the kit's typed-confirm dialog, destructive styling.
    it('import asks for a typed, destructive confirm', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}) };
        setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));
        await window.SettingsImportExport.import();
        const opts = window.safeConfirm.mock.calls[0][2];
        expect(opts).toMatchObject({ destructive: true, typedConfirm: 'REPLACE', confirmLabel: 'Replace' });
        expect(opts.facts.map((f) => !!f.gone)).toEqual([true, false]);
    });

    // med-eyos: an empty target vault has nothing to lose, so no typed confirm;
    // anything but an explicit `false` from the probe keeps it (fail closed).
    describe('empty-vault restore skips the typed confirm', () => {
        async function run(probe) {
            const { window, document } = env;
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}), ...(probe ? { hasUserContent: probe } : {}) };
            setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));
            await window.SettingsImportExport.import();
            return window;
        }
        it('probe false: imports with no dialog', async () => {
            const window = await run(vi.fn(async () => false));
            expect(window.safeConfirm).not.toHaveBeenCalled();
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        });
        it('probe true: typed confirm, cancel aborts', async () => {
            env.window.safeConfirm = vi.fn(async () => false);
            const window = await run(vi.fn(async () => true));
            expect(window.safeConfirm).toHaveBeenCalledTimes(1);
            expect(window.CloudVault.importAll).not.toHaveBeenCalled();
        });
        it('probe rejects: confirm still asked', async () => {
            const window = await run(vi.fn(async () => { throw new Error('boom'); }));
            expect(window.safeConfirm).toHaveBeenCalledTimes(1);
        });
        it('probe missing/undefined: confirm still asked', async () => {
            const window = await run(vi.fn(async () => undefined));
            expect(window.safeConfirm).toHaveBeenCalledTimes(1);
        });
    });

    // bd med-o7zq.38: a mode-switch pickup onto a side that already has
    // records offers Merge / Replace / Cancel (D1 med-ckm5.5: Merge
    // preselected, Continue); Replace asks the typed REPLACE confirm, like
    // the file Restore above.
    describe('move/leave pickup: Merge / Replace / Cancel', () => {
        const JSON_STR = JSON.stringify(SAMPLE_VAULT);
        async function pickup(source, choice, { content = true, confirm = true, upload } = {}) {
            const { window } = env;
            window.safeChoose = vi.fn(async () => choice);
            window.safeConfirm = vi.fn(async () => confirm);
            window.safeAlert = vi.fn(async () => {});
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => upload && { upload }), hasUserContent: vi.fn(async () => content) };
            const beforeReload = vi.fn(async () => {});
            const result = await window.SettingsImportExport.restoreVault(JSON_STR, { source, beforeReload });
            return { window, result, beforeReload };
        }

        it('leave: asks the choice with the leave copy', async () => {
            const { window } = await pickup('leave', null);
            expect(window.safeChoose).toHaveBeenCalledTimes(1);
            const [msg, choices, opts] = window.safeChoose.mock.calls[0];
            expect(choices.map((c) => c.value)).toEqual(['merge', 'replace']);
            expect(msg).toMatch(/Your account is not changed/);
            expect(opts.title).toMatch(/^Records already on this /);
        });

        it('move: asks the choice with the move copy', async () => {
            const { window } = await pickup('move', null);
            const [msg, choices, opts] = window.safeChoose.mock.calls[0];
            expect(choices.map((c) => c.value)).toEqual(['merge', 'replace']);
            expect(msg).toMatch(/is not changed/);
            expect(opts.title).toBe('Records already in your account');
        });

        it.each(['move', 'leave'])('%s: merge imports with mode merge and no confirm', async (source) => {
            const { window, result } = await pickup(source, 'merge');
            expect(window.safeConfirm).not.toHaveBeenCalled();
            expect(window.CloudVault.importAll).toHaveBeenCalledWith(JSON_STR, { mode: 'merge', ...(source === 'move' && { source }) });
            expect(result).toEqual({ imported: true });
        });

        it.each(['move', 'leave'])('%s: replace confirms once, destructive, typed REPLACE, then imports with mode replace', async (source) => {
            const { window } = await pickup(source, 'replace');
            expect(window.safeConfirm).toHaveBeenCalledTimes(1);
            const opts = window.safeConfirm.mock.calls[0][2];
            expect(opts).toMatchObject({ destructive: true, confirmLabel: 'Replace', typedConfirm: 'REPLACE' });
            expect(window.CloudVault.importAll).toHaveBeenCalledWith(JSON_STR, { mode: 'replace', ...(source === 'move' && { source }) });
        });

        it.each(['move', 'leave'])('%s: replace declined imports nothing', async (source) => {
            const { window, result, beforeReload } = await pickup(source, 'replace', { confirm: false });
            expect(window.CloudVault.importAll).not.toHaveBeenCalled();
            expect(beforeReload).not.toHaveBeenCalled();
            expect(result).toEqual({ imported: false, cancelled: true });
        });

        // bd med-o7zq.42: Cancel = nothing happened, so no dialog follows it.
        it.each(['move', 'leave'])('%s: cancel imports nothing and shows nothing after it', async (source) => {
            const { window, result, beforeReload } = await pickup(source, null);
            expect(window.CloudVault.importAll).not.toHaveBeenCalled();
            expect(beforeReload).not.toHaveBeenCalled();
            expect(result).toEqual({ imported: false, cancelled: true });
            expect(window.safeAlert).not.toHaveBeenCalled();
        });

        it.each(['move', 'leave'])('%s: probe false imports with no dialog', async (source) => {
            const { window, result, beforeReload } = await pickup(source, 'merge', { content: false });
            expect(window.safeChoose).not.toHaveBeenCalled();
            expect(window.safeConfirm).not.toHaveBeenCalled();
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
            expect(beforeReload).toHaveBeenCalledTimes(1);
            expect(result).toEqual({ imported: true });
        });

        // bd med-y5xo: the page after the reload says it (cloud-boot.js), once
        // the account has loaded; the hook learns it, so the move claims nothing.
        it('move: overtaken by another device\'s restore shows no dialog here and tells beforeReload', async () => {
            const { window, beforeReload } = await pickup('move', 'merge', { upload: 'overtaken' });
            expect(window.safeAlert).not.toHaveBeenCalled();
            expect(beforeReload).toHaveBeenCalledExactlyOnceWith('overtaken');
        });
    });

    it('export passes includeSecrets:false through to CloudVault', async () => {
        const { window, document } = env;
        document.getElementById('importexport-include-secrets').checked = false;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn() };
        window.downloadBlobAsFile = () => {};

        await window.SettingsImportExport.export();

        expect(window.CloudVault.exportAll).toHaveBeenCalledWith({ includeSecrets: false });
    });

    it('export downloads a gzipped medtracker-vault blob from CloudVault.exportAll', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn() };
        const downloads = [];
        window.downloadBlobAsFile = (blob, filename) => downloads.push({ blob, filename });

        await window.SettingsImportExport.export();
        // Nothing is written until Save to device on the Backup ready sheet.
        expect(downloads).toHaveLength(0);
        document.getElementById('importexport-ready-save').click();

        expect(window.CloudVault.exportAll).toHaveBeenCalledWith({ includeSecrets: true });
        expect(downloads).toHaveLength(1);
        expect(downloads[0].filename).toMatch(/^medtracker-vault-\d{4}-\d{2}-\d{2}\.json\.gz$/);
        // The blob is a real gzip member that gunzips back to the vault.
        const gz = new Uint8Array(await blobBytes(window, downloads[0].blob));
        expect(window.BackupCrypto.isGzipFile(gz)).toBe(true);
        const parsed = JSON.parse(await window.BackupCrypto.gunzipToString(gz));
        expect(parsed.format).toBe('medtracker-vault');
    });

    // bd med-nvd4: a slow export showed nothing and looked stuck. The status line
    // walks preparing → encrypting, hides for Backup ready, and says "Backup
    // exported" after Save; the button is busy meanwhile, and a failure stays
    // on screen as an error.
    it('encrypted export shows progress, then Backup ready, through the real button', async () => {
        const { window, document } = env;
        let release;
        window.CloudVault = {
            exportAll: vi.fn(() => new Promise((r) => { release = () => r(JSON.stringify(SAMPLE_VAULT)); })),
            importAll: vi.fn(),
        };
        window.BackupCrypto.encryptBackup = vi.fn(async () => new Uint8Array([1, 2, 3]));
        const downloads = [];
        window.downloadBlobAsFile = (blob, filename) => downloads.push(filename);
        const btn = document.getElementById('importexport-export-btn');
        const status = document.getElementById('importexport-export-status');
        const sheet = document.getElementById('importexport-export-sheet');
        const confirm = document.getElementById('importexport-export-confirm');
        expect(status.hidden).toBe(true);

        // Export backup opens the passphrase sheet (kit S7, shot 09); its foot
        // names what it will do.
        btn.click();
        expect(sheet.classList.contains('hidden')).toBe(false);
        expect(confirm.textContent).toBe('Export without encryption');
        const pass = document.getElementById('importexport-export-passphrase');
        pass.value = 'pw';
        pass.dispatchEvent(new window.Event('input'));
        expect(confirm.textContent).toBe('Encrypt and export');
        confirm.click();
        await vi.waitFor(() => expect(window.CloudVault.exportAll).toHaveBeenCalled());
        expect(sheet.classList.contains('hidden')).toBe(true);
        expect(pass.value).toBe('');
        expect(status.hidden).toBe(false);
        expect(status.textContent).toMatch(/Preparing your backup/);
        expect(btn.disabled).toBe(true);
        btn.click(); // re-entry ignored while busy
        release();

        const ready = document.getElementById('importexport-ready-sheet');
        await vi.waitFor(() => expect(ready.classList.contains('hidden')).toBe(false));
        expect(window.BackupCrypto.encryptBackup).toHaveBeenCalledTimes(1);
        expect(window.CloudVault.exportAll).toHaveBeenCalledTimes(1);
        expect(btn.disabled).toBe(false);
        // Nothing saved yet: the page claims no backup until Save or Share.
        expect(status.hidden).toBe(true);
        expect(document.getElementById('importexport-ready-meta').textContent).toBe('1 KB · encrypted with your passphrase');
        document.getElementById('importexport-ready-save').click();
        expect(downloads).toHaveLength(1);
        expect(ready.classList.contains('hidden')).toBe(true);
        expect(status.hidden).toBe(false);
        expect(status.classList.contains('wg-error')).toBe(false);
        // Save can't see a cancelled Save As, so it never claims "exported".
        expect(status.textContent).toMatch(/^Backup downloaded: medtracker-vault-.*\.json\.gz\.age\. Check that it saved/);
        expect(status.textContent).not.toMatch(/exported/);
    });

    it('dismissing Backup ready saves nothing and says nothing was saved', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn(), markBackup: vi.fn() };
        window.downloadBlobAsFile = vi.fn();
        window.localStorage.removeItem('wg.backup.last');
        window.SettingsImportExport.load();
        document.getElementById('importexport-include-secrets').checked = false;

        await window.SettingsImportExport.export();

        const ready = document.getElementById('importexport-ready-sheet');
        expect(ready.classList.contains('hidden')).toBe(false);
        ready.querySelector('[data-sheet-close]').click();
        expect(ready.classList.contains('hidden')).toBe(true);
        expect(window.downloadBlobAsFile).not.toHaveBeenCalled();
        expect(document.getElementById('importexport-export-status').hidden).toBe(true);
        expect(document.getElementById('importexport-last-backup').hidden).toBe(true);
        // Nor does the Today W4 nudge retire (bd med-ta2n.4).
        expect(window.CloudVault.markBackup).not.toHaveBeenCalled();
    });

    // Shot 44: the ready filename wrapped mid-extension. .wg-fname splits it
    // so the stem truncates and ".json.gz.age" stays whole at 390px (jsdom has
    // no layout: pin the split and the kit rule).
    it('Backup ready keeps the extension whole and remembers the save', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn(), markBackup: vi.fn(async () => {}) };
        window.BackupCrypto.encryptBackup = vi.fn(async () => new Uint8Array([1, 2, 3]));
        window.downloadBlobAsFile = vi.fn();
        window.localStorage.removeItem('wg.backup.last');
        window.SettingsImportExport.load();
        const last = document.getElementById('importexport-last-backup');
        expect(last.hidden).toBe(true);
        document.getElementById('importexport-export-passphrase').value = 'pw';

        await window.SettingsImportExport.export();

        const stem = document.getElementById('importexport-ready-stem');
        const ext = document.getElementById('importexport-ready-ext');
        expect(stem.textContent).toMatch(/^medtracker-vault-\d{4}-\d{2}-\d{2}$/);
        expect(ext.textContent).toBe('.json.gz.age');
        expect(stem.parentElement.classList.contains('wg-fname')).toBe(true);
        const fs = await import('node:fs');
        const css = fs.readFileSync(new URL('../../css/components.css', import.meta.url), 'utf8');
        expect(css).toMatch(/\.wg-fname\{[^}]*white-space:nowrap/);
        expect(css).toMatch(/\.wg-fname__stem\{[^}]*text-overflow:ellipsis/);
        expect(css).toMatch(/\.wg-fname__ext\{flex-shrink:0\}/);
        // No Web Share with files here: Share stays hidden, Save is the sun.
        expect(document.getElementById('importexport-ready-share').hidden).toBe(true);
        document.getElementById('importexport-ready-save').click();
        expect(window.downloadBlobAsFile).toHaveBeenCalledWith(expect.anything(), `${stem.textContent}.json.gz.age`);
        expect(last.hidden).toBe(false);
        expect(last.textContent).toBe('last today');
        // Save hands the file to a download / native picker that never reports
        // a cancel: no confirmed backup, the W4 nudge only snoozes on
        // wg.backup.last (bd med-ta2n.4).
        await new Promise((r) => setTimeout(r, 0));
        expect(window.CloudVault.markBackup).not.toHaveBeenCalled();
    });

    it('a completed Share retires the W4 nudge; a cancelled Share does not', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn(), markBackup: vi.fn(async () => {}) };
        window.downloadBlobAsFile = vi.fn();
        window.localStorage.removeItem('wg.backup.last');
        let outcome = 'abort';
        const share = vi.fn(async () => {
            if (outcome === 'abort') { const e = new Error('cancelled'); e.name = 'AbortError'; throw e; }
        });
        Object.defineProperty(window.navigator, 'share', { value: share, configurable: true });
        Object.defineProperty(window.navigator, 'canShare', { value: () => true, configurable: true });
        window.SettingsImportExport.load();
        document.getElementById('importexport-include-secrets').checked = false;

        await window.SettingsImportExport.export();
        const shareBtn = document.getElementById('importexport-ready-share');
        expect(shareBtn.hidden).toBe(false);
        shareBtn.click();
        await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
        await new Promise((r) => setTimeout(r, 0));
        expect(window.CloudVault.markBackup).not.toHaveBeenCalled();
        expect(document.getElementById('importexport-last-backup').hidden).toBe(true);

        outcome = 'done';
        shareBtn.click();
        await vi.waitFor(() => expect(window.CloudVault.markBackup).toHaveBeenCalledTimes(1));
        expect(window.downloadBlobAsFile).not.toHaveBeenCalled();
    });

    it('export failure stays on screen as an error and frees the button', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn() };
        window.BackupCrypto.encryptBackup = vi.fn(async () => { throw new Error('out of memory'); });
        window.downloadBlobAsFile = vi.fn();
        document.getElementById('importexport-export-passphrase').value = 'pw';

        await window.SettingsImportExport.export();

        const status = document.getElementById('importexport-export-status');
        expect(status.hidden).toBe(false);
        expect(status.classList.contains('wg-error')).toBe(true);
        expect(status.textContent).toMatch(/^Export failed: out of memory\. Nothing was saved/);
        expect(window.downloadBlobAsFile).not.toHaveBeenCalled();
        expect(document.getElementById('importexport-export-btn').disabled).toBe(false);
    });

    it('import accepts a gzipped backup file', async () => {
        const { window, document } = env;
        window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}) };

        const gz = await window.BackupCrypto.gzipString(JSON.stringify(SAMPLE_VAULT));
        const input = document.getElementById('importexport-import-file');
        const file = new window.File([gz], 'backup.json.gz', { type: 'application/gzip' });
        Object.defineProperty(input, 'files', { configurable: true, value: [file] });

        await window.SettingsImportExport.import();

        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        const sent = JSON.parse(window.CloudVault.importAll.mock.calls[0][0]);
        expect(sent.format).toBe('medtracker-vault');
    });

    it('import does nothing when the confirm is declined', async () => {
        const { window, document } = env;
        window.safeConfirm = vi.fn(async () => false);
        window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}) };

        setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));
        await window.SettingsImportExport.import();

        expect(window.CloudVault.importAll).not.toHaveBeenCalled();
    });

    it('export dispatches to CloudVault.exportAll and never touches apiCall', async () => {
        const { window } = env;
        window.apiCall = vi.fn();
        window.CloudVault = { exportAll: vi.fn(async () => JSON.stringify(SAMPLE_VAULT)), importAll: vi.fn() };
        const downloads = [];
        window.downloadBlobAsFile = (blob, filename) => downloads.push({ blob, filename });

        await window.SettingsImportExport.export();
        env.document.getElementById('importexport-ready-save').click();

        expect(window.CloudVault.exportAll).toHaveBeenCalled();
        expect(window.apiCall).not.toHaveBeenCalled();
        expect(downloads).toHaveLength(1);
    });

    // bd med-o7zq.6: a cloud import not yet on the server says why, and promises
    // a retry only where one happens (sync.js forceSnapshot outcomes).
    it('import says honestly why the backup is not in the account yet', async () => {
        const { window, document } = env;
        window.safeAlert = vi.fn(async () => {});
        const input = document.getElementById('importexport-import-file');
        const shown = {};
        for (const upload of ['synced', 'retrying', 'auth', 'rejected', undefined]) {
            window.safeAlert.mockClear();
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => (upload ? { upload } : undefined)) };
            setFile(window, input, 'backup.json', JSON.stringify(SAMPLE_VAULT));
            await window.SettingsImportExport.import();
            shown[upload] = window.safeAlert.mock.calls.map((c) => c[0]);
        }
        expect(shown.synced).toEqual([]);
        expect(shown.undefined).toEqual([]); // local mode: nothing to upload
        expect(shown.retrying).toHaveLength(1);
        expect(shown.retrying[0]).toMatch(/retries by itself/);
        expect(shown.auth[0]).toMatch(/Sign in again with your passkey/);
        expect(shown.auth[0]).not.toMatch(/retries by itself/);
        expect(shown.rejected[0]).toMatch(/will not finish by itself/);
        expect(shown.rejected[0]).not.toMatch(/retries by itself/);
        for (const msg of [shown.retrying[0], shown.auth[0], shown.rejected[0]]) {
            expect(msg).toMatch(/Keep the backup file/);
        }
    });

    it('import dispatches to CloudVault.importAll and never touches apiCall', async () => {
        const { window, document } = env;
        window.apiCall = vi.fn();
        window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}) };

        setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));
        await window.SettingsImportExport.import();

        expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);
        expect(window.CloudVault.importAll).toHaveBeenCalledWith(JSON.stringify(SAMPLE_VAULT), {}); // no source: 'move' (bd med-w6gx.37)
        expect(window.apiCall).not.toHaveBeenCalled();
    });

    // med-0ol.7 — the "Reset local sync" recovery affordance. It rebuilds
    // this device from the server when the sync engine wedges after a failed
    // import. Wired to window.CloudVault.resetLocalSync (dynamic-import
    // wrapper), never a /api route.
    describe('Reset local sync control', () => {
        it('the group is visible on load', () => {
            expect(env.document.getElementById('importexport-reset-sync-group').hidden).toBe(false);
        });

        it('calls CloudVault.resetLocalSync after the confirm, then reloads', async () => {
            const { window } = env;
            window.CloudVault = { resetLocalSync: vi.fn(async () => {}) };

            await window.SettingsImportExport.resetSync();

            expect(window.safeConfirm).toHaveBeenCalled();
            expect(window.safeConfirm.mock.calls[0][2].facts).toEqual([
                { text: 'Changes on this device not synced yet', gone: true },
                { text: 'Everything already on the server' },
                { text: 'Telegram messages still waiting for the app' },
            ]);
            expect(window.CloudVault.resetLocalSync).toHaveBeenCalledTimes(1);
        });

        it('does nothing when the confirm is declined', async () => {
            const { window } = env;
            window.safeConfirm = vi.fn(async () => false);
            window.CloudVault = { resetLocalSync: vi.fn(async () => {}) };

            await window.SettingsImportExport.resetSync();

            expect(window.CloudVault.resetLocalSync).not.toHaveBeenCalled();
        });
    });

    // bd med-ggsf (kit SP2, SP3, SP5): CloudVault.syncStopped() says null, 'full' or
    // 'refused', retrySync() null, 'restored' or what stopped it this time; cloud-boot fires
    // 'sync:status' when that may have changed.
    describe('sync has stopped', () => {
        const node = (id) => env.document.getElementById(`importexport-sync-stopped${id}`);
        const said = () => `${node('-title').textContent} ${node('-text').textContent}`;
        const errorText = () => (node('-error').hidden ? '' : node('-error').textContent.trim());
        let cause;
        let answer;
        async function stopped(why, { feedback = true } = {}) {
            cause = why;
            env.window.operatorName = () => 'your operator';
            env.window.CloudVault = {
                syncStopped: vi.fn(async () => cause),
                retrySync: vi.fn(() => new Promise((resolve) => { answer = (a) => { if (!a) cause = null; resolve(a); }; })),
                resetLocalSync: vi.fn(async () => {}),
            };
            if (feedback) {
                const launcher = env.document.createElement('button');
                launcher.id = 'feedback-launcher';
                env.document.body.append(launcher);
            }
            env.window.SettingsImportExport.load();
            await vi.waitFor(() => expect(env.window.CloudVault.syncStopped).toHaveBeenCalled());
            await Promise.resolve();
        }

        it.each([
            ['full', 'Sync has stopped because your account is full. What you logged since then is only on this device. Save a backup now. Then ask your operator for more space and tap Try again.',
                'That didn’t work: your account is still full. Your entries are still on this device.'],
            ['refused', 'Sync has stopped because the server refused your latest entries. They’re only on this device. Save a backup now, then tap Try again.',
                'That didn’t work: the server refused them again. They’re still on this device.'],
        ])('%s: says why and what to do; a refused try says so and offers feedback', async (why, words, failed) => {
            await stopped(why);
            env.window.safeToast = vi.fn();
            await vi.waitFor(() => expect(node('').hidden).toBe(false));
            expect(said()).toBe(words);
            expect(errorText()).toBe('');
            expect(node('-feedback').hidden).toBe(true);
            node('-retry').click();
            await vi.waitFor(() => expect(node('-retry').textContent).toBe('Sending…'));
            expect(node('-retry').disabled).toBe(true);
            answer(why);
            await vi.waitFor(() => expect(errorText()).toBe(`${failed} Please tell us with Send feedback.`));
            expect(node('-retry').disabled).toBe(false);
            expect(node('-retry').textContent).toBe('Try again');
            const launched = vi.fn();
            env.document.getElementById('feedback-launcher').addEventListener('click', launched);
            node('-feedback').click();
            expect(launched).toHaveBeenCalledTimes(1);

            node('-retry').click(); // the old error goes while it sends
            await vi.waitFor(() => expect(node('-retry').textContent).toBe('Sending…'));
            expect(errorText()).toBe('');
            expect(env.window.safeToast).not.toHaveBeenCalled();
            answer(null);
            await vi.waitFor(() => expect(node('').hidden).toBe(true));
            expect(env.window.safeToast.mock.calls).toEqual([['Syncing again', 'success']]);
        });

        it('no "Syncing again" while entries still wait, also when a strip hides the note', async () => {
            await stopped('refused');
            env.window.safeToast = vi.fn();
            env.window.CloudVault.retrySync = vi.fn(async () => null); // other devices kept writing
            for (const shown of ['refused', null]) {
                env.window.CloudVault.syncStopped = vi.fn(async (o) => (o?.behindStrip ? 'refused' : shown));
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.syncStopped).toHaveBeenCalledWith({ behindStrip: true }));
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(node('').hidden).toBe(!shown);
            }
            expect(env.window.CloudVault.retrySync).toHaveBeenCalledTimes(2);
            expect(env.window.safeToast).not.toHaveBeenCalled();
        });

        it.each([
            ['offline', 'Couldn’t reach the server. Check your connection, or try again later.'],
            ['device-full', 'That didn’t work: this device may be full. Free up some space, then try again.'],
        ])('%s: no Send feedback, though feedback has a recipient; the error goes with the note', async (why, words) => {
            await stopped('refused');
            node('-retry').click();
            await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalled());
            answer(why);
            await vi.waitFor(() => expect(errorText()).toBe(words));
            expect(node('-feedback').hidden).toBe(true);
            for (const now of [null, 'refused']) { // ended by itself, then stopped anew
                cause = now;
                env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
                await vi.waitFor(() => expect(node('').hidden).toBe(!now));
            }
            expect(errorText()).toBe('');
        });

        it('without a feedback recipient a refusal does not mention feedback', async () => {
            await stopped('refused', { feedback: false });
            node('-retry').click();
            await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalled());
            answer('refused');
            await vi.waitFor(() => expect(errorText()).toBe('That didn’t work: the server refused them again. They’re still on this device.'));
            expect(node('-feedback').hidden).toBe(true);
        });

        it('hidden without a stop, on top of the page', async () => {
            expect(node('').hidden).toBe(true); // the harness has no CloudVault
            await stopped(null);
            expect(node('').hidden).toBe(true);
            expect(node('').classList.contains('wg-cloud-only')).toBe(true);
            expect(node('').parentElement.firstElementChild).toBe(node(''));
        });

        it('the reset row says what goes while sync has stopped, also when a strip hides the note', async () => {
            const row = () => env.document.querySelector('#importexport-reset-sync-btn .wg-setting__desc').textContent;
            const warned = 'Re-downloads everything from your vault. What’s only on this device is deleted.';
            const suggested = 'Re-downloads everything from your vault. Use it if sync is stuck after a failed import.';
            expect(row()).toBe(suggested);
            await stopped('full');
            await vi.waitFor(() => expect(row()).toBe(warned));
            const moved = () => env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
            cause = null;
            moved();
            await vi.waitFor(() => expect(row()).toBe(suggested));
            env.window.CloudVault.syncStopped = async (o) => (o?.behindStrip ? 'refused' : null);
            moved();
            await vi.waitFor(() => expect(row()).toBe(warned));
            expect(node('').hidden).toBe(true);
        });

        it.each([null, 'full'])('the reset question starts on Cancel (stopped by: %s)', async (why) => {
            await stopped(why);
            env.window.safeConfirm = env.safeConfirm;
            const asked = env.window.SettingsImportExport.resetSync();
            const cancel = await vi.waitFor(() => {
                const btn = env.document.querySelector('.mt-confirm-modal__cancel');
                expect(btn).not.toBeNull();
                return btn;
            });
            expect(env.document.activeElement).toBe(cancel);
            cancel.click();
            await asked;
            expect(env.window.CloudVault.resetLocalSync).not.toHaveBeenCalled();
        });

        it('the reset dialog then offers a backup first and says what goes', async () => {
            await stopped('full');
            env.window.safeConfirm = vi.fn(async () => false);
            // Also while an expired sign-in or a needed update hides the note.
            env.window.CloudVault.syncStopped = async (o) => (o?.behindStrip ? 'full' : null);
            await env.window.SettingsImportExport.resetSync();
            const [text, , opts] = env.window.safeConfirm.mock.calls[0];
            expect(`${opts.link.label} ${text}`).toBe('Save a backup first to keep what’s only on this device.');
            expect(opts.facts).toEqual([
                { text: 'Everything entered here that hasn’t synced', gone: true },
                { text: 'Everything already on the server' },
                { text: 'Telegram messages still waiting for the app' },
            ]);
            opts.link.onClick();
            await vi.waitFor(() => expect(env.document.getElementById('importexport-export-sheet').hidden).toBe(false));
            expect(env.window.CloudVault.resetLocalSync).not.toHaveBeenCalled();
        });

        // bd med-pzc6: CloudVault.restoreRefused(), { paused, full, merged } or null.
        describe('because of, or beside, a restore the server refused', () => {
            const REPLACES = ' Trying again replaces the older records on all your devices with that backup. New entries since you restored it stay.';
            const S2 = 'Those records are only on this device, and what you entered since may be too. Save a backup now: that file keeps them. Then either';
            const S2_END = 'which replaces the records on all your devices, or use “Reset local sync” to go back to your account’s records.';
            let restore;
            async function refusedRestore(first, why = null, options) {
                await stopped(why, options);
                restore = first;
                env.window.safeToast = vi.fn();
                env.window.CloudVault.restoreRefused = vi.fn(async () => restore);
                env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
                await vi.waitFor(() => expect(node('').hidden).toBe(false));
            }

            it.each([
                ['refused', { merged: false }, null, `The server refused the backup you restored. Those records are only on this device. New entries still sync. Save a backup now, then tap Try again.${REPLACES}`],
                ['full', { full: true }, null, `The backup you restored doesn’t fit in your account. Those records are only on this device. New entries still sync. Save a backup now. Then ask your operator for more space and tap Try again.${REPLACES}`],
                ['kept both', { merged: true }, null, 'The server refused the backup you restored. Those records are only on this device. New entries still sync. Save a backup now, then tap Try again.'],
                ['entries refused too', { merged: true }, 'refused', 'Sync has stopped. The records you restored and your latest entries are only on this device. Save a backup now, then tap Try again.'],
                ['entries refused too, full', { full: true, merged: true }, 'full', 'Sync has stopped. The records you restored and your latest entries are only on this device. Save a backup now. Then ask your operator for more space and tap Try again.'],
                ['paused', { paused: true }, 'refused', `Sync has stopped because the server refused the backup you restored. ${S2} restore that file, ${S2_END}`],
                ['paused, full', { paused: true, full: true }, 'refused', `Sync has stopped because the backup you restored doesn’t fit in your account. ${S2} ask your operator for more space and restore that file, ${S2_END}`],
            ])('says so: %s', async (_what, state, why, words) => {
                await refusedRestore(state, why);
                await vi.waitFor(() => expect(said()).toBe(words));
                expect(node('-retry').parentElement.hidden).toBe(!!state.paused); // no Try again then
                expect(env.document.querySelector('#importexport-reset-sync-btn .wg-setting__desc').textContent).toContain('What’s only on this device is deleted.');
            });

            it.each([
                ['restore-refused', 'That didn’t work: the server refused it again. The records are still on this device.'],
                ['restore-full', 'That didn’t work: it still doesn’t fit in your account. The records are still on this device.'],
            ])('Try again: %s says so, then it works', async (why, words) => {
                await refusedRestore({});
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalledTimes(1));
                answer(why);
                await vi.waitFor(() => expect(errorText()).toBe(`${words} Please tell us with Send feedback.`));
                expect(node('-feedback').hidden).toBe(false);
                expect(env.window.safeToast).not.toHaveBeenCalled();
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalledTimes(2));
                restore = null;
                answer('restored');
                await vi.waitFor(() => expect(node('').hidden).toBe(true));
                expect(errorText()).toBe('');
                expect(env.window.safeToast.mock.calls).toEqual([['Your restored backup is now in your account', 'success']]);
            });

            it.each([
                ['restore-refused', 'That didn’t work: the server refused it again. The records are still on this device.'],
                ['restore-full', 'That didn’t work: it still doesn’t fit in your account. The records are still on this device.'],
            ])('%s again without a feedback recipient: no Send feedback, in words or as a button', async (why, words) => {
                await refusedRestore({}, null, { feedback: false });
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalledTimes(1));
                answer(why);
                await vi.waitFor(() => expect(errorText()).toBe(words));
                expect(node('-feedback').hidden).toBe(true);
            });

            it('Try again claims nothing when the refusal can\'t be read', async () => {
                allowConsoleNoise();
                await refusedRestore({});
                env.window.CloudVault.restoreRefused = async () => { throw new Error('storage'); };
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.safeToast.mock.calls).toEqual([['storage', 'error']]));
            });

            it('Try again claims nothing when the refusal is gone without proof', async () => {
                await refusedRestore({});
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalled());
                restore = null; // a tab of an older build loaded the account over it
                answer(null);
                await vi.waitFor(() => expect(node('').hidden).toBe(true));
                expect(env.window.safeToast).not.toHaveBeenCalled();
            });

            it('an older read that ends late does not paint over a newer one', async () => {
                await refusedRestore({});
                let late;
                env.window.CloudVault.restoreRefused = () => new Promise((resolve) => { late = resolve; });
                env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
                await vi.waitFor(() => expect(late).toBeTypeOf('function'));
                env.window.CloudVault.restoreRefused = async () => ({ paused: true });
                env.document.dispatchEvent(new env.window.CustomEvent('sync:status'));
                await vi.waitFor(() => expect(node('-title').textContent).toMatch(/^Sync has stopped because/));
                late({ paused: false });
                await new Promise((resolve) => { setTimeout(resolve, 20); });
                expect(node('-title').textContent).toMatch(/^Sync has stopped because/);
            });

            it('Try again that ends in the pause shows its words, and no toast', async () => {
                await refusedRestore({});
                node('-retry').click();
                await vi.waitFor(() => expect(env.window.CloudVault.retrySync).toHaveBeenCalled());
                restore = { paused: true };
                answer(null);
                await vi.waitFor(() => expect(node('-title').textContent).toBe('Sync has stopped because the server refused the backup you restored.'));
                expect(env.window.safeToast).not.toHaveBeenCalled();
            });

            it.each([{}, { paused: true }])('the reset question names the restored records (%j)', async (state) => {
                await refusedRestore(state);
                env.window.safeConfirm = vi.fn(async () => false);
                await env.window.SettingsImportExport.resetSync();
                const [text, , opts] = env.window.safeConfirm.mock.calls[0];
                expect(`${opts.link.label} ${text}`).toBe('Save a backup first to keep the records you restored.');
                expect(opts.facts).toEqual([
                    { text: 'The records you restored on this device, and anything not synced yet', gone: true },
                    { text: 'Everything already on the server' },
                    { text: 'Telegram messages still waiting for the app' },
                ]);
            });
        });
    });

    // med-0tp / med-rxhu (kit RS1–RS3) — waiting Telegram messages this device
    // can't open: said above the reset row, deleted only on the user's word.
    describe('messages this device can’t open', () => {
        const node = (id) => env.document.getElementById(`importexport-unopenable-${id}`);
        const errorText = () => (node('error').hidden ? '' : node('error').textContent.trim());
        // inbox.js's contract: the ids still on the list, an event when they
        // change, and a delete that returns how many it deleted and throws at
        // the first id the server does not delete.
        function messages(...ids) {
            const box = {
                ids, failsAt: null,
                changeTo(...next) { box.ids = next; env.document.dispatchEvent(new env.window.CustomEvent('inbox:unopenable')); },
            };
            env.window.SyncManager = { showToast: vi.fn() };
            env.window.CloudVault = {
                getInboxUnopenableIds: vi.fn(async () => box.ids.slice()),
                deleteInboxUnopenable: vi.fn(async (wanted) => {
                    let deleted = 0;
                    for (const id of wanted) {
                        if (!box.ids.includes(id)) continue;
                        if (id === box.failsAt) throw new Error('could not ack inbox event');
                        deleted++;
                        box.changeTo(...box.ids.filter((other) => other !== id));
                    }
                    return deleted;
                }),
            };
            return box;
        }
        const toasts = () => env.window.SyncManager.showToast.mock.calls;
        const press = async () => {
            node('delete').click();
            await vi.waitFor(() => expect(env.window.safeConfirm).toHaveBeenCalled());
        };

        it('stays hidden with no vault, no such message, or a failing read; sits above the reset row', async () => {
            const { window, document } = env;
            expect(node('note').hidden).toBe(true); // the harness has no CloudVault
            expect(node('note').compareDocumentPosition(document.getElementById('importexport-reset-sync-btn'))
                & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            messages();
            await window.SettingsImportExport.refreshUnopenableNote();
            expect(node('note').hidden).toBe(true);
            window.CloudVault = { getInboxUnopenableIds: async () => { throw new Error('vault locked'); } };
            await window.SettingsImportExport.refreshUnopenableNote();
            expect(node('note').hidden).toBe(true);
        });

        it.each([
            [[4, 9], {
                title: 'This device can’t open 2 of your Telegram messages.', text: 'it may be able to open them.', button: 'Delete these messages',
                dialog: 'Delete 2 Telegram messages?', body: 'Open the app on your other devices first. One of them may still be able to open these messages.',
                gone: 'The 2 messages. What you sent or tapped won’t be added to your records.', toast: '2 messages deleted',
            }],
            [[4], {
                title: 'This device can’t open one of your Telegram messages.', text: 'it may be able to open this message.', button: 'Delete this message',
                dialog: 'Delete this Telegram message?', body: 'Open the app on your other devices first. One of them may still be able to open it.',
                gone: 'The message. What you sent or tapped won’t be added to your records.', toast: '1 message deleted',
            }],
        ])('says how many (%j), asks, deletes exactly those and says so', async (ids, copy) => {
            const { window } = env;
            const box = messages(...ids);
            window.SettingsImportExport.load();
            await vi.waitFor(() => expect(node('note').hidden).toBe(false));
            expect(node('title').textContent).toBe(copy.title);
            expect(node('text').textContent).toContain(copy.text);
            expect(node('delete').textContent).toBe(copy.button);
            expect(errorText()).toBe('');

            // One that arrives while the dialog is open stays.
            window.safeConfirm = vi.fn(async () => { box.ids.push(77); return true; });
            await press();
            const [body, , opts] = window.safeConfirm.mock.calls[0];
            expect(body).toBe(copy.body);
            expect(opts).toMatchObject({ title: copy.dialog, icon: 'trash', confirmLabel: 'Delete', destructive: true });
            expect(opts.facts[0]).toEqual({ text: copy.gone, gone: true });
            expect(opts.facts.slice(1).some((fact) => fact.gone)).toBe(false);
            await vi.waitFor(() => expect(toasts()).toEqual([[copy.toast, 'success']]));
            expect(window.CloudVault.deleteInboxUnopenable).toHaveBeenCalledWith(ids);
            expect(box.ids).toEqual([77]);
            // The open page follows the list: the last one is handled elsewhere, a new one comes.
            box.changeTo();
            await vi.waitFor(() => expect(node('note').hidden).toBe(true));
            box.changeTo(78);
            await vi.waitFor(() => expect(node('note').hidden).toBe(false));
        });

        it('claims no delete when the messages were handled while the dialog was open', async () => {
            const { window } = env;
            const box = messages(4, 9);
            window.SettingsImportExport.load();
            await vi.waitFor(() => expect(node('note').hidden).toBe(false));
            window.safeConfirm = vi.fn(async () => { box.changeTo(9); return true; });
            await press();
            await vi.waitFor(() => expect(toasts()).toEqual([['1 message deleted', 'success']]));
            box.changeTo(5);
            await vi.waitFor(() => expect(node('note').hidden).toBe(false));
            window.safeConfirm = vi.fn(async () => { box.changeTo(); return true; });
            await press();
            await vi.waitFor(() => expect(node('delete').disabled).toBe(false));
            await vi.waitFor(() => expect(node('note').hidden).toBe(true));
            expect(window.CloudVault.deleteInboxUnopenable).toHaveBeenCalledTimes(2);
            expect(toasts()).toHaveLength(1);
        });

        it('deletes nothing when the dialog is cancelled', async () => {
            const { window } = env;
            messages(4, 9);
            await window.SettingsImportExport.refreshUnopenableNote();
            window.safeConfirm = vi.fn(async () => false);
            await press();
            expect(window.CloudVault.deleteInboxUnopenable).not.toHaveBeenCalled();
            expect(node('delete').disabled).toBe(false);
        });

        it('shows Deleting…, then what is really left, until the next try', async () => {
            const { window } = env;
            const box = messages(4, 9);
            box.failsAt = 9;
            const remove = window.CloudVault.deleteInboxUnopenable;
            let go;
            window.CloudVault.deleteInboxUnopenable = vi.fn(async (ids) => { await new Promise((r) => { go = r; }); return remove(ids); });
            await window.SettingsImportExport.refreshUnopenableNote();
            window.safeConfirm = vi.fn(async () => true);
            await press();
            await vi.waitFor(() => expect(go).toBeTypeOf('function'));
            expect(node('delete').textContent).toBe('Deleting…');
            expect(node('delete').disabled).toBe(true);
            go();
            await vi.waitFor(() => expect(errorText()).toBe('1 message wasn’t deleted. Check your connection and try again.'));
            expect(node('title').textContent).toBe('This device can’t open one of your Telegram messages.');
            expect(node('delete').textContent).toBe('Delete this message');
            expect(node('delete').disabled).toBe(false);
            expect(toasts()).toEqual([]);
            await window.SettingsImportExport.refreshUnopenableNote();
            expect(errorText()).not.toBe(''); // still there when Settings opens again

            // The next try fails too, but another device handled it meanwhile: gone, not deleted.
            window.CloudVault.deleteInboxUnopenable = vi.fn(async () => { box.changeTo(); throw new Error('offline'); });
            node('delete').click();
            await vi.waitFor(() => expect(node('note').hidden).toBe(true));
            expect(toasts()).toEqual([]);
            // A new message does not bring the old error back.
            box.changeTo(12);
            await vi.waitFor(() => expect(node('note').hidden).toBe(false));
            expect(errorText()).toBe('');
        });

        it('says that none were deleted when the connection is down', async () => {
            const { window } = env;
            messages(4, 9).failsAt = 4;
            await window.SettingsImportExport.refreshUnopenableNote();
            window.safeConfirm = vi.fn(async () => true);
            await press();
            await vi.waitFor(() => expect(errorText()).toBe('2 messages weren’t deleted. Check your connection and try again.'));
        });
    });

    // med-0ol.1/.4 — a big import runs for a while; without feedback the user
    // clicks again (double submit), and closing the tab mid-upload corrupts it.
    describe('import busy state + navigation guard', () => {
        function deferred() {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            return { promise, resolve };
        }

        it('disables the button, shows progress, and ignores a second click mid-import (vault)', async () => {
            const { window, document } = env;
            const d = deferred();
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(() => d.promise) };
            setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));

            const first = window.SettingsImportExport.import();
            // Busy state arms after the awaited file-read + destructive confirm.
            await vi.waitFor(() => expect(document.getElementById('importexport-import-btn').disabled).toBe(true));
            const note = document.getElementById('importexport-import-progress');
            expect(note.hidden).toBe(false);
            expect(note.textContent.length).toBeGreaterThan(0);

            // A second click while the first import is in flight is a no-op.
            await window.SettingsImportExport.import();
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);

            d.resolve();
            await first;
            // Cleared on completion (before the reload).
            expect(document.getElementById('importexport-import-btn').disabled).toBe(false);
            expect(note.hidden).toBe(true);
        });

        it('arms a beforeunload guard while importing and removes it on completion', async () => {
            const { window, document } = env;
            const added = [];
            const removed = [];
            const realAdd = window.addEventListener.bind(window);
            const realRemove = window.removeEventListener.bind(window);
            vi.spyOn(window, 'addEventListener').mockImplementation((type, fn, opts) => {
                if (type === 'beforeunload') added.push(fn);
                return realAdd(type, fn, opts);
            });
            vi.spyOn(window, 'removeEventListener').mockImplementation((type, fn, opts) => {
                if (type === 'beforeunload') removed.push(fn);
                return realRemove(type, fn, opts);
            });
            const d = deferred();
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(() => d.promise) };
            setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));

            const first = window.SettingsImportExport.import();
            await vi.waitFor(() => expect(added.length).toBe(1));
            // The handler actually blocks the unload (native "Leave site?" prompt).
            const evt = { preventDefault: vi.fn(), returnValue: null };
            added[0](evt);
            expect(evt.preventDefault).toHaveBeenCalled();

            d.resolve();
            await first;
            expect(removed).toContain(added[0]); // no lingering navigation nag
        });

        // bd med-nt9p.32.20: the guard stays held from the replace through
        // beforeReload to the reload, so a manual Restore can't start there.
        it('restoreVault holds the guard through beforeReload: a Restore click then is ignored', async () => {
            const { window, document } = env;
            const d = deferred();
            window.CloudVault = { exportAll: vi.fn(), importAll: vi.fn(async () => {}), hasUserContent: vi.fn(async () => false) };
            const entered = vi.fn();
            const restoring = window.SettingsImportExport.restoreVault(JSON.stringify(SAMPLE_VAULT), {
                source: 'leave',
                beforeReload: () => { entered(); return d.promise; },
            });
            await vi.waitFor(() => expect(entered).toHaveBeenCalled());

            setFile(window, document.getElementById('importexport-import-file'), 'backup.json', JSON.stringify(SAMPLE_VAULT));
            await window.SettingsImportExport.import();
            expect(window.CloudVault.importAll).toHaveBeenCalledTimes(1);

            d.resolve();
            expect(await restoring).toEqual({ imported: true });
        });
    });
});

// testscenarios/common/backup-export-restore.yaml over the REAL account store:
// cloud-boot.js's own CloudVault (run like cloud-boot.test.js does, its imports
// resolved to the real sync.js / apishim.js / vault.js) over a fake-indexeddb
// mirror and an in-memory sync server, with this page's Settings → Backup on
// top and the app's /api reads served from the same store.
describe('testscenarios: Settings → Backup over the real account store', () => {
    const FIXTURE = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/vault-v1.json', import.meta.url)), 'utf8'));
    const BOOT_SRC = readFileSync(fileURLToPath(new URL('../../../cloud/js/cloud-boot.js', import.meta.url)), 'utf8')
        .replace(/\bimport\(/g, '__imp(');
    let devices = [];

    // The account's sync server, empty: no snapshot, no op tail; it takes ops
    // and snapshots and never serves them back (one device at a time here).
    // Mirrors the routes in internal/cloudserver/sync.go:83-86:
    //   GET  /api/sync/snapshot → GetSnapshot (sync.go:311), 204 when none (sync.go:324)
    //   GET  /api/sync/ops      → GetOps (sync.go:201), {ops, next}; next is null at the
    //                             end there (sync.go:186), false here — sync.js reads it as falsy
    //   POST /api/sync/ops      → PostOps (sync.go:119), {assigned: [seq…]} (sync.go:171)
    //   POST /api/sync/snapshot → PostSnapshot (sync.go:264), 204 with X-Snapshot-Floor
    const emptyServer = () => {
        let seq = 0;
        return vi.fn(async (url, init = {}) => {
            const u = String(url);
            const method = init.method || 'GET';
            if (u === '/api/sync/snapshot' && method === 'GET') return new Response(null, { status: 204 });
            if (u.startsWith('/api/sync/ops?')) return new Response(JSON.stringify({ ops: [], next: false }), { status: 200 });
            if (u === '/api/sync/ops' && method === 'POST') {
                const { ops } = JSON.parse(init.body);
                return new Response(JSON.stringify({ assigned: ops.map(() => ++seq) }), { status: 200 });
            }
            if (u === '/api/sync/snapshot' && method === 'POST') return new Response(null, { status: 204, headers: { 'X-Snapshot-Floor': String(JSON.parse(init.body).snapshot_seq) } });
            return new Response('{}', { status: 404 });
        });
    };

    // One device: fresh modules (sync.js keeps per-page state), cloud-boot's
    // CloudVault, and the app page with the shim on that same store.
    const bootDevice = async () => {
        vi.resetModules();
        vi.stubGlobal('fetch', emptyServer());
        const [sync, shim, vault, vitals, reminders] = await Promise.all([
            import('../../../cloud/js/sync.js'),
            import('../../../cloud/js/apishim.js'),
            import('../../../domain/vault.js'),
            import('../../../domain/vitals.js'),
            import('../../../cloud/js/reminders.js'),
        ]);
        const ctx = { accountId: 'acct-backup', ...(await deriveDataKeys(generateDEK())) };
        const modules = {
            'unlock.js': { warmUnlock: async () => ctx },
            // The boot's own shim install targets its bare window; the page's is below.
            'apishim.js': { ...shim, installApiShim: () => Object.assign(async () => null, { unifyLegacy: async () => {}, repairHistory: async () => 0, floorTimeZone: async () => false }) },
            'sync.js': sync,
            '/domain/vault.js': vault,
            '/domain/vitals.js': vitals,
            'reminders.js': { scheduleReminderRecompute: () => {}, recomputeAndPush: async () => {} },
            'mcp-responder.js': { refreshResponder: () => {} },
        };
        const bootWin = {};
        const quiet = { error() {}, warn() {}, log() {} };
        const __imp = (spec) => {
            const key = spec.replace('/js/', '');
            return key in modules ? Promise.resolve(modules[key]) : Promise.reject(new Error(`not in this test: ${spec}`));
        };
        // eslint-disable-next-line no-new-func
        new Function('window', 'location', 'console', 'URLSearchParams', '__imp', BOOT_SRC)(bootWin, { hash: '', href: '' }, quiet, URLSearchParams, __imp);
        await bootWin.MedTrackerCloudReady;
        await vi.waitFor(() => expect(sync.pulledThisSession()).toBe(true));

        const env = loadFrontendEnv();
        const { window } = env;
        window.CloudVault = bootWin.CloudVault;
        window.BackupCrypto = { ...window.BackupCrypto, isAgeFile: vi.fn(() => false) };
        window.safeConfirm = vi.fn(async () => true); // the secrets prompt / typed REPLACE
        window.SyncManager = { showToast: vi.fn() };
        shim.installApiShim(ctx, { win: window, rxnorm: null });
        const dev = { env, window, document: env.document, ctx, shim, reminders, vault: bootWin.CloudVault };
        devices.push(dev);
        return dev;
    };

    const teardown = async (dev) => {
        await dev.shim.materializationSettled();
        dev.reminders.cancelReminderRecompute(dev.ctx);
        dev.shim.stopDoseClock();
        dev.env.cleanup();
        devices = devices.filter((d) => d !== dev);
    };

    // Erase: this device's store and the account gone — the next boot starts empty.
    const erase = async (dev) => {
        await teardown(dev);
        await new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase('medtracker-cloud');
            req.onsuccess = resolve;
            req.onerror = () => reject(req.error);
        });
        return bootDevice();
    };

    // The vault as the store holds it now (protection stamps each export).
    const storeData = async (dev) => {
        const { data } = JSON.parse(await dev.vault.exportAll());
        delete data.protection;
        return withoutNewIds(data);
    };
    // A restore gives these rows new record ids (docs/vault-format.md,
    // record_id); an intake keeps its own, so that one is compared.
    const withoutNewIds = (d) => {
        const lists = [
            d.medications.restocks, d.bp.readings, d.weight.logs, d.weight.goals, d.food.logs, d.workouts.exercise_logs, d.diary.notes, d.trackers?.logs,
        ];
        for (const r of lists.flatMap((l) => l || [])) delete r.record_id;
        return d;
    };
    const sections = (d) => ({
        medications: d.medications.items.length,
        doses: d.medications.intakes.length,
        bp: d.bp.readings.length,
        weight: d.weight.logs.length,
        food: d.food.logs.length,
        workouts: d.workouts.sessions.length,
        settings: [d.settings.timezone, d.settings.height_cm, d.settings.food_targets],
    });
    const weights = async (dev) => (await dev.window.apiCall('/api/weight?days=0&limit=1000')).map((r) => r.weight).sort();

    // Records in every section (the golden fixture), then Settings → Backup:
    // export, Save to device. Resolves the file's bytes and its vault data.
    const exportBackup = async (dev) => {
        await dev.vault.importAll(JSON.stringify(FIXTURE));
        const downloads = [];
        dev.window.downloadBlobAsFile = (blob, filename) => downloads.push({ blob, filename });
        await dev.window.SettingsImportExport.export();
        dev.document.getElementById('importexport-ready-save').click();
        expect(downloads).toHaveLength(1);
        const bytes = new Uint8Array(await blobBytes(dev.window, downloads[0].blob));
        const { data } = JSON.parse(await dev.window.BackupCrypto.gunzipToString(bytes));
        delete data.protection;
        return { bytes, name: downloads[0].filename, data: withoutNewIds(data) };
    };
    const pick = (dev, name, content) => {
        const file = new dev.window.File([content], name);
        Object.defineProperty(dev.document.getElementById('importexport-import-file'), 'files', { configurable: true, value: [file] });
    };

    beforeEach(async () => {
        allowConsoleNoise(); // location.reload after a restore: jsdom's "not implemented"
        await new Promise((resolve) => { const r = indexedDB.deleteDatabase('medtracker-cloud'); r.onsuccess = resolve; r.onerror = resolve; });
    });

    afterEach(async () => {
        for (const dev of [...devices]) await teardown(dev);
        vi.unstubAllGlobals();
    });

    it('export, erase, restore from the file: every record is back; a wrong or corrupt file is refused and nothing is replaced', async () => {
        const a = await bootDevice();
        const backup = await exportBackup(a);
        expect(sections(backup.data)).toEqual(sections(FIXTURE.data));

        const b = await erase(a);
        expect(await b.window.apiCall('/api/medications')).toEqual([]);
        expect(await weights(b)).toEqual([]);

        // Restore from the file (an empty account: no typed confirm).
        pick(b, backup.name, backup.bytes);
        await b.window.SettingsImportExport.import();
        expect(b.window.safeConfirm).not.toHaveBeenCalled();
        const restored = await storeData(b);
        expect(restored).toEqual(backup.data);
        expect(sections(restored)).toEqual(sections(FIXTURE.data));
        expect(restored.vitals.sleep).toEqual(expect.arrayContaining(FIXTURE.data.vitals.sleep));
        // …and the app reads them back.
        expect((await b.window.apiCall('/api/medications')).map((m) => m.name)).toEqual(FIXTURE.data.medications.items.map((m) => m.name));
        expect(await weights(b)).toEqual(FIXTURE.data.weight.logs.map((l) => l.weight).sort());
        expect(await b.window.apiCall('/api/bp?days=0')).toHaveLength(FIXTURE.data.bp.readings.length);

        // A wrong file and a corrupt backup: refused with a toast, nothing replaced.
        const corrupt = JSON.stringify({ format: 'medtracker-vault', version: 1, data: { vitals: { sleep: [{ start_time: 'not-a-date', duration_min: 400 }] } } });
        for (const [name, content] of [['photo.json', '{"format":"x","version":1}'], ['broken.json', corrupt], ['cut.json.gz', backup.bytes.slice(0, 40)]]) {
            b.window.SyncManager.showToast.mockClear();
            pick(b, name, content);
            await b.window.SettingsImportExport.import();
            expect(b.window.SyncManager.showToast).toHaveBeenCalledWith(expect.any(String), 'error');
            expect(await storeData(b)).toEqual(backup.data);
        }
    });

    it('merge keeps this device\'s records and adds the file\'s; Replace replaces them', async () => {
        const a = await bootDevice();
        const backup = await exportBackup(a);
        const b = await erase(a);
        await b.window.apiCall('/api/weight', 'POST', { weight: 99 });
        const json = await b.window.BackupCrypto.gunzipToString(backup.bytes);

        // Merge (the move pickup's choice): 99 stays, every file record lands.
        b.window.safeChoose = vi.fn(async () => 'merge');
        expect(await b.window.SettingsImportExport.restoreVault(json, { source: 'move' })).toEqual({ imported: true });
        expect(await weights(b)).toEqual([99, ...FIXTURE.data.weight.logs.map((l) => l.weight)].sort());
        const merged = await storeData(b);
        const { weight: _w, ...rest } = backup.data;
        expect(merged).toMatchObject(rest);

        // Replace (Settings → Restore, typed REPLACE): the file's records only.
        pick(b, backup.name, backup.bytes);
        await b.window.SettingsImportExport.import();
        expect(b.window.safeConfirm).toHaveBeenCalledWith('', null, expect.objectContaining({ typedConfirm: 'REPLACE' }));
        expect(await weights(b)).toEqual(FIXTURE.data.weight.logs.map((l) => l.weight).sort());
        expect(await storeData(b)).toEqual(backup.data);
    });
});
