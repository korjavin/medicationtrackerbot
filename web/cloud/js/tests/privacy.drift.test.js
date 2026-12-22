// bd med-d5t.9 — the "What can the operator see?" Settings page must not drift
// from docs/cloud-mode.md's metadata leakage table. This is the guard the bead
// asks for: every Signal row in the doc has a matching privacy item, and every
// doc-tied privacy item names a real doc row. Add a leakage row to the doc and
// this fails until it is added to the page, and vice versa.
//
// med-yor.4: PRIVACY_ITEMS is now DERIVED from web/cloud/js/privacy-manifest.js,
// so `docSignal` no longer decides whether an item is machine-checked at all —
// it only decides whether the item is cross-checked against this particular doc
// table (the metadata-only rows). Every manifest entry, docSignal or not, is
// coverage-checked against the real egress call sites and rendered into the
// generated boundary table by architecture.privacy-claims.test.js. That is what
// closed the "docSignal: null escapes every guard" hole the audit found.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PRIVACY_ITEMS, PRIVACY_CATEGORIES, renderPrivacyInto } from '../privacy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const CLOUD_MODE_DOC = path.join(REPO_ROOT, 'docs/cloud-mode.md');

// Pull the first column ("Signal") of every data row in the "## Metadata
// leakage summary" table.
function docSignalRows() {
  const md = fs.readFileSync(CLOUD_MODE_DOC, 'utf8');
  const start = md.indexOf('## Metadata leakage summary');
  if (start < 0) throw new Error('leakage table heading not found in docs/cloud-mode.md');
  // The table ends at the next blank-line-then-non-table content; scan until a
  // line that is not a table row.
  const lines = md.slice(start).split('\n');
  const signals = [];
  let inTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      if (inTable) break; // table finished
      continue;
    }
    inTable = true;
    const firstCell = trimmed.slice(1, trimmed.indexOf('|', 1)).trim();
    if (firstCell === 'Signal') continue;        // header
    if (/^-+$/.test(firstCell.replace(/\s/g, ''))) continue; // separator ---
    if (firstCell) signals.push(firstCell);
  }
  return signals;
}

describe('operator-visibility page ↔ leakage table (med-d5t.9)', () => {
  const docSignals = docSignalRows();
  const itemSignals = PRIVACY_ITEMS.map((i) => i.docSignal).filter(Boolean);

  it('the doc table actually parsed (sanity)', () => {
    expect(docSignals.length).toBeGreaterThanOrEqual(8);
  });

  it('every doc leakage row is represented on the page', () => {
    const missing = docSignals.filter((s) => !itemSignals.includes(s));
    expect(missing).toEqual([]);
  });

  it('every doc-tied page item names a real doc row (no stale entries)', () => {
    const stale = itemSignals.filter((s) => !docSignals.includes(s));
    expect(stale).toEqual([]);
  });

  it('doc-tied signals are one-to-one — no duplicate rows papering over a gap', () => {
    expect(new Set(itemSignals).size).toBe(itemSignals.length);
    expect(itemSignals.length).toBe(docSignals.length);
  });

  it('every item sits in a known category', () => {
    const keys = new Set(PRIVACY_CATEGORIES.map((c) => c.key));
    for (const item of PRIVACY_ITEMS) expect(keys.has(item.category)).toBe(true);
  });

  it('names the honest exposures the bead calls out, beyond the table rows', () => {
    const text = PRIVACY_ITEMS.map((i) => `${i.title} ${i.detail}`).join(' ').toLowerCase();
    // Trial-AI prompts go to the operator's AI provider (OpenAI or Anthropic).
    expect(text).toMatch(/trial ai/);
    expect(text).toMatch(/operator's ai provider account/);
    // Inbound Telegram content is transiently visible before sealing.
    expect(text).toMatch(/telegram delivers your messages to the bot in the clear/);
  });

  it('carries the full EMA attribution from the catalogue source (med-3u28.5)', () => {
    const src = JSON.parse(fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../third_party/ema-article57/source.json'), 'utf8'));
    const rx = PRIVACY_ITEMS.find((i) => i.docSignal === 'Drug-name search');
    expect(rx.detail).toContain(src.attribution);
  });
});

describe('renderPrivacyInto', () => {
  it('builds the three categories with items, using textContent (no injection surface)', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<div id="m"></div>');
    const mount = dom.window.document.getElementById('m');

    renderPrivacyInto(mount, dom.window.document);

    const groups = mount.querySelectorAll('.wg-privacy-group');
    expect(groups.length).toBe(PRIVACY_CATEGORIES.length);
    expect(mount.querySelectorAll('.wg-privacy-item').length).toBe(PRIVACY_ITEMS.length);
    // No raw HTML tags leaked into the DOM as text.
    expect(mount.innerHTML).not.toContain('<script');
  });

  // bd med-w6gx.43: the copy is written with "the operator" and named at render.
  it.each([
    ['', 'the app provider'],
    ['<meta name="medtracker-operator-name" content="&lt;i&gt;Example $&amp; Co&lt;/i&gt;">', '<i>Example $& Co</i>'],
  ])('names the operator as plain text, never "the operator" (%s)', (head, shown) => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM(`<head>${head}</head><div id="m"></div>`);
    const mount = dom.window.document.getElementById('m');

    renderPrivacyInto(mount, dom.window.document);

    expect(mount.textContent).toContain('What our server can see');
    expect(mount.textContent).toContain(`${shown}'s AI provider account`);
    expect(mount.textContent).not.toMatch(/\bthe operator\b/i);
    expect(mount.querySelector('i')).toBeNull();
  });

  it('is idempotent — re-render replaces rather than appends', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<div id="m"></div>');
    const mount = dom.window.document.getElementById('m');

    renderPrivacyInto(mount, dom.window.document);
    renderPrivacyInto(mount, dom.window.document);

    expect(mount.querySelectorAll('.wg-privacy-item').length).toBe(PRIVACY_ITEMS.length);
  });
});
