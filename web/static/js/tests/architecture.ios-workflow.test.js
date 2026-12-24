import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Exercise the checked-in Actions expression, rather than a separate policy copy.
const workflow = readFileSync(new URL('../../../../.github/workflows/ios.yml', import.meta.url), 'utf8');
const build = workflow.split('\n  build:\n')[1];
const condition = build.match(/^    if: (.+)$/m)[1];
const evaluate = new Function('github', 'inputs', 'needs', 'cancelled', `return (${condition});`);
// gateBuild: the gate job's output; '' when that job was skipped or failed.
const selectsBuild = (github, inputs, gateBuild = '', cancelled = false) =>
    evaluate(github, inputs, { gate: { outputs: { build: gateBuild } } }, () => cancelled);

describe('iOS PR build gate (bd med-bxwp)', () => {
    const pr = { event_name: 'pull_request', event: { action: 'synchronize' } };

    it('skips the Mac build only when the gate says no iOS change', () => {
        expect(selectsBuild(pr, {}, 'false')).toBe(false);
        expect(selectsBuild(pr, {}, 'true')).toBe(true);
        expect(selectsBuild(pr, {}, '')).toBe(true);
    });

    it('does not build in a cancelled run', () => {
        expect(selectsBuild(pr, {}, 'true', true)).toBe(false);
    });
});

describe('iOS distribution dispatch safety', () => {
    it.each(['push', 'pull_request', 'workflow_dispatch'])('preserves the ordinary %s build with default inputs', (eventName) => {
        expect(selectsBuild({ event_name: eventName, event: {} }, {})).toBe(true);
    });

    it('excludes a label-only event', () => {
        expect(selectsBuild({ event_name: 'pull_request', event: { action: 'labeled' } }, {})).toBe(false);
    });

    // All 63 non-default combinations, including unpaired modifiers, are QA intent.
    it.each(Array.from({ length: 64 }, (_, mask) => [mask]))('dispatch mask %i cannot turn Simulator intent into a release', (mask) => {
        const inputs = {
            visual: Boolean(mask & 1), qa: Boolean(mask & 2), health_diagnostic: Boolean(mask & 4),
            health_sign: Boolean(mask & 8), visual_scenes: mask & 16 ? 'health-kit-import' : '', qa_parts: mask & 32 ? 'core' : '',
        };
        expect(selectsBuild({ event_name: 'workflow_dispatch', event: {} }, inputs)).toBe(mask === 0);
    });
});

describe('iOS visual shard summary (bd med-tu1f)', () => {
    // The checked-in Summary step itself, run by bash on a made-up shots/ folder.
    const step = workflow.split('\n  visual:\n')[1].split('\n      - name: Summary\n')[1];
    const script = step.match(/ {8}run: \|\n((?: {10}.*\n|\n)+)/)[1]
        .replace(/^ {10}/gm, '').replace(/\$\{\{.*?\}\}/g, 'x');
    const scenes = ['native-lock', 'today', 'food-log', 'meds'];

    // shots: scene → its probe report, or null for a picture without one.
    const summarize = (shots, requested = scenes.join(',')) => {
        const dir = mkdtempSync(join(tmpdir(), 'visual-summary-'));
        try {
            const out = join(dir, 'shots', 'iPhone-16e');
            mkdirSync(out, { recursive: true });
            mkdirSync(join(dir, 'tests/visual'), { recursive: true });
            writeFileSync(join(dir, 'tests/visual/scenes.json'), JSON.stringify({ scenes: scenes.map((name) => ({ name })) }));
            writeFileSync(join(dir, 'devices'), 'iPhone-16e=UDID\n');
            for (const [name, report] of Object.entries(shots)) {
                writeFileSync(join(out, `${name}.png`), '');
                if (report) writeFileSync(join(out, `${name}.json`), JSON.stringify(report));
            }
            const summary = join(dir, 'summary.md');
            const run = spawnSync('bash', ['-e', '-c', script], {
                cwd: dir, encoding: 'utf8',
                env: { ...process.env, SCENES: requested, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary },
            });
            return { status: run.status, log: run.stdout + run.stderr, summary: readFileSync(summary, 'utf8') };
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    };
    const ok = { ok: true };

    it('is red and names the missing scenes when the shard was cut short', () => {
        const { status, log, summary } = summarize({ 'native-lock': null, today: ok });
        expect(status).toBe(1);
        expect(log).toMatch(/::error title=ios-visual iPhone-16e::.*never shot: food-log meds\n/);
        expect(summary).toContain('- Stopped early, never shot: food-log meds\n');
        expect(summary).toContain('- Without a picture: food-log meds\n');
    });

    it('is red when only the last scene never ran', () => {
        const { status, log } = summarize({ 'native-lock': null, today: ok, 'food-log': ok });
        expect(status).toBe(1);
        expect(log).toContain('never shot: meds\n');
    });

    it('reads visual_scenes in the catalog order the scenes run in', () => {
        const cut = summarize({ today: ok }, ' meds, today');
        expect(cut.status).toBe(1);
        expect(cut.log).toContain('never shot: meds\n');
        const gap = summarize({ meds: ok }, 'meds,today');
        expect(gap.status).toBe(0);
        expect(gap.summary).toContain('- Stopped early, never shot: none\n- Without a picture: today\n');
    });

    it('is green on a complete shard and names its scenes with an ok:false or missing report', () => {
        const { status, log, summary } = summarize({
            'native-lock': null, today: null, 'food-log': { ok: false, error: 'timeout: ready #x' }, meds: ok,
        });
        expect(status).toBe(0);
        expect(log).not.toContain('::error');
        expect(summary).toContain('- Without a picture: none\n');
        expect(summary).toContain('- Picture with a probe report missing or not ok: today food-log\n');
    });

    it('only warns about one missing scene in a run that reached the end', () => {
        const { status, log, summary } = summarize({ 'native-lock': null, today: ok, meds: ok });
        expect(status).toBe(0);
        expect(log).toContain('::warning title=ios-visual iPhone-16e/food-log::no screenshot');
        expect(summary).toContain('- Stopped early, never shot: none\n- Without a picture: food-log\n');
    });
});

describe('iOS flow-QA parts (bd med-5yr8)', () => {
    // A misspelt class in QA_PARTS would make its -only-testing select nothing.
    it('names only XCTest classes, or one test of a class, that exist in ios/UITests', () => {
        const parts = JSON.parse(workflow.match(/\n  QA_PARTS: >-\n((?:    .+\n)+)/)[1].replace(/\s+/g, ' '));
        const dir = new URL('../../../../ios/UITests/', import.meta.url);
        const declared = readdirSync(dir).filter((f) => f.endsWith('.swift'))
            .flatMap((f) => {
                const source = readFileSync(new URL(f, dir), 'utf8');
                const tests = [...source.matchAll(/func (test\w+)\(/g)].map((m) => m[1]);
                const classes = [...source.matchAll(/class (\w+): XCTestCase/g)].map((m) => m[1]);
                return classes.length === 1 ? [...classes, ...tests.map((t) => `${classes[0]}/${t}`)] : classes;
            });
        const listed = Object.values(parts).flat();
        expect(Object.keys(parts)).not.toContain('rest');
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.filter((c) => !declared.includes(c))).toEqual([]);
        expect(new Set(listed).size).toBe(listed.length);
    });
});

describe('iOS flow-QA dispatch intent (bd med-5yr8)', () => {
    const plan = workflow.split('\n  qa-plan:\n')[1];
    // The dispatch clause (first line); the label clause is untouched by inputs.
    const clause = plan.match(/^    if: >-\n      (.+) \|\|$/m)[1].replace(/'/g, '"');
    const dispatch = (inputs) => new Function('github', 'inputs', `return (${clause});`)({ event_name: 'workflow_dispatch' }, inputs);

    it('runs flow QA for qa=true or qa_parts alone, not for a default dispatch', () => {
        expect(dispatch({ qa: true, qa_parts: '' })).toBe(true);
        expect(dispatch({ qa: false, qa_parts: 'core' })).toBe(true);
        expect(dispatch({ qa: false, qa_parts: '' })).toBe(false);
    });
});
