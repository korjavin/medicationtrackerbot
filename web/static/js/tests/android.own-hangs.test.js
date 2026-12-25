// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hangWatch } from '../../../../android/qa/own-hangs.mjs';

const PKG = 'com.example.medtracker';
// Real lines of the emulator: the launcher's from android-qa 51829606875, ours from 51834880842, where the app was
// stopped on purpose (kill -STOP and a tap).
const LAUNCHER = '12-25 18:35:29.516   518  2991 I am_anr  : [0,1089,com.google.android.apps.nexuslauncher,885767749,Input dispatching timed out (Application does not have a focused window)]';
const OURS = '12-25 19:19:26.940   554  4639 I am_anr  : [0,4369,com.example.medtracker,552123974,Input dispatching timed out (879620c com.example.medtracker/com.example.medtracker.MainActivity (server) is not responding. Waited 5003ms for MotionEvent(deviceId=-1, eventTime=85390000000, source=TOUCHSCREEN, displayId=0, action=DOWN, actionButton=0x00000000, flags=0x00000000, metaState=0x00000000, buttonState=0x00000000, classification=NONE, edgeFlags=0x00000000, xPrecision=1.0, yPrecision=1.0, xCursorPosition=nan, yCursorPosition=nan, pointers=[0: (540.0, 1200.0)]), policyFlags=0x6b000000).]';
const LATER = OURS.replace('19:19:26.940', '19:23:44.766').replace('4369', '9001');

const phone = (...lines) => {
    const p = { log: ['--------- beginning of events', ...lines] };
    return Object.assign(p, hangWatch(PKG, async () => p.log.join('\r\n')));
};

describe('Android QA: a hang of our own app (bd med-haj2)', () => {
    it('fails the scenario, names the time and lists it', async () => {
        const results = {};
        await expect(phone(LAUNCHER, OURS).check('smoke', results)).rejects.toThrow(/^our app stopped responding: 12-25 19:19:26\.940/);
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
        await expect(p.check('back-stack', {})).rejects.toThrow(/^our app stopped responding: 12-25 19:23:44\.766[^;]*$/);
    });

    it('keeps a hang the scenario cleared from the log', async () => {
        const p = phone(OURS);
        await p.look();
        p.log = [];
        await expect(p.check('update-reminders', {})).rejects.toThrow('19:19:26.940');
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
