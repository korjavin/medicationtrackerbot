import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFrontendEnv } from './helpers/frontend-harness.js';

describe('app.js medication confirm edit/log modes', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('showMedicationConfirmModal configures edit/log_past modes and handles invalid datetime formatting', () => {
    const { window, document, cleanup } = loadFrontendEnv();

    try {
      window.showMedicationConfirmModal([11], ['Vitamin D'], 'not-a-date', 'edit', [111]);
      expect(document.getElementById('med-confirm-eyebrow').textContent).toBe('Edit intake');
      expect(document.getElementById('med-confirm-action-btn').textContent).toBe('Update');
      expect(document.getElementById('med-confirm-snooze-btn').classList.contains('hidden')).toBe(true);
      expect(document.getElementById('med-confirm-skip-btn').classList.contains('hidden')).toBe(true);
      expect(consoleErrorSpy).toHaveBeenCalled();
      const lastErrorCall = consoleErrorSpy.mock.calls.at(-1);
      expect(lastErrorCall[0]).toBe('Error formatting date for input');
      expect(String(lastErrorCall[1]?.message || lastErrorCall[1])).toContain('Invalid time value');

      window.showMedicationConfirmModal([12], ['Magnesium'], '2026-02-28T09:30:00Z', 'log_past', [222]);
      expect(document.getElementById('med-confirm-eyebrow').textContent).toBe('Log intake');
      expect(document.getElementById('med-confirm-title').textContent).toBe('Magnesium');
      expect(document.getElementById('med-confirm-action-btn').textContent).toBe('Log');
      expect(document.querySelectorAll('.med-confirm-check')).toHaveLength(1);
      // The time row shows the given time, not "Now".
      expect(document.getElementById('med-confirm-time-value').textContent).not.toMatch(/^Now/);
    } finally {
      cleanup();
    }
  });

  it('take sheet (M2): kit sheet, check-choice rows, count on the primary, Time taken defaults to now', () => {
    const { window, document, cleanup } = loadFrontendEnv();

    try {
      const modal = document.getElementById('med-confirm-modal');
      expect(modal.classList.contains('wg-sheet')).toBe(true);
      expect(modal.querySelector('.wg-sheethead')).not.toBeNull();
      expect(modal.querySelector('.wg-sheet__foot #med-confirm-action-btn')).not.toBeNull();
      expect(document.getElementById('med-confirm-snooze-btn').classList.contains('wg-btn--ghost')).toBe(true);
      expect(document.getElementById('med-confirm-skip-btn').classList.contains('wg-btn--ghost')).toBe(true);

      window.showMedicationConfirmModal(['1', '2', '3'], ['Aspirin', 'Vitamin D', 'Zinc'], '2026-02-27T10:00:00Z');
      const eyebrow = document.getElementById('med-confirm-eyebrow').textContent;
      const title = document.getElementById('med-confirm-title').textContent;
      expect(eyebrow).toBe('Time for meds');
      expect(title).not.toBe('');
      expect(title.toLowerCase()).not.toContain(eyebrow.toLowerCase());

      const rows = document.querySelectorAll('#med-confirm-list .wg-choice.wg-choice--check');
      expect(rows.length).toBe(3);
      rows.forEach((row) => {
        // A checkbox, never an aria-pressed button: TalkBack says its state (med-mgbv).
        expect(row.getAttribute('role')).toBe('checkbox');
        expect(row.getAttribute('aria-checked')).toBe('true');
      });

      const btn = document.getElementById('med-confirm-action-btn');
      expect(btn.textContent.replace(/\s+/g, ' ').trim()).toBe('Take 3');
      expect(btn.querySelector('.wg-btn__count').textContent).toBe('3');

      rows[0].click();
      expect(rows[0].getAttribute('aria-checked')).toBe('false');
      expect(rows[1].getAttribute('aria-checked')).toBe('true');
      expect(document.querySelector('#med-confirm-list [aria-pressed]')).toBeNull();
      expect(btn.querySelector('.wg-btn__count').textContent).toBe('2');
      rows[0].click();
      expect(btn.querySelector('.wg-btn__count').textContent).toBe('3');

      // Time taken: a value row defaulting to now; the native input is only the picker.
      expect(document.getElementById('med-confirm-time-value').textContent).toMatch(/^Now/);
      expect(document.getElementById('med-confirm-time-btn').classList.contains('wg-setting')).toBe(true);
      expect(document.getElementById('med-confirm-datetime').value).not.toBe('');
    } finally {
      cleanup();
    }
  });

  it('confirm mode sends taken_at only after the user picks a time', async () => {
    const { window, document, cleanup } = loadFrontendEnv();

    try {
      window.loadMeds = vi.fn();
      window.loadTimeline = vi.fn();
      window.apiCall = vi.fn().mockResolvedValue({ status: 'confirmed' });

      window.showMedicationConfirmModal([1], ['A'], '2026-02-28T10:00:00Z', 'confirm', [100]);
      await window.confirmSelectedMedications();
      expect(window.apiCall.mock.calls[0][2]).not.toHaveProperty('taken_at');

      window.apiCall.mockClear();
      window.showMedicationConfirmModal([1], ['A'], '2026-02-28T10:00:00Z', 'confirm', [100]);
      const input = document.getElementById('med-confirm-datetime');
      input.value = '2026-02-28T09:40';
      input.dispatchEvent(new window.Event('change'));
      expect(document.getElementById('med-confirm-time-value').textContent).not.toMatch(/^Now/);
      await window.confirmSelectedMedications();
      expect(window.apiCall.mock.calls[0][2].taken_at).toBe(new Date('2026-02-28T09:40').toISOString());
    } finally {
      cleanup();
    }
  });

  it('confirmSelectedMedications with nothing selected changes nothing (unchecking is never an undo), and surfaces API errors', async () => {
    const { window, document, cleanup } = loadFrontendEnv();

    // Mock loadMeds and loadTimeline to avoid DOM errors in tests
    window.loadMeds = vi.fn();
    window.loadTimeline = vi.fn();

    try {
      window.showMedicationConfirmModal([1, 2], ['A', 'B'], '2026-02-28T10:00:00Z');

      document.querySelectorAll('.med-confirm-check').forEach((checkbox) => {
        checkbox.setAttribute('aria-checked', 'false');
      });
      window.apiCall = vi.fn().mockResolvedValue({ updated: 0, unchanged: 0, failed: 0, failures: [] });
      await window.confirmSelectedMedications();
      expect(window.apiCall).not.toHaveBeenCalled();
      // Nothing selected: the sheet stays open (toast asserted in the shim-contract suite).
      expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(false);

      window.safeAlert = vi.fn();
      window.showMedicationConfirmModal([3], ['C'], '2026-02-28T10:05:00Z');
      // apiCall returns null on error (handles error internally); modal still closes
      window.apiCall = vi.fn().mockResolvedValue(null);
      await window.confirmSelectedMedications();
      expect(window.safeAlert).not.toHaveBeenCalledWith('Confirmed!');
      expect(document.getElementById('med-confirm-modal').classList.contains('hidden')).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('updateIntakeHistory builds taken/pending updates and handles no-op and error paths', async () => {
    const { window, document, cleanup } = loadFrontendEnv();

    try {
      window.safeAlert = vi.fn();
      window.loadMeds = vi.fn();
      window.loadTimeline = vi.fn();

      window.showMedicationConfirmModal(
        [10, 20],
        ['Med A', 'Med B'],
        '2026-02-28T11:00:00Z',
        'edit',
        [100, 200],
        ['taken', 'skipped']
      );
      // The segment starts on the first dose's state; Taken shows the time row.
      expect(document.querySelector('#med-confirm-state').classList.contains('hidden')).toBe(false);
      expect(document.querySelector('#med-confirm-state [aria-pressed="true"]').textContent).toBe('Taken');
      expect(document.getElementById('med-confirm-time-edit').classList.contains('hidden')).toBe(false);
      // Update with the time untouched sends nothing for the taken dose
      // (a group's doses keep their own times) — only the skipped one moves.
      window.apiCall = vi.fn().mockResolvedValue({ ok: true });
      await window.updateIntakeHistory();
      expect(window.apiCall.mock.calls.map((c) => c[2].action)).toEqual(['undo', 'take']);

      window.showMedicationConfirmModal([10, 20], ['Med A', 'Med B'], '2026-02-28T11:00:00Z', 'edit', [100, 200], ['taken', 'skipped']);
      const timeInput = document.getElementById('med-confirm-datetime');
      timeInput.value = '2026-02-28T11:45';
      timeInput.dispatchEvent(new window.Event('change'));
      const at = new Date('2026-02-28T11:45').toISOString();

      // Both → Taken at 11:45: the taken dose gets its time edited, the
      // skipped one is undone and taken at that time.
      window.apiCall = vi.fn().mockResolvedValue({ ok: true });
      await window.updateIntakeHistory();
      expect(window.apiCall.mock.calls.map((c) => c[2])).toEqual([
        { action: 'undo', occ_ids: [200] },
        { action: 'take', occ_ids: [200], taken_at: at },
        { action: 'edit_time', occ_ids: [100], taken_at: at },
      ]);
      expect(window.safeAlert).toHaveBeenCalledWith('Updated!');
      expect(window.loadMeds).toHaveBeenCalled();
      expect(window.loadTimeline).toHaveBeenCalled();

      window.showMedicationConfirmModal([30], ['Med C'], '2026-02-28T12:00:00Z', 'edit', [null]);
      window.apiCall = vi.fn();
      await window.updateIntakeHistory();
      expect(window.apiCall).not.toHaveBeenCalled();

      window.showMedicationConfirmModal([40], ['Med D'], '2026-02-28T12:10:00Z', 'edit', [400]);
      document.getElementById('med-confirm-datetime').value = '2026-02-28T12:15';
      // apiCall returns null on error (handles error internally)
      window.apiCall = vi.fn().mockResolvedValue(null);
      window.safeAlert.mockClear();
      await window.updateIntakeHistory();
      expect(window.safeAlert).not.toHaveBeenCalledWith('Updated!');
    } finally {
      cleanup();
    }
  });

  it('confirmLogPast posts payload and handles failure branch', async () => {
    const { window, document, cleanup } = loadFrontendEnv();

    try {
      window.safeAlert = vi.fn();
      window.loadMeds = vi.fn();
      window.loadTimeline = vi.fn();

      window.showMedicationConfirmModal([77], ['Med X'], '2026-02-28T13:00:00Z', 'log_past', []);
      document.getElementById('med-confirm-datetime').value = '2026-02-28T13:20';
      window.apiCall = vi.fn().mockResolvedValue({ ok: true });
      await window.confirmLogPast();
      expect(window.apiCall).toHaveBeenCalledWith('/api/medications/log-past', 'POST', {
        medication_id: 77,
        taken_at: new Date('2026-02-28T13:20').toISOString()
      });
      expect(window.safeAlert).toHaveBeenCalledWith('Intake logged!');
      expect(window.loadMeds).toHaveBeenCalled();
      expect(window.loadTimeline).toHaveBeenCalled();

      window.showMedicationConfirmModal([88], ['Med Y'], '2026-02-28T14:00:00Z', 'log_past', []);
      document.getElementById('med-confirm-datetime').value = '2026-02-28T14:10';
      // apiCall returns null on error (handles error internally)
      window.apiCall = vi.fn().mockResolvedValue(null);
      window.safeAlert.mockClear();
      await window.confirmLogPast();
      expect(window.safeAlert).not.toHaveBeenCalledWith('Intake logged!');
    } finally {
      cleanup();
    }
  });
});
