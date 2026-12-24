// A slow store behind window.apiCall: a write waits until answer() lets it
// through. As core/api.js: a POST resolves to the stored record, a write that
// could not be saved to null. `stored` is what a reload would show.
import { vi } from 'vitest';

export function slowWrites(window, path, stored = []) {
    const waiting = [];
    let nextId = 100;
    window.apiCall = vi.fn(async (url, method = 'GET', body = null) => {
        if (method === 'GET') return url === path ? structuredClone(stored) : null;
        if (!url.startsWith(path)) return {};
        if (!await new Promise((go) => { waiting.push(go); })) return null;
        const at = stored.findIndex((r) => url === `${path}/${r.id}`);
        if (method === 'DELETE') stored.splice(at, 1);
        else if (method === 'PUT') Object.assign(stored[at], body);
        else stored.push({ id: nextId++, ...body });
        return method === 'POST' ? { ...stored.at(-1) } : { ok: true };
    });
    const settle = () => new Promise((go) => { setTimeout(go, 20); });
    // Lets everything that waits, and what follows from it, through (or fail).
    const answer = async (ok = true) => {
        await settle();
        while (waiting.length) {
            waiting.shift()(ok);
            await settle();
        }
    };
    return { stored, settle, answer, waiting };
}
