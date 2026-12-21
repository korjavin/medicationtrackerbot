// Browser implementation of the rxnorm port (C2b Task 6) — routes through
// the operator's blind same-origin RxNav proxy (`/api/rxnav/*`,
// internal/cloudserver/rxnav_proxy.go), not browser-direct: the DEK-bearing
// app document's `connect-src` is 'self' + BYO hosts only, so direct fetches
// to rxnav.nlm.nih.gov are structurally CSP-blocked.
// Tradeoff: the operator sees the drug-name query in transit, but the proxy
// is blind by the fixed-string log invariant (never logs name/rxcui/body),
// and nothing is persisted beyond rxcui/normalized_name on the med record.

// 10s cap mirrors internal/rxnorm/client.go's http.Client{Timeout: 10s}. A
// bare fetch() has no timeout, so a half-open stall (captive portal, degraded
// network) would hang the awaited searchRxNorm inside a med create/update and
// the write would never persist. On abort/error the caller degrades to empty.
const FETCH_TIMEOUT_MS = 10000;

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Only a unique exact match establishes identity. NLM's approximate scores
// have no absolute confidence meaning; spelling candidates need manual review:
// https://lhncbc.nlm.nih.gov/RxNav/news/RxNormApproxMatch.html
// The proxy pins findRxcuiByString to search=0 (case-insensitive exact).
// Resolves null when the lookup failed (timeout, non-2xx, malformed), so the
// domain can keep a saved match; {rxcui:''} when RxNav answered with no
// unique exact match, which clears it (bd med-3u28.2 ruling R1).
export async function searchRxNorm(name) {
  let rxcui = '';
  try {
    const searchUrl = `/api/rxnav/rxcui?name=${encodeURIComponent(name)}`;
    const data = await fetchJson(searchUrl);
    if (!data || typeof data.idGroup !== 'object' || !data.idGroup) return null;
    const ids = data.idGroup.rxnormId;
    // No rxnormId: RxNav's own "no match" answer.
    if (ids === undefined) return { rxcui: '', normalizedName: '' };
    // JSON IDs are strings in the upstream contract. Malformed or ambiguous
    // responses must not become the first guessed medication identity.
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !/^\d+$/.test(id))) {
      return null;
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length !== 1) return { rxcui: '', normalizedName: '' };
    rxcui = uniqueIds[0];
  } catch {
    return null;
  }
  if (!rxcui) return { rxcui: '', normalizedName: '' };

  try {
    const propUrl = `/api/rxnav/properties?rxcui=${encodeURIComponent(rxcui)}`;
    const data = await fetchJson(propUrl);
    const normalizedName = (data && data.properties && data.properties.name) || '';
    return { rxcui, normalizedName };
  } catch {
    return { rxcui, normalizedName: '' };
  }
}

export function createRxnormPort() {
  return { searchRxNorm };
}
