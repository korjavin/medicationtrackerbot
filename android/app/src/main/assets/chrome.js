// Document-start script on the account origins (MainActivity.kt), twin of
// Shell.pageJS in ios/App/Shell.swift: asks for persistent storage and reports
// the background colour at the page's top and bottom edge for the native
// bands behind the status and navigation bars. Reads styles only — it sets
// none (the page CSP is style-src 'self').
(() => {
  const h = window.wgNative;
  if (!h || window.top !== window) return;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  // Paint order, not DOM ancestry: a transparent full-screen layer (a sheet's
  // tap-catching backdrop) is a child of <body>, so walking its parents hit
  // body's legacy white instead of the opaque layer painted under it (med-o7zq.44).
  // A translucent layer is mixed over what is under it, down to the first
  // opaque one (med-u0y3); none there: '', and the band keeps its colour.
  // ponytail: background-color only, as rgb()/rgba() (all the app's backgrounds
  // compute to that); gradients, images and element opacity are not counted.
  const bg = (x, y) => {
    const mix = [0, 0, 0];
    let left = 1;
    for (const el of document.elementsFromPoint(x, y)) {
      const c = getComputedStyle(el).backgroundColor;
      if (!/^rgba?\(/.test(c)) continue;
      const [r, g, b, a = 1] = c.match(/[\d.]+/g).map(Number);
      [r, g, b].forEach((v, i) => { mix[i] += left * a * v; });
      left *= 1 - a;
      if (!left) return 'rgb(' + mix.map(Math.round).join(', ') + ')';
    }
    return '';
  };
  let last = '', timer = 0;
  const sample = () => {
    timer = 0;
    const x = innerWidth / 2;
    const m = { top: bg(x, 0), bottom: bg(x, innerHeight - 1) };
    const s = m.top + '|' + m.bottom;
    if (s !== last) { last = s; h.postMessage(JSON.stringify({ op: 'chrome', args: m })); }
  };
  const soon = () => { if (!timer) timer = setTimeout(sample, 150); };
  const start = () => {
    new MutationObserver(soon).observe(document.documentElement,
      { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
    soon();
  };
  addEventListener('load', soon);
  addEventListener('resize', soon);
  // Once a scroll has rested, never during it: every event restarts the wait.
  // Capture: inner scrollers too.
  addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(sample, 150); },
    { capture: true, passive: true });
  if (document.documentElement) start(); else addEventListener('DOMContentLoaded', start, { once: true });
})();
