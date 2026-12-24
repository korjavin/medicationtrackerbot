import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const UTILS_JS = path.join(REPO_ROOT, 'web/static/js/core/utils.js');
const SYNC_JS = path.join(REPO_ROOT, 'web/static/js/sync.js');

function evalWithSourceURL(window, source, scriptPath) {
  window.eval(`${source}\n//# sourceURL=file://${scriptPath}`);
}

export function loadSyncEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="offline-banner" class="wg-banner wg-banner--offline hidden"></div><div id="sync-status-bar"></div></body></html>', {
    url: 'https://example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });

  const { window } = dom;

  // utils.js first, as index.html loads them.
  for (const file of [UTILS_JS, SYNC_JS]) evalWithSourceURL(window, fs.readFileSync(file, 'utf8'), file);

  return {
    window,
    document: window.document,
    cleanup: () => dom.window.close()
  };
}
