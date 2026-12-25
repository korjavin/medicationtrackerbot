// ==================== Medication modal + intake history ====================
// Extracted from app.js (Plan 2026-06-10 "finish-app-js-split", Task 1).
//
// This file owns the medication add/edit modal form helpers and the
// push-driven medication-confirm modal flow (confirm / skip / edit / log-past)
// with its optimistic-cache helpers. (The Meds History pane and its
// next-intake card are gone — the timeline in features/meds.js replaced them,
// bd med-wi09.3.) These functions remain global (script-tag
// loading) and still rely on app.js + sibling globals: apiCall, safeAlert,
// safeConfirm, withSubmit, formatDate, editingMedId, medications, loadMeds,
// loadTimeline, switchTab, window.DataStore, window.PushModalState, window.ModalManager,
// window.MedTrackerDB, and meds.js's timeline flip (_applyOptimisticTimeline /
// _tlPatchRows / _tlDoses; its pending-set flip is what Today's Next up reads
// too). The optimistic helpers (_commitOptimistic / _rollbackOptimistic,
// _optimisticNextIntake / _settleDoseWrite / _actOnDoses) are also reached by
// features/meds.js via bare name, so they stay function-scoped globals here
// rather than being privatised.
//
// Public surface is mirrored on window.MedsHistory for discoverability; the
// bare function names are the live call path used by app.js bindings and
// inline siblings.

// Refresh the meds view siblings after a mutation (confirm/skip/edit/log-past).
// loadMeds refreshes the schedule data and the `medications` array; loadTimeline
// re-reads the timeline. loadMeds repaints My meds, stock counts included.
function refreshMedsAfterMutation() {
    if (typeof loadMeds === 'function') loadMeds();
    if (typeof loadTimeline === 'function') loadTimeline();
}


// Time-zone policy choices for the editor's "Time-zone changes" value row.
const MED_TZ_POLICIES = [
    { value: 'flexible', label: 'Flexible', detail: 'switch immediately or in one step' },
    { value: 'medium', label: 'Medium · 3h', detail: 'shift gradually, max 3h per dose' },
    { value: 'strict', label: 'Strict · 2h', detail: 'very gradual, max 2h per step' },
];

let _medRxCheckVersion = 0; // module-state: request ticket so an old name/editor lookup cannot paint the current editor

function showAddModal() {
    fillMedEditor(null);
}

// Fill and open the medication editor page (kit M5–M6) for a new medication
// (med = null) or an existing one. showEditModal (meds.js) routes here too.
function fillMedEditor(med) {
    const m = med || {};
    _medRxCheckVersion++;
    editingMedId = med ? med.id : null;
    window.ModalManager.med.open();

    setMedModalHeader(med ? 'Edit medication' : 'Medication', med ? (m.name || 'Medication') : 'New medication');

    document.getElementById('med-name').value = m.name || '';
    document.getElementById('med-dosage').value = m.dosage || '';
    document.getElementById('med-archived').checked = !!m.archived;
    document.getElementById('med-supplement').checked = !!m.supplement;
    setMedRxMatch('');
    // The saved EU register reference paints from the record before any
    // check (offline-safe); no pick or chip carries over from the last editor.
    _medEuSaved = med && m.ema && m.ema.for_name === m.name ? m.ema : null;
    _medEuPick = null;
    paintMedEu(null);

    setMedDate('med-start-date', m.start_date);
    setMedDate('med-end-date', m.end_date);

    const hasInventory = m.inventory_count !== null && m.inventory_count !== undefined;
    document.getElementById('med-track-inventory').checked = hasInventory;
    document.getElementById('med-inventory-count').value = hasInventory ? m.inventory_count : '';
    setMedPackSize(m.pack_size || null);
    setMedStockRow(med && hasInventory ? med : null);
    toggleInventoryFields();

    let sched = { type: 'as_needed', times: [] }; // blank manual add; the med-cb7i default
    if (med) {
        try {
            sched = JSON.parse(med.schedule);
        } catch (e) {
            sched = { type: 'daily', times: [med.schedule] }; // legacy format
        }
    }
    // Whatever is stored opens, so that Save can repair it (bd med-8tj5): an
    // unknown type rings every day, so it is Daily; the time field shows an
    // unreadable time as not set, but would keep "09:00:00", which never rings.
    sched = sched || {};
    setScheduleType(['daily', 'weekly', 'as_needed'].includes(sched.type) ? sched.type : 'daily');

    const timeContainer = document.getElementById('time-inputs');
    timeContainer.replaceChildren();
    const times = Array.isArray(sched.times) && sched.times.length > 0 ? sched.times : [''];
    times.forEach((t) => addTimeInput(typeof t === 'string' ? t.replace(/^(\d\d:\d\d):.*/, '$1') : ''));
    // "Reminders won't fire" under the times when notifications are off (med-ckm5.4).
    window.NotifyPermission?.renderNote(document.getElementById('med-notify-note'));

    // Numbers only, as the planner reads them: a "4" never rang on a Thursday.
    window.MedicationUtils.setPickedDays(document.querySelector('#days-container .wg-picks'), Array.isArray(sched.days) ? sched.days.filter((d) => typeof d === 'number') : []);

    setMedTzPolicy(m.tz_shift_policy || 'flexible');

    // Permanent delete is offered only when the domain allows it: an archived
    // med with no history. last_taken_at is the history signal the list
    // carries; a skipped-only history still gets the domain's refusal.
    document.getElementById('med-delete-block').classList.toggle('hidden', !(med && m.archived && !m.last_taken_at));

    if (med && m.name) checkMedRx();
}

function setMedModalHeader(eyebrow, title) {
    const eyebrowEl = document.getElementById('med-modal-eyebrow');
    const titleEl = document.getElementById('med-modal-title');
    if (eyebrowEl) eyebrowEl.textContent = eyebrow;
    if (titleEl) titleEl.textContent = title;
}

function closeModal() {
    window.ModalManager.med.close();
}

function toggleScheduleFields() {
    const type = document.getElementById('schedule-type').value;
    document.getElementById('days-container').classList.toggle('hidden', type !== 'weekly');
    document.getElementById('times-container').classList.toggle('hidden', type === 'as_needed');
    syncScheduleTypePills(type);
}

function syncScheduleTypePills(activeType) {
    document.querySelectorAll('#med-modal [data-schedule-type]').forEach((opt) => {
        opt.setAttribute('aria-pressed', opt.dataset.scheduleType === activeType ? 'true' : 'false');
    });
}

function setScheduleType(type) {
    const field = document.getElementById('schedule-type');
    if (!field) return;
    field.value = type;
    toggleScheduleFields();
}

// Inventory section (kit ST5): a med already tracking stock shows it read-only
// with Update (the number is derived from the ledger, bd med-wi09.13); a new
// or untracked med gets the stepper for its starting stock. Pack size shows
// whenever stock is tracked.
let _medEditorStockMed = null; // module-state: the tracked med the open editor shows in its stock row (null = new/untracked)
function toggleInventoryFields() {
    const track = document.getElementById('med-track-inventory').checked;
    document.getElementById('inventory-fields').classList.toggle('hidden', !track || !!_medEditorStockMed);
    document.getElementById('med-stock-row').classList.toggle('hidden', !track || !_medEditorStockMed);
    document.getElementById('med-pack-size-btn').classList.toggle('hidden', !track);
}

// "Counted 39 on 12 Oct · +30 since · −22 taken".
function medStockSummary(med) {
    const s = med.stock;
    if (!s) return '';
    const day = s.counted_at ? new Date(s.counted_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
    const parts = [s.seed ? `${s.counted} in stock${day ? ` on ${day}` : ''}` : `Counted ${s.counted}${day ? ` on ${day}` : ''}`];
    const added = (s.refills || []).reduce((sum, f) => sum + f.n, 0);
    if (added) parts.push(`+${added} since`);
    if (s.taken) parts.push(`\u2212${s.taken} taken`);
    return parts.join(' · ');
}

function setMedStockRow(med) {
    _medEditorStockMed = med;
    document.getElementById('med-stock-value').textContent = med ? String(med.inventory_count) : '';
    document.getElementById('med-stock-desc').textContent = med ? medStockSummary(med) : '';
}

// The editor's Update opens the stock sheet; a landed write repaints the row.
function openMedEditorStock() {
    if (!_medEditorStockMed) return;
    // The pack chip follows the editor's pack size, saved or not.
    const pack = parseInt(document.getElementById('med-pack-size').value, 10) || null;
    openStockSheet({ ..._medEditorStockMed, pack_size: pack }, {
        onDone: (updated) => {
            setMedStockRow(updated);
            document.getElementById('med-inventory-count').value = String(updated.inventory_count);
        },
    });
}

function setMedPackSize(n) {
    document.getElementById('med-pack-size').value = n ? String(n) : '';
    const label = document.getElementById('med-pack-size-value');
    label.textContent = n ? String(n) : 'Not set';
    label.classList.toggle('wg-muted', !n);
}

async function chooseMedPackSize() {
    const current = document.getElementById('med-pack-size').value;
    const raw = await safePrompt('Pills in one pack. Leave empty for none.', {
        title: 'Pack size', label: 'Pack size', value: current, inputMode: 'numeric',
    });
    if (raw === null || raw === undefined) return;
    const n = Number(String(raw).trim());
    if (String(raw).trim() === '') setMedPackSize(null);
    else if (Number.isInteger(n) && n > 0) setMedPackSize(n);
    else safeToast('Pack size must be a whole number above 0.', 'error');
}

// The stock stepper. It never steps below zero; a negative ("N over") count
// only steps up.
function stepMedInventory(delta) {
    const input = document.getElementById('med-inventory-count');
    const cur = parseInt(input.value, 10) || 0;
    input.value = String(delta < 0 && cur <= 0 ? cur : cur + delta);
}

// Start/End value rows: the hidden date input is only the picker the row
// opens (kit rule 7); the row shows its value, the day of the stored date.
function setMedDate(inputId, stored) {
    const input = document.getElementById(inputId);
    input.dataset.stored = stored || '';
    input.value = input.dataset.stored.split('T')[0];
    input.classList.remove('wg-meds-editor__date-input--shown');
    input.setAttribute('tabindex', '-1');
    syncMedDateLabel(inputId);
}

function syncMedDateLabel(inputId) {
    const input = document.getElementById(inputId);
    const label = document.getElementById(`${inputId}-value`);
    label.textContent = input.value || label.dataset.empty;
    label.classList.toggle('wg-muted', !input.value);
    label.classList.toggle('wg-mono', !!input.value);
}

function openMedDatePicker(inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    if (typeof input.showPicker === 'function') {
        try { input.showPicker(); return; } catch (_) { /* fall back below */ }
    }
    // No programmatic picker: reveal the input itself as an editable field.
    input.classList.add('wg-meds-editor__date-input--shown');
    input.removeAttribute('tabindex');
    input.focus();
}

function setMedTzPolicy(value) {
    const policy = MED_TZ_POLICIES.find((p) => p.value === value) || MED_TZ_POLICIES[0];
    document.getElementById('med-tz-policy').value = policy.value;
    document.getElementById('med-tz-policy-value').textContent = policy.label;
}

async function chooseMedTzPolicy() {
    const current = document.getElementById('med-tz-policy').value;
    const picked = await safeChoose('How doses shift when you travel across time zones.',
        MED_TZ_POLICIES.map((p) => ({ value: p.value, label: `${p.label} — ${p.detail}`, selected: p.value === current })),
        { title: 'Time-zone changes' });
    if (picked) setMedTzPolicy(picked);
}

// Rx chip (kit M5). The check runs when the name is committed and when an
// existing med opens. On the EU register those checks only read a list this
// page already loaded; start: true (the user pressed "Check name" or Retry)
// loads it first (bd med-w6gx.37).
function setMedRxMatch(normalizedName) {
    document.getElementById('med-rx-name').textContent = normalizedName ? `Rx · ${normalizedName}` : '';
    document.getElementById('med-rx-display').classList.toggle('hidden', !normalizedName);
}

async function checkMedRx({ start = false } = {}) {
    const checkVersion = ++_medRxCheckVersion;
    const editorId = editingMedId;
    const nameInput = document.getElementById('med-name');
    const name = nameInput.value.trim();
    // Only a fresh lookup verifies this editor's current name. Saved legacy
    // associations, no-match replies and outages never restore an old chip.
    setMedRxMatch('');
    paintMedEu(null);
    if (!name) return;
    // Closing/reopening, another check or a new name supersedes this answer.
    const stale = () => checkVersion !== _medRxCheckVersion || editingMedId !== editorId ||
        nameInput.value.trim() !== name || document.getElementById('med-modal').classList.contains('hidden');
    const call = window.offlineAwareApiCall || window.apiCallDirect;
    // The register choice lives in the settings record: ema-check answers
    // 'off' for US, and only then does the rx-check path run.
    if (await checkMedEu(call, name, stale, start)) return;
    const params = new URLSearchParams({ name });
    let res;
    try {
        res = await call(`/api/medications/rx-check?${params}`, 'GET');
    } catch (_) {
        return; // offline or no lookup: no verified chip; Save still works
    }
    if (!res || stale()) return;
    setMedRxMatch(res.normalized_name || '');
}

// ==================== EU register check (bd med-3u28.2, kit ER1–ER9) ====================
// Settings → Features → "Check names in" picks the register: med_register on
// the settings record (bd med-3u28.6), read by the cloud ema/rxnorm ports.

const MED_EU_POLL_MS = 250;

// The register downloads once; while it does the check answers 'loading'
// with the progress so far, so ask again until it settles. Only a `start`
// check's first call starts a load; polls just read it, so a failed load ends
// on ER6 and a list nobody asked for yet on 'idle' (ER14).
// Resolves false when the answer is 'off' (US register: the caller runs
// rx-check), true when this check is handled.
async function checkMedEu(call, name, stale, start) {
    const params = new URLSearchParams({ name });
    if (!start) params.set('poll', '1');
    for (;;) {
        let res = null;
        try {
            res = await call(`/api/medications/ema-check?${params}`, 'GET');
        } catch (_) {
            // The check itself failed: rx-check runs as before. It cannot send
            // an EU user's name: the shim's rxnorm port answers "no lookup"
            // unless the register reads 'us' (Archie 16428, F3).
            return stale() || false;
        }
        if (stale()) return true;
        if (res && res.status === 'off') return false;
        paintMedEu(res || { status: 'unavailable' }, name);
        if (!res || res.status !== 'loading') return true;
        params.set('poll', '1');
        await new Promise((resolve) => setTimeout(resolve, MED_EU_POLL_MS));
        if (stale()) return true;
    }
}

// Slice 2 (bd med-3u28.10, kit ER10–ER13): the pick is saved on the
// medication. The domain writes it from the register on Save; the editor only
// sends the picked card's key (ema_substances) after "Use this".
let _medEuSaved = null; // module-state: the open med's saved EU register reference (from the record; for its saved name)
let _medEuPick = null; // module-state: { name, substances } picked with "Use this" in this editor, sent on Save
let _medEuLast = null; // module-state: { res, name } the last answer painted, repainted after a pick

function medEuSavedFor(name) {
    return _medEuSaved && _medEuSaved.for_name === name ? _medEuSaved : null;
}

// The card key Save sends: a "Use this" pick for the name now in the editor.
function medEuPickFor(name) {
    return _medEuPick && _medEuPick.name === name ? _medEuPick.substances : '';
}

// The card the editor treats as chosen: this editor's pick, else the saved one.
function medEuChosen(name) {
    const saved = medEuSavedFor(name);
    return medEuPickFor(name) || (saved ? saved.substances : '');
}

const medEuProducts = (substances) => String(substances).split('|').map((s) => s.trim()).filter(Boolean).join(' + ');

// "Use this" (ER10): the pick becomes this editor's choice; the sheet closes
// and the chip names the substance (ER11). Nothing is written until Save.
function pickMedEu(name, substances) {
    _medEuPick = { name, substances };
    if (_medEuSheetClose) _medEuSheetClose();
    if (_medEuLast && _medEuLast.name === name) paintMedEu(_medEuLast.res, name);
}

// The saved reference's own dated line (Iris 17542, the sheet footer's
// wording): "Saved EU entry · Rev.90, data of 09.10.2026". Dated, never
// "verified"; the date is the register's, the record keeps no save time.
function medEuSavedNodes(saved, withSubstance) {
    const nodes = [];
    if (withSubstance) {
        const chip = _medsEl('span', 'wg-chip wg-chip--ok');
        chip.append(_medsIcon('check'), `EU · ${medEuProducts(saved.substances)}`);
        const row = _medsEl('span', 'wg-hstack');
        row.appendChild(chip);
        nodes.push(row);
    }
    const rev = String(saved.revision).split(',').pop().trim();
    const date = String(saved.data_date).replace(/\//g, '.');
    const line = _medsEl('span', 'wg-hint', `Saved EU entry · ${rev}, data of ${date}`);
    line.id = 'med-eu-saved';
    nodes.push(line);
    return nodes;
}

// A press on a slot button must not blur the name field first: its change event
// would run the automatic check, which replaces the button before the click.
const keepNameFocus = (e) => e.preventDefault();

function paintMedEu(res, name) {
    const slot = document.getElementById('med-eu-slot');
    if (!slot) return;
    const current = name === undefined ? document.getElementById('med-name').value.trim() : name;
    _medEuLast = res ? { res, name: current } : null;
    slot.replaceChildren();
    slot.classList.add('hidden');
    // The saved reference shows whatever the check says, unless a pick of
    // another card replaces it on Save; its substance chip only when the
    // live answer doesn't already name it.
    const saved = medEuSavedFor(current);
    const pick = medEuPickFor(current);
    let named = false;
    const show = (...nodes) => {
        slot.append(...nodes);
        if (saved && (!pick || pick === saved.substances)) slot.append(...medEuSavedNodes(saved, !named));
        if (slot.childElementCount) slot.classList.remove('hidden');
    };
    if (!res) { show(); return; }
    if (res.status === 'loading') {
        // Only the network download (ER4) shows; a cached copy loads quietly.
        if (typeof res.progress !== 'number') { show(); return; }
        const pct = `${Math.round(res.progress * 100)}%`;
        const meter = _medsEl('span', 'wg-meter');
        const fill = _medsEl('span', 'wg-meter__fill');
        fill.style.setProperty('--p', pct);
        meter.appendChild(fill);
        const macros = _medsEl('div', 'wg-macros');
        macros.append(meter, _medsEl('span', 'wg-macros__val', pct));
        const card = _medsEl('div', 'wg-card wg-card--tight');
        card.appendChild(macros);
        show(_medsEl('span', 'wg-hint', 'Loading the EU register, only this once.'), card);
        return;
    }
    if (res.status === 'unavailable') {
        const line = _medsEl('span', 'wg-hint');
        line.append(_medsIcon('cloud-off', 'wg-ico--sm wg-warn'), " Couldn't load the EU register.");
        const retry = _medsEl('button', 'wg-btn wg-btn--sm');
        retry.type = 'button';
        retry.id = 'med-eu-retry';
        retry.append(_medsIcon('refresh', 'wg-ico--sm'), 'Retry');
        retry.addEventListener('mousedown', keepNameFocus);
        retry.addEventListener('click', () => checkMedRx({ start: true }));
        const row = _medsEl('span', 'wg-hstack');
        row.appendChild(retry);
        show(line, row);
        return;
    }
    if (res.status === 'idle') {
        // ER14: the list loads only on this press. A saved match stays on top.
        show();
        const btn = _medsEl('button', 'wg-btn wg-btn--sm', 'Check name');
        btn.type = 'button';
        btn.id = 'med-eu-check';
        btn.addEventListener('mousedown', keepNameFocus);
        btn.addEventListener('click', () => checkMedRx({ start: true }));
        const row = _medsEl('span', 'wg-hstack');
        row.appendChild(btn);
        slot.append(row, _medsEl('span', 'wg-hint', 'Checked on this phone; nothing is sent.'));
        slot.classList.remove('hidden');
        return;
    }
    if (res.status !== 'ready') { show(); return; }
    const entries = res.groups || [];
    if (!entries.length) {
        show(_medsEl('span', 'wg-hint', 'No exact match in the EU register. The name must match exactly.'));
        return;
    }
    // The ok chip names the chosen card (a pick, or the saved one) or the
    // only one; otherwise the neutral count (ER3, ER5, ER11).
    const chosen = medEuChosen(current);
    const ok = entries.find((e) => e.substances === chosen) || (!chosen && entries.length === 1 ? entries[0] : null);
    named = !!(ok && saved && ok.substances === saved.substances);
    const chip = _medsEl('button', ok ? 'wg-chip wg-chip--ok' : 'wg-chip');
    chip.type = 'button';
    chip.id = 'med-eu-chip';
    chip.append(_medsIcon(ok ? 'check' : 'globe'),
        ok ? `EU · ${ok.products.join(' + ')}` : `EU · ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`,
        _medsIcon('chev-r', 'wg-ico--sm'));
    chip.addEventListener('click', () => openMedEuSheet(current, entries, res.source));
    const row = _medsEl('span', 'wg-hstack');
    row.appendChild(chip);
    show(row);
}

let _medEuSheetClose = null; // module-state: closer of the open EU register sheet (one at a time)

function openMedEuSheet(name, entries, source) {
    if (_medEuSheetClose) _medEuSheetClose();
    const several = entries.length > 1;
    // wg-meds-eusheet: the stock sheet's --z-confirm layer, above its backdrop.
    const modal = _medsEl('mt-modal', 'wg-modal wg-sheet wg-sheet--full wg-meds-eusheet');
    modal.id = 'med-eu-sheet';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const backdrop = _medsEl('div', 'mt-confirm-backdrop wg-sheet-backdrop');
    const head = window.WGSheet.header({
        eyebrow: several ? `EU register · ${entries.length} entries` : 'EU register',
        title: name,
        actions: [{ label: 'Close', icon: 'x' }],
    });
    const body = _medsEl('div', 'wg-sheet__body');
    if (several) {
        const note = _medsEl('div', 'wg-note wg-note--info');
        note.append(_medsIcon('info'), _medsEl('span', 'wg-note__body', 'Several entries match. Check the substance on your pack.'));
        body.appendChild(note);
    }
    // Several cards: "Use this" on each, "Picked" on the chosen one (ER10,
    // ER12). One card: nothing to pick, Save stores it, unless another card
    // is saved (a new revision): then "Use this" offers the switch.
    const chosen = medEuChosen(name);
    for (const entry of entries) {
        const card = _medsEl('div', 'wg-card wg-vstack');
        const title = _medsEl('span', 'wg-card__title', entry.products.join(' + '));
        if (entry.products.length > 1) {
            const meta = _medsEl('span', 'wg-row__meta');
            meta.appendChild(_medsEl('span', '', `${entry.products.length} separate products in one entry`));
            title.appendChild(meta);
        }
        let action = null;
        if (several && entry.substances === chosen) {
            action = _medsEl('span', 'wg-chip wg-chip--ok wg-chip--sm');
            action.append(_medsIcon('check'), 'Picked');
        } else if (several || (chosen && entry.substances !== chosen)) {
            action = _medsEl('button', 'wg-btn wg-btn--sm', 'Use this');
            action.type = 'button';
            action.addEventListener('click', () => pickMedEu(name, entry.substances));
        }
        let head = title;
        if (action) {
            head = _medsEl('div', 'wg-card__head');
            head.append(title, action);
        }
        const list = _medsEl('div', 'wg-list');
        for (const r of entry.routes) {
            const row = _medsEl('div', 'wg-row');
            const rowBody = _medsEl('span', 'wg-row__body');
            const meta = _medsEl('span', 'wg-row__meta');
            meta.appendChild(_medsEl('span', '', r.countries.join(', ')));
            rowBody.append(_medsEl('span', 'wg-row__title', r.route), meta);
            row.appendChild(rowBody);
            list.appendChild(row);
        }
        card.append(head, list);
        body.appendChild(card);
    }
    body.appendChild(_medsEl('p', 'wg-hint', "An entry doesn't confirm which product you take."));
    if (source) {
        const rev = String(source.revision || '').split(',').pop().trim();
        const date = String(source.data_date || '').replace(/\//g, '.');
        const fine = _medsEl('p', 'wg-shell__fine',
            `Source: European Medicines Agency (EMA), Article 57 product data, ${rev}, data of ${date}. `);
        const link = _medsEl('a', 'wg-link', 'EMA legal notice');
        link.href = source.reuse_url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        fine.appendChild(link);
        body.appendChild(fine);
    }
    modal.append(_medsEl('div', 'wg-sheet__grab'), head.el, body);

    function close() {
        if (_medEuSheetClose !== close) return false;
        _medEuSheetClose = null;
        window.ModalManager.close(modal.id);
        window.ModalManager.register(modal.id, null);
        modal.remove();
        backdrop.remove();
        return true;
    }
    head.buttons[0].addEventListener('click', close);
    backdrop.addEventListener('click', close);
    _medEuSheetClose = close;
    document.body.append(backdrop, modal);
    window.ModalManager.register(modal.id, close);
    window.ModalManager.open(modal.id);
}

// The editor's destructive footer action; deleteMed owns the dialog + write.
async function deleteMedFromEditor() {
    const id = editingMedId;
    if (id && await deleteMed(id)) closeModal();
}

// Calculate if medication is low on stock considering end date
function isLowOnStock(med) {
    if (med.inventory_count === null || med.inventory_count === undefined) {
        return false;
    }

    // Calculate daily usage from schedule
    const dailyUsage = calculateDailyUsage(med);
    if (dailyUsage === 0) {
        return false; // Can't calculate for as-needed
    }

    const daysOfStock = med.inventory_count / dailyUsage;

    // If medication has an end date, check if we have enough until then
    if (med.end_date) {
        const endDate = new Date(med.end_date);
        const now = new Date();
        const daysUntilEnd = (endDate - now) / (1000 * 60 * 60 * 24);

        if (daysUntilEnd <= 0) {
            return false; // Already ended
        }

        return daysOfStock < daysUntilEnd;
    }

    // No end date: use 7-day threshold
    return daysOfStock < 7;
}

// Single source of stock wording/state for every renderer.
// Negative stock (more taken than recorded) reads "Out · N over".
function formatStock(count, med) {
    if (count < 0) return { label: `Out \u00B7 ${-count} over`, state: 'danger' };
    if (count === 0) return { label: 'Out', state: 'danger' };
    if (med && isLowOnStock(med)) return { label: `${count} left`, state: 'warn' };
    return { label: `${count} left`, state: 'ok' };
}


// Calculate how many doses per day based on schedule
function calculateDailyUsage(med) {
    try {
        const sched = window.MedicationUtils.parseMedicationSchedule(med.schedule); // a bare "09:00" is daily

        if (sched.type === 'as_needed') {
            return 0;
        }

        const timesPerDay = Array.isArray(sched.times) ? sched.times.length : 0;

        if (sched.type === 'daily') {
            return timesPerDay;
        }

        if (sched.type === 'weekly') {
            const daysPerWeek = (sched.days || []).length;
            return (daysPerWeek / 7.0) * timesPerDay;
        }

        return 0;
    } catch (e) {
        return 0;
    }
}

// One dose-time row in the editor's times list (kit M5): clock lead, the
// time input, Remove. Without a value WebKit draws the input blank, so the row
// says "Set time" (sun) until one is picked (med-fhil, kit O3): the input sits
// invisibly over that label, so a tap lands on it and opens the picker.
function addTimeInput(value = '') {
    const row = document.createElement('div');
    row.className = 'wg-row time-row';

    const lead = document.createElement('button');
    lead.type = 'button';
    lead.className = 'wg-row__lead wg-meds-editor__clock';
    lead.setAttribute('aria-label', 'Choose dose time');
    const clock = document.createElement('i');
    clock.className = 'wg-ico';
    clock.dataset.icon = 'clock';
    lead.appendChild(clock);

    const body = document.createElement('span');
    body.className = 'wg-row__body wg-meds-editor__timebody';
    const unset = document.createElement('span');
    unset.className = 'wg-meds-editor__unset';
    const unsetTitle = document.createElement('span');
    unsetTitle.className = 'wg-row__title';
    const sun = document.createElement('span');
    sun.className = 'wg-sun';
    sun.textContent = 'Set time';
    unsetTitle.appendChild(sun);
    const unsetMeta = document.createElement('span');
    unsetMeta.className = 'wg-row__meta';
    unsetMeta.textContent = 'Tap to choose · not saved yet';
    unset.append(unsetTitle, unsetMeta);
    const input = document.createElement('input');
    input.type = 'time';
    input.className = 'med-time-input wg-meds-editor__time';
    input.setAttribute('aria-label', 'Dose time');
    input.value = value;
    const sync = () => {
        const empty = !input.value;
        row.classList.toggle('is-unset', empty);
        lead.classList.toggle('wg-row__lead--sun', empty);
    };
    input.addEventListener('input', sync);
    input.addEventListener('change', sync);
    const openPicker = () => {
        if (typeof input.showPicker !== 'function') return;
        try { input.showPicker(); } catch (_) { /* the tap already focused it */ }
    };
    // Desktop Chrome only focuses a segment on click, and the row hides its own
    // picker button (styles.css, med-euwj), so a click or tap opens the picker.
    // Except a mouse click on a filled time: the popup swallows typed digits, so
    // there the row's clock opens it.
    // Ask the pointer that made this click: a touchscreen laptop has both.
    let pointer = '';
    input.addEventListener('pointerdown', (e) => { pointer = e.pointerType; });
    input.addEventListener('click', () => {
        if (input.value && pointer === 'mouse') return;
        openPicker();
    });
    lead.addEventListener('click', openPicker);
    sync();
    body.append(unset, input);

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'wg-btn wg-btn--ghost wg-btn--icon wg-btn--sm remove-time';
    removeButton.setAttribute('aria-label', 'Remove time');
    const x = document.createElement('i');
    x.className = 'wg-ico';
    x.dataset.icon = 'x';
    removeButton.appendChild(x);
    removeButton.addEventListener('click', () => removeTime(removeButton));

    row.append(lead, body, removeButton);
    if (window.WGIcons && typeof window.WGIcons.hydrate === 'function') window.WGIcons.hydrate(row);
    document.getElementById('time-inputs').appendChild(row);
}

function removeTime(btn) {
    btn.closest('.time-row').remove();
}

function closeMedicationConfirmModal() {
    window.ModalManager.medConfirm.close();
}

// Patch `next_intake` cache when the just-confirmed/skipped scheduled time
// matches the cached "next" tile. Removes the selected medications from the
// grouped tile by ID — filtering by name would over-evict when two meds share
// the same display name but have different dosages (the backend allows
// duplicate names with distinct dosages and surfaces both in `medication_ids`
// + `medication_names`). If no meds remain at that scheduled time, the tile
// clears entirely (scheduled_at -> null). Without this selectivity, a partial
// confirm of a grouped dose would hide the remaining meds the user still owes.
// One write's whole change to the card goes under ONE handle, so a rollback
// restores the card as it was before the write.
// Returns a handle (no-op handle if nothing cached or mismatch).
async function _applyOptimisticNextIntake(mutator) {
    if (!window.DataStore || typeof window.DataStore.applyOptimistic !== 'function') {
        return { commit: async () => {}, rollback: async () => {} };
    }
    // The card's fetch time bounds how long Today trusts "nothing next"
    // (NEXT_INTAKE_WINDOW_MS): a local patch keeps it (bd med-5igh).
    return window.DataStore.applyOptimistic('next_intake', mutator, ['medications', 'history'], { keepFetchedAt: true });
}

function _nextIntakeCleared(prev, scheduledAt, selectedIds = [], selectedNames = []) {
    const selectedIdSet = new Set(
        (Array.isArray(selectedIds) ? selectedIds : [])
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id))
    );
    // A whole slot acted on leaves an empty card naming it (cleared_slot), so
    // Today's schedule fallback skips that slot only — not a 12 h forecast.
    // Each med's own instant on the card (medication_scheduled_at) is kept
    // as cleared_doses, accumulated over partial clears, so the fallback skips
    // exactly the doses acted on (bd med-s2q8); a dose then matches the card
    // by its own instant, so a 10:05 member clears at 10:05. A card cached
    // before that field existed carries none: the card's slot must match and
    // the fallback keeps its heuristic.
    if (!prev || typeof prev !== 'object' || !scheduledAt) return prev;
    // An already cleared card: Today shows the schedule fallback's next dose,
    // and a Take of it is added to the doses the fallback skips. A dose before
    // the cleared slot (a back-logged missed one) is not that card's business.
    if (prev.scheduled_at == null && prev.cleared_slot) {
        if (!(Date.parse(scheduledAt) >= Date.parse(prev.cleared_slot))) return prev;
        const ids = Array.isArray(selectedIds) ? selectedIds : [];
        const taken = ids.map((id, i) => [id, (selectedNames || [])[i] || '']).filter(([id]) => id != null);
        if (!taken.length) return prev;
        return {
            ...prev,
            cleared_doses: [
                ...(Array.isArray(prev.cleared_doses) ? prev.cleared_doses : []),
                ...taken.map(([id, name]) => ({ medication_id: id, medication_name: name, scheduled_at: scheduledAt })),
            ],
        };
    }
    const allIds = Array.isArray(prev.medication_ids) ? prev.medication_ids : [];
    const allNames = Array.isArray(prev.medication_names) ? prev.medication_names : [];
    const allAts = Array.isArray(prev.medication_scheduled_at) && allIds.length > 0
        && prev.medication_scheduled_at.length === allIds.length ? prev.medication_scheduled_at : null;
    const slotMs = Date.parse(scheduledAt);
    const cardMatches = prev.scheduled_at === scheduledAt || (allAts && Date.parse(prev.scheduled_at) === slotMs);
    // A member with no time of its own (null: rebuilt from an older tab's
    // card) behaves as a legacy one: matched by the card's slot, never
    // recorded, so the fallback's heuristic covers it.
    const cleared = (idxs) => (allAts ? [
        ...(Array.isArray(prev.cleared_doses) ? prev.cleared_doses : []),
        ...idxs.filter((i) => allAts[i]).map((i) => ({ medication_id: allIds[i], medication_name: allNames[i] || '', scheduled_at: allAts[i] }))
    ] : undefined);
    const clearAll = (idxs) => {
        const out = { scheduled_at: null, medication_ids: [], medication_names: [], cleared_slot: prev.scheduled_at };
        const doses = cleared(idxs);
        if (doses) out.cleared_doses = doses;
        return out;
    };
    // No ID list to filter (legacy payload missing medication_ids) — fall
    // back to the wholesale clear so the tile doesn't pin a now-actioned
    // dose. Same fallback when the caller didn't supply selectedIds.
    if (allIds.length === 0 || selectedIdSet.size === 0) {
        return cardMatches ? clearAll(allIds.map((_, i) => i)) : prev;
    }
    if (!allAts && !cardMatches) return prev;
    const remaining = [];
    const removed = [];
    for (let i = 0; i < allIds.length; i++) {
        const own = allAts && allAts[i] ? Date.parse(allAts[i]) : Date.parse(prev.scheduled_at);
        const hit = selectedIdSet.has(Number(allIds[i])) && (!allAts || own === slotMs);
        (hit ? removed : remaining).push(i);
    }
    if (removed.length === 0) return prev;
    if (remaining.length === 0) return clearAll(removed);
    const next = {
        ...prev,
        medication_ids: remaining.map((i) => allIds[i]),
        medication_names: remaining.filter((i) => i < allNames.length).map((i) => allNames[i])
    };
    if (allAts) {
        next.medication_scheduled_at = remaining.map((i) => allAts[i]);
        next.cleared_doses = cleared(removed);
    }
    return next;
}

// Undo of doses a clear recorded (bd med-s2q8): each undone dose found in
// cleared_doses goes back onto the card (by its own instant), so Today shows
// it again instead of the fallback skipping it. `undone` is [{medId,
// plannedAt}]. A card without cleared_doses (cached before they existed) is
// left as it is.
function _nextIntakeRestored(prev, undone) {
    if (!prev || typeof prev !== 'object' || !Array.isArray(prev.cleared_doses)) return prev;
    const hit = (e) => undone.some((u) => String(u.medId) === String(e.medication_id)
        && Date.parse(u.plannedAt) === Date.parse(e.scheduled_at));
    const back = prev.cleared_doses.filter(hit);
    if (!back.length) return prev;
    const kept = prev.cleared_doses.filter((e) => !hit(e));
    // A populated card keeps its members. Their per-med times count only when
    // they line up with the ids (an older tab's partial clear leaves them out
    // of step): otherwise a member's time is unknown (null), taken as the
    // card's slot — never guessed from the stale list.
    const ids = prev.scheduled_at != null && Array.isArray(prev.medication_ids) ? prev.medication_ids : [];
    const ats = Array.isArray(prev.medication_scheduled_at) && prev.medication_scheduled_at.length === ids.length
        ? prev.medication_scheduled_at : ids.map(() => null);
    const at = (r) => Date.parse(r.scheduled_at || prev.scheduled_at);
    const sorted = [
        ...ids.map((id, i) => ({ medication_id: id, medication_name: (prev.medication_names || [])[i] || '', scheduled_at: ats[i] })),
        ...back,
    ].sort((a, b) => at(a) - at(b));
    // The card is the domain's nextCluster over these doses: one per med (its
    // earliest), within 10 min of the earliest. A dose left off is untaken and
    // shows again once the card clears.
    const rows = [];
    for (const r of sorted) {
        if (rows.length && (at(r) - at(rows[0]) > 10 * 60 * 1000
            || rows.some((p) => String(p.medication_id) === String(r.medication_id)))) continue;
        rows.push(r);
    }
    const out = {
        ...prev,
        scheduled_at: rows[0].scheduled_at || prev.scheduled_at,
        medication_ids: rows.map((r) => r.medication_id),
        medication_names: rows.map((r) => r.medication_name || ''),
        medication_scheduled_at: rows.map((r) => r.scheduled_at),
    };
    delete out.cleared_slot;
    if (kept.length) out.cleared_doses = kept;
    else delete out.cleared_doses;
    return out;
}

async function _commitOptimistic(handles) {
    for (const h of handles) { try { await h.commit(null); } catch (_) { /* best-effort */ } }
}

async function _rollbackOptimistic(handles) {
    for (const h of handles) { try { await h.rollback(); } catch (_) { /* best-effort */ } }
}

// next_intake's optimistic change for a dose write over `doses`
// ({occId, medId, plannedAt, name?}) under one handle: a take/skip clears
// them (one slot per planned instant), an undo puts back the ones a clear
// recorded. Resolves its settle(failed): nothing refused → commit; else the
// change is redone for the doses that landed only, so a refused dose keeps
// its place on Today's card.
async function _optimisticNextIntake(doses, undo = false) {
    const mutatorOf = (ds) => {
        if (undo) return (prev) => _nextIntakeRestored(prev, ds);
        const bySlot = new Map();
        ds.forEach((d) => {
            if (!bySlot.has(d.plannedAt)) bySlot.set(d.plannedAt, [[], []]);
            bySlot.get(d.plannedAt)[0].push(d.medId);
            bySlot.get(d.plannedAt)[1].push(d.name || '');
        });
        return (prev) => [...bySlot].reduce((card, [at, [ids, names]]) => _nextIntakeCleared(card, at, ids, names), prev);
    };
    if (!doses.length) return async () => {};
    // An undo with nothing recorded to put back holds no handle: the write's
    // own invalidation refetches the card as before.
    if (undo && window.DataStore && typeof window.DataStore.getCached === 'function') {
        const prev = await window.DataStore.getCached('next_intake').catch(() => null);
        if (mutatorOf(doses)(prev) === prev) return async () => {};
    }
    const handle = await _applyOptimisticNextIntake(mutatorOf(doses));
    return async (failed) => {
        if (!failed.size) { await _commitOptimistic([handle]); return; }
        await _rollbackOptimistic([handle]);
        // An empty id list would clear the whole card: a slot with nothing
        // landed drops out entirely.
        const landed = doses.filter((d) => !failed.has(String(d.occId)));
        if (landed.length) await _commitOptimistic([await _applyOptimisticNextIntake(mutatorOf(landed))]);
    };
}

// The doses an undo of `occIds` restores: the caller's rows when it has them,
// else each slot id's own med and instant (`intake-<medId>-<slotUnix>`).
function _undoDoses(occIds, rows) {
    const byOcc = new Map((rows || []).map((d) => [String(d.occId), d]));
    return occIds.map((id) => {
        if (byOcc.has(String(id))) return byOcc.get(String(id));
        const m = /^intake-(.+)-(\d+)$/.exec(String(id));
        return m ? { occId: String(id), medId: m[1], plannedAt: new Date(Number(m[2]) * 1000).toISOString() } : null;
    }).filter(Boolean);
}

// Settles a dose write on the act's refused occIds (bd med-2l38): none →
// commit; all → roll back; some → only those rows go back (a restore flip
// over the timeline keys, then commit), so the doses that landed never flash
// back to due. `mutate` is the write's _tlPatchRows; `next` an
// _optimisticNextIntake settle.
async function _settleDoseWrite(handles, mutate, failed, next) {
    if (failed.size && [...mutate.ids].every((id) => failed.has(id))) {
        await _rollbackOptimistic(handles);
    } else {
        if (failed.size) handles.push(await _applyOptimisticTimeline(mutate.restore(failed)));
        await _commitOptimistic(handles);
    }
    if (next) await next(failed);
}

// The sheet's explicit occIds (bd med-wi09.2), index-aligned with its meds:
// the row's own id when the opener had one, else the slot's deterministic id
// `intake-<medId>-<slotUnix>` (the record-id convention the projection's
// forecast rows carry as occId) — an exact dose, never a guess. _medOccId is
// the same rule for one dose; Today's one-tap Take reaches it too.
function _medOccId(medId, intakeId, scheduledAt) {
    if (intakeId != null) return intakeId;
    const slotSec = Math.floor(Date.parse(scheduledAt) / 1000);
    return Number.isFinite(slotSec) && medId != null ? `intake-${medId}-${slotSec}` : null;
}

function _medConfirmOccId(idx) {
    return _medOccId(window.PushModalState.getMedConfirmIds()[idx],
        window.PushModalState.getMedConfirmIntakeIds()[idx],
        window.PushModalState.getMedConfirmScheduled());
}

function _medConfirmOccIds(indices) {
    return indices.map(_medConfirmOccId).filter((id) => id != null);
}

// POST /api/doses/act — {updated, unchanged, failed, failures}. Resolves the
// Set of refused occIds (String), empty when every id applied; a falsy res
// (apiCall already surfaced the error) refuses them all. Per-id failures are
// toasted here, by medication name (doses: the caller's own rows, if it has them).
async function _actOnDoses(action, occIds, takenAt, extra = {}, onResult = null, doses = null) {
    const body = { ...extra, action, occ_ids: occIds };
    if (takenAt) body.taken_at = takenAt;
    const res = await apiCall('/api/doses/act', 'POST', body);
    const all = new Set(occIds.map(String));
    if (!res || typeof res !== 'object') return all;
    if (onResult) onResult(res);
    if (Number(res.failed) > 0) {
        safeToast(_describeIntakeUpdateFailures(res.failures, doses), 'error');
        const refused = (Array.isArray(res.failures) ? res.failures : []).map((f) => String(f && f.id)).filter((id) => all.has(id));
        return refused.length ? new Set(refused) : all;
    }
    return new Set();
}

async function confirmSelectedMedications() {
    const checks = document.querySelectorAll('#med-confirm-list .med-confirm-check[aria-checked="true"]');
    const selectedIndices = Array.from(checks).map(c => parseInt(c.dataset.index, 10));
    const ids = window.PushModalState.getMedConfirmIds();
    const selectedIds = selectedIndices.map(idx => Number(ids[idx]));
    const occIds = _medConfirmOccIds(selectedIndices);
    const scheduled = window.PushModalState.getMedConfirmScheduled();

    const btn = document.getElementById('med-confirm-action-btn');
    await withSubmit(btn, async () => {
        if (occIds.length === 0) {
            safeToast('Select a dose first', 'info');
            return;
        }
        // "Time taken" row: sent only when the user picked a time; otherwise
        // the domain stamps now.
        const timeInput = document.getElementById('med-confirm-datetime');
        const pickedMs = timeInput && timeInput.dataset.edited ? new Date(timeInput.value).getTime() : NaN;
        const pickedIso = Number.isFinite(pickedMs) ? new Date(pickedMs).toISOString() : undefined;

        // Optimistic: flip exactly the acted rows to taken on the timeline
        // and the pending set, clear `next_intake`, so the timeline, the Meds
        // badge + Today repaint before the POST resolves.
        const takenAt = pickedIso || new Date().toISOString();
        const mutate = _tlPatchRows(new Map(occIds.map((id) => [String(id), { state: 'taken', takenAt }])));
        const handles = [await _applyOptimisticTimeline(mutate)];
        const next = await _optimisticNextIntake(_medConfirmDoses(selectedIndices, scheduled));

        let failed;
        try {
            failed = await _actOnDoses('take', occIds, pickedIso);
        } catch (e) {
            await _rollbackOptimistic(handles);
            await next(new Set(occIds.map(String)));
            throw e;
        }

        // Only the refused doses go back (bd med-2l38); the rest stay taken.
        await _settleDoseWrite(handles, mutate, failed, next);
        if (failed.size < occIds.length) {
            if (!failed.size) safeToast("Confirmed!", 'info');
            if (window.DataStore) await window.DataStore.invalidateTags(['gamification']).catch(() => {});
        }
        refreshMedsAfterMutation();
        _startDosePause(); // the page behind comes under the finger
        closeMedicationConfirmModal();
    });
}

// The sheet's selected doses as {occId, medId, plannedAt} for
// _optimisticNextIntake (the sheet's own scheduled instant).
function _medConfirmDoses(indices, scheduled) {
    const ids = window.PushModalState.getMedConfirmIds();
    // A slot id (`intake-<medId>-<slotUnix>`) names its own planned instant:
    // a grouped Today card's sheet holds doses minutes apart (bd med-s2q8).
    const plannedOf = (occId) => {
        const m = /^intake-.+-(\d+)$/.exec(occId);
        const ms = m ? Number(m[1]) * 1000 : NaN;
        return Number.isFinite(ms) && ms !== Date.parse(scheduled) ? new Date(ms).toISOString() : scheduled;
    };
    return indices.map((idx) => {
        const occId = String(_medConfirmOccId(idx));
        return { occId, medId: ids[idx], plannedAt: plannedOf(occId) };
    }).filter((d) => d.occId !== 'null' && d.medId != null);
}

async function skipSelectedMedications() {
    const checks = document.querySelectorAll('#med-confirm-list .med-confirm-check[aria-checked="true"]');
    const selectedIndices = Array.from(checks).map(c => parseInt(c.dataset.index, 10));

    if (selectedIndices.length === 0) {
        safeToast('Select a dose first', 'info');
        return;
    }

    const btn = document.getElementById('med-confirm-skip-btn');
    await withSubmit(btn, async () => {
        const scheduled = window.PushModalState.getMedConfirmScheduled();
        // Explicit occIds (bd med-wi09.2) — no nearest-PENDING lookup.
        const occIds = _medConfirmOccIds(selectedIndices);
        if (occIds.length === 0) {
            refreshMedsAfterMutation();
            closeMedicationConfirmModal();
            return;
        }

        const mutate = _tlPatchRows(new Map(occIds.map((id) => [String(id), { state: 'skipped', takenAt: null }])));
        const handles = [await _applyOptimisticTimeline(mutate)];
        const next = await _optimisticNextIntake(_medConfirmDoses(selectedIndices, scheduled));

        let failed;
        try {
            failed = await _actOnDoses('skip', occIds);
        } catch (e) {
            await _rollbackOptimistic(handles);
            await next(new Set(occIds.map(String)));
            throw e;
        }

        await _settleDoseWrite(handles, mutate, failed, next);
        if (failed.size < occIds.length) {
            // SKIPPED is a scored adherence outcome (floor + denominator change),
            // so evict the gamification rings/journey like the confirm/log-past paths.
            if (window.DataStore) await window.DataStore.invalidateTags(['gamification']).catch(() => {});
            if (!failed.size) safeToast("Skipped!", 'info');
        }

        refreshMedsAfterMutation();
        _startDosePause();
        closeMedicationConfirmModal();
    });
}

// "Candecor 08:00", a refused dose's medicine and planned time: from the
// caller's own dose (Today shows device time, so its rows have no tz), the
// timeline row, or a slot id (_undoDoses). A dose only
// the sheet knows has its name alone: an edit sheet's time is when it was
// taken. Null when nothing names it.
function _refusedDoseLabel(id, doses) {
    const dose = _undoDoses([id], [..._tlDoses([id]), ...(doses || [])])[0] || {}; // the last row wins
    const med = (Array.isArray(medications) ? medications : []).find((m) => String(m.id) === String(dose.medId));
    const sheetNames = window.PushModalState.getMedConfirmNames();
    const name = (med && med.name) || dose.name || sheetNames.find((_, i) => String(_medConfirmOccId(i)) === id);
    if (!name) return null;
    const at = new Date(dose.plannedAt);
    if (Number.isNaN(at.getTime())) return name;
    return `${name} ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: dose.tz })}`;
}

// The message for the doses /api/doses/act refused, so the user sees *which*
// ones did not change. One without a name makes the whole message general; an
// internal id is never shown (bd med-jza7).
function _describeIntakeUpdateFailures(failures, doses = null) {
    const list = Array.isArray(failures) ? failures : [];
    const labels = list.map((f) => (f && f.id != null ? _refusedDoseLabel(String(f.id), doses) : null));
    if (labels.length === 0 || labels.some((l) => !l)) {
        return "Couldn't update some medications. Please try again.";
    }
    return "Couldn't update: " + labels.join(', ') + ". Please try again.";
}

// Edit sheet (MT3, bd med-wi09.17): the checked doses take the segment's
// state — Taken (at the picked time), Skipped or Not taken — on their own
// occIds; unchecked doses stay as they were. Each dose's current state (the
// choice's data-state, default taken) decides the explicit actions: leaving
// taken/skipped is an undo first, then take or skip; a taken dose that stays
// taken only gets its time edited, and only once the user picked a time.
async function updateIntakeHistory() {
    const targetOpt = document.querySelector('#med-confirm-state [data-dose-state][aria-pressed="true"]');
    const target = targetOpt ? targetOpt.dataset.doseState : 'taken';
    const timeInput = document.getElementById('med-confirm-datetime');
    const takenMs = new Date(timeInput.value).getTime();
    const takenAt = Number.isFinite(takenMs) ? new Date(takenMs).toISOString() : null;
    const intakeIds = window.PushModalState.getMedConfirmIntakeIds();

    const plan = { undo: [], take: [], skip: [], edit_time: [] };
    const patches = new Map();
    document.querySelectorAll('#med-confirm-list .med-confirm-check[aria-checked="true"]').forEach((c) => {
        const id = intakeIds[parseInt(c.dataset.index, 10)];
        if (id == null) return;
        const raw = c.dataset.state || 'taken';
        const from = raw === 'taken' || raw === 'skipped' ? raw : 'pending';
        if (from === target) {
            // A group's doses keep their own times unless the user picked one.
            if (target !== 'taken' || !takenAt || !timeInput.dataset.edited) return;
            plan.edit_time.push(id);
        } else {
            if (from !== 'pending') plan.undo.push(id);
            if (target === 'taken') plan.take.push(id);
            if (target === 'skipped') plan.skip.push(id);
        }
        patches.set(String(id), target === 'taken' ? { state: 'taken', takenAt }
            : { state: target === 'skipped' ? 'skipped' : 'due', takenAt: null });
    });

    if (patches.size === 0) {
        closeMedicationConfirmModal();
        return;
    }

    const btn = document.getElementById('med-confirm-action-btn');
    await withSubmit(btn, async () => {
        const handles = [await _applyOptimisticTimeline(_tlPatchRows(patches))];

        // Any failed id rolls the whole flip back and names the med(s) that
        // did not persist (_actOnDoses toasts); refreshMedsAfterMutation then
        // repaints authoritative state either way.
        let ok = true;
        try {
            for (const action of ['undo', 'take', 'skip', 'edit_time']) {
                const at = action === 'take' || action === 'edit_time' ? takenAt : undefined;
                if (ok && plan[action].length) ok = (await _actOnDoses(action, plan[action], at)).size === 0;
            }
        } catch (e) {
            await _rollbackOptimistic(handles);
            throw e;
        }

        if (ok) {
            await _commitOptimistic(handles);
            safeToast("Updated!", 'info');
            if (window.DataStore) await window.DataStore.invalidateTags(['gamification']).catch(() => {});
        } else {
            await _rollbackOptimistic(handles);
        }
        refreshMedsAfterMutation();
        _startDosePause();
        closeMedicationConfirmModal();
    });
}

async function confirmLogPast() {
    const timeInput = document.getElementById('med-confirm-datetime');
    const takenAt = new Date(timeInput.value).toISOString();

    // In log_past mode, we only support one med at a time for simplicity in this UI
    const medId = window.PushModalState.getMedConfirmIds()[0];
    // Every opening builds its rows anew, so this row tells this opening from a later one.
    const row = document.getElementById('med-confirm-list').firstElementChild;
    const sheetOpen = () => !!row && row.isConnected && !document.getElementById('med-confirm-modal').classList.contains('hidden');

    const btn = document.getElementById('med-confirm-action-btn');
    await withSubmit(btn, async () => {
        // A planned dose of this medicine still open near that time: only the
        // person knows whether this was it (bd med-qwkt, kit LD1-LD2). The
        // domain decides "open" and "near"; none, or a failed read: no question.
        const dose = await Promise.resolve()
            .then(() => apiCall(`/api/doses/open-near?med=${encodeURIComponent(medId)}&at=${encodeURIComponent(takenAt)}`))
            .catch(() => null);
        if (!sheetOpen()) return; // closed during a slow look-up: nothing asked or saved
        if (dose && dose.occId) {
            const words = _plannedDoseWords(dose);
            const answer = await _askPlannedDose(dose, words, takenAt);
            if (!answer) return; // nothing saved, the sheet stays
            if (answer === 'planned') {
                let already = false; // taken elsewhere meanwhile: that time stays, not this one
                const onResult = (res) => { already = Number(res.unchanged) > 0; };
                const taken = await _tlAct('take', [{ occIds: [dose.occId], takenAt, onResult }], [dose]);
                if (!taken.length) return; // refused: said by then, the sheet stays
                safeToast(already ? `Already taken: ${dose.name}.` : `${words.toast} marked taken`, 'info');
                _startDosePause();
                closeMedicationConfirmModal();
                return;
            }
        }
        await logPastIntake(medId, takenAt, () => safeToast("Intake logged!", 'info'));
        _startDosePause();
        closeMedicationConfirmModal();
    });
}

// How the question names a planned dose, in the dose's own zone as on the
// timeline: "your 08:00 dose" today, "yesterday’s 20:00 dose", else "the 20:00
// dose on Mon 21.12". The clock is the phone's 12 or 24-hour one.
function _plannedDoseWords(dose) {
    const at = new Date(dose.plannedAt);
    const day = _tlDatePart(at.getTime(), dose.tz);
    const days = Math.round((_tlDayMs(day) - _tlDayMs(_tlDatePart(Date.now(), dose.tz))) / 86400000);
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: dose.tz });
    const cap = (s) => s[0].toUpperCase() + s.slice(1);
    if (days === 0) return { ask: `your ${time} dose`, name: `the ${time} dose`, start: `The ${time} dose`, toast: `${time} dose` };
    const name = days === -1 ? `yesterday’s ${time} dose`
        : days === 1 ? `tomorrow’s ${time} dose`
            : `the ${time} dose on ${_tlDayName(day)}`;
    return { ask: name, name, start: cap(name), toast: cap(name) };
}

// Resolves 'planned', 'extra' or null (Cancel, Back, a tap beside it).
function _askPlannedDose(dose, words, takenAt) {
    const at = new Date(takenAt);
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const day = _tlDatePart(at.getTime());
    const taken = day === _tlDatePart(Date.now()) ? `taken at ${time}` : `taken ${_tlDayName(day)} at ${time}`;
    return safeChoose(`${[dose.name, dose.dosage].filter(Boolean).join(' · ')}, ${taken}`, [
        { value: 'planned', label: `Yes, ${words.name}`, sub: 'Marks it as taken' },
        { value: 'extra', label: 'No, an extra dose', sub: `${words.start} stays open` },
    ], { title: `Was this ${words.ask}?`, focusCancel: true, tapPause: true });
}

// The one log_past write (the log_past sheet above, and Today's Log → Med →
// Take, kit LS2): one TAKEN intake at takenAt via POST /log-past, an
// optimistic timeline row first, then meds + timeline re-read. onLogged runs
// once the write landed, before the re-reads. Returns the response, or null
// when nothing was written; a thrown write rolls back and rethrows (a failed
// re-read after a landed write does not throw).
async function logPastIntake(medId, takenAt, onLogged) {
    // Optimistic: a synthesised taken row joins the timeline so the user
    // sees the new entry before /log-past resolves.
    const handles = [await _applyOptimisticTimeline((rows) => [...rows, _tlManualRow(medId, takenAt)])];

    let res;
    try {
        res = await apiCall('/api/medications/log-past', 'POST', {
            medication_id: medId,
            taken_at: takenAt
        });
    } catch (e) {
        await _rollbackOptimistic(handles);
        throw e;
    }

    if (!res) {
        await _rollbackOptimistic(handles);
        return null;
    }
    await _commitOptimistic(handles);

    if (typeof onLogged === 'function') onLogged(res);
    // The dose is written: a failed refresh must not read as a failed write
    // (a retry would log a second dose).
    let timelineRows = null;
    try {
        if (window.DataStore) {
            await window.DataStore.invalidateByTag('history');
            await window.DataStore.invalidateByTag('medications');
            await window.DataStore.invalidateByTag('gamification');
        }
        await loadMeds();
        timelineRows = typeof loadTimeline === 'function' ? await loadTimeline() : null;
    } catch (e) {
        console.warn('log-past: refresh after the write failed', e);
        return res;
    }
    const newId = res && typeof res.id !== 'undefined' ? res.id : null;
    // Only run the visibility check when the timeline read actually
    // returned rows. If it failed (null), the user is offline/degraded —
    // the POST already succeeded, so don't shout "did not refresh".
    // The timeline reads a window (bd med-ry7b): a log older than its
    // first day is not in it by design.
    const inWindow = typeof _medsTimelineState === 'undefined'
        || Date.parse(takenAt) >= Date.now() - (_medsTimelineState.back + MEDS_TIMELINE_PAGE_DAYS) * 86400000;
    if (newId !== null && Array.isArray(timelineRows) && inWindow) {
        const found = timelineRows.some((r) => r && String(r.occId) === String(newId));
        if (!found) {
            if (window.SyncDebug && typeof window.SyncDebug.warn === 'function') {
                window.SyncDebug.warn('log-past: new intake not visible in the timeline after reload', { id: newId });
            }
            if (window.SyncManager && typeof window.SyncManager.showToast === 'function') {
                window.SyncManager.showToast('Saved, but the timeline did not refresh — pull to refresh', 'error');
            }
        }
    }
    return res;
}

// The Undo of logPastIntake (Log sheet Take, bd med-aa18.5): DELETE
// /log-past/:id tombstones that one manual intake by its id and the domain
// returns its stock. Optimistic: the row leaves the timeline first; then meds
// + timeline re-read as logPastIntake does. Returns the response, or null
// when nothing was written; a thrown write rolls back and rethrows.
async function unlogPastIntake(intakeId) {
    const handles = [await _applyOptimisticTimeline((rows) => rows.filter((r) => String(r.occId) !== String(intakeId)))];
    let res;
    try {
        res = await apiCall(`/api/medications/log-past/${encodeURIComponent(intakeId)}`, 'DELETE', null, { deleting: true });
    } catch (e) {
        await _rollbackOptimistic(handles);
        throw e;
    }
    if (!res) {
        await _rollbackOptimistic(handles);
        return null;
    }
    await _commitOptimistic(handles);
    // The dose is gone but the old clients' stock copy was not rewritten:
    // queue a repeat of the (idempotent) call, which rewrites it.
    if (res.mirror === 'stale') {
        _unlogRepairWrite([..._unlogRepairRead().filter((id) => id !== String(intakeId)), String(intakeId)]);
        repairUnlogMirrors();
    }
    try {
        if (window.DataStore) {
            await window.DataStore.invalidateByTag('history');
            await window.DataStore.invalidateByTag('medications');
            await window.DataStore.invalidateByTag('gamification');
        }
        await loadMeds();
        if (typeof loadTimeline === 'function') await loadTimeline();
    } catch (e) {
        console.warn('unlog: refresh after the write failed', e);
    }
    return res;
}

// Undos whose stock mirror stayed stale (ids only; localStorage is outside the
// vault). Each stays queued until its repeat DELETE lands: the repeat answers
// `unchanged` once the mirror is rewritten, and null (apiCall's failed write,
// no alert) while it still fails, including before this page's first pull
// (the domain's not_caught_up). No try cap: an offline boot keeps it, a later
// pull lets it land. An id gone from the vault answers not_found, which
// apiCall reads as a done DELETE. Retried every minute while any is queued,
// and on every boot (bootstrap.js). Its own queue, not the delete journal, so
// a wait never holds an owed row delete.
const UNLOG_REPAIR_KEY = 'wg-unlog-mirror-repair';
const UNLOG_REPAIR_RETRY_MS = 60000;
function _unlogRepairRead() {
    try {
        const v = JSON.parse(localStorage.getItem(UNLOG_REPAIR_KEY) || '[]');
        return Array.isArray(v) ? v.map(String) : [];
    } catch (_) { return []; }
}
function _unlogRepairWrite(ids) {
    try {
        if (ids.length) localStorage.setItem(UNLOG_REPAIR_KEY, JSON.stringify(ids));
        else localStorage.removeItem(UNLOG_REPAIR_KEY);
    } catch (_) { /* storage blocked: the next stock write rewrites the mirror */ }
}
let _unlogRepairRun = null; // module-state: single-flight handle of the Undo mirror repair
let _unlogRepairTimer = null; // module-state: the one re-arm timer of the Undo mirror repair
function repairUnlogMirrors() {
    if (_unlogRepairRun) return _unlogRepairRun;
    clearTimeout(_unlogRepairTimer);
    _unlogRepairRun = (async () => {
        for (const id of _unlogRepairRead()) {
            let ok = false;
            try {
                ok = !!(await apiCall(`/api/medications/log-past/${encodeURIComponent(id)}`, 'DELETE', null, { suppressWriteAlert: true }));
            } catch (_) { /* stays queued */ }
            if (ok) _unlogRepairWrite(_unlogRepairRead().filter((x) => x !== id));
        }
    })().finally(() => {
        _unlogRepairRun = null;
        if (_unlogRepairRead().length) _unlogRepairTimer = setTimeout(repairUnlogMirrors, UNLOG_REPAIR_RETRY_MS);
    });
    return _unlogRepairRun;
}

// "Snooze 10m" (bd med-4j49): the checked doses get snoozed_until on their
// own occIds; the row shows "Snoozed until HH:MM" and leaves the due list
// until the snooze ends (the dose clock repaints it then).
const MED_SNOOZE_MINUTES = 10;
async function snoozeMedicationConfirm() {
    const checks = document.querySelectorAll('#med-confirm-list .med-confirm-check[aria-checked="true"]');
    const occIds = _medConfirmOccIds(Array.from(checks).map(c => parseInt(c.dataset.index, 10)));
    if (occIds.length === 0) {
        closeMedicationConfirmModal();
        return;
    }

    const btn = document.getElementById('med-confirm-snooze-btn');
    await withSubmit(btn, async () => {
        const snoozedUntil = new Date(Date.now() + MED_SNOOZE_MINUTES * 60 * 1000).toISOString();
        const mutate = _tlPatchRows(new Map(occIds.map((id) => [String(id), { state: 'snoozed', snoozedUntil }])));
        const handles = [await _applyOptimisticTimeline(mutate)];

        let failed;
        try {
            failed = await _actOnDoses('snooze', occIds, undefined, { minutes: MED_SNOOZE_MINUTES });
        } catch (e) {
            await _rollbackOptimistic(handles);
            throw e;
        }

        await _settleDoseWrite(handles, mutate, failed);
        if (!failed.size) safeToast(`Snoozed for ${MED_SNOOZE_MINUTES} minutes`, 'info');

        refreshMedsAfterMutation();
        _startDosePause();
        closeMedicationConfirmModal();
    });
}

// Public surface mirror — bare names above are the live call path; this object
// documents the module's API and satisfies the globals allowlist.
window.MedsHistory = {
    refreshMedsAfterMutation,
    showAddModal,
    fillMedEditor,
    setMedModalHeader,
    closeModal,
    toggleScheduleFields,
    setScheduleType,
    toggleInventoryFields,
    stepMedInventory,
    openMedEditorStock,
    chooseMedPackSize,
    setMedDate,
    syncMedDateLabel,
    openMedDatePicker,
    setMedTzPolicy,
    chooseMedTzPolicy,
    setMedRxMatch,
    checkMedRx,
    deleteMedFromEditor,
    isLowOnStock,
    formatStock,
    calculateDailyUsage,
    addTimeInput,
    removeTime,
    closeMedicationConfirmModal,
    confirmSelectedMedications,
    skipSelectedMedications,
    updateIntakeHistory,
    confirmLogPast,
    logPastIntake,
    unlogPastIntake,
    snoozeMedicationConfirm
};
