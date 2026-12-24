// Runtime-agnostic food domain module. Pure logic over an injected records
// port — no window/document/fetch/IndexedDB — so the same file can later run
// inside the Go server via goja (C6) with a Go-backed records port.
// Mirrors internal/store/food/repo.go + internal/server/food_handlers.go +
// internal/domain/food.go.

import { offsetMsAt, dayStartMs } from './bp.js';
import { foodKey, isStaple, keyDistance, offDisplayName, packSizeG } from './foodname.js';
import { portionsFor, typicalServingG } from './foodportion.js';
import { macroWarnings, withMacroWarnings } from './foodmacros.js';

const LOG_RECORD_TYPE = 'foodlog';
const PRODUCT_RECORD_TYPE = 'foodproduct';
// One row per flagged local day (med-0sgs): `fooddaystatus:YYYY-MM-DD`, body
// { date, incomplete }. A user toggle, so plain put + clientTs = now() (LWW
// across devices) — not the rule-12 floor, which is for derived writes.
export const DAY_STATUS_RECORD_TYPE = 'fooddaystatus';
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Ported verbatim from internal/domain/food.go:11 (CalculateMacros) —
// int-truncated totals, calories always recomputed, never trusted from input.
export function calculateMacros(carbs100, protein100, fat100, weight) {
  const carbs = Math.trunc((carbs100 * weight) / 100);
  const protein = Math.trunc((protein100 * weight) / 100);
  const fat = Math.trunc((fat100 * weight) / 100);
  const calories = 4 * carbs + 4 * protein + 9 * fat;
  return { carbs, protein, fat, calories };
}

// Mirrors the HTTP handlers' pre-store guards (food_handlers.go:53-60,
// :515-522, :829-837) — in cloud mode the domain layer is the only validation
// seam, so a negative macro/weight would otherwise sync straight into the vault
// and corrupt daily/weekly stats.
function invalidRequest(message) {
  const err = new Error(message);
  err.code = 'invalid_request';
  return err;
}

function assertNonNegativeMacros(input, { checkWeight = false } = {}) {
  if (checkWeight && (input.weight || 0) < 0) throw invalidRequest('Weight cannot be negative');
  if ((input.carbs || 0) < 0 || (input.protein || 0) < 0 || (input.fat || 0) < 0 || (input.calories || 0) < 0) {
    throw invalidRequest('Nutritional values cannot be negative');
  }
}

function toISOString(v) {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  return v;
}

// A foodlog whose eaten_at cannot be parsed is invisible to EVERY windowed read,
// permanently: Date.parse(undefined) is NaN, and `NaN >= start` is false, so the
// row is silently dropped from listGrouped and stats on every reload (med-d5t.11).
//
// It happens because a caller may omit the field entirely. Food, unlike BP, has
// no named voice tool that browser-stamps the timestamp, so the LLM writes
// eaten_at itself — and it has no clock. The MCP required-field check is
// warn-only and never blocks. So `undefined` sails into the record.
//
// Never let one into the store. from_description already got this right
// (foodai.js: `eatenAt ?? now()`); this is the same guard at the shared write.
function resolveEatenAt(value, fallbackIso) {
  const iso = toISOString(value);
  if (typeof iso === 'string' && iso && !Number.isNaN(Date.parse(iso))) return iso;
  return fallbackIso;
}

// Read-side counterpart, for rows written before the guard existed. clientTs is
// the write instant, so a corrupted row resurfaces on the day it was logged
// rather than staying invisible forever. A record with neither a parseable
// eaten_at nor a usable clientTs keeps the old NaN behavior (dropped from
// windowed reads) rather than being dated to the epoch.
function writeInstantMs(record) {
  const ts = Number(record.clientTs);
  return Number.isFinite(ts) ? ts : NaN;
}

function logInstantMs(record) {
  const ms = Date.parse(record.eaten_at);
  return Number.isNaN(ms) ? writeInstantMs(record) : ms;
}

// null (never a throw) when there is nothing to fall back to: `new
// Date(undefined).toISOString()` is a RangeError, and a read path must not
// explode on one bad row.
function writeInstantIso(record) {
  const ts = writeInstantMs(record);
  return Number.isNaN(ts) ? null : new Date(ts).toISOString();
}

function genId(prefix, nowMs) {
  return `${prefix}_${nowMs}_${Math.random().toString(36).slice(2, 10)}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// wallParts mirrors bp.js's offsetMsAt trick: shift the instant by the zone's
// current offset, then read wall-clock components via the UTC getters.
function wallParts(ms, timeZone) {
  const wall = new Date(ms + offsetMsAt(ms, timeZone));
  return {
    day: wall.getUTCDate(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    weekday: wall.getUTCDay(),
    month: wall.getUTCMonth(),
  };
}

// Local calendar day ('YYYY-MM-DD') of an instant in `timeZone`.
function localDateKey(ms, timeZone) {
  return new Date(ms + offsetMsAt(ms, timeZone)).toISOString().slice(0, 10);
}

function isDateKey(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

// isFlaggedIncomplete: one fooddaystatus row that marks its local day
// incomplete. Shared with gamification, which reads the rows off its own port.
export function isFlaggedIncomplete(r) {
  return !r.deleted && r.incomplete === true && isDateKey(r.date);
}

function formatTimeLabel(ms, timeZone) {
  const p = wallParts(ms, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

function formatDateLabel(ms, timeZone) {
  const p = wallParts(ms, timeZone);
  return `${WEEKDAYS[p.weekday]}, ${MONTHS[p.month]} ${pad2(p.day)}`;
}

function mealNameForHour(hour) {
  if (hour >= 5 && hour < 11) return 'Breakfast';
  if (hour >= 11 && hour < 16) return 'Lunch';
  if (hour >= 16 && hour < 22) return 'Dinner';
  return 'Snack';
}

function totalsFor(group) {
  let calories = 0;
  let carbs = 0;
  let protein = 0;
  let fat = 0;
  for (const l of group.logs) {
    calories += l.calories;
    carbs += l.carbs;
    protein += l.protein;
    fat += l.fat;
  }
  return { ...group, calories, carbs, protein, fat };
}

// Ported from internal/server/food_handlers.go:625 (groupFoodLogs). `logs`
// must already be sorted ascending by eaten_at (server response shape).
export function groupFoodLogs(logs, isMultiDay, timeZone) {
  if (!logs.length) return [];
  const groups = [];
  let current = null;

  for (let i = 0; i < logs.length; i++) {
    const log = logs[i];
    const ms = Date.parse(log.eaten_at);
    const timeStr = isMultiDay ? formatDateLabel(ms, timeZone) : formatTimeLabel(ms, timeZone);
    const groupName = isMultiDay ? timeStr : mealNameForHour(wallParts(ms, timeZone).hour);

    if (i === 0) {
      current = { name: groupName, time: timeStr, logs: [log] };
      continue;
    }

    const prevMs = Date.parse(logs[i - 1].eaten_at);
    const shouldGroup = isMultiDay
      ? dayStartMs(ms, timeZone) === dayStartMs(prevMs, timeZone)
      : Math.abs(ms - prevMs) < 30 * 60 * 1000;

    if (shouldGroup) {
      current.logs.push(log);
    } else {
      groups.push(totalsFor(current));
      current = { name: groupName, time: timeStr, logs: [log] };
    }
  }
  if (current && current.logs.length) groups.push(totalsFor(current));
  return groups;
}

function toLogResponse(record, isMeal) {
  const resp = {
    id: record.recordId,
    // Parseable values pass through byte-for-byte; a legacy corrupted one reads
    // as its write instant instead of rendering "Invalid Date" in the UI.
    eaten_at: resolveEatenAt(record.eaten_at, writeInstantIso(record)),
    weight: record.weight,
    carbs: record.carbs,
    protein: record.protein,
    fat: record.fat,
    calories: record.calories,
    is_meal: !!isMeal,
  };
  if (record.name) resp.name = record.name;
  if (record.product_id) resp.product_id = record.product_id;
  return resp;
}

function toProductResponse(record) {
  return withMacroWarnings({
    id: record.recordId,
    name: record.name,
    barcode: record.barcode || undefined,
    carbs_100g: record.carbs_100g,
    protein_100g: record.protein_100g,
    fat_100g: record.fat_100g,
    energy_kcal_100g: record.energy_kcal_100g,
    usage_count: record.usage_count,
    is_meal: !!record.is_meal,
    total_weight_g: record.total_weight_g,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
  }, record);
}

// Same heuristic as web/cloud/js/fooddb.js isBarcode() and Go's
// openfoodfacts_api.go: only an 8+ digit all-numeric query counts as a barcode
// lookup. `barcode` is a free-form user-editable field (products.js:948 stores
// whatever was typed), so a plain text search that happened to equal some
// product's barcode value must NOT be treated as a code hit — that would
// suppress the remote text search.
function isBarcodeQuery(query) {
  return query.length >= 8 && /^[0-9]+$/.test(query);
}

function foodProductUniqueKey(p) {
  const barcode = (p.barcode || '').trim().toLowerCase();
  if (barcode) return `barcode:${barcode}`;
  return `name:${(p.name || '').trim().toLowerCase()}`;
}

// cleanRemoteProducts tidies a food-DB text-search page before it is merged
// behind the user's own products (bd med-43ma). Upstream rows are untouched;
// this only shapes what the picker shows. Rules:
//  1. Drop rows where kcal, carbs, protein and fat are ALL zero. The upstream
//     (and fooddb.js's `|| 0` mapping) cannot tell "missing" from "explicit
//     zero", so such a row is indistinguishable from an empty one and adds
//     nothing to any total. A 0-kcal row with any macro set stays. The user's
//     own products are never filtered, so a local "Water" stays.
//  2. Collapse case-insensitive same-name rows only when their nutrition is
//     effectively the same (kcal within 5 kcal or 5%, each macro within 1 g
//     or 5%), keeping the row with the most non-zero nutrient fields (tie:
//     one not in ALL CAPS, then the earlier, i.e. upstream's own order).
//     Same name with clearly different numbers (fresh vs dried banana) are
//     different products: all stay, so the user can pick the right one.
//  3. Rank exact name matches, then prefix matches, then the rest; stable, so
//     upstream relevance order holds within each tier.
export function cleanRemoteProducts(products, query) {
  const needle = (query || '').trim().toLowerCase();
  const filled = (p) => [p.energy_kcal_100g, p.carbs_100g, p.protein_100g, p.fat_100g].filter((v) => v > 0).length;
  const shouty = ({ name = '' }) => name === name.toUpperCase() && name !== name.toLowerCase();
  const better = (a, b) => filled(a) > filled(b) || (filled(a) === filled(b) && shouty(b) && !shouty(a));
  const near = (a, b, abs) => Math.abs(a - b) <= Math.max(abs, 0.05 * Math.max(a, b));
  const same = (a, b) => near(a.energy_kcal_100g, b.energy_kcal_100g, 5)
    && ['carbs_100g', 'protein_100g', 'fat_100g'].every((k) => near(a[k], b[k], 1));
  const key = (p) => (p.name || '').trim().toLowerCase();
  // A replaced duplicate keeps its slot, so upstream order holds.
  const kept = [];
  for (const p of products) {
    if (!filled(p)) continue;
    const i = kept.findIndex((k) => key(k) === key(p) && same(k, p));
    if (i < 0) kept.push(p);
    else if (better(p, kept[i])) kept[i] = p;
  }
  const tier = (p) => {
    const name = key(p);
    return name === needle ? 0 : name.startsWith(needle) ? 1 : 2;
  };
  return kept.sort((a, b) => tier(a) - tier(b));
}

// mergeProducts ports mergeFoodProducts (food_handlers.go:1087): base first,
// dedup by barcode-else-name, capped at 50. Among `extra` rows only a
// barcode dedups: same-name remote rows reaching here are distinct products
// cleanRemoteProducts chose to keep (fresh vs dried banana, med-43ma).
export function mergeProducts(base, extra) {
  if (!extra.length) return base;
  const merged = [];
  const seen = new Set();
  const add = (p, isExtra) => {
    const key = foodProductUniqueKey(p);
    if (seen.has(key)) return;
    if (!isExtra || key.startsWith('barcode:')) seen.add(key);
    merged.push(p);
  };
  base.forEach((p) => add(p, false));
  extra.forEach((p) => add(p, true));
  return merged.slice(0, 50);
}

// Several products may share a key (catalogs already hold "Boiled eggs" next
// to "boiled egg"): the most used wins, then the older one.
function mostUsed(list) {
  return list.slice().sort((a, b) => (b.usage_count || 0) - (a.usage_count || 0)
    || String(a.created_at || '').localeCompare(String(b.created_at || '')))[0];
}

// resolveProduct (med-5jq.3) finds the catalog product a typed food name
// means, in one in-memory pass — no network, no model:
//   exact — a live product whose name keys the same. Always the current
//           name's key, never the stored name_key: an older bundle's rename
//           spreads the row and leaves name_key stale (med-5jq.3 review);
//   alias — the key was linked to a product by a confirmed link (aliases;
//           written by the AI/review paths, never by a typo guess);
//   typo  — exactly one live product within keyDistance 1 (keys of 5-7 chars)
//           or 2 (longer), with the same numbers; shorter keys never
//           typo-match, two candidates never guess.
// Archie 15700: a `barcode` links its own product first, and products holding
// a different barcode are never candidates (no typo tier then: a scanned name
// is not typed). A meal (is_meal) matches only by its folded name, never by
// key, alias or typo ("Work lunch salad" never claims "Salad").
// The key only matches; the caller takes the product's own name. A name that
// keys to '' (only annotations, "Breakfast") matches by exact name only.
const foldName = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// typo: false skips the typo tier (the AI path, Archie 15882: model output has
// no letter typos, and "Toast" must never become "Roast").
export function resolveProduct(rawName, products, { barcode, typo = true } = {}) {
  const key = foodKey(rawName);
  const code = String(barcode || '').trim();
  let live = (products || []).filter((p) => !p.deleted && p.name);
  const none = { product: null, matched: null, key };
  if (code) {
    const scanned = live.filter((p) => String(p.barcode || '').trim() === code);
    if (scanned.length) return { product: mostUsed(scanned), matched: 'exact', key };
    live = live.filter((p) => !String(p.barcode || '').trim());
  }
  const folded = foldName(rawName);
  const meals = live.filter((p) => p.is_meal && foldName(p.name) === folded);
  if (meals.length) return { product: mostUsed(meals), matched: 'exact', key };
  live = live.filter((p) => !p.is_meal);
  if (!key) {
    const same = live.filter((p) => p.name === rawName);
    return same.length ? { product: mostUsed(same), matched: 'exact', key } : none;
  }
  const keyed = live.map((p) => ({ p, k: foodKey(p.name) }));
  const exact = keyed.filter(({ k }) => k === key).map(({ p }) => p);
  if (exact.length) return { product: mostUsed(exact), matched: 'exact', key };
  const alias = live.filter((p) => Array.isArray(p.aliases) && p.aliases.includes(key));
  if (alias.length) return { product: mostUsed(alias), matched: 'alias', key };
  if (code || !typo) return none;
  const len = Array.from(key).length;
  const max = len > 7 ? 2 : len >= 5 ? 1 : 0;
  if (!max) return none;
  // A typo is in the letters: numbers ("0%" vs "2%") must agree exactly.
  const digits = (k) => k.replace(/[^\d]+/g, ' ').trim();
  const near = keyed.filter(({ k }) => k && digits(k) === digits(key) && keyDistance(key, k, max) <= max);
  // Exactly one product, not one key: same-key duplicates may differ in macros.
  if (near.length !== 1) return none;
  return { product: near[0].p, matched: 'typo', key };
}

// createFoodDomain builds the food domain API over the injected ports:
//   records  — { list(type), put(type, record), del(type, id) }
//   now()    — current time in ms epoch
//   timeZone — IANA zone string for meal-grouping / day-window boundaries
//   foodDb   — remote search port, { search(query) => Promise<product[]> };
//              optional — omitted/falsy means remote search is unavailable.
export function createFoodDomain({ records, now, timeZone, foodDb }) {
  // A product's name and per-100 g macros are the user's: set by the first
  // create and by updateProduct, never rewritten by a log (med-5jq.2). Logs
  // only find a product, create one for a genuinely new food, or touch it.

  // findProduct: exact-name match, for saving a meal (the user naming a
  // product). Food logs reconcile through resolveProduct instead.
  async function findProduct(name) {
    if (!name) return null;
    const all = await records.list(PRODUCT_RECORD_TYPE);
    return all.find((p) => !p.deleted && p.name === name) || null;
  }

  // forLog — the deterministic recordId of the log this product is created
  // for (a Telegram drain item). Then the product id derives from it and goes
  // in through putIfAbsent, so two devices draining one event, or a re-parse
  // under another name, write ONE product. Stamped now(), not the floor: the
  // two bodies may differ (the model names the dish per device), and only
  // distinct stamps converge under strict-> LWW (Argus 15884). A tombstone in
  // that slot falls back to a fresh product. reviewed (see create): so does a
  // product of another name.
  async function createProduct(input, { forLog, reviewed = false } = {}) {
    const nowMs = now();
    const record = {
      recordId: genId('foodproduct', nowMs),
      clientTs: nowMs,
      deleted: false,
      name: input.name,
      name_key: foodKey(input.name),
      barcode: input.barcode || null,
      carbs_100g: input.carbs_100g || 0,
      protein_100g: input.protein_100g || 0,
      fat_100g: input.fat_100g || 0,
      energy_kcal_100g: input.energy_kcal_100g || 0,
      usage_count: 1,
      is_meal: !!input.is_meal,
      total_weight_g: input.total_weight_g || 0,
      created_at: new Date(nowMs).toISOString(),
      last_used_at: new Date(nowMs).toISOString(),
    };
    if (input.aliases && input.aliases.length) record.aliases = input.aliases;
    if (forLog && records.putIfAbsent) {
      const stored = await records.putIfAbsent(PRODUCT_RECORD_TYPE, { ...record, recordId: `foodproduct-${forLog}` });
      if (stored && !stored.deleted && !(reviewed && foodKey(stored.name) !== record.name_key)) return stored;
    }
    await records.put(PRODUCT_RECORD_TYPE, record);
    return record;
  }

  // touchProduct records one use on the CURRENT stored row (not the caller's
  // snapshot, so an edit or synced op that landed meanwhile is kept):
  // usage_count+1 and last_used_at. `extra(current)` returns the only other
  // fields a caller may set (a missing barcode on a log create; a meal's
  // definition in createMealFromLogs). A product deleted meanwhile stays
  // deleted: resolves null. records.update is the locked compare-and-merge;
  // ports without it (test fakes) re-read just before the put. name_key is
  // refreshed from the current name (backfills older rows, and heals a key an
  // older bundle's rename left stale).
  async function touchProduct(product, extra = () => ({})) {
    const nowMs = now();
    return updateProductRow(product.recordId, (cur) => ({
      ...cur,
      ...extra(cur),
      name_key: foodKey(cur.name),
      clientTs: nowMs,
      usage_count: (cur.usage_count || 0) + 1,
      last_used_at: new Date(nowMs).toISOString(),
    }));
  }

  // linkBarcodeToProduct (med-5jq.7, kit FC1): a scanned staple logged as the
  // user's own generic product. One use of it, plus the scanned barcode (so a
  // re-scan resolves locally) and the scanned name's key as an alias. A product
  // that already holds a barcode keeps its own.
  async function linkBarcodeToProduct(productId, barcode, aliasKey) {
    return touchProduct({ recordId: productId }, (cur) => {
      const aliases = Array.isArray(cur.aliases) ? cur.aliases : [];
      const learn = aliasKey && aliasKey !== foodKey(cur.name) && !aliases.includes(aliasKey);
      return { ...(cur.barcode ? {} : { barcode }), ...(learn ? { aliases: [...aliases, aliasKey] } : {}) };
    });
  }

  // updateProductRow applies `change(current)` to the stored live row; a row
  // deleted meanwhile stays deleted (null).
  async function updateProductRow(recordId, change) {
    const apply = (cur) => (cur && !cur.deleted ? change(cur) : null);
    if (records.update) return records.update(PRODUCT_RECORD_TYPE, recordId, apply);
    const cur = (await records.list(PRODUCT_RECORD_TYPE)).find((p) => p.recordId === recordId);
    const record = apply(cur);
    if (record) await records.put(PRODUCT_RECORD_TYPE, record);
    return record;
  }

  function per100gFrom(input) {
    const weight = input.weight || 0;
    const carbs = input.carbs || 0;
    const protein = input.protein || 0;
    const fat = input.fat || 0;
    const calories = input.calories || 0;
    if (input.per_100g) return { carbs_100g: carbs, protein_100g: protein, fat_100g: fat, energy_kcal_100g: calories };
    if (weight > 0) {
      const mult = 100 / weight;
      return { carbs_100g: carbs * mult, protein_100g: protein * mult, fat_100g: fat * mult, energy_kcal_100g: calories * mult };
    }
    return { carbs_100g: 0, protein_100g: 0, fat_100g: 0, energy_kcal_100g: 0 };
  }

  function isMealFor(record, productsById) {
    if (!record.product_id) return false;
    const product = productsById.get(record.product_id);
    return !!(product && product.is_meal);
  }

  async function productsIndex() {
    const all = await records.list(PRODUCT_RECORD_TYPE);
    return new Map(all.filter((p) => !p.deleted).map((p) => [p.recordId, p]));
  }

  // create mirrors handleCreateFoodLog (food_handlers.go:21): a product_id
  // resolves the log's name/product and only bumps usage afterwards; a bare
  // name reconciles against the catalog (resolveProduct, med-5jq.3): a match
  // links the log, takes the product's own name and touches it (its macros
  // stay the user's, med-5jq.2; a barcode-less product adopts the log's
  // barcode); no match creates a product from the computed per-100g macros.
  // The response's `matched` says which (exact|alias|typo|new). AI-parsed
  // items take this same path (med-5jq.4).
  // recordId overrides the generated id so a caller with its own stable key can
  // make re-creates idempotent (a re-drained Telegram /food overwrites its own
  // rows instead of appending — bd med-eas.29.4). Absent → generated, unchanged.
  // per100g overrides the per-100 g values derived from the log's (truncated)
  // totals for a created product and the warnings: the AI path passes the
  // model's own estimate, which the totals lose on small portions.
  // typo: false turns off the typo tier (the AI path, Archie 15882).
  // Impossible per-100 g macros never create a product (Archie 15882): the log
  // is saved unlinked with its own macros and its warning, matched 'new'.
  // reviewed: the name is what the person saw and may have changed since a
  // first try under the same recordId, so it wins over the stored row's product
  // (bd med-e20g); a re-parse by the model (Telegram) never does.
  async function create(input, { recordId, per100g, typo = true, reviewed = false } = {}) {
    assertNonNegativeMacros(input, { checkWeight: true });
    const nowMs = now();
    let resolvedName = input.name || '';
    let resolvedProductId = null;
    let bumpAfterCreate = null;
    let matched;

    if (input.product_id) {
      const products = await productsIndex();
      const product = products.get(input.product_id);
      if (!product) {
        const err = new Error('invalid product_id: product does not exist or belongs to another user');
        err.code = 'invalid_product';
        throw err;
      }
      resolvedProductId = product.recordId;
      if (!resolvedName) resolvedName = product.name;
      bumpAfterCreate = product;
    } else if (resolvedName) {
      // A replay of a recordId that already landed (a re-drained Telegram
      // item, re-parsed by the model under maybe another name) keeps the
      // row's link: no second product, no second use (med-5jq.4 review).
      const prior = recordId && (await records.list(LOG_RECORD_TYPE)).find((r) => !r.deleted && r.recordId === recordId);
      const linked = prior && prior.product_id && (await productsIndex()).get(prior.product_id);
      if (linked && !(reviewed && foodKey(linked.name) !== foodKey(resolvedName))) {
        resolvedProductId = linked.recordId;
        resolvedName = linked.name;
        matched = 'exact';
      }
    }
    if (resolvedName && !resolvedProductId) {
      const found = resolveProduct(resolvedName, await records.list(PRODUCT_RECORD_TYPE), { barcode: input.barcode, typo });
      const touched = found.product && await touchProduct(found.product, (cur) => (
        !cur.barcode && input.barcode ? { barcode: input.barcode } : {}));
      const per = per100g || per100gFrom(input);
      // A new barcode is a first scan (med-5jq.6): the product takes a clean
      // name, the food-DB's raw name stays findable as an alias key. The
      // barcode, not the name, is what re-scans match on.
      const name = input.barcode ? offDisplayName(resolvedName) : resolvedName;
      const rawKey = foodKey(resolvedName);
      const aliases = rawKey && rawKey !== foodKey(name) ? [rawKey] : [];
      const product = touched || (macroWarnings(per).includes('impossible')
        ? null
        : await createProduct({ name, barcode: input.barcode || null, aliases, ...per }, { forLog: recordId, reviewed }));
      matched = touched ? found.matched : 'new';
      if (product) {
        resolvedProductId = product.recordId;
        resolvedName = product.name;
      }
    }

    const record = {
      recordId: recordId || genId('foodlog', nowMs),
      clientTs: nowMs,
      deleted: false,
      // Missing or unparseable -> now(): a meal logged by voice with no clock
      // was, in fact, eaten just now.
      eaten_at: resolveEatenAt(input.eaten_at, new Date(nowMs).toISOString()),
      weight: input.weight || 0,
      carbs: input.carbs || 0,
      protein: input.protein || 0,
      fat: input.fat || 0,
      calories: input.calories || 0,
      name: resolvedName,
      product_id: resolvedProductId,
    };
    await records.put(LOG_RECORD_TYPE, record);

    // scanned_name: the add sheet's FC1 "Your food" choice for a scanned staple.
    if (bumpAfterCreate && input.barcode && input.scanned_name) {
      await linkBarcodeToProduct(bumpAfterCreate.recordId, input.barcode, foodKey(input.scanned_name));
    } else if (bumpAfterCreate) {
      await touchProduct(bumpAfterCreate);
    }

    const products = await productsIndex();
    const resp = withMacroWarnings(toLogResponse(record, isMealFor(record, products)), per100g || per100gFrom(input));
    if (matched) resp.matched = matched;
    return resp;
  }

  // update rewrites the log row only — no product write (med-5jq.2): the
  // log's macros stay on the log, an edit is not a use, and a renamed log
  // never creates a product. Without a product_id, an unchanged name keeps
  // the row's link (past logs are not relinked); a changed name re-resolves
  // (resolveProduct, med-5jq.3): a match relinks and takes the product's
  // name, no match keeps the typed name unlinked. Learns no alias. One
  // exception: retyping a name that a typo/alias guess replaced (it resolves
  // back to the log's own product) rejects the guess and creates the product.
  async function update(id, input) {
    assertNonNegativeMacros(input, { checkWeight: true });
    const all = await records.list(LOG_RECORD_TYPE);
    const existing = all.find((r) => !r.deleted && r.recordId === id);
    if (!existing) {
      const err = new Error('food log not found');
      err.code = 'not_found';
      throw err;
    }

    let name = input.name || '';
    let productId = input.product_id || null;
    let matched;
    if (input.product_id) {
      const products = await productsIndex();
      if (!products.has(input.product_id)) {
        const err = new Error('invalid product_id: product does not exist or belongs to another user');
        err.code = 'invalid_product';
        throw err;
      }
    } else if (name && name === existing.name) {
      productId = existing.product_id || null;
    } else if (name) {
      const found = resolveProduct(name, await records.list(PRODUCT_RECORD_TYPE), { barcode: input.barcode });
      matched = found.matched;
      const rejected = found.product && (found.matched === 'typo' || found.matched === 'alias')
        && found.product.recordId === existing.product_id;
      if (rejected) {
        // The user retyped the name a typo/alias guess replaced: the guess was
        // wrong. The one create on update (Archie 15689): a product under the
        // typed name, which wins by exact key from then on.
        // Impossible macros create no product here either (Archie 15882,
        // Argus 15893): the log keeps the typed name, unlinked.
        const per = per100gFrom(input);
        const created = macroWarnings(per).includes('impossible')
          ? null
          : await createProduct({ name, barcode: input.barcode || null, ...per });
        productId = created ? created.recordId : null;
        matched = 'new';
      } else if (found.product) {
        productId = found.product.recordId;
        name = found.product.name;
      }
    }

    const record = {
      ...existing,
      clientTs: now(),
      // Fall back to the timestamp the row already had, not to now(): editing a
      // meal's calories must not silently move it to the present. Before this,
      // an update that omitted eaten_at (MCP food.log.update does not require
      // it — validateInput is warn-only) overwrote a good timestamp with
      // `undefined` and made the row vanish from every windowed read.
      eaten_at: resolveEatenAt(input.eaten_at, resolveEatenAt(existing.eaten_at, new Date(now()).toISOString())),
      weight: input.weight || 0,
      carbs: input.carbs || 0,
      protein: input.protein || 0,
      fat: input.fat || 0,
      calories: input.calories || 0,
      name,
      product_id: productId,
    };
    await records.put(LOG_RECORD_TYPE, record);

    const products = await productsIndex();
    const resp = withMacroWarnings(toLogResponse(record, isMealFor(record, products)), per100gFrom(input));
    if (matched !== undefined) resp.matched = matched;
    return resp;
  }

  async function remove(id) {
    const all = await records.list(LOG_RECORD_TYPE);
    if (!all.some((r) => !r.deleted && r.recordId === id)) {
      const err = new Error('food log not found');
      err.code = 'not_found';
      throw err;
    }
    await records.del(LOG_RECORD_TYPE, id);
  }

  // moveLogs re-dates existing rows without touching anything else (med-don1).
  // Not update() per row: update() is a full replacement (a partial body zeroes
  // macros). No product write: a move is not a use (med-5jq.2). Validates everything before the
  // first write so a bad id moves nothing.
  async function moveLogs(ids, eatenAt) {
    const uniqueIds = [...new Set(Array.isArray(ids) ? ids : [])];
    if (!uniqueIds.length) throw invalidRequest('no log IDs provided');
    const iso = resolveEatenAt(eatenAt, null);
    if (!iso) throw invalidRequest('eaten_at must be a valid timestamp');
    const all = await records.list(LOG_RECORD_TYPE);
    const byId = new Map(all.filter((r) => !r.deleted).map((r) => [r.recordId, r]));
    const missingIdx = uniqueIds.findIndex((id) => !byId.has(id));
    if (missingIdx !== -1) {
      const missing = uniqueIds[missingIdx];
      const err = new Error(`food log not found: ${missing}`);
      err.code = 'not_found';
      throw err;
    }
    const products = await productsIndex();
    const out = [];
    for (const id of uniqueIds) {
      const record = { ...byId.get(id), eaten_at: iso, clientTs: now() };
      await records.put(LOG_RECORD_TYPE, record);
      out.push(toLogResponse(record, isMealFor(record, products)));
    }
    return out;
  }

  // dayWindow resolves [start, endExclusive) for `days` calendar days ending
  // on `date`'s local day, mirroring ListLogs/GetStats's DST-safe midnight
  // math (repo.go:509/595). `date` may be a ms epoch, Date, or "YYYY-MM-DD"
  // string (parsed as local midnight in `timeZone`); omitted means "now".
  function dayWindow(date, days) {
    let endMs;
    if (date === undefined || date === null) {
      endMs = now();
    } else if (date instanceof Date) {
      endMs = date.getTime();
    } else if (typeof date === 'number') {
      endMs = date;
    } else {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
      if (m) {
        const utcMidnight = Date.UTC(+m[1], +m[2] - 1, +m[3]);
        endMs = utcMidnight - offsetMsAt(utcMidnight, timeZone);
      } else {
        endMs = Date.parse(date);
      }
    }
    const dayStart = dayStartMs(endMs, timeZone);
    // Snap each edge back through dayStartMs so DST transitions inside the range
    // don't shift a boundary by the offset delta — mirrors Go's AddDate calendar
    // math (repo.go:509/595) rather than raw fixed-86.4Ms hops. The +DAY_MS/2
    // buffer absorbs the DST drift (≤2h) so the floor always lands on the
    // intended local midnight.
    const endExclusive = dayStartMs(dayStart + DAY_MS + DAY_MS / 2, timeZone);
    const start = dayStartMs(dayStart - (days - 1) * DAY_MS + DAY_MS / 2, timeZone);
    return { start, endExclusive };
  }

  // listGrouped mirrors handleGetFoodLogs (food_handlers.go:431).
  async function listGrouped({ date, days = 1 } = {}) {
    const { start, endExclusive } = dayWindow(date, days);
    const all = await records.list(LOG_RECORD_TYPE);
    const products = await productsIndex();
    const logs = all
      .filter((r) => !r.deleted)
      .filter((r) => {
        const ms = logInstantMs(r);
        return ms >= start && ms < endExclusive;
      })
      .sort((a, b) => logInstantMs(a) - logInstantMs(b));

    const responses = [];
    for (const record of logs) {
      responses.push(toLogResponse(record, isMealFor(record, products)));
    }
    const flagged = await incompleteDays();
    return groupFoodLogs(responses, days > 1, timeZone).map((g) => ({
      ...g,
      incomplete: flagged.has(localDateKey(Date.parse(g.logs[0].eaten_at), timeZone)),
    }));
  }

  // stats sums the window's logs, always skipping days flagged "tracking
  // incomplete" (a half-logged day is not a low-calorie one). days_logged =
  // window days minus flagged days: an unflagged day with no logs counts as a
  // logged 0-kcal day (owner decision, med-av1h), so averages divide by it.
  async function stats({ date, days = 7 } = {}) {
    const { start, endExclusive } = dayWindow(date, days);
    const all = await records.list(LOG_RECORD_TYPE);
    const flagged = await incompleteDays({ date, days });
    const result = { calories: 0, carbs: 0, protein: 0, fat: 0 };
    for (const r of all) {
      if (r.deleted) continue;
      const ms = logInstantMs(r);
      // NaN (no usable instant) is dropped, matching listGrouped.
      if (Number.isNaN(ms) || ms < start || ms >= endExclusive) continue;
      if (flagged.has(localDateKey(ms, timeZone))) continue;
      result.calories += r.calories;
      result.carbs += r.carbs;
      result.protein += r.protein;
      result.fat += r.fat;
    }
    return {
      ...result,
      days,
      days_logged: days - flagged.size,
      days_excluded: flagged.size,
      excluded_days: [...flagged].sort(),
    };
  }

  // setDayIncomplete flags/unflags one local day. Unflag writes
  // incomplete:false rather than deleting, so the latest toggle wins LWW.
  async function setDayIncomplete(date, incomplete) {
    if (!isDateKey(date)) throw invalidRequest('date must be YYYY-MM-DD');
    if (typeof incomplete !== 'boolean') throw invalidRequest('incomplete must be a boolean');
    await records.put(DAY_STATUS_RECORD_TYPE, {
      recordId: `${DAY_STATUS_RECORD_TYPE}:${date}`,
      clientTs: now(),
      deleted: false,
      date,
      incomplete,
    });
    return { date, incomplete };
  }

  // incompleteDays returns the flagged local days as a Set of 'YYYY-MM-DD':
  // all of them with no args, else within { from, to } (inclusive) or the
  // { date, days } window listGrouped/stats use.
  async function incompleteDays({ from, to, date, days } = {}) {
    if (days !== undefined || date !== undefined) {
      const w = dayWindow(date, days || 1);
      from = localDateKey(w.start, timeZone);
      to = localDateKey(w.endExclusive - 1, timeZone);
    }
    const out = new Set();
    for (const r of await records.list(DAY_STATUS_RECORD_TYPE)) {
      if (!isFlaggedIncomplete(r)) continue;
      if ((from && r.date < from) || (to && r.date > to)) continue;
      out.add(r.date);
    }
    return out;
  }

  // dayStatuses backs GET /api/food/days: one { date, incomplete } per local
  // day in the window, ascending — empty days included.
  async function dayStatuses({ date, days = 1 } = {}) {
    const { start, endExclusive } = dayWindow(date, days);
    const flagged = await incompleteDays({ date, days });
    // Days before the first food log ever (or with no logs at all) predate
    // tracking, so they carry before_first_log and the UI never nudges them.
    let first = Infinity;
    for (const r of await records.list(LOG_RECORD_TYPE)) {
      const ms = r.deleted ? NaN : logInstantMs(r);
      if (ms < first) first = ms;
    }
    const firstKey = first === Infinity ? '' : localDateKey(first, timeZone);
    const out = [];
    for (let ms = start; ms < endExclusive; ms = dayStartMs(ms + DAY_MS + DAY_MS / 2, timeZone)) {
      const key = localDateKey(ms, timeZone);
      const row = { date: key, incomplete: flagged.has(key) };
      if (!firstKey || key < firstKey) row.before_first_log = true;
      out.push(row);
    }
    return out;
  }

  // listProducts mirrors ListProducts (repo.go:242): is_meal filter, `q`
  // substring match, limit/offset, three sort modes.
  // matchName: what a bare-name create would link to, without writing — the
  // AI review shows the name an item will be logged under (med-5jq.9).
  async function matchName(name, opts) {
    const { product, matched } = resolveProduct(name, await records.list(PRODUCT_RECORD_TYPE), opts);
    return product ? { name: product.name, product_id: product.recordId, matched, is_meal: !!product.is_meal } : null;
  }

  // stapleOffer (med-5jq.7, kit FC1): the user's own generic product a scanned
  // food-DB row could be logged as, without writing. Only for an unbranded
  // staple (its offDisplayName is a STAPLES food) that resolves by name or
  // alias (never typo) to exactly one barcode-less product (Archie, Iris 15387: two leave it to the user), and
  // only when logging the row as scanned would not link there anyway.
  async function stapleOffer(rawName, barcode) {
    const name = offDisplayName(rawName);
    if (!isStaple(name)) return null;
    const all = await records.list(PRODUCT_RECORD_TYPE);
    if (resolveProduct(rawName, all, { barcode }).product) return null;
    const free = all.filter((p) => !p.deleted && p.name && !p.is_meal && !String(p.barcode || '').trim());
    // No typo tier: the offer is preselected and "Your food" learns an alias,
    // and a typo guess never learns one (Archie 15700; Butter → Batter).
    const { product } = resolveProduct(name, free, { typo: false });
    if (!product) return null;
    const key = foodKey(name);
    const same = free.filter((p) => foodKey(p.name) === key || (Array.isArray(p.aliases) && p.aliases.includes(key)));
    // With its portions (med-8npm.2): "Your food" is the preselected pick.
    return same.length > 1 ? null : (await withPortions([toProductResponse(product)]))[0];
  }

  async function listProducts({ isMeal, q, offset = 0, limit = 100, sort } = {}) {
    const all = await records.list(PRODUCT_RECORD_TYPE);
    let filtered = all.filter((p) => !p.deleted);
    if (isMeal !== undefined && isMeal !== null) filtered = filtered.filter((p) => !!p.is_meal === isMeal);
    if (q) {
      const needle = q.toLowerCase();
      filtered = filtered.filter((p) => p.name.toLowerCase().includes(needle));
    }

    const total = filtered.length;
    const sorted = filtered.slice().sort((a, b) => {
      if (sort === 'last_used') return Date.parse(b.last_used_at) - Date.parse(a.last_used_at);
      if (sort === 'name') return a.name.localeCompare(b.name);
      if (b.usage_count !== a.usage_count) return b.usage_count - a.usage_count;
      return Date.parse(b.last_used_at) - Date.parse(a.last_used_at);
    });

    const page = limit > 0 ? sorted.slice(offset, offset + limit) : sorted.slice(offset);
    return { products: page.map(toProductResponse), total };
  }

  async function updateProduct(id, input) {
    if (!input.name) throw invalidRequest('Name is required');
    if ((input.carbs_100g || 0) < 0 || (input.protein_100g || 0) < 0 ||
        (input.fat_100g || 0) < 0 || (input.energy_kcal_100g || 0) < 0) {
      throw invalidRequest('Nutritional values cannot be negative');
    }
    const all = await records.list(PRODUCT_RECORD_TYPE);
    const existing = all.find((p) => !p.deleted && p.recordId === id);
    if (!existing) {
      const err = new Error('product not found');
      err.code = 'not_found';
      throw err;
    }
    const record = {
      ...existing,
      clientTs: now(),
      name: input.name,
      name_key: foodKey(input.name), // aliases stay (spread)
      barcode: input.barcode || null,
      carbs_100g: input.carbs_100g || 0,
      protein_100g: input.protein_100g || 0,
      fat_100g: input.fat_100g || 0,
      energy_kcal_100g: input.energy_kcal_100g || 0,
      is_meal: !!input.is_meal,
      total_weight_g: input.total_weight_g || 0,
    };
    await records.put(PRODUCT_RECORD_TYPE, record);
    return toProductResponse(record);
  }

  async function removeProduct(id) {
    const all = await records.list(PRODUCT_RECORD_TYPE);
    if (!all.some((p) => !p.deleted && p.recordId === id)) {
      const err = new Error('product not found');
      err.code = 'not_found';
      throw err;
    }
    await records.del(PRODUCT_RECORD_TYPE, id);
  }

  // createMealFromLogs mirrors CreateMealFromLogs (repo.go:349): sums the
  // given logs' totals into a new is_meal product with per-100g macros.
  async function createMealFromLogs(name, logIds) {
    if (!logIds.length) {
      const err = new Error('no log IDs provided');
      err.code = 'invalid_request';
      throw err;
    }
    const uniqueIds = [...new Set(logIds)];
    const all = await records.list(LOG_RECORD_TYPE);
    const byId = new Map(all.filter((r) => !r.deleted).map((r) => [r.recordId, r]));

    let totalWeight = 0;
    let totalCarbs = 0;
    let totalProtein = 0;
    let totalFat = 0;
    let totalCalories = 0;
    let count = 0;
    for (const id of uniqueIds) {
      const log = byId.get(id);
      if (!log) continue;
      totalWeight += log.weight;
      totalCarbs += log.carbs;
      totalProtein += log.protein;
      totalFat += log.fat;
      totalCalories += log.calories;
      count++;
    }

    if (count === 0) {
      const err = new Error('no valid food logs found for the given IDs');
      err.code = 'invalid_request';
      throw err;
    }
    if (count !== uniqueIds.length) {
      const err = new Error('could not find all requested food logs; some may be deleted');
      err.code = 'invalid_request';
      throw err;
    }
    if (totalWeight <= 0) {
      const err = new Error('total weight must be greater than 0');
      err.code = 'invalid_request';
      throw err;
    }

    // Saving a meal is the user defining that product, so an existing
    // same-name product takes the meal's summed definition; a 0 sum keeps the
    // existing value (the old upsert's COALESCE, unchanged).
    const mult = 100 / totalWeight;
    const meal = {
      carbs_100g: totalCarbs * mult,
      protein_100g: totalProtein * mult,
      fat_100g: totalFat * mult,
      energy_kcal_100g: totalCalories * mult,
      is_meal: true,
      total_weight_g: totalWeight,
    };
    const existing = await findProduct(name);
    const coalesce = (cur) => ({
      ...meal,
      carbs_100g: meal.carbs_100g || cur.carbs_100g,
      protein_100g: meal.protein_100g || cur.protein_100g,
      fat_100g: meal.fat_100g || cur.fat_100g,
      energy_kcal_100g: meal.energy_kcal_100g || cur.energy_kcal_100g,
    });
    const product = (existing && await touchProduct(existing, coalesce)) || await createProduct({ name, ...meal });
    return toProductResponse(product);
  }

  // search returns the matches below, each with its `portions` (med-8npm.1):
  // the starting portion and three chips the add sheet renders. One read of
  // the food logs per call; no write.
  async function search(q, opts) {
    return withPortions(await searchProducts(q, opts));
  }

  // withPortions annotates product responses with their `portions`.
  async function withPortions(results) {
    if (!results.length) return results;
    const byProduct = new Map();
    const logs = (await records.list(LOG_RECORD_TYPE))
      .filter((r) => !r.deleted && r.weight > 0 && r.product_id)
      .sort((a, b) => logInstantMs(b) - logInstantMs(a));
    for (const r of logs) {
      if (!byProduct.has(r.product_id)) byProduct.set(r.product_id, []);
      byProduct.get(r.product_id).push(r.weight);
    }
    // A food-DB hit has no id: read the product a "+" on it would log onto
    // (create()'s resolveProduct), so the shown start and the write agree.
    let products;
    const out = [];
    for (const p of results) {
      let productId = p.id;
      if (!productId) {
        products ??= await records.list(PRODUCT_RECORD_TYPE);
        productId = resolveProduct(p.name, products, { barcode: p.barcode }).product?.recordId;
      }
      out.push({
        ...p,
        portions: portionsFor({
          product: p,
          history: byProduct.get(productId) || [],
          packG: p.id ? null : packSizeG(p.name),
          typicalG: typicalServingG(p.name),
        }),
      });
    }
    return out;
  }

  // searchProducts mirrors handleSearchFoodProducts (food_handlers.go:946): local
  // products always searched; `remote` additionally merges the injected
  // foodDb port (Task 5 supplies the real browser implementation).
  async function searchProducts(q, { remote = false } = {}) {
    const query = (q || '').trim();
    if (query.length < 2) return [];

    const all = await records.list(PRODUCT_RECORD_TYPE);
    const needle = query.toLowerCase();
    // The match key too (med-5jq.3): "boiled eggs" finds "Boiled egg", and a
    // learnt alias finds its product.
    const keyNeedle = foodKey(query);
    const byKey = (p) => !!keyNeedle && (foodKey(p.name).includes(keyNeedle)
      || (Array.isArray(p.aliases) && p.aliases.some((a) => String(a).includes(keyNeedle))));
    const local = all
      .filter((p) => !p.deleted)
      .filter((p) => p.name.toLowerCase().includes(needle) || (p.barcode || '').toLowerCase().includes(needle) || byKey(p))
      .sort((a, b) => {
        if (!!b.is_meal !== !!a.is_meal) return (b.is_meal ? 1 : 0) - (a.is_meal ? 1 : 0);
        if (b.usage_count !== a.usage_count) return b.usage_count - a.usage_count;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 50)
      .map(toProductResponse);

    if (!remote || !foodDb) return local;

    // Local-first barcode (med-e0r): an exact code match is the user's own
    // product — already the authoritative answer, and mergeProducts would
    // dedup the remote hit away anyway. Skip the round-trip so a scanned code
    // resolves instantly and offline instead of waiting out a 10s fetch
    // timeout.
    if (isBarcodeQuery(query) && local.some((p) => (p.barcode || '').trim() === query)) return local;

    let apiProducts = [];
    try {
      apiProducts = await foodDb.search(query);
    } catch {
      return local;
    }
    // A barcode hit is the one product the user scanned: show it as-is.
    if (!isBarcodeQuery(query)) apiProducts = cleanRemoteProducts(apiProducts, query);
    if (!apiProducts.length) return local;
    return mergeProducts(local, apiProducts);
  }

  return {
    create,
    update,
    remove,
    moveLogs,
    listGrouped,
    stats,
    setDayIncomplete,
    incompleteDays,
    dayStatuses,
    listProducts,
    matchName,
    stapleOffer,
    updateProduct,
    removeProduct,
    createMealFromLogs,
    search,
  };
}
