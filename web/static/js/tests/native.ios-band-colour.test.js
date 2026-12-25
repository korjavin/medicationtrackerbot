/**
 * The native shells' page scripts (iOS Shell.pageJS, Android assets/chrome.js):
 * the colour they report for the bands behind the status bar and the bottom
 * system bar (med-o7zq.44, med-7yb1, med-u0y3). Runs each shell's own script
 * text. jsdom has no layout, so each test names the layers at the edge, front
 * to back.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PAGE_JS = fs.readFileSync(path.join(ROOT, 'ios/App/Shell.swift'), 'utf8')
    .match(/static let pageJS = #"""\n([\s\S]*?)\n {4}"""#/)[1];
const CHROME_JS = fs.readFileSync(path.join(ROOT, 'android/app/src/main/assets/chrome.js'), 'utf8');

// Each shell's script and the bridge it posts the top colour through.
const SHELLS = [
    ['iOS', PAGE_JS, (window, sent) => {
        window.webkit = { messageHandlers: { wgChrome: { postMessage: (m) => sent.push(m.top) } } };
    }],
    ['Android', CHROME_JS, (window, sent) => {
        window.wgNative = { postMessage: (m) => sent.push(JSON.parse(m).args.top) };
    }],
];

const CLEAR = 'rgba(0, 0, 0, 0)';
const WARN = 'rgba(251, 189, 13, 0.14)'; // --wg-warn-bg
const DIM = 'rgba(0, 0, 0, 0.5)'; // --color-overlay
const STAGE = 'rgb(15, 37, 34)'; // --wg-teal-stage
const WHITE = 'rgb(255, 255, 255)'; // body

let dom;
afterEach(() => dom.window.close());

function shell([script, bridge], layers) {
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
    bridge(window, sent);
    window.eval(script);
    const flush = () => { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); };
    flush();
    return { window, sent, timers, show, flush };
}

describe.each(SHELLS)('%s shell band colour', (_name, ...sh) => {
    it.each([
        ['an opaque layer only', [STAGE, WHITE], STAGE],
        ['a translucent banner over the page', [WARN, STAGE, WHITE], 'rgb(48, 58, 31)'],
        ['a clear backdrop over an opaque layer', [CLEAR, STAGE, WHITE], STAGE],
        ['a dimming backdrop over a translucent banner', [CLEAR, DIM, WARN, STAGE, WHITE], 'rgb(24, 29, 16)'],
        ['no opaque layer: the band keeps its colour', [CLEAR, WARN], ''],
    ])('%s', (_, layers, colour) => {
        expect(shell(sh, layers).sent).toEqual([colour]);
    });

    it('samples again once a scroll has rested, not while it runs', () => {
        const s = shell(sh, [WARN, STAGE]);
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
