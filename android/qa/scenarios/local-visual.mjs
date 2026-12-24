// Android tier of visual QA (bd med-nt9p.32.6; the twin of ios/UITests/VisualQATests.swift, consumed
// by med-y5xx.9): one screenshot per scene of tests/visual/scenes.json. Web scenes launch local mode
// with `--es wgQAScene <name>` (debug-only, bd med-nt9p.32.4), the QA=1 bundle's driver seeds the
// golden vault, navigates and publishes #wg-qa-ready; the scene's native steps run on the device;
// then visual/android/<scene>.png (full device) + visual/android/<scene>.json (the ready node's report). Native-only
// scenes are skipped (the native first run is gone, bd med-ta2n.12). Dark / font scale / landscape are the dispatch inputs, applied to every scene.
// A failed scene still attaches its shot; the rest still run; the scenario fails at the end.
// Not in `all` (~20 cold starts).
// `store` (store-shots.mjs): the "demo" scenes instead, with its hooks for the device and the shots.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const retry = false; // per-scene retry below; a whole-scenario retry would redo every scene

const here = dirname(fileURLToPath(import.meta.url));

export default async function localVisual(ctx, store) {
  const { shell, pkg, device, sleep } = ctx;
  const doc = JSON.parse(readFileSync(join(here, '../../../tests/visual/scenes.json'), 'utf8'));
  const scenes = doc.scenes;
  const dir = join(ctx.out, 'visual', 'android'); // <device>/<scene>, the layout tests/visual/compare.mjs reads
  mkdirSync(dir, { recursive: true });
  const r = (ctx.results.localVisual = {});
  const reset = async () => {
    await shell(`pm clear ${pkg}`); // the seed vault exactly, whatever ran before
    await store?.granted();
  };
  await reset();

  for (const scene of scenes) {
    if (scene.platform && scene.platform !== 'android') continue; // iOS-only native scenes (SwiftUI states)
    if (scene.cloudOnly) continue; // needs a cloud account; the local passes skip it, as iOS and Playwright do
    if (scene.flowOnly) continue; // an iOS flow test's step (FlowQAEURegisterTests), not a shot
    if (!!scene.demo !== !!store) continue; // store screens have their own data set (tests/visual/demo-vault.json)
    // Android has no native-only scene (no native first run, bd med-ta2n.12); its N3/N4 shots are
    // native-screens / native-lock's.
    if (scene.nativeOnly ?? scene.name.startsWith('native-')) continue;
    const s = (r[scene.name] = {});
    for (let attempt = 1; attempt <= 2; attempt++) {
      // A retry starts from the golden vault again: attempt 1 may have changed it (a scene's
      // write stays, so its retry could never find the state it starts from).
      if (attempt > 1) await reset();
      try {
        await runScene(scene);
        s.error = undefined;
      } catch (e) {
        s.error = String(e?.message || e).split('\n')[0];
        ctx.log(`scene ${scene.name} attempt ${attempt}:`, s.error);
      }
      // The shot is taken either way: a failed scene shows what was on screen.
      const typing = (scene.native || []).some((n) => n.keyboard || n.type || n.tap);
      s.stableAfter = await ctx.stableShot(scene.name, { file: join(store?.dir ?? dir, `${scene.name}.png`), cap: typing ? 0 : 15 });
      const json = await ctx.page?.evaluate(() => document.getElementById('wg-qa-ready')?.getAttribute('aria-label')).catch(() => null);
      // No report at the shot = the page reloaded or navigated away: the shot proves nothing.
      if (!json && !s.error) s.error = 'ready report gone at the shot';
      if (json) {
        writeFileSync(join(dir, `${scene.name}.json`), json);
        const rep = JSON.parse(json);
        s.ok = rep.ok; s.failed = rep.failed;
        // Lost ready content and out-of-view controls fail; other probes remain findings for med-y5xx.9.
        if (!s.error && rep.failed?.includes('ready')) s.error = `ready content gone at the shot: ${rep.probes?.readyLost}`;
        if (!s.error && rep.failed?.includes('inView')) s.error = `inView: ${JSON.stringify(rep.probes?.inView)}`;
      }
      if (!s.error) break;
      if (attempt === 1) s.firstError = s.error; // a flake that passed on retry still shows
    }
  }
  await ctx.step('every scene shot', async () => {
    const bad = Object.entries(r).filter(([, s]) => s.error).map(([n, s]) => `${n}: ${s.error}`);
    if (bad.length) throw new Error(bad.join(' | '));
  });

  async function runScene(scene) {
    const page = store ? await store.launch(scene.name) : await ctx.launchLocal(scene.name);
    const rep = JSON.parse(await page.locator('#wg-qa-ready').getAttribute('aria-label'));
    if (rep.error) throw new Error(`driver: ${rep.error}`);
    for (const step of scene.native || []) await nativeStep(step);
    await sleep(1000); // keyboard and sheet animations settle; the driver re-publishes
  }

  async function nativeStep(step) {
    const page = ctx.page;
    if (step.tap) {
      // The driver's `tag` keeps an element's own id and puts the alias in aria-label.
      const id = step.tap.replace(/^#/, '');
      const sel = `[id="${id}"], [aria-label="${id}"]`;
      await page.locator(sel).first().waitFor({ state: 'visible', timeout: 10_000 });
      await ctx.tapElement(page, sel);
    } else if (step.type !== undefined) {
      await shell(`input text '${step.type.replace(/ /g, '%s')}'`);
      await waitIme();
    } else if (step.clear) {
      await shell(`input keyevent KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(32)}`);
    } else if (step.tapButton) {
      await ctx.waitFor({ text: step.tapButton, enabled: true }, 10_000); // an Undo is dead for its first 1.5 s (tapPause)
      await device.tap({ text: step.tapButton });
    } else if (step.waitFor) {
      await ctx.waitFor({ text: step.waitFor }, 10_000);
    } else if (step.keyboard) {
      await waitIme();
    } else if (!(await store?.nativeStep(step))) {
      throw new Error(`unknown native step ${JSON.stringify(step)}`);
    }
  }

  async function waitIme() {
    const end = Date.now() + 5_000;
    while (!(await ctx.imeShown())) {
      if (Date.now() > end) throw new Error('the software keyboard never appeared');
      await sleep(300);
    }
  }
}
