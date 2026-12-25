// features/settings/importexport.js — Settings → Import/Export section (C2e
// Task 6). Fully client-side against the unlocked vault via
// window.CloudVault.{exportAll,importAll} — zero-knowledge forbids the
// plaintext ever reaching the server, so no /api export/import route is
// ever fetched here.
//
// Optional passphrase encryption runs browser-side via window.BackupCrypto
// (vendored age/typage). Empty passphrase is allowed but nudges the user
// because the backup carries their provider API keys.
//
// Import is replace-only and destructive: the user confirms, then the whole
// dataset is wiped and re-inserted. Cloud import forces one snapshot upload
// (inside CloudVault.importAll) and we reload so every section re-renders.
(function () {
    'use strict';

    function el(id) { return document.getElementById(id); }

    // Import lifecycle state (med-0ol.1/.4). A full-vault import runs for a
    // while; without feedback the user assumes it failed and clicks again (double
    // submit), and closing the tab mid-upload leaves a partial import. One flag
    // guards re-entry, drives a busy label + spinner, and arms a beforeunload
    // prompt for the duration — cleared the moment the import finishes or errors
    // so no navigation nag lingers.
    let importInFlight = false;

    // The word the typed confirm asks for before a replace-import (D1).
    const REPLACE_PHRASE = 'REPLACE';

    // Why a cloud import is not on the server yet (CloudVault.importAll's
    // `upload`, sync.js forceSnapshot). 'synced' and the local vault (no
    // upload) say nothing.
    const NOT_UPLOADED = {
        retrying: 'The upload retries by itself the next time you open the app while online.',
        auth: 'Your sign-in has expired, so the upload is paused. Sign in again with your passkey and it resumes.',
        get rejected() { return `The server refused it: the backup is too large for your account or the account is over its storage limit. It will not finish by itself. Free up space or ask ${window.operatorName()}, then restore the file again.`; },
    };

    function beforeUnloadGuard(e) {
        // Native "Leave site?" confirmation — both forms are needed across browsers.
        e.preventDefault();
        e.returnValue = '';
        return '';
    }

    // Toggle the import busy state: disable the button, show/clear the inline
    // progress note, and arm/disarm the unload guard. Class + textContent + hidden
    // only — no inline styles or colors (design-token guards).
    function setImportBusy(on, message) {
        importInFlight = on;
        const btn = el('importexport-import-btn');
        if (btn) btn.disabled = on;
        const note = el('importexport-import-progress');
        if (note) {
            note.hidden = !on;
            if (on) note.textContent = message || 'Importing… keep this page open until it finishes.';
        }
        if (on) {
            window.addEventListener('beforeunload', beforeUnloadGuard);
        } else {
            window.removeEventListener('beforeunload', beforeUnloadGuard);
        }
    }

    // Build the vault JSON string for the current mode. includeSecrets=false drops
    // settings.integrations + api_tokens (absent, not blank — the importer reads
    // absence as "leave the destination's secrets alone").
    async function readVaultJSON(includeSecrets) {
        if (!window.CloudVault || typeof window.CloudVault.exportAll !== 'function') {
            throw new Error('Vault not ready — unlock first');
        }
        return await window.CloudVault.exportAll({ includeSecrets });
    }

    function todayStamp() {
        // YYYY-MM-DD in local time — matches the bot handler's filename shape.
        const d = new Date();
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }

    // Export progress (bd med-nvd4). A big vault takes a while to read, gzip and
    // (with a passphrase) run age's scrypt — on a phone that is many seconds
    // with nothing on screen, so the export looked stuck. One status line says
    // which phase is running, or the error. It hides when Backup ready opens and
    // says "Backup exported" only after Save or Share. Class + textContent +
    // hidden only (design-token guards).
    let exportInFlight = false;

    function setExportStatus(text, isError) {
        const note = el('importexport-export-status');
        if (!note) return;
        note.hidden = false;
        note.textContent = text;
        note.className = isError ? 'wg-error' : 'wg-hint';
    }

    // Let the status line paint before a step that holds the main thread
    // (JSON.stringify of the whole vault, age's synchronous scrypt).
    function yieldToPaint() {
        return new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Kit sheets over the Backup page (S7, bd med-ckm5.7): the passphrase is
    // typed in a sheet docked on the keyboard, never in a field on the page,
    // so iOS has no page to pan and Settings home can't show behind it (shot
    // 09). One sheet at a time. openSheet(id) resolves what closeSheet(value)
    // passes; the X, the backdrop, Back and Esc resolve null.
    let closeSheet = null;

    function openSheet(id) {
        if (closeSheet) closeSheet(null);
        const backdrop = el('importexport-sheet-backdrop');
        return new Promise((resolve) => {
            closeSheet = (value) => {
                closeSheet = null;
                window.ModalManager.register(id, null);
                window.ModalManager.close(id);
                if (backdrop) backdrop.hidden = true;
                resolve(value);
            };
            if (backdrop) backdrop.hidden = false;
            window.ModalManager.register(id, () => { if (closeSheet) closeSheet(null); });
            window.ModalManager.open(id, { overlay: false });
        });
    }

    // Export backup → the passphrase sheet. Its foot names what happens: an
    // empty passphrase writes an unencrypted file (doExport's confirm still
    // guards API keys in clear).
    async function openExportSheet() {
        if (exportInFlight) return;
        const pass = el('importexport-export-passphrase');
        paintExportConfirm();
        const go = openSheet('importexport-export-sheet');
        try { pass?.focus(); } catch (_) { /* ignore */ }
        if (await go) await doExport();
        else if (pass) pass.value = ''; // closed: nothing typed lingers
    }

    // Live as the user types: the foot label, and the nudge only when API keys
    // would go out unencrypted.
    function paintExportConfirm() {
        const btn = el('importexport-export-confirm');
        const pass = el('importexport-export-passphrase');
        const secrets = el('importexport-include-secrets');
        const nudge = el('importexport-passphrase-nudge');
        const has = !!(pass && pass.value);
        if (btn) btn.textContent = has ? 'Encrypt and export' : 'Export without encryption';
        if (nudge) nudge.hidden = has || !(secrets && secrets.checked);
    }

    // "last N days ago" in the Back up head: when a backup last left this
    // device through Save or Share. Per-device browser storage, no record
    // content; missing or blocked storage just hides the line.
    const LAST_BACKUP_KEY = 'wg.backup.last';

    function paintLastBackup() {
        const meta = el('importexport-last-backup');
        if (!meta) return;
        let at = 0;
        try { at = Number(window.localStorage.getItem(LAST_BACKUP_KEY)) || 0; } catch (_) { /* hidden */ }
        if (!at) {
            // Local mode (the W5 page, bd med-ta2n.5) says so; an account is synced anyway.
            meta.textContent = 'none yet';
            meta.hidden = !document.documentElement.classList.contains('wg-local-vault');
            return;
        }
        meta.hidden = false;
        const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);
        meta.textContent = days <= 0 ? 'last today' : days === 1 ? 'last yesterday' : `last ${days} days ago`;
    }

    // The file left the device (Save or Share). confirmed: the OS said it was
    // delivered (a resolved Web Share); only then does local mode retire the
    // Today W4 nudge for good (CloudVault.markBackup, bd med-ta2n.4). Save
    // hands the file to a download / native picker that never reports a
    // cancel, so it only stamps wg.backup.last — which the nudge reads as a
    // 14-day snooze (local-policy.js LOCAL_PROTECTION). The cloud vault has no
    // markBackup.
    function stampLastBackup(name, { confirmed = false } = {}) {
        try { window.localStorage.setItem(LAST_BACKUP_KEY, String(Date.now())); } catch (_) { /* not remembered */ }
        if (confirmed && window.CloudVault && typeof window.CloudVault.markBackup === 'function') {
            Promise.resolve().then(() => window.CloudVault.markBackup()).catch((e) => console.warn('[backup] could not record the backup', e));
        }
        paintLastBackup();
        setExportStatus(confirmed
            ? `Backup exported: ${name}. Keep it somewhere safe.`
            : `Backup downloaded: ${name}. Check that it saved, and keep it somewhere safe.`);
    }

    // The ready file: name split into stem + extension (.wg-fname) so a narrow
    // screen truncates the stem and ".json.gz.age" never breaks (shot 44).
    let readyFile = null;

    function splitFileName(name) {
        const i = name.indexOf('.json');
        return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ''];
    }

    function canShareFile(file) {
        try {
            return typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
                && navigator.canShare({ files: [file] });
        } catch (_) { return false; }
    }

    // Backup ready (kit S7): Save to device (sun) is the existing download path
    // (the native shells hand it to their Save / Share flow); Share is the Web
    // Share sheet, shown only where it can take a file.
    function showReady(blob, name, encrypted) {
        readyFile = { blob, name };
        const [stem, ext] = splitFileName(name);
        el('importexport-ready-stem').textContent = stem;
        el('importexport-ready-ext').textContent = ext;
        el('importexport-ready-meta').textContent = `${formatFileSize(blob.size)} · ${encrypted ? 'encrypted with your passphrase' : 'not encrypted'}`;
        let file = null;
        try { file = new File([blob], name, { type: blob.type }); } catch (_) { /* no File: no Share */ }
        el('importexport-ready-share').hidden = !(file && canShareFile(file));
        readyFile.file = file;
        const ready = readyFile;
        // The blob can be hundreds of MB: let it go with the sheet.
        openSheet('importexport-ready-sheet').then(() => { if (readyFile === ready) readyFile = null; });
    }

    function saveReady() {
        if (!readyFile) return;
        downloadBlobAsFile(readyFile.blob, readyFile.name);
        stampLastBackup(readyFile.name);
        if (closeSheet) closeSheet(true);
    }

    async function shareReady() {
        if (!readyFile || !readyFile.file) return;
        try {
            await navigator.share({ files: [readyFile.file], title: readyFile.name });
            stampLastBackup(readyFile.name, { confirmed: true });
            if (closeSheet) closeSheet(true);
        } catch (e) {
            // Dismissing the OS sheet is not an error.
            if (e && e.name === 'AbortError') return;
            safeToast("Couldn't share the file. Save it to the device instead.", 'error');
        }
    }

    async function doExport() {
        if (exportInFlight) return;
        const passInput = el('importexport-export-passphrase');
        const passphrase = passInput ? passInput.value : '';
        // Never kept on the page once read.
        if (passInput) passInput.value = '';
        const secretsBox = el('importexport-include-secrets');
        const includeSecrets = secretsBox ? secretsBox.checked : true;
        // include_secrets defaults to on, so without this gate the user's first
        // sight of the nudge is *after* their provider API keys and live API
        // tokens have already landed in ~/Downloads in plain text.
        if (includeSecrets && !passphrase) {
            const ok = await safeConfirm(
                'This backup will contain your provider API keys and access tokens in plain text. Export anyway?'
            );
            if (!ok) return;
        }

        exportInFlight = true;
        const btn = el('importexport-export-btn');
        if (btn) btn.disabled = true;
        const name = `medtracker-vault-${todayStamp()}.json.gz${passphrase ? '.age' : ''}`;
        try {
            setExportStatus('Preparing your backup… reading your data.');
            await yieldToPaint();
            const json = await readVaultJSON(includeSecrets);
            setExportStatus('Preparing your backup… compressing.');
            await yieldToPaint();
            // gzip first: age ciphertext doesn't compress, and the plain file is
            // hundreds of MB. See core/backup-crypto.js.
            const gz = await window.BackupCrypto.gzipString(json);
            let blob;
            if (passphrase) {
                setExportStatus('Encrypting your backup… this can take a minute on a phone.');
                await yieldToPaint();
                const bytes = await window.BackupCrypto.encryptBackup(gz, passphrase);
                blob = new Blob([bytes], { type: 'application/octet-stream' });
            } else {
                blob = new Blob([gz], { type: 'application/gzip' });
            }
            // Nothing is saved until Save or Share on Backup ready.
            const note = el('importexport-export-status');
            if (note) note.hidden = true;
            showReady(blob, name, !!passphrase);
        } catch (e) {
            console.error('Export failed:', e);
            setExportStatus(`Export failed: ${(e && e.message) || 'unknown error'}. Nothing was saved — try again.`, true);
        } finally {
            exportInFlight = false;
            if (btn) btn.disabled = false;
        }
    }

    function readFileBytes(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(new Uint8Array(reader.result));
            reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
            reader.readAsArrayBuffer(file);
        });
    }

    // Matches http.MaxBytesReader in internal/server/vault_import.go — reject
    // client-side rather than materializing the file only to get a 400. The
    // upload is gzipped, so 64MB here is ~1GB of vault JSON. Only a pre-
    // compression plain .json backup is measured uncompressed.
    const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

    // Say "encrypted" on the picker iff the picked file is an age file (Restore
    // then asks its passphrase in a sheet). Only the 21-byte magic is read —
    // the file itself can be hundreds of MB.
    async function onFileChange() {
        const file = el('importexport-import-file')?.files?.[0];
        if (!file) return;
        // Resolve before the await: the view may be torn down by the time it lands.
        const meta = document.querySelector('[data-file-input="importexport-import-file"] .wg-file__meta');
        let age = false;
        try { age = window.BackupCrypto.isAgeFile(await readFileBytes(file.slice(0, 21))); } catch (_) { /* not age */ }
        if (meta && age) meta.textContent = `${formatFileSize(file.size)} · encrypted`;
    }

    // The import passphrase sheet: resolves the typed passphrase, or null when
    // it is closed. An empty Decrypt keeps it open.
    async function askImportPassphrase() {
        const pass = el('importexport-import-passphrase');
        if (pass) pass.value = '';
        const go = openSheet('importexport-import-sheet');
        try { pass?.focus(); } catch (_) { /* ignore */ }
        const ok = await go;
        const value = ok && pass ? pass.value : '';
        if (pass) pass.value = '';
        return value || null;
    }

    function submitImportPassphrase() {
        if (el('importexport-import-passphrase')?.value && closeSheet) closeSheet(true);
    }

    function formatFileSize(bytes) {
        if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
        return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }

    // .wg-file picker (kit S3) over a hidden <input type="file">: Choose opens
    // the OS picker, the filled state shows name + size, × clears the pick.
    // The input stays the source of truth — import reads input.files.
    function paintFilePicker(picker, input) {
        const file = input.files && input.files[0];
        picker.classList.toggle('wg-file--filled', !!file);
        picker.querySelector('.wg-file__name').textContent = file ? file.name : picker.dataset.emptyName;
        picker.querySelector('.wg-file__meta').textContent = file ? formatFileSize(file.size) : picker.dataset.emptyMeta;
        picker.querySelector('[data-file-choose]').hidden = !!file;
        picker.querySelector('[data-file-clear]').hidden = !file;
    }

    function bindFilePicker(picker) {
        const input = el(picker.dataset.fileInput);
        if (!input || picker.dataset.bound) return;
        picker.dataset.bound = '1';
        picker.querySelector('[data-file-choose]').addEventListener('click', () => input.click());
        picker.querySelector('[data-file-clear]').addEventListener('click', () => {
            input.value = '';
            input.dispatchEvent(new Event('change'));
        });
        // Paint first so onFileChange's "encrypted" meta lands on top of it.
        input.addEventListener('change', () => paintFilePicker(picker, input));
    }

    async function doImport() {
        // Ignore a second click while an import is already running (med-0ol.1).
        if (importInFlight) return;
        const file = el('importexport-import-file')?.files?.[0];
        if (!file) {
            safeToast('Choose a backup file first', 'info');
            return;
        }
        if (file.size > MAX_BACKUP_BYTES) {
            safeToast('Backup too large (max 64 MB)', 'info');
            return;
        }

        // Claim the shared re-entry guard BEFORE the first await. Reading +
        // decrypting a 64 MB file and awaiting the confirm dialog are slow async
        // steps; without claiming here a reset / second-import click during
        // that window would pass its own `importInFlight` check and interleave
        // against the same vault. Release on every early-return below; the
        // confirmed path hands off to setImportBusy(true) which keeps it set.
        importInFlight = true;

        let bytes;
        try {
            bytes = await readFileBytes(file);
        } catch (e) {
            importInFlight = false;
            safeToast(e.message || 'Failed to read file', 'error');
            return;
        }

        let json;
        try {
            json = await unwrapBackup(bytes);
        } catch (e) {
            importInFlight = false;
            console.error('Import decrypt failed:', e);
            safeToast('Could not read backup — wrong passphrase?', 'error');
            return;
        }
        if (json === null) { importInFlight = false; return; }

        await runRestore(json);
    }

    // Unwrap to the vault JSON string. Four shapes, sniffed by magic bytes so
    // a renamed file still works: .json, .json.gz, .json.age, .json.gz.age
    // (the two non-gz forms are pre-compression backups). An encrypted one asks
    // its passphrase in the sheet: null when that is closed. `busy` is awaited
    // before the slow part.
    async function unwrapBackup(bytes, busy) {
        let plain = bytes;
        const age = window.BackupCrypto.isAgeFile(bytes);
        const passphrase = age ? await askImportPassphrase() : '';
        if (age && !passphrase) return null;
        if (busy) await busy();
        if (age) plain = await window.BackupCrypto.decryptBackup(bytes, passphrase);
        return window.BackupCrypto.isGzipFile(plain)
            ? window.BackupCrypto.gunzipToString(plain)
            : window.BackupCrypto.bytesToString(plain);
    }

    // The same for a picked File, for the lost-records screen, which runs
    // without this page (web/cloud/js/local-lost.js). Rejects with code
    // 'too_large' over the size limit.
    async function readBackupFile(file, busy) {
        if (file.size > MAX_BACKUP_BYTES) throw Object.assign(new Error('Backup too large'), { code: 'too_large' });
        return unwrapBackup(await readFileBytes(file), busy);
    }

    // The one restore pipeline (bd med-nt9p.32.18): the Restore button above
    // and the local → cloud move pickup (web/cloud/js/cloud-boot.js) both call
    // it, and the account → local move may too.
    //
    //   restoreVault(json, { source = 'file', beforeReload } = {})
    //     → Promise<{ imported: boolean }>   (cancel and failure resolve, not reject)
    //
    // `json` is the vault v1 JSON string. `source` picks the copy: 'move'
    // (the shell's move stash) and 'leave' (local-policy.js pickupLeaveStash,
    // the account → local stash) have their own; anything else ('file', the
    // Restore button) gets the backup-file copy. Unless the receiving side is
    // provably empty, a file asks the typed replace confirm and a move/leave
    // asks Merge / Replace / Cancel; then CloudVault.importAll(json, { mode }), says when it is not uploaded yet, then awaits
    // `beforeReload` (optional async hook, gets importAll's `upload`; a throw is
    // logged and the reload
    // still happens, the import already did) and reloads the page.
    // { imported: true } = replaced and reloading. { imported: false,
    // cancelled: true } = the user cancelled: nothing shown after, nothing
    // replaced. { imported: false } = the import failed (already told the
    // user) or another import / reset already runs (importInFlight; nothing
    // shown). Neither replaced anything or called beforeReload.
    function restoreVault(json, opts) {
        if (importInFlight) return Promise.resolve({ imported: false });
        return runRestore(json, opts);
    }

    // restoreVault's body; doImport enters here already holding importInFlight.
    async function runRestore(json, { source = 'file', beforeReload } = {}) {
        const move = source === 'move';
        const leave = source === 'leave';
        const device = window.LocalNotifications?.copy?.device || 'iPhone';
        importInFlight = true;
        // Typed confirm (kit S3): the confirm button stays disabled until the
        // phrase matches, so a stray tap can't wipe the vault.
        // Nothing to replace (probe says exactly `false`) → no confirm. Any other
        // outcome (true, missing probe, throw) keeps the confirm: fail closed.
        let empty = false;
        try { empty = (await window.CloudVault.hasUserContent?.()) === false; } catch { /* fail closed */ }
        const local = document.documentElement.classList.contains('wg-local-vault');
        // Mode-switch pickups (bd med-o7zq.38) with records on the receiving
        // side: Merge / Replace / Cancel. Replace and a file Restore both ask
        // the typed REPLACE confirm.
        let mode;
        let confirmed = empty;
        // D1 (med-ckm5.5): Merge is preselected and Continue commits it;
        // Replace goes on to a typed REPLACE confirm.
        if (!empty && (move || leave)) {
            mode = await safeChoose(
                leave
                    ? `This ${device} already has records from using it without an account. Your account is not changed either way.`
                    : `Your account already has records. The copy on this ${device} is not changed either way.`,
                [
                    { value: 'merge', label: 'Merge', sub: 'Keep both. Records kept on both sides may appear twice.' },
                    { value: 'replace', label: 'Replace', sub: leave ? `Erase the records on this ${device} first` : "Erase the account's records on every device first" },
                ],
                {
                    title: leave ? `Records already on this ${device}` : 'Records already in your account',
                    icon: 'archive', tone: 'info', confirmLabel: 'Continue', selected: 'merge',
                }
            );
            confirmed = mode === 'merge' || (mode === 'replace' && await safeConfirm(
                '',
                null,
                {
                    title: leave ? `Replace the records on this ${device}?` : 'Replace the records in your account?',
                    icon: 'swap', destructive: true, confirmLabel: 'Replace', typedConfirm: REPLACE_PHRASE,
                    facts: leave
                        ? [{ text: `The records on this ${device} now`, gone: true }, { text: "Your account's records take their place" }]
                        : [{ text: "The account's records, on every device", gone: true }, { text: `The records from this ${device} take their place` }],
                }
            ));
        } else if (!empty) {
            confirmed = await safeConfirm(
                '',
                null,
                {
                    title: 'Replace all your data?', icon: 'swap', destructive: true, confirmLabel: 'Replace', typedConfirm: REPLACE_PHRASE,
                    facts: [
                        { text: local ? `Everything stored on this ${device} now` : 'Everything stored now, on every device', gone: true },
                        { text: 'The records in this backup take its place' },
                    ],
                }
            );
        }
        if (!confirmed) {
            importInFlight = false;
            // Cancel = nothing happened (bd med-o7zq.42): no dialog after it.
            // A move keeps its stash (asks again next open); a leave goes back.
            return { imported: false, cancelled: true };
        }

        setImportBusy(true);
        let upload;
        try {
            const importOpts = { ...(mode && { mode }), ...(move && { source: 'move' }) };
            const result = await window.CloudVault.importAll(json, importOpts);
            // Clear busy BEFORE reload — otherwise beforeUnloadGuard would
            // prompt on our own intended navigation.
            setImportBusy(false);
            // But keep the re-entry guard until the reload (bd med-nt9p.32.20):
            // an import started during the alert or beforeReload below would
            // be reloaded out from under the user.
            importInFlight = true;
            // Cloud: applied here, but not on the server yet. Say why and what
            // happens next, so a user moving from another device keeps that
            // copy and the file for now (bd med-o7zq.6).
            // 'overtaken' (bd med-y5xo) says it after the reload, over the account.
            upload = result && result.upload;
            const why = NOT_UPLOADED[upload];
            if (why) {
                await safeAlert(
                    move
                        ? `Your records are in this account on this ${device}, but not uploaded yet. ${why} They also stay on this ${device} without an account until you erase them there.`
                        : `Your backup is restored on this device, but it is not in your account yet. ${why} Keep the backup file, and any other copy of your records, until your account shows them on another device.`,
                    { title: 'Not uploaded yet' }
                );
            }
        } catch (e) {
            console.error('Import failed:', e);
            setImportBusy(false);
            if (move) {
                await safeAlert(
                    `${e.message || 'Import failed'} Your records stay on this ${device}, and the app tries again the next time you open it.`,
                    { title: 'Records not moved yet' }
                );
            } else if (e.alertTitle) {
                await safeAlert(e.message, { title: e.alertTitle });
            } else {
                safeToast(e.message || 'Import failed', 'error');
            }
            return { imported: false };
        }
        if (beforeReload) {
            try { await beforeReload(upload); } catch (e) { console.error('restoreVault: beforeReload failed', e); }
        }
        // Full refresh so every section re-renders from the restored vault
        // (simplest correct path — same as post-bootstrap reload).
        location.reload();
        // ponytail: released once the reload is asked for, so a reload that
        // never happens (a cancelled leave prompt) can't wedge Restore; the old
        // page's last moments before the reload commits stay unguarded.
        importInFlight = false;
        return { imported: true };
    }

    // "Sync has stopped" at the top of the page (kit SP2, SP3, bd med-ggsf).
    // CloudVault.syncStopped() says why; it is asked on every Settings open and
    // on cloud-boot's 'sync:status'. Never suggests a reset: that would delete
    // what is only here.
    // The same note tells of a restore the server refused (bd med-pzc6),
    // CloudVault.restoreRefused(): its records are only here while syncing goes
    // on, or while syncing is paused because of it (no Try again then).
    const AFTER_TRY_AGAIN = 'New entries since you restored it stay.';
    let syncStoppedReads = 0; // only the latest read paints
    let syncRetrying = false;
    let syncRetryFailed = null; // what the last Try again ran into; goes with the note

    async function syncStoppedCause(opts) {
        try { return (await window.CloudVault?.syncStopped?.(opts)) || null; } catch (_) { return null; }
    }

    async function restoreRefused(opts) {
        try { return (await window.CloudVault?.restoreRefused?.(opts)) || null; } catch (_) { return null; }
    }

    function syncStoppedWords(cause, restore) {
        const more = `ask ${window.operatorName()} for more space`;
        const retry = (full) => (full ? `Save a backup now. Then ${more} and tap Try again.` : 'Save a backup now, then tap Try again.');
        if (restore?.paused) {
            return [
                restore.full ? 'Sync has stopped because the backup you restored doesn’t fit in your account.' : 'Sync has stopped because the server refused the backup you restored.',
                `Those records are only on this device, and what you entered since may be too. Save a backup now: that file keeps them. Then either ${restore.full ? `${more} and restore that file` : 'restore that file'}, which replaces the records on all your devices, or use “Reset local sync” to go back to your account’s records.`,
            ];
        }
        if (restore) {
            const replaces = restore.merged ? '' : ` Trying again replaces the older records on all your devices with that backup. ${AFTER_TRY_AGAIN}`;
            if (cause) return ['Sync has stopped.', `The records you restored and your latest entries are only on this device. ${retry(restore.full || cause === 'full')}${replaces}`];
            return [
                restore.full ? 'The backup you restored doesn’t fit in your account.' : 'The server refused the backup you restored.',
                `Those records are only on this device. New entries still sync. ${retry(restore.full)}${replaces}`,
            ];
        }
        return cause === 'full'
            ? ['Sync has stopped because your account is full.', `What you logged since then is only on this device. ${retry(true)}`]
            : ['Sync has stopped because the server refused your latest entries.', `They’re only on this device. ${retry(false)}`];
    }

    function syncRetryError() {
        // Send feedback is there only where feedback has a recipient (as utils.js paintReportAnswer).
        const tell = document.getElementById('feedback-launcher') ? ' Please tell us with Send feedback.' : '';
        switch (syncRetryFailed) {
            case 'offline': return 'Couldn’t reach the server. Check your connection, or try again later.'; // a server error too
            case 'device-full': return 'That didn’t work: this device may be full. Free up some space, then try again.';
            case 'full': return `That didn’t work: your account is still full. Your entries are still on this device.${tell}`;
            case 'refused': return `That didn’t work: the server refused them again. They’re still on this device.${tell}`;
            case 'restore-full': return `That didn’t work: it still doesn’t fit in your account. The records are still on this device.${tell}`;
            case 'restore-refused': return `That didn’t work: the server refused it again. The records are still on this device.${tell}`;
            default: return '';
        }
    }

    async function refreshSyncStopped() {
        const note = el('importexport-sync-stopped');
        if (!note) return;
        const resetWhen = el('importexport-reset-sync-when'); // before the wait: the page may be gone after it
        const read = ++syncStoppedReads;
        const [cause, restore] = [await syncStoppedCause(), await restoreRefused()];
        const stopped = cause || restore || await syncStoppedCause({ behindStrip: true }) || await restoreRefused({ behindStrip: true });
        if (read !== syncStoppedReads || note.ownerDocument.documentElement?.hasAttribute('data-provider-reload-committed')) return;
        note.hidden = !cause && !restore;
        resetWhen.textContent = stopped // a reset is not the way out of that
            ? 'What’s only on this device is deleted.'
            : 'Use it if sync is stuck after a failed import.';
        if (note.hidden || restore?.paused) syncRetryFailed = null;
        if (note.hidden) return;
        const [title, text] = syncStoppedWords(cause, restore);
        el('importexport-sync-stopped-title').textContent = title;
        el('importexport-sync-stopped-text').textContent = text;
        const error = el('importexport-sync-stopped-error');
        error.hidden = !syncRetryFailed;
        error.lastElementChild.textContent = syncRetryError();
        el('importexport-sync-stopped-feedback').hidden = !(document.getElementById('feedback-launcher') && /full$|refused$/.test(syncRetryFailed) && syncRetryFailed !== 'device-full');
        const btn = el('importexport-sync-stopped-retry');
        btn.parentElement.hidden = !!restore?.paused;
        btn.disabled = syncRetrying;
        btn.textContent = syncRetrying ? 'Sending…' : 'Try again';
    }

    async function retryStoppedSync() {
        if (syncRetrying) return;
        syncRetrying = true;
        syncRetryFailed = null;
        await refreshSyncStopped();
        try {
            const restore = await window.CloudVault.restoreRefused?.({ behindStrip: true }); // unreadable: claim nothing
            const result = await window.CloudVault.retrySync();
            // 'restored': seen in the account. A refusal that is merely gone is no proof.
            if (result !== 'restored') syncRetryFailed = result;
            if (result === 'restored') safeToast('Your restored backup is now in your account', 'success');
            // null also when the queue still waits, behind other devices' writes or a strip.
            else if (!restore && !syncRetryFailed && !(await window.CloudVault.syncStopped({ behindStrip: true }))) safeToast('Syncing again', 'success');
        } catch (e) {
            console.error('Sync retry failed:', e);
            safeToast(e.message || 'Try again failed', 'error');
        }
        syncRetrying = false;
        document.dispatchEvent(new CustomEvent('sync:status')); // Today's note and this one
    }

    // Reset local sync (cloud only, med-0ol.7). Escape hatch when the sync engine
    // wedges (repeated permanent write errors after a failed import): clears the
    // local IDB mirror + pending + sync meta and re-bootstraps this device from
    // the server's compacted snapshot. Shares the import re-entry guard so it can't
    // collide with an in-flight import (both mutate the same vault).
    async function doResetSync() {
        if (importInFlight) return;
        // Claim the shared re-entry guard BEFORE the confirm await, mirroring
        // doImport: safeConfirm is async (and non-blocking on the messenger-native
        // path), so without claiming here an import click during the confirm window
        // would pass its own importInFlight check and interleave against the same
        // vault. Release on the not-confirmed path; the confirmed path hands off to
        // setImportBusy(true) which keeps it set.
        importInFlight = true;
        const restored = await restoreRefused({ behindStrip: true });
        const stopped = restored || await syncStoppedCause({ behindStrip: true }); // SP5: a reset is not the way out of that
        const confirmed = await safeConfirm(
            restored ? 'to keep the records you restored.' : stopped ? 'to keep what’s only on this device.' : 'This device is rebuilt from the server.',
            null,
            {
                title: 'Reset local sync?', icon: 'refresh', confirmLabel: 'Reset', destructive: true,
                ...(stopped && { link: { label: 'Save a backup first', onClick: () => { openExportSheet(); } } }),
                facts: [
                    { text: restored ? 'The records you restored on this device, and anything not synced yet' : stopped ? 'Everything entered here that hasn’t synced' : 'Changes on this device not synced yet', gone: true },
                    { text: 'Everything already on the server' },
                    { text: 'Telegram messages still waiting for the app' },
                ],
            }
        );
        if (!confirmed) { importInFlight = false; return; }
        setImportBusy(true, 'Resetting local sync… keep this page open until it finishes.');
        try {
            await window.CloudVault.resetLocalSync();
            // Clear busy BEFORE reload so beforeUnloadGuard doesn't prompt on our
            // own intended navigation.
            setImportBusy(false);
            location.reload();
        } catch (e) {
            console.error('Reset local sync failed:', e);
            setImportBusy(false);
            safeToast(e.message || 'Reset failed', 'error');
        }
    }

    // Un-openable inbox seals (med-0tp, kit RS1–RS3). A drain that meets a seal
    // for a device key this one does not have leaves it QUEUED for another
    // device — the command sits at "Queued" with nothing in the UI saying why.
    // Say so here and offer to delete those messages. Runs on every Settings
    // open (load → bindControls) and when the list changes (inbox.js
    // INBOX_UNOPENABLE); hidden when there are none or the vault is not ready.
    // Never throws. "may be able to": a corrupt seal counts as un-openable too,
    // and no other device can open that one.
    let deletingUnopenable = false;
    let undeletedIds = []; // what the last try left behind; the error shows until the next try

    async function unopenableIds() {
        try {
            const ids = await window.CloudVault?.getInboxUnopenableIds?.();
            return Array.isArray(ids) ? ids : [];
        } catch (_) { return []; }
    }

    async function refreshUnopenableNote() {
        const note = el('importexport-unopenable-note');
        if (!note) return;
        const ids = await unopenableIds();
        if (note.ownerDocument.documentElement?.hasAttribute('data-provider-reload-committed')) return;
        const count = ids.length;
        const undeleted = undeletedIds.filter((id) => ids.includes(id)).length;
        note.hidden = count === 0;
        if (count === 0) return;
        const one = count === 1;
        el('importexport-unopenable-title').textContent = `This device can’t open ${one ? 'one' : count} of your Telegram messages.`;
        el('importexport-unopenable-text').textContent = one
            ? 'It’s waiting on the server and isn’t in your records. If you use the app on another device, open it there: it may be able to open this message.'
            : 'They’re waiting on the server and aren’t in your records. If you use the app on another device, open it there: it may be able to open them.';
        const error = el('importexport-unopenable-error');
        error.hidden = undeleted === 0;
        error.lastElementChild.textContent = undeleted
            ? `${undeleted === 1 ? '1 message wasn’t' : `${undeleted} messages weren’t`} deleted. Check your connection and try again.` : '';
        const btn = el('importexport-unopenable-delete');
        btn.disabled = deletingUnopenable;
        btn.textContent = deletingUnopenable ? 'Deleting…' : (one ? 'Delete this message' : 'Delete these messages');
    }

    // Deletes the messages the dialog counted, never the queue: one that arrives
    // while the dialog is open stays.
    async function deleteUnopenableMessages() {
        if (deletingUnopenable) return;
        const ids = await unopenableIds();
        const one = ids.length === 1;
        if (!ids.length) { await refreshUnopenableNote(); return; }
        const confirmed = await safeConfirm(
            `Open the app on your other devices first. One of them may still be able to open ${one ? 'it' : 'these messages'}.`,
            null,
            {
                title: one ? 'Delete this Telegram message?' : `Delete ${ids.length} Telegram messages?`,
                icon: 'trash', confirmLabel: 'Delete', destructive: true,
                facts: [
                    { text: `The ${one ? 'message' : `${ids.length} messages`}. What you sent or tapped won’t be added to your records.`, gone: true },
                    { text: 'Your records and all other messages stay' },
                    { text: 'Your Telegram chat stays, so you can look up what you sent and log it in the app' },
                ],
            }
        );
        if (!confirmed) return;
        deletingUnopenable = true;
        undeletedIds = [];
        await refreshUnopenableNote();
        // Only what this deleted: a message that was handled meanwhile, or that
        // this device can open now, is not counted.
        let deleted = 0;
        try {
            deleted = await window.CloudVault.deleteInboxUnopenable(ids);
        } catch (e) {
            console.error('Deleting unopenable messages failed:', e);
            undeletedIds = ids;
        }
        deletingUnopenable = false;
        await refreshUnopenableNote();
        if (deleted) safeToast(deleted === 1 ? '1 message deleted' : `${deleted} messages deleted`, 'success');
    }

    // The sheets' own controls; bound once, with the Export button.
    function bindSheets() {
        const on = (id, type, fn) => el(id)?.addEventListener(type, fn);
        const dismiss = () => { if (closeSheet) closeSheet(null); };
        el('importexport-sheet-backdrop')?.addEventListener('click', dismiss);
        document.querySelectorAll('.wg-importexport-sheet [data-sheet-close]').forEach((b) => b.addEventListener('click', dismiss));
        on('importexport-export-passphrase', 'input', paintExportConfirm);
        on('importexport-include-secrets', 'change', paintExportConfirm);
        on('importexport-export-confirm', 'click', () => { if (closeSheet) closeSheet(true); });
        on('importexport-export-passphrase', 'keydown', (e) => { if (e.key === 'Enter' && closeSheet) closeSheet(true); });
        on('importexport-ready-save', 'click', saveReady);
        on('importexport-ready-share', 'click', () => { shareReady(); });
        on('importexport-import-decrypt', 'click', submitImportPassphrase);
        on('importexport-import-passphrase', 'keydown', (e) => { if (e.key === 'Enter') submitImportPassphrase(); });
    }

    function bindControls() {
        document.querySelectorAll('#settings-importexport [data-file-input]').forEach(bindFilePicker);

        refreshUnopenableNote();
        refreshSyncStopped();
        const resetBtn = el('importexport-reset-sync-btn');
        if (resetBtn && !resetBtn.dataset.bound) {
            resetBtn.dataset.bound = '1';
            resetBtn.addEventListener('click', () => { doResetSync(); });
            el('importexport-unopenable-delete')?.addEventListener('click', () => { deleteUnopenableMessages(); });
            document.addEventListener('inbox:unopenable', refreshUnopenableNote);
            el('importexport-sync-stopped-retry')?.addEventListener('click', () => { retryStoppedSync(); });
            el('importexport-sync-stopped-feedback')?.addEventListener('click', () => { document.getElementById('feedback-launcher')?.click(); });
            document.addEventListener('sync:status', refreshSyncStopped);
        }

        const exportBtn = el('importexport-export-btn');
        if (exportBtn && !exportBtn.dataset.bound) {
            exportBtn.dataset.bound = '1';
            exportBtn.addEventListener('click', () => { openExportSheet(); });
            bindSheets();
        }
        paintLastBackup();
        const importBtn = el('importexport-import-btn');
        if (importBtn && !importBtn.dataset.bound) {
            importBtn.dataset.bound = '1';
            importBtn.addEventListener('click', () => { doImport(); });
        }
        const fileInput = el('importexport-import-file');
        if (fileInput && !fileInput.dataset.bound) {
            fileInput.dataset.bound = '1';
            fileInput.addEventListener('change', () => { onFileChange(); });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindControls);
    } else {
        bindControls();
    }

    // load() is a no-op hook mirroring SettingsIntegrations.load — the section is
    // static (no server prefill), so loadSettings() only needs to (re)bind.
    window.SettingsImportExport = {
        load: () => { bindControls(); },
        export: doExport,
        // The passphrase sheet the Export backup button opens (the W4 sheet's
        // "Save backup", bd med-ta2n.4).
        openExport: openExportSheet,
        import: doImport,
        restoreVault,
        readBackupFile,
        resetSync: doResetSync,
        refreshUnopenableNote
    };
})();
