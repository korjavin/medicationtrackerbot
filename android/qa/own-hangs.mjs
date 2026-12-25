// Hangs of our own app, looked for after every scenario (bd med-haj2). run.mjs hides the system's dialogs, and Android
// then ends an app that stopped responding: a relaunch or a retry would hide that.
// Read from the events log: `am_anr` is there at once, the "ANR in" text only some 15 s later (run 51474097806).
// Not seen: a freeze Android itself does not report (nothing waited 5 s for the app), or reports after the scenario's end.
import { execFile } from 'node:child_process';

/** Scenarios that go on after a hang of our app, and why. Theirs are listed in results.ownHangs, but fail nothing. */
export const TOLERATED = {
  'lock-prompt': 'counts these kills itself and makes the try again, at most 5 in all (bd med-r85j)',
};

/** By the adb CLI: after a reboot Playwright's device is closed. Rejects when the log can't be read. */
const eventsLog = () => new Promise((resolve, reject) => {
  execFile('adb', ['logcat', '-d', '-b', 'events', '-s', 'am_anr'], { timeout: 30_000, maxBuffer: 2 ** 26 }, (e, out) => (e ? reject(e) : resolve(out)));
});

export function hangWatch(pkg, readLog = eventsLog) {
  // [user, pid, process, …]: the process is the package, `package:name`, or the test version's `package.test`.
  const ours = new RegExp(`\\bam_anr\\s*: \\[\\d+,\\d+,${pkg.replaceAll('.', '\\.')}[,:.]`);
  const seen = new Set(); // whole lines, not a time: scenarios set the clock back
  let fresh = [];
  /** Keeps what the log has now; called before anything clears it. */
  const look = async () => {
    for (const line of (await readLog()).split('\n').map((l) => l.trim())) {
      if (!ours.test(line) || seen.has(line)) continue;
      seen.add(line);
      fresh.push(line);
    }
  };
  /** Throws when our app hung since the last check, unless the scenario tolerates it; lists it in results either way. */
  const check = async (scenario, results) => {
    await look();
    const lines = fresh;
    fresh = [];
    if (!lines.length) return;
    const tolerated = TOLERATED[scenario];
    (results.ownHangs ||= []).push(...lines.map((line) => ({ scenario, line, tolerated })));
    if (!tolerated) throw new Error(`our app stopped responding: ${lines.map((l) => l.slice(0, 250)).join('; ')}`); // the reason can hold a whole touch event
  };
  return { look, check };
}
