// The one fake of the app's own log in the Android shell (bd med-4kmt.14): the
// CONTRACT of bd med-4kmt.14.1, and of med-4kmt.14.2 what the page uses of it
// (log.begin's `old`, the number of kept logs). It outlives a page, as the
// shell's file does.
//
//   const log = createShellLog();
//   if (log.ops.includes(op)) return log.answer(op, args);   // in a fake shell
//   if (op === 'local.reset') log.reset(args);
//
// The errors of a broken disk ("read failed", "write failed", "erase failed")
// are the test's to throw.
// The app lock is the shell's: while it holds, only log.append is answered.

const GEN = /^[A-Za-z0-9_-]{8,64}$/;
const isEntry = (e) => !!e && typeof e.id === 'string' && typeof e.type === 'string' && Number.isFinite(e.ts)
    && typeof e.del === 'boolean' && typeof e.body === 'string';

export function createShellLog({ max = 5_000_000, maxAppend = 500_000 } = {}) {
    const log = {
        ops: ['log.info', 'log.begin', 'log.append', 'log.complete', 'log.read', 'log.erase'],
        max,
        maxAppend, // of a call with several rows; one row alone may be `max`
        keeps: true, // false: a shell before bd med-4kmt.14.2
        damaged: false, // only what log.info answers
        broken: false, // damage in the middle of the file
        active: null, // { gen, complete, file: [entry, ...] }, as appended
        kept: [], // logs set aside with old: "keep", never replaced
        // One entry per id, the highest stamp; the same stamp: the later one.
        entries(of = log.active) {
            const byId = new Map();
            for (const e of of?.file ?? []) if (!(byId.get(e.id)?.ts > e.ts)) byId.set(e.id, e);
            return byId;
        },
        // The log's part of local.reset, before anything else is reset.
        reset(args) {
            if (args?.keepLog === true) throw new Error('unsupported: keepLog'); // until bd med-4kmt.14.2
            log.answer('log.erase');
        },
        answer(op, args = {}) {
            const { active } = log;
            const chars = () => [...log.entries().values()].reduce((sum, e) => sum + e.body.length, 0);
            // Damage in the middle: the file stays as it is, whatever is asked.
            if (log.broken && ['log.info', 'log.read'].includes(op)) throw new Error('read failed');
            if (log.broken && ['log.begin', 'log.append', 'log.complete'].includes(op)) throw new Error('write failed');
            const own = () => { if (!active || args.gen !== active.gen) throw new Error('wrong generation'); };
            switch (op) {
            case 'log.info':
                return {
                    gen: active?.gen ?? null, complete: active?.complete ?? false, entries: log.entries().size, chars: chars(),
                    max: log.max, maxAppend: log.maxAppend, damaged: log.damaged, kept: log.kept.length,
                };
            case 'log.begin':
                if (!GEN.test(args.gen)) throw new Error('invalid gen');
                if (![undefined, 'drop', ...(log.keeps ? ['keep'] : [])].includes(args.old)) throw new Error('unsupported: old');
                if (args.old === 'keep' && active) log.kept.push(active);
                log.active = { gen: args.gen, complete: false, file: [] };
                return {};
            case 'log.append':
                own();
                if (!Array.isArray(args.rows) || !args.rows.every(isEntry)) throw new Error('invalid rows');
                if (args.rows.reduce((sum, e) => sum + e.body.length, 0) > (args.rows.length === 1 ? log.max : log.maxAppend)) throw new Error('too large');
                active.file.push(...structuredClone(args.rows));
                return { done: args.rows.length };
            case 'log.complete':
                own();
                active.complete = true;
                return {};
            case 'log.read':
                if (!active) throw new Error('no log');
                if (!active.complete) throw new Error('not complete');
                if (chars() > log.max) throw new Error('too large');
                return { gen: active.gen, rows: [...log.entries().values()].map((e) => e.body) };
            case 'log.erase':
                log.active = null;
                log.kept = [];
                return {};
            default:
                throw new Error(`unsupported: ${op}`);
            }
        },
    };
    return log;
}
