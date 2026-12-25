// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hangWatch } from '../../../../android/qa/own-hangs.mjs';

const PKG = 'com.example.medtracker';
// A real am_anr line of the emulator (android-qa 51829606875, the launcher). None of ours was saved: those runs kept
// no events log. OURS has the pid and reason that run 51474097806 saved as "ANR in com.example.medtracker".
const LAUNCHER = '12-25 18:35:29.516   518  2991 I am_anr  : [0,1089,com.google.android.apps.nexuslauncher,885767749,Input dispatching timed out (Application does not have a focused window)]';
const OURS = '12-24 00:45:05.509   521 12513 I am_anr  : [0,12031,com.example.medtracker,814268230,Input dispatching timed out (b2600a6 com.example.medtracker/com.example.medtracker.MainActivity (server) is not responding. Waited 5000ms for FocusEvent(hasFocus=false))]';
const LATER = OURS.replace('00:45:05.509', '00:51:12.004').replace('12031', '12890');

const phone = (...lines) => {
    const p = { log: ['--------- beginning of events', ...lines] };
    return Object.assign(p, hangWatch(PKG, async () => p.log.join('\r\n')));
};

describe('Android QA: a hang of our own app (bd med-haj2)', () => {
    it('fails the scenario, names the time and lists it', async () => {
        const results = {};
        await expect(phone(LAUNCHER, OURS).check('smoke', results)).rejects.toThrow(/^our app stopped responding: 12-24 00:45:05\.509/);
        expect(results.ownHangs).toEqual([{ scenario: 'smoke', line: OURS, tolerated: undefined }]);
    });

    it('leaves out other apps, also one that names ours in its reason', async () => {
        const results = {};
        const other = LAUNCHER.replace('Application does not have a focused window', `waited for ${PKG}/${PKG}.MainActivity`);
        await phone(LAUNCHER, other, OURS.replace(`,${PKG},`, `,${PKG}er,`)).check('smoke', results);
        expect(results).toEqual({});
    });

    it('sees a second process of ours and the test version', async () => {
        for (const name of [`${PKG}:worker`, `${PKG}.test`]) {
            await expect(phone(OURS.replace(`,${PKG},`, `,${name},`)).check('test-app', {})).rejects.toThrow(name);
        }
    });

    it('counts a hang for one scenario only', async () => {
        const p = phone(OURS);
        await expect(p.check('smoke', {})).rejects.toThrow('stopped responding');
        await p.check('back-exit', {});
        p.log.push(LATER);
        await expect(p.check('back-stack', {})).rejects.toThrow(/^our app stopped responding: 12-24 00:51:12\.004[^;]*$/);
    });

    it('keeps a hang the scenario cleared from the log', async () => {
        const p = phone(OURS);
        await p.look();
        p.log = [];
        await expect(p.check('update-reminders', {})).rejects.toThrow('00:45:05.509');
    });

    it('lists what lock-prompt tolerates, and does not fail it', async () => {
        const results = {};
        await phone(OURS, LATER).check('lock-prompt', results);
        expect(results.ownHangs.map((h) => h.line)).toEqual([OURS, LATER]);
        expect(results.ownHangs[0].tolerated).toMatch(/at most 5/);
    });

    it('fails when the log can not be read', async () => {
        await expect(hangWatch(PKG, async () => { throw new Error('device offline'); }).check('smoke', {})).rejects.toThrow('device offline');
    });
});
