// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { madeAgain } from '../../../../android/qa/scenarios/lock-prompt.mjs';

describe('Android lock-prompt: which tries are made again (bd med-r85j)', () => {
    it.each([
        'no prompt, only Unlock',
        'the prompt closed by itself',
        'the prompt closed on rotation',
        'asked 2 times',
        'asked without the focus',
        'the page is in the window behind the prompt',
        'the page shows after a cancel',
        'a cancel was followed by another prompt',
        'a rotation asked again',
    ])('keeps "%s" as a failure when Android also killed the app', (error) => {
        expect(madeAgain(error, true)).toBe(false);
    });

    it.each([
        'passed',
        'neither prompt nor lock screen', // what a dead app looks like (run 51474101364)
        'no view tree from the app: ',
        'the app was not open in front before the try',
        'page.evaluate: Target page, context or browser has been closed',
    ])('makes "%s" again only when Android killed the app', (error) => {
        expect(madeAgain(error, true)).toBe(true);
        expect(madeAgain(error, false)).toBe(false);
    });
});
