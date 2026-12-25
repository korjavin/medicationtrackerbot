/**
 * native.widget.test.js
 *
 * window.HomeWidget (bd med-3p2h.1): the app shells' widget.set op behind
 * isSupported() / set(list); unsupported on the web and in a shell that does
 * not list the op.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const NATIVE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../native');
const LIST = { v: 1, days: [] };

let dom;
afterEach(() => { if (dom) dom.window.close(); dom = null; });

// `answer` (op, args) => the shell's reply, or throws its error; none = the web.
function load(platform, answer, files = ['index.js', 'widget.js']) {
    dom = new JSDOM('', { url: 'https://acct.example.test/', runScripts: 'outside-only' });
    const w = dom.window;
    const sent = [];
    const reply = async ({ op, args }) => {
        sent.push([op, JSON.parse(JSON.stringify(args))]);
        return answer(op, args);
    };
    if (platform === 'ios') w.webkit = { messageHandlers: { wgNative: { postMessage: reply } } };
    if (platform === 'android') {
        const bridge = new w.EventTarget();
        bridge.postMessage = (data) => {
            const msg = JSON.parse(data);
            const post = (body) => bridge.dispatchEvent(new w.MessageEvent('message', { data: JSON.stringify({ id: msg.id, ...body }) }));
            reply(msg).then((result) => post({ result }), (e) => post({ error: e.message }));
        };
        w.wgNative = bridge;
    }
    for (const f of files) w.eval(fs.readFileSync(path.join(NATIVE, f), 'utf8'));
    return { widget: w.HomeWidget, sent };
}

describe('native/widget.js', () => {
    it('the stub throws before the impl loads', () => {
        const { widget } = load('web', null, ['index.js']);
        expect(() => widget.isSupported()).toThrow(/window\.HomeWidget\.isSupported/);
        expect(() => widget.set(LIST)).toThrow(/window\.HomeWidget\.set/);
    });

    it('web: unsupported, nothing kept', async () => {
        const { widget } = load('web');
        expect(await widget.isSupported()).toBe(false);
        expect(await widget.set(LIST)).toEqual({ stored: false });
    });

    it.each(['android', 'ios'])('%s: the shell\'s widget.set, only when shell.ops lists it', async (platform) => {
        const old = load(platform, () => ['ping']);
        expect(await old.widget.isSupported()).toBe(false);
        expect(old.sent.map(([op]) => op)).toEqual(['shell.ops']);
        dom.window.close();

        const { widget, sent } = load(platform, (op) => {
            if (op === 'shell.ops') return ['widget.set'];
            return { stored: true };
        });
        expect(await widget.isSupported()).toBe(true);
        expect(await widget.set(LIST)).toEqual({ stored: true });
        expect(sent.at(-1)).toEqual(['widget.set', LIST]);
    });

    it('a list the shell refuses rejects', async () => {
        const { widget } = load('android', () => { throw new Error('refused'); });
        await expect(widget.set(LIST)).rejects.toThrow('refused');
    });
});
