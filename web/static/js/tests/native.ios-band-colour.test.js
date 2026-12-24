/**
 * The iOS shell's page script (Shell.pageJS): the colour it reports for the
 * bands behind the status bar and the home indicator (med-o7zq.44, med-7yb1).
 * Runs the script text out of Shell.swift itself. jsdom has no layout, so each
 * test names the layers at the edge, front to back.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PAGE_JS = fs.readFileSync(path.join(ROOT, 'ios/App/Shell.swift'), 'utf8')
    .match(/static let pageJS = #"""\n([\s\S]*?)\n {4}"""#/)[1];

const CLEAR = 'rgba(0, 0, 0, 0)';
const WARN = 'rgba(251, 189, 13, 0.14)'; // --wg-warn-bg
const DIM = 'rgba(0, 0, 0, 0.5)'; // --color-overlay
const STAGE = 'rgb(15, 37, 34)'; // --wg-teal-stage
const WHITE = 'rgb(255, 255, 255)'; // body

let dom;
afterEach(() => dom.window.close());

function shell(layers) {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
    const { window } = dom;
    const sent = [];
    const timers = new Map();
    let id = 0;
    let at = [];
    const show = (colours) => {
        at = colours.map((c) => {
            const el = window.document.createElement('div');
            el.style.backgroundColor = c;
            return el;
        });
    };
    show(layers);
    window.document.elementsFromPoint = () => at;
    window.setTimeout = (fn) => { timers.set(++id, fn); return id; };
    window.clearTimeout = (t) => timers.delete(t);
    window.webkit = { messageHandlers: { wgChrome: { postMessage: (m) => sent.push(m.top) } } };
    window.eval(PAGE_JS);
    const flush = () => { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); };
    flush();
    return { window, sent, timers, show, flush };
}

describe('iOS shell band colour', () => {
    it.each([
        ['an opaque layer only', [STAGE, WHITE], STAGE],
        ['a translucent banner over the page', [WARN, STAGE, WHITE], 'rgb(48, 58, 31)'],
        ['a clear backdrop over an opaque layer', [CLEAR, STAGE, WHITE], STAGE],
        ['a dimming backdrop over a translucent banner', [CLEAR, DIM, WARN, STAGE, WHITE], 'rgb(24, 29, 16)'],
        ['no opaque layer: the band keeps its colour', [CLEAR, WARN], ''],
    ])('%s', (_, layers, colour) => {
        expect(shell(layers).sent).toEqual([colour]);
    });

    it('samples again once a scroll has rested, not while it runs', () => {
        const s = shell([WARN, STAGE]);
        s.show([STAGE]);
        s.window.document.dispatchEvent(new s.window.Event('scroll'));
        const [first] = s.timers.keys();
        s.window.document.dispatchEvent(new s.window.Event('scroll'));
        expect(s.timers.size).toBe(1);
        expect(s.timers.has(first)).toBe(false);
        expect(s.sent).toHaveLength(1);
        s.flush();
        expect(s.sent).toEqual(['rgb(48, 58, 31)', STAGE]);
    });
});
