// Browser-side responder for the MCP blind relay (Tier 1 PoC,
// docs/cloud-mode.md "MCP"; wire contract in internal/mcpshim/frame.go).
// Connects to /api/mcp/relay/device, decrypts each inbound frame, dispatches
// mcp_help/mcp_call through the same apishim router the cloud UI calls (so MCP
// and the UI share one map from HTTP route to web/domain/ module), encrypts the
// response, and reconnects with backoff while the tab lives. Wired from the
// unlocked boot path (cloud-boot.js), never from web/static — zero bot-mode
// surface.
//
// The router is injected, never imported: apishim.js imports createDispatcher
// for its in-tab voice dispatcher, so importing it back here would close a
// module cycle, and the injection is what lets the dispatcher be exercised
// without a window.

import { openMCPFrame, sealMCPFrame, utf8 } from './crypto.js';
import { openDb } from './localdb.js';
import { CATALOG as GENERATED } from './mcp-catalog.generated.js';
import { CLOUD_EXTRA, CLOUD_EXTRA_PARAMS } from './mcp-catalog.cloud-extra.js';
import { offsetMsAt } from '../../domain/bp.js';
import { localWallToUtcMs, wallWithOffset } from '../../domain/medschedule.js';

// The generated catalog is produced from internal/mcp/registry by
// cmd/genmcpcatalog (regenerate with `go run ./cmd/genmcpcatalog`) and is
// drift-guarded — never hand-edit it. Cloud-only ops with no Go counterpart
// live in mcp-catalog.cloud-extra.js and are merged in here, so they surface on
// every catalog consumer at once (mcp_help, mcp_call, the voice dispatcher, the
// relay responder, and the tests) without touching the generated file.
// CLOUD_EXTRA_PARAMS adds params the cloud router implements but the shared Go
// registry must not claim, because the legacy bot handlers ignore them (see
// mcp-catalog.cloud-extra.js). Applied as a copy: GENERATED is the drift-guarded
// generated module and must never be mutated in place.
function withCloudParams(op) {
  const extra = CLOUD_EXTRA_PARAMS[op.id];
  if (!extra) return op;
  const schema = op.params_schema || { type: 'object', properties: {} };
  return {
    ...op,
    params_schema: {
      ...schema,
      properties: { ...(schema.properties || {}), ...extra },
    },
  };
}

// How to pass a time the person says (bd med-ls9g; normalizeRelativeDates reads
// it): in every mcp_help answer, and added to every time field here, once, for
// the generated ops and the cloud ones. No "YYYY-MM-DD" in it: isDateOnly reads
// descriptions.
const LOCAL_TIME_HINT = 'Pass a clock time the user says as said, without Z or offset: "today 12:00", "yesterday 23:30" '
  + 'or "2026-12-24T12:00". The app applies their time zone; never convert it yourself. Only a time you work out '
  + 'from current_time ("an hour ago") keeps the offset or Z that current_time has.';
// In every mcp_help answer. The app counts the time since a dose (AGO_FIELDS): a
// model gives 13 hours for 20:05+02:00 to 09:05+01:00.
const TIME_PASSED_HINT = 'To say how long ago a dose was, give its taken_ago, last_taken_ago or takenAgo as it is; never work it out '
  + 'from two clock times. It was counted at the counted_at of that answer: if the user asks again later, call again '
  + 'instead of adding the minutes. For any other time, count with the offsets: they differ across a clock change.';

// A medicine's start and end hold a day as well as a moment: the edit form reads
// their date part, the dose plan the instant. medications.js stores a bare day
// as its first minute, or as an end its last. Every other time field is a moment.
const COURSE_HINTS = {
  start_date: 'Pass the first day as said, without Z or offset: "2026-12-31T00:00".',
  end_date: 'Pass the last day with its end, without Z or offset: "2026-12-31T23:59". A bare day runs through the end of that day.',
};
const timeHint = (name) => COURSE_HINTS[name] || LOCAL_TIME_HINT;
const DATE_TIME_KEYWORDS = ['rfc3339', 'iso8601', 'iso 8601', 'timestamp'];

function withLocalTimeHint(schema) {
  if (!schema || !schema.properties) return schema;
  const properties = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (prop.items) properties[name] = { ...prop, items: withLocalTimeHint(prop.items) };
    else if (isDateField(name, prop) && !isDateOnly(prop)) {
      properties[name] = { ...prop, description: `${prop.description ? `${prop.description.replace(/\.$/, '')}. ` : ''}${timeHint(name)}` };
    } else properties[name] = prop;
  }
  return { ...schema, properties };
}

export const CATALOG = [...GENERATED.map(withCloudParams), ...CLOUD_EXTRA].map((op) => ({
  ...op,
  ...(op.params_schema ? { params_schema: withLocalTimeHint(op.params_schema) } : {}),
  ...(op.body_schema ? { body_schema: withLocalTimeHint(op.body_schema) } : {}),
}));

const decoder = new TextDecoder();

export const USAGE_PROTOCOL = 'Decision rule: (1) Discover — call mcp_help with no args (or topic=/query=) for the '
  + 'terse catalog, then drill in with operation_id=/operation_ids=[...] for full schemas. The catalog is too large '
  + 'to return in full; only an id drill-in returns schemas. (2) Run exactly ONE operation per call with '
  + 'mcp_call({operation_id, params, path_params, body}). There is no mcp_execute in cloud mode: cloud mode runs no server-side domain or script '
  + 'runtime — chain mcp_call instead. Two composite analyses (health.analyze_cardiovascular, '
  + 'health.analyze_fitness) aggregate multi-row health data in one mcp_call as a shortcut for that chaining. Every call is answered by '
  + 'your unlocked Med Tracker browser tab over an end-to-end encrypted channel; the relay server sees only frame '
  + 'sizes and timing (a hosted remote connector, if you enabled one, does see MCP request and response plaintext '
  + 'in transit between you and the relay — that is what enabling it consents to). If no device is unlocked and online, mcp_call returns an '
  + "actionable error instead of hanging. For relative dates ('today', 'now', 'yesterday', 'last N days') use this "
  + "response's current_time as the real clock — never guess the date or year.";

// currentTimeHint mirrors the removed bot-mode helper of the same name: a
// tool-only agent has no other clock, and the wired writes take an explicit
// timestamp (health.bp.create/health.weight.create require measured_at), so an
// unstamped response invites a guessed year. In the person's own zone, like every
// time in an answer: beside 00:10+01:00, a clock in UTC gets the time passed
// counted an hour short (bd med-detv).
function currentTimeHint(nowMs, timeZone) {
  const d = new Date(nowMs);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'long', timeZone });
  return `${localMoment(d.toISOString().replace(/\.\d{3}Z$/, 'Z'), timeZone)} (${weekday})`;
}

// Prototype-free so a caller-supplied id like "toString"/"constructor" misses
// (→ the unknown-op path) instead of resolving an inherited prototype member.
const BY_ID = CATALOG.reduce((m, op) => { m[op.id] = op; return m; }, Object.create(null));
const TOPICS = [...new Set(CATALOG.map((op) => op.topic))].sort();

// Ported from bot mode's Levenshtein helper (removed with the Go MCP server).
// O(n·m) per entry, run once per catalog entry on an unknown op — a rare,
// already-failing path.
function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// suggestOperations implements did-you-mean for unknown ops
// (substring match first, Levenshtein ≤3 fallback, top 3). The query itself is
// never a candidate: unlike bot mode, cloud mode's catalog is wider than its
// dispatch table, so an id that fails to dispatch may still be catalogued, and
// "did you mean: <the id you just called>?" would loop the calling agent.
export function suggestOperations(opID) {
  const query = String(opID || '').toLowerCase();
  if (!query) return [];
  const candidates = CATALOG.filter((op) => op.id.toLowerCase() !== query);
  const substring = candidates.filter((op) => op.id.includes(query) || query.includes(op.id)).map((op) => op.id);
  if (substring.length > 0) return substring.slice(0, 3);
  return candidates
    .map((op) => ({ id: op.id, dist: levenshtein(query, op.id.toLowerCase()) }))
    .filter((s) => s.dist <= 3)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 3)
    .map((s) => s.id);
}

// compactEntry is the terse projection returned by every mcp_help variant
// except an explicit id drill-in. `required` is baked into the generated
// catalog by cmd/genmcpcatalog, so a write is formable straight from here.
function compactEntry(op) {
  const e = {
    id: op.id, topic: op.topic, method: op.method, risk: op.risk, description: op.description,
  };
  if (op.required && op.required.length) e.required = op.required;
  return e;
}

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

// Ported from registry.searchStopwords / searchTokens / Registry.Search's
// fallback. Cloud mcp_help must answer natural multi-word queries ("first
// workout group exercises") the same way bot mode does — a zero-result
// dead-end is what makes weaker agents give up instead of drilling in.
const SEARCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'what', 'that', 'with', 'your', 'you',
  'how', 'can', 'from', 'this', 'all', 'any', 'give', 'show', 'tell', 'does',
]);

function searchTokens(q) {
  return [...new Set(q.match(/[a-z0-9]+/g) || [])]
    .filter((tok) => tok.length >= 3 && !SEARCH_STOPWORDS.has(tok));
}

// searchCatalog mirrors registry.Search: whole-phrase substring across
// id/description/topic/response_summary first; only when that matches nothing,
// an OR-match over tokens ranked by distinct hits. A 2+ token query must hit at
// least 2 tokens on the same op so one common word can't drag in the catalog.
function searchCatalog(query) {
  const phrase = CATALOG.filter((op) => [op.id, op.description, op.topic, op.response_summary]
    .some((field) => lower(field).includes(query)));
  if (phrase.length > 0) return phrase.sort((a, b) => (a.id < b.id ? -1 : 1));

  const tokens = searchTokens(query);
  if (tokens.length === 0) return [];
  const minScore = tokens.length >= 2 ? 2 : 1;
  return CATALOG
    .map((op) => {
      const hay = lower(`${op.id} ${op.topic} ${op.description} ${op.response_summary || ''}`);
      return { op, score: tokens.filter((tok) => hay.includes(tok)).length };
    })
    .filter((s) => s.score >= minScore)
    .sort((a, b) => (b.score - a.score) || (a.op.id < b.op.id ? -1 : 1))
    .map((s) => s.op);
}

// An id drill-in is the only mcp_help variant that returns full schemas, and
// its size is caller-controlled — the whole catalog as full entries is ~83 KB.
// This budget sits well under MAX_FRAME_BYTES and is not about the wire:
// dumping every nested schema at once floods the calling agent's context for no
// gain, and it can ask for more ids in a follow-up. Budget by serialized size
// (not a count — entry sizes vary ~4x), leaving headroom for the envelope.
const HELP_ENTRY_BUDGET_BYTES = 48 * 1024;

// takeWithinBudget returns the longest prefix of ids whose entries fit the
// budget, plus the ids that were dropped. At least one entry is always
// returned, so a single oversized op still answers rather than returning empty.
function takeWithinBudget(ids) {
  const kept = [];
  let bytes = 0;
  for (const id of ids) {
    const size = utf8(JSON.stringify(BY_ID[id])).length;
    if (kept.length > 0 && bytes + size > HELP_ENTRY_BUDGET_BYTES) break;
    bytes += size;
    kept.push(id);
  }
  return { kept, dropped: ids.slice(kept.length) };
}

// buildHelp applies mcp_help precedence: ids > query > topic >
// full catalog. Only an id drill-in returns full entries (budgeted — see
// HELP_ENTRY_BUDGET_BYTES). Query matches stay compact deliberately: full
// nested schemas on a query response make weaker models emit an empty turn.
function buildHelp(params) {
  const p = params || {};
  const requested = [p.operation_id, ...(Array.isArray(p.operation_ids) ? p.operation_ids : [])]
    .map(lower)
    .filter(Boolean);

  if (requested.length > 0) {
    const found = requested.filter((id) => BY_ID[id]);
    const missing = requested.filter((id) => !BY_ID[id]);
    if (found.length === 0) {
      return {
        count: 0,
        topics: TOPICS,
        next_step: `Operation "${missing.join(', ')}" not found. Pick a topic (e.g. 'workouts') or call mcp_help with no args for the full catalog.`,
      };
    }
    const { kept, dropped } = takeWithinBudget(found);
    let note = `Showing full details for ${kept.length} operation(s).`;
    if (missing.length > 0) note += ` Not found: ${missing.join(', ')}.`;
    if (dropped.length > 0) {
      note += ` Omitted ${dropped.length} operation(s) to stay under the relay's frame limit`
        + ` — request them in a follow-up mcp_help call: ${dropped.join(', ')}.`;
    }
    return {
      operations: kept.map((id) => BY_ID[id]),
      count: kept.length,
      note,
      next_step: 'Review the operation details, then run one with mcp_call({operation_id, params, path_params, body}).',
    };
  }

  const query = lower(p.query);
  if (query) {
    const matches = searchCatalog(query);
    if (matches.length === 0) {
      return {
        count: 0,
        topics: TOPICS,
        note: `No operations matched query "${query}".`,
        next_step: 'Try a broader keyword, browse a topic from the list below, or omit all filters for the full catalog.',
      };
    }
    return {
      compact_operations: matches.map(compactEntry),
      count: matches.length,
      note: `Showing ${matches.length} match(es) for query "${query}". These are OPERATIONS you can run, not the data itself — re-running the same search makes no progress.`,
      next_step: `Matches are operations, not data. Run one with mcp_call({operation_id: "${matches[0].id}", params: {…}}) — or whichever id above fits the request; writes need mode "write" and an intent. For a field's exact type call mcp_help({operation_id: "${matches[0].id}"}).`,
    };
  }

  const topic = lower(p.topic);
  if (topic && topic !== 'all') {
    const ops = CATALOG.filter((op) => op.topic === topic);
    if (ops.length === 0) {
      return { count: 0, topics: TOPICS, next_step: `Topic "${topic}" not found. Try one of the topics listed below.` };
    }
    return {
      compact_operations: ops.map(compactEntry),
      count: ops.length,
      note: `Showing ${ops.length} operation(s) for topic "${topic}" (id · method · risk · description, plus required input fields). Drill in with operation_id for full schemas.`,
      next_step: `Explore the operations for topic "${topic}", then act with mcp_call.`,
    };
  }

  return {
    compact_operations: CATALOG.map(compactEntry),
    count: CATALOG.length,
    topics: TOPICS,
    usage_protocol: USAGE_PROTOCOL,
    note: 'The full operation catalog is shown below in terse form (id, topic, method, risk, description, required). Drill in with topic="workouts" or operation_id="workouts.groups.list" for params/body schemas, or pass query="blood pressure" to keyword-search.',
    next_step: "Pick a topic, look up an operation by ID, or pass query='blood pressure' to keyword-search.",
  };
}

class MCPError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Mode constants, mirroring the removed bot-mode proxy's ModeReadOnly/ModeWrite.
export const MODE_READ_ONLY = 'read_only';
export const MODE_WRITE = 'write';

const PATH_PLACEHOLDER = /\{([^{}]+)\}/g;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// substitutePath ports registry.SubstitutePath (internal/mcp/registry/
// registry.go:571): fill the op's `{name}` slots from the caller's path_params,
// allowlisted by the catalog's path_params, values percent-encoded so a value
// like "1/../2" cannot escape its segment. A slot with no value is an error, so
// no path can be dispatched with an "undefined" segment.
//
// The resolved path is the endpoint the dispatcher hands to the apishim router.
export function substitutePath(op, pathParams) {
  const allowed = op.path_params || [];
  const values = pathParams || {};
  for (const name of Object.keys(values)) {
    if (!allowed.includes(name)) {
      throw new MCPError(-32602, `unknown path_param "${name}" for operation "${op.id}"`
        + ` — allowed: ${allowed.length ? allowed.join(', ') : 'none'}`);
    }
  }
  return String(op.path || '').replace(PATH_PLACEHOLDER, (_, name) => {
    if (!has(values, name) || values[name] === '' || values[name] == null) {
      throw new MCPError(-32602, `missing path_param "${name}" for operation "${op.id}"`);
    }
    return encodeURIComponent(String(values[name]));
  });
}

// --- Warn-only input validation (port of registry.ValidateInput) ---------
// internal/mcp/registry/validate.go:64. It never blocks: a missing or mistyped
// field produces a warning, unknown/extra fields are ignored, and an unparseable
// value stays lenient. Wording matches the Go warnings so an agent sees the same
// guidance on both surfaces.

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function jsonTypeOf(v) {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean': return 'boolean';
    case 'number': return Number.isInteger(v) ? 'integer' : 'number';
    case 'string': return 'string';
    case 'object': return Array.isArray(v) ? 'array' : 'object';
    default: return '';
  }
}

// A whole number ("integer") satisfies an expected "number", per validate.go:188.
function typeMatches(actual, expected) {
  return expected.some((e) => e === actual || (e === 'number' && actual === 'integer'));
}

function checkObject(prefix, schema, obj) {
  const warnings = [];
  for (const req of schema.required || []) {
    if (!has(obj, req)) warnings.push(`${prefix}.${req}: required field missing`);
  }
  for (const name of Object.keys(obj).sort()) {
    const prop = (schema.properties || {})[name];
    if (!prop) continue; // ignore unknown/extra fields
    const expected = [].concat(prop.type || []);
    if (expected.length === 0) continue;
    const actual = jsonTypeOf(obj[name]);
    if (!actual) continue;
    if (!typeMatches(actual, expected)) {
      warnings.push(`${prefix}.${name}: expected ${expected.join(' or ')}, got ${actual}`);
    }
  }
  return warnings;
}

// Takes the merged `params` + `body` object cloud mode dispatches (see
// mergeInput), checking it against whichever schemas the op declares so each
// warning stays labelled with the field's real source. The catalog's
// precomputed `required` is the union of the two schemas' own `required` lists
// (catalogjs.go:88), so checking the schemas covers it. A non-object input
// can't be field-checked; an empty object stands in (validate.go:84).
export function validateInput(op, input) {
  if (!op) return [];
  const obj = isPlainObject(input) ? input : {};
  const warnings = [];
  if (op.params_schema) warnings.push(...checkObject('params', op.params_schema, obj));
  if (op.body_schema) warnings.push(...checkObject('body', op.body_schema, obj));
  return warnings;
}

// requiredMissing ports registry.RequiredMissing (validate.go:100): the labels
// of required-but-absent fields (e.g. "body.eaten_at", "params.id"), checking
// the merged input against both schemas' `required` lists. Unlike validateInput
// it reports ONLY missing-required, so a write op can BLOCK on it while type
// mismatches stay warn-only. Returns [] when the op is nil, has no schemas, or
// nothing is missing.
function missingRequired(prefix, schema, obj) {
  return (schema.required || [])
    .filter((req) => !has(obj, req))
    .map((req) => `${prefix}.${req}`);
}

export function requiredMissing(op, input) {
  if (!op) return [];
  const obj = isPlainObject(input) ? input : {};
  const missing = [];
  if (op.params_schema) missing.push(...missingRequired('params', op.params_schema, obj));
  if (op.body_schema) missing.push(...missingRequired('body', op.body_schema, obj));
  return missing;
}

// The two input channels merge before normalization and validation: agents in
// the wild put a write payload in `params` as often as in `body`, and the
// catalog's precomputed `required` spans both schemas. splitInput puts each
// field back on the channel the router expects.
const mergeInput = (params, body) => ({
  ...(isPlainObject(params) ? params : {}),
  ...(isPlainObject(body) ? body : {}),
});

// splitInput routes each merged field to the querystring or the request body
// using the catalog's own schemas as the authority, so an agent that misplaces
// a field still dispatches correctly. GET/DELETE carry no body, so everything
// goes to the querystring; otherwise a field the body schema declares goes to
// the body, one the params schema declares goes to the querystring, and an
// undeclared field defaults to the body (a write's payload is the likelier
// home for an extra field than its querystring).
function splitInput(op, input) {
  const takesBody = op.method !== 'GET' && op.method !== 'DELETE';
  if (!takesBody) return { query: input, body: null };
  const paramProps = (op.params_schema && op.params_schema.properties) || {};
  const bodyProps = (op.body_schema && op.body_schema.properties) || {};
  const query = {};
  const body = {};
  for (const name of Object.keys(input)) {
    if (!has(bodyProps, name) && has(paramProps, name)) query[name] = input[name];
    else body[name] = input[name];
  }
  return { query, body };
}

// serializeQuery encodes `params` for the router's parseQuery, which reads them
// back with URLSearchParams. Scalars encode as themselves; an array repeats its
// key (`tags=a&tags=b`, readable via params.getAll); an object encodes as JSON,
// which is the only lossless option a flat querystring affords. null/undefined
// are omitted rather than encoded as the strings "null"/"undefined".
const queryScalar = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));

function serializeQuery(obj) {
  const qs = new URLSearchParams();
  for (const name of Object.keys(obj)) {
    const value = obj[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((item) => qs.append(name, queryScalar(item)));
    else qs.append(name, queryScalar(value));
  }
  return qs.toString();
}

// --- Relative-date repair (port of registry.NormalizeCallInput step 2/3) ---
// internal/mcp/registry/normalize_input.go:18. A tool-only agent has no clock
// and writes the literal string "today"/"now" into a timestamp field. Bot mode
// resolves it before the call leaves the MCP layer; without the same repair the
// cloud domain modules store the token verbatim, and since `Date.parse("now")`
// is NaN the record is then invisible to every list and sorts unpredictably —
// a silent write corruption, not a 400. Warn-only and never blocking, like Go.
//
// Cloud merges params+body into one object, so the two schemas' properties are
// checked as a union. The misplaced-body-field repair (step 1) is unnecessary
// here for the same reason.
// Prototype-free: a date field whose value is the literal "constructor" /
// "valueOf" would otherwise resolve to an inherited function, slip past the
// `undefined` guard, and blow up `new Date(NaN).toISOString()` — turning a
// warn-only repair into a -32603. Go's map lookup just misses.
const RELATIVE_DATE_DAYS = Object.assign(Object.create(null), {
  now: 0, today: 0, yesterday: -1, tomorrow: 1,
});
const DAY_MS = 24 * 60 * 60 * 1000;

// Function declarations: the catalog above is built with them.
function propDescription(prop) {
  return String((prop && prop.description) || '').toLowerCase();
}

// isDateField / isDateOnly mirror normalize_input.go:208 and :224, plus `_date`:
// medications.update's start_date/end_date do not say they are dates.
function isDateField(name, prop) {
  const ln = name.toLowerCase();
  if (ln.endsWith('_at') || ln.endsWith('_date') || ln === 'date' || ln === 'from' || ln === 'to') return true;
  const d = propDescription(prop);
  return d.includes('yyyy-mm-dd') || DATE_TIME_KEYWORDS.some((kw) => d.includes(kw));
}

function isDateOnly(prop) {
  const d = propDescription(prop);
  return d.includes('yyyy-mm-dd') && !DATE_TIME_KEYWORDS.some((kw) => d.includes(kw));
}

// A relative token as the person means it: their calendar day, and the same
// clock time on it across a clock change (bd med-ls9g).
function resolveToken(days, dateOnly, nowMs, timeZone) {
  const wallMs = nowMs + offsetMsAt(nowMs, timeZone) + days * DAY_MS;
  if (dateOnly) return new Date(wallMs).toISOString().slice(0, 10);
  return new Date(days ? localWallToUtcMs(wallMs, timeZone) : nowMs).toISOString();
}

// A date and time with neither Z nor an offset. Left alone, Date.parse reads it
// in the zone of whichever device looks, and the BP, weight and food rows keep
// the string as it came (bd med-ls9g).
const ZONELESS_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/i;

// "yesterday 23:30": the model leaves the person's day to the app.
const DAY_AND_TIME = /^(today|yesterday|tomorrow)[T ]\s*(?:at\s+)?(\d{1,2}:\d{2})$/i;

// A timestamp with Z or an offset, or a bare date.
const INSTANT_OR_DAY = /^\d{4}-\d{2}-\d{2}(?:$|[T ].*(?:Z|[+-]\d{2}:?\d{2})$)/i;

// Date.parse turns 30 February into 2 March.
function isRealDay(day) {
  const ms = Date.parse(`${day}T00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day);
}

// A time or bare date to pass on.
const isReadable = (raw) => INSTANT_OR_DAY.test(raw) && isRealDay(raw.slice(0, 10)) && !Number.isNaN(Date.parse(raw));

// keepDay: the said day and time with that date's offset, for COURSE_HINTS; else
// the same instant in UTC.
function resolveZoneless(value, nowMs, timeZone, keepDay) {
  const day = DAY_AND_TIME.exec(value);
  const said = day
    ? `${resolveToken(RELATIVE_DATE_DAYS[day[1].toLowerCase()], true, nowMs, timeZone)}T${day[2].padStart(5, '0')}`
    : value;
  const m = ZONELESS_TIME.exec(said);
  const wallMs = m && isRealDay(m[1]) ? Date.parse(`${m[1]}T${m[2]}Z`) : NaN;
  if (Number.isNaN(wallMs)) return undefined;
  if (keepDay) return wallWithOffset(`${m[1]}T${m[2]}`, timeZone);
  return new Date(localWallToUtcMs(wallMs, timeZone)).toISOString();
}

// The fields that hold something which has happened. Not eaten_at: a meal may be
// logged ahead. The margin is for an AI app whose clock runs ahead of this one.
const PAST_FIELDS = ['taken_at', 'measured_at'];
const AHEAD_MARGIN_MS = 5 * 60 * 1000;

// Which of them are still ahead: { row, name }, row 0 is the input itself, 1 the
// first of updates[]. A bare date counts as the person's day. A row that stores
// no such time (a skipped dose, a snooze) is left out.
function timesAhead(op, input, nowMs, timeZone) {
  if (op.id === 'medications.doses.act' && ['skip', 'snooze', 'undo'].includes(input.action)) return [];
  const today = resolveToken(0, true, nowMs, timeZone);
  const isAhead = (time) => (/^\d{4}-\d{2}-\d{2}$/.test(time) ? time > today
    : new Date(time).getTime() > nowMs + AHEAD_MARGIN_MS);
  return [input, ...(Array.isArray(input.updates) ? input.updates : [])]
    .flatMap((r, row) => (isPlainObject(r) && (!row || !r.status || r.status === 'TAKEN')
      ? PAST_FIELDS.filter((name) => isAhead(r[name])).map((name) => ({ row, name })) : []));
}

// fillSaidTime puts the time the person spoke where a write leaves its time out
// and the domain would take now(), hours later for a message handled late (bd
// med-ja4d). `said_at` is no catalog field: a count or refill has no time of its
// own (stock.js), and only the domain sees that an intake.update row is a
// correction, which keeps the time it has. Only this function may set it, so one
// that a caller sent is dropped. `input` is the dispatcher's own copy.
// ponytail: notes and workout sessions keep the time they were stored.
function fillSaidTime(opId, input, saidMs, timeZone) {
  const at = saidMs === undefined ? undefined : new Date(saidMs).toISOString();
  if (opId === 'medications.restock' || opId === 'medications.stock_audit') input.said_at = at;
  if (opId === 'medications.intake.update' && Array.isArray(input.updates)) {
    input.updates = input.updates.map((u) => (isPlainObject(u) ? { ...u, said_at: at } : u));
  }
  if (!at) return;
  if (opId === 'medications.confirm_schedule' || (opId === 'medications.doses.act' && input.action === 'take')) input.taken_at ||= at;
  if (opId === 'food.log.from_description') input.eaten_at ||= at;
  if (opId === 'trackers.log') {
    input.at ||= at;
    input.date ||= resolveToken(0, true, saidMs, timeZone);
  }
}

// normalizeRelativeDates returns a repaired copy of the merged input plus one
// note per resolved field: relative tokens, and times without an offset, which
// are in the account's zone. A time with an offset, the form of an answer
// (forAssistant), is passed on in UTC, the form that is stored, without a note.
// Everything else (a timestamp with Z, a bare date, a number, an unrecognized
// word) is left untouched — exactly as
// Go leaves them for the warn-only schema check downstream. `said` is the input
// with only the local times replaced: "now" would differ from call to call.
// `unread` names the times nobody can read, for the refusal of a write.
export function normalizeRelativeDates(op, input, nowMs, timeZone) {
  if (!op || !isPlainObject(input)) return { input, said: input, notes: [], unread: [] };
  const props = {
    ...((op.params_schema && op.params_schema.properties) || {}),
    ...((op.body_schema && op.body_schema.properties) || {}),
  };
  const out = { ...input };
  const said = { ...input };
  const notes = [];
  const unread = [];
  for (const name of Object.keys(out).sort()) {
    const prop = props[name];
    const raw = out[name];
    if (prop && prop.items && Array.isArray(raw)) { // medications.intake.update's updates[].taken_at
      const fixed = raw.map((item) => normalizeRelativeDates({ body_schema: prop.items }, item, nowMs, timeZone));
      out[name] = fixed.map((f) => f.input);
      said[name] = fixed.map((f) => f.said);
      notes.push(...fixed.flatMap((f) => f.notes));
      unread.push(...fixed.flatMap((f) => f.unread));
      continue;
    }
    if (!prop || !isDateField(name, prop)) continue;
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    const course = Boolean(COURSE_HINTS[name]);
    // Today's date for a dose or reading means "today": as 00:00 UTC it would
    // still be ahead in the morning east of UTC.
    const isToday = PAST_FIELDS.includes(name) && value === resolveToken(0, true, nowMs, timeZone);
    const days = isToday ? 0 : RELATIVE_DATE_DAYS[value.toLowerCase()];
    if (days !== undefined) {
      out[name] = resolveToken(days, course || isDateOnly(prop), nowMs, timeZone);
      notes.push(`resolved relative date ${name}="${raw}" to "${out[name]}" using the device clock`);
      continue;
    }
    const iso = isDateOnly(prop) ? undefined : resolveZoneless(value, nowMs, timeZone, course);
    if (iso === undefined) {
      if (value && !isDateOnly(prop) && !isReadable(raw)) unread.push({ text: `${name}="${raw}"`, hint: timeHint(name) });
      else if (!course && isReadable(raw) && /:.*[+-]\d{2}:?\d{2}$/.test(raw)) out[name] = said[name] = new Date(raw).toISOString();
      continue;
    }
    out[name] = said[name] = iso;
    notes.push(`read ${name}="${raw}" as the user's local time: "${iso}"`);
  }
  return { input: out, said, notes, unread };
}

// --- Times in an answer: local, with their offset (bd med-detv) ----------
// A model reads "07:05Z" out as "five past seven". So every moment in an answer
// leaves as the same moment on the person's clock, with the offset of its own
// day: "2026-12-25T08:05:00+01:00". In UTC it stays as it is.
const MOMENT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const UTC_IN_TEXT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g;
// Stored as a moment, but meant as a calendar day: an offset could turn it into
// the day before. In health.brief `started_at` is a medicine's first day as
// stored; without one brief.js gives the moment it was added, in local time.
const DAY_FIELDS = new Set(['start_date', 'end_date', 'scheduled_date', 'goal_date']);
const isDayField = (op, key) => DAY_FIELDS.has(key) || (op.id === 'health.brief' && key === 'started_at');

function localMoment(iso, timeZone) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const min = Math.round(offsetMsAt(ms, timeZone) / 60000);
  if (!min) return iso.endsWith('Z') ? iso : new Date(ms).toISOString();
  const wall = new Date(ms + min * 60000).toISOString().slice(0, ms % 1000 ? 23 : 19);
  return `${wall}${min < 0 ? '-' : '+'}${new Date(Math.abs(min) * 60000).toISOString().slice(11, 16)}`;
}

// Times the domains give as epoch milliseconds: hourly heart rate and SpO2, a watch
// workout, a measurement reminder's pause. A model works the clock time out of them
// wrongly (bd med-pl36). Named, not guessed: an id can hold the same digits. 0 is
// "no pause", which the catalog calls null.
const MS_FIELDS = new Set(['timestamp', 'source_start_ms', 'source_end_ms', 'snoozed_until', 'dont_remind_until']);
const msToIso = (key, at) => {
  if (!MS_FIELDS.has(key) || typeof at !== 'number' || !(at >= 0 && at <= 8.64e15)) return at;
  return at ? new Date(at).toISOString() : null;
};

const localTimesInText = (text, timeZone) => text.replace(UTC_IN_TEXT, (iso) => localMoment(iso, timeZone));

// The account's zone by name, which the app's pages read. An answer to an
// assistant leaves it out: the offsets say enough (bd med-detv).
const ZONE_FIELDS = new Set(['tz', 'timeZone']);

// When a dose was taken, and the key beside it that says how long ago that was
// (bd med-55kw). Counted between the two instants, so no clock change enters.
const AGO_FIELDS = { taken_at: 'taken_ago', last_taken_at: 'last_taken_ago', takenAt: 'takenAgo' };

// Beside counted_at: on the morning after a spring change voice moved 20:05-05:00 to
// today's clock and said nine o'clock. Not in the tool descriptions: ElevenLabs keeps
// its own copy of voice's (bd med-5dp6).
const SAY_TIMES = "Say each time as written, with its own offset; never move it to today's clock.";

function timeAgo(ms) {
  const min = Math.floor(ms / 60000);
  const h = Math.floor(min / 60);
  if (min < 1) return 'just now';
  const [big, small] = h < 1 ? [`${min} min`] : h < 48 ? [`${h} h`, min % 60 && `${min % 60} min`]
    : [`${Math.floor(h / 24)} days`, h % 24 && `${h % 24} h`];
  return `${big}${small ? ` ${small}` : ''} ago`;
}

// A copy: the router may hand out rows that the app's pages hold too.
function forAssistant(op, value, timeZone, nowMs) {
  // Whether the answer has any moment. Then it also says what time it is now and how to
  // say a time: voice calls no mcp_help, so it knew neither (bd med-5dp6).
  let timed = false;
  const copy = (v) => {
    if (typeof v === 'string') {
      if (!MOMENT.test(v) || Number.isNaN(Date.parse(v))) return v;
      timed = true;
      return localMoment(v, timeZone);
    }
    if (Array.isArray(v)) return v.map(copy);
    if (!isPlainObject(v)) return v;
    return Object.fromEntries(Object.entries(v).filter(([key]) => !ZONE_FIELDS.has(key)).flatMap(([key, at]) => {
      const field = [key, isDayField(op, key) ? at : copy(msToIso(key, at))];
      const ago = has(AGO_FIELDS, key) && !has(v, AGO_FIELDS[key]) && MOMENT.test(at) ? nowMs - Date.parse(at) : NaN;
      if (!(ago >= 0)) return [field]; // still ahead, or no readable moment
      return [field, [AGO_FIELDS[key], timeAgo(ago)]];
    }));
  };
  const result = copy(value);
  return { result, ...(timed ? { counted_at: currentTimeHint(nowMs, timeZone), say_times: SAY_TIMES } : {}) };
}

// createDispatcher builds the mcp_help/mcp_call handlers over an injected
// router — apishim.js's createApiRouter, the same `(endpoint, method, body)`
// function the cloud UI calls. Every catalog entry carries the `method` +
// `path` the router is already keyed by, so dispatch is a lookup plus an
// endpoint build; there is no second dispatch table to drift from the first,
// and no domain logic in this module. saidAt(): when the person spoke; only the
// Telegram assistant passes it, whose messages wait until an app is open. It is
// then this module's clock (current_time, "now", "today", what is still ahead)
// and the time of a write that names none; the domains' own now(), which stamps
// and orders the rows, stays the real one (bd med-ja4d).
export function createDispatcher({ router, now = Date.now, saidAt }) {
  if (typeof router !== 'function') {
    throw new Error('mcp-responder: createDispatcher requires a router (apishim.js createApiRouter)');
  }
  const clock = saidAt || now;
  // A failed read fails the call: a guessed zone would store a wrong dose time.
  const accountTimeZone = router.accountTimeZone
    || (() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');

  // The router throws an Error carrying `.status` (apishim's apiError), and sets
  // `.noRoute` on the one throw that means "no branch matched this method+path"
  // — an internal inconsistency between the generated catalog and apishim.js,
  // not bad params, so it reads as -32603 and names the route the next author
  // has to add. The coverage sweep in tests/mcp-responder.test.js exists to make
  // it unreachable. Keying off `.status === 404` instead would swallow the
  // router's domain 404s (a missing session, a group with no rotation state) and
  // tell the agent to go add a route that is already there. Those surface as
  // -32602 with the router's own message; everything else is left alone for
  // handleRequest's mapping.
  async function dispatch(op, endpoint, body) {
    try {
      return await router(endpoint, op.method, body);
    } catch (e) {
      if (e && e.noRoute) {
        throw new MCPError(-32603, `operation "${op.id}" is catalogued but the cloud router has no route for `
          + `${op.method} ${endpoint} — add it to web/cloud/js/apishim.js.`);
      }
      if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
        throw new MCPError(-32602, e.message);
      }
      throw e;
    }
  }

  async function handle(method, params) {
    if (method === 'mcp_help') {
      // Stamped here, where every mcp_help variant converges, so no branch
      // can ship an unclocked response. The catalog needs no zone, so a failed
      // read leaves the clock in UTC, which is still the right moment.
      let timeZone = 'UTC';
      try { timeZone = await accountTimeZone(); } catch { /* UTC */ }
      return { ...buildHelp(params), current_time: currentTimeHint(clock(), timeZone), time_passed: TIME_PASSED_HINT, clock_times: LOCAL_TIME_HINT };
    }
    if (method === 'mcp_call') {
      // Full mcp_call envelope: operation_id is
      // primary, `op` stays a back-compat alias because existing pairings and
      // older mcpshim binaries still send it.
      const p = params || {};
      const opID = p.operation_id || p.op;
      // BY_ID is prototype-free, so a caller-supplied id like "toString" /
      // "constructor" misses here instead of resolving an inherited member.
      const op = BY_ID[opID];
      if (!op) {
        const suggestions = suggestOperations(opID);
        const hint = suggestions.length ? ` — did you mean: ${suggestions.join(', ')}?` : '';
        throw new MCPError(-32602, `unknown operation "${opID}"${hint}`);
      }

      // Repair-then-validate, in that order, so a field the normalizer just
      // rewrote isn't reported as malformed (call.go:96-121). Both stages are
      // warn-only: a mismatch never blocks the call.
      const timeZone = await accountTimeZone();
      const { input, said, notes, unread } = normalizeRelativeDates(op, mergeInput(p.params, p.body), clock(), timeZone);
      // The caller's request gets the local times as UTC too, before any refusal
      // below: inbox-apply.js compares calls and their dose times by it, in that zone.
      if (params) Object.assign(params, { params: said, body: {}, timeZone });

      // Absent mode means read-only: reads are the safe default.
      const mode = p.mode == null || p.mode === '' ? MODE_READ_ONLY : String(p.mode);
      if (mode !== MODE_READ_ONLY && mode !== MODE_WRITE) {
        throw new MCPError(-32602, `mode must be "${MODE_READ_ONLY}" or "${MODE_WRITE}", got "${mode}"`);
      }
      // call.go:78 — a write must carry a stated intent. Both errors name the
      // fields to set so the agent self-corrects on its next call instead of
      // re-issuing the identical one.
      if (mode === MODE_WRITE && String(p.intent || '').trim() === '') {
        throw new MCPError(-32602, `intent is required and must be non-empty when mode is "${MODE_WRITE}"`);
      }
      if (op.risk === MODE_WRITE && mode !== MODE_WRITE) {
        throw new MCPError(-32602, `operation "${opID}" is a write — re-issue it with mode: "${MODE_WRITE}" `
          + 'and a non-empty intent describing why.');
      }

      // Fills the op's `{slot}`s from path_params, allowlisted by the catalog
      // and percent-encoded; an unfilled slot is an error, never an "undefined"
      // path segment.
      const path = substitutePath(op, p.path_params);

      const warnings = [...notes, ...validateInput(op, input)];

      // For a WRITE op, a missing required field is a hard block, not a warning:
      // dispatching it lets the domain layer silently persist a malformed record
      // (med-d5t.11: food.log.create with no eaten_at became invisible to every
      // windowed read while the agent reported success). Mirrors call.go:128 —
      // type mismatches above stay warn-only, only missing-required blocks, and
      // only for writes.
      let ahead = []; // the doses a take named with `early`
      if (op.risk === MODE_WRITE) {
        // Same for a time nobody can read ("today 1pm"): the BP and weight rows
        // would keep the words, a meal would silently get the present time.
        if (unread.length) {
          throw new MCPError(-32602, `write op "${op.id}" rejected, nothing was stored: cannot read ${unread.map((u) => u.text).join(', ')}. `
            + [...new Set(unread.map((u) => u.hint))].join(' '));
        }
        // Shortly after midnight a model that takes the UTC date for the person's
        // sends last evening's dose as "today 23:00".
        const later = timesAhead(op, input, clock(), timeZone);
        if (later.length) {
          throw Object.assign(new MCPError(-32602, `write op "${op.id}" rejected, nothing was stored: ${[...new Set(later.map((a) => a.name))].join(', ')} is still ahead for the user. `
            + 'If they mean the evening that has just passed, send "yesterday HH:MM"; if it happened just now, send "now".'), { ahead: later });
        }
        const missing = requiredMissing(op, input);
        if (missing.length) {
          throw new MCPError(-32602, `write op "${op.id}" rejected: required field missing: ${missing.join(', ')}`);
        }
        if (op.topic === 'medications') {
          await router.ensureTimeZone(); // openDue reads the person's day
          ahead = await router.domains.intake.refuseUnclearDose(op.id, input, saidAt && saidAt())
            .catch((e) => { throw Object.assign(e, { message: localTimesInText(e.message, timeZone) }); });
        }
        fillSaidTime(op.id, input, saidAt && saidAt(), timeZone);
      }

      const { query, body } = splitInput(op, input);
      const qs = serializeQuery(query);
      const answer = await dispatch(op, `${path}${qs ? `?${qs}` : ''}`, body);
      const told = forAssistant(op, answer, timeZone, clock());
      // Bot mode's CallResponse (call.go:33-39) unconditionally. The shape must
      // not depend on the input: an agent that learned `health.bp.list` returns
      // its rows at `.result` must still find them there on the call that
      // happened to trip a warning. `warnings` is omitted when empty, matching
      // Go's `json:"omitempty"`; so are `counted_at` and `say_times`, beside an answer's times.
      const resp = { status: 'ok', ...told, api_calls: 1 };
      // The Telegram reply says it itself (inbox-apply.js). The dose is stored: a
      // look-up that fails only leaves the sentence out.
      if (ahead.length && !saidAt) {
        const text = await router.domains.intake.earlyTakenText(ahead).catch(() => '');
        if (text) resp.result = { ...told.result, tell_user: text };
      }
      if (warnings.length) resp.warnings = warnings.map((w) => localTimesInText(w, timeZone));
      return resp;
    }
    // Cloud MCP is a two-tool surface by design (med-csu.4). An agent that
    // knows bot mode will reach for mcp_execute; say why it is absent instead
    // of letting it read as an unimplemented method it should retry.
    if (method === 'mcp_execute') {
      throw new MCPError(-32601, 'mcp_execute is not available in cloud mode: multi-step scripting requires a '
        + 'server-side Python sandbox, and the server holds no vault key — it has nothing to run a script '
        + 'against. Chain mcp_call instead, one operation per call.');
    }
    throw new MCPError(-32601, `unknown method "${method}"`);
  }

  return { handle };
}

// handleRequest builds the JSON-RPC 2.0 response object for one decoded
// request message. Pure and framework-free so it can be exercised without
// any WebSocket/crypto plumbing.
export async function handleRequest(dispatcher, request) {
  // A frame decoding to JSON `null` would throw on `.id` outside the try, and
  // onFrame swallows that — the agent then waits out an offline-device timeout
  // instead of seeing an error.
  const req = request || {};
  const response = { jsonrpc: '2.0', id: req.id };
  try {
    response.result = await dispatcher.handle(req.method, req.params);
  } catch (e) {
    // JSON-RPC error.code MUST be numeric — the Go shim decodes it into an
    // int64 (jsonrpc.WireError.Code) and drops the whole frame on a string,
    // which surfaces as a bogus offline-device timeout instead of the real
    // error. Domain modules (web/domain/notes.js) throw string codes like
    // "empty_content" for user-correctable validation failures, so map any
    // non-numeric code to -32602 (invalid params) and keep the original in
    // error.data.
    if (typeof e.code === 'number') {
      response.error = { code: e.code, message: e.message };
    } else if (e.code) {
      response.error = { code: -32602, message: e.message, data: { domain_code: e.code } };
    } else {
      response.error = { code: -32603, message: e.message };
    }
  }
  return response;
}

// --- Anti-replay: seen-nonce ring for write frames -----------------------
// A frame is nonce(12) ‖ AES-GCM(key, payload, aad) and the sender draws the
// nonce randomly per frame (internal/mcpshim/frame.go:70). A repeated nonce
// under one key is therefore always either a relay replaying a captured frame
// or a catastrophic sender bug — reject either way, with zero wire change.
//
// The ring lives in localdb's `device` store: local-only and never synced.
// The `records` port is the encrypted oplog and would replicate every nonce to
// every device. Persistence is the point — an in-memory Set is defeated by a
// relay that waits for a tab reload.
const NONCE_RING_LIMIT = 4096;

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// createNonceRing returns a bounded FIFO of seen write-frame nonces for one
// pairing. seen() is serialized through a promise chain so two frames in
// flight cannot both miss the same nonce and both dispatch.
export function createNonceRing(pairingId, { openStore = openDb } = {}) {
  const key = `mcpSeenNonces:${pairingId}`;
  let chain = Promise.resolve();

  async function check(nonceHex) {
    const db = await openStore();
    try {
      const tx = db.transaction('device', 'readwrite');
      const store = tx.objectStore('device');
      const ring = (await idbRequest(store.get(key))) || [];
      if (ring.includes(nonceHex)) return true;
      ring.push(nonceHex);
      // FIFO: a flood of distinct nonces evicts the oldest entries. See the
      // plan's security note — an AAD-bound counter is the durable fix.
      if (ring.length > NONCE_RING_LIMIT) ring.splice(0, ring.length - NONCE_RING_LIMIT);
      await idbRequest(store.put(ring, key));
      return false;
    } finally {
      db.close();
    }
  }

  return {
    seen(nonceHex) {
      const next = chain.then(() => check(nonceHex));
      chain = next.then(() => {}, () => {});
      return next;
    },
  };
}

// Drops one pairing's ring. Every connectClaude mints a fresh pairing_id, so
// without this each connect/disconnect cycle strands a ring key forever: the
// per-ring FIFO cap bounds one ring's size, not how many rings exist.
export async function clearNonceRing(pairingId, { openStore = openDb } = {}) {
  if (!pairingId) return;
  const db = await openStore();
  try {
    const tx = db.transaction('device', 'readwrite');
    await idbRequest(tx.objectStore('device').delete(`mcpSeenNonces:${pairingId}`));
  } finally {
    db.close();
  }
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

// Write-ness is decided from the catalog's `risk` (plus an explicit write
// mode), after decrypt and parse but before dispatch. A replayed read is
// idempotent; deduping reads would bloat the ring and break a legitimate agent
// polling the same op.
function isWriteRequest(request) {
  if (!request || request.method !== 'mcp_call') return false;
  const p = request.params || {};
  if (p.mode === MODE_WRITE) return true;
  const op = BY_ID[p.operation_id || p.op];
  return !!op && op.risk === MODE_WRITE;
}

// Mirrors maxRelayFrameBytes in internal/cloudserver/mcp_relay.go (and
// MaxFrameBytes in internal/mcpshim/shim.go). Must not exceed the relay's cap —
// see sendFrame for what an over-cap frame costs.
export const MAX_FRAME_BYTES = 5 << 20;

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// Mirrors StatusNoPairing in internal/cloudserver/mcp_relay.go: the relay has
// no pairing for this account, so reconnecting is futile.
export const STATUS_NO_PAIRING = 4404;

// Mirrors StatusPairingReplaced: the account HAS a live pairing, just not the
// one this tab presented. Also terminal, but the vault record must survive —
// it names the replacement (see reconcile).
export const STATUS_PAIRING_REPLACED = 4409;

// createResponder wires a live relay connection: decrypts each inbound
// frame, dispatches it via handleRequest, encrypts the response, and
// reconnects with backoff while the tab lives (docs/cloud-mode.md "Tab
// lifecycle honesty" — a backgrounded/closed tab is the accepted tier-1
// offline state, surfaced through the shim's timeout error, not this
// module). `router` is an apishim createApiRouter over this account's records
// port — the same route table the cloud UI dispatches through.
//
// onStalePairing(code) fires when the relay refuses this pairing — 4404 (gone)
// or 4409 (replaced). The owner (reconcile) reacts differently to each, so the
// code is passed through. The responder is already stopped by then, so the
// callback must not stop it again.
export function createResponder({
  pairingId, key, router, now, relayURL, onStalePairing = () => {},
  nonceRing = createNonceRing(pairingId),
}) {
  const dispatcher = createDispatcher({ router, now });

  let ws = null;
  let reconnectTimer = null;
  let reconnectDelay = RECONNECT_MIN_MS;
  let status = 'idle';
  let stopped = false;

  // The device leg must prove which pairing it holds: the relay compares this
  // id to the account's current pairing and closes a stale leg with 4409 rather
  // than letting it evict the tab that holds the live key (mcp_relay.go's
  // DeviceSocket).
  function wsURL() {
    // `location` is only touched when no relayURL was injected — the fallback
    // must stay inside the `||` so non-browser callers never evaluate it.
    const base = relayURL || `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/mcp/relay/device`;
    return `${base}?pairing=${encodeURIComponent(pairingId)}`;
  }

  // sock is the socket the frame arrived on, passed in rather than read off
  // `ws`: the dispatch below awaits, and a reconnect can rebind `ws` to a new
  // CONNECTING socket meanwhile — send()ing on that throws and loses the
  // response.
  async function onFrame(sock, data) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(await data.arrayBuffer());
    let payload;
    try {
      payload = await openMCPFrame(key, pairingId, bytes);
    } catch {
      return; // ponytail: drop undecryptable frames (tamper/wrong-key); full C4 may alert.
    }
    let request;
    try {
      request = JSON.parse(decoder.decode(payload));
    } catch {
      return;
    }
    // Anti-replay: a write frame whose GCM nonce we have already answered is a
    // replay (the sender draws a fresh nonce per frame), so it is refused
    // before dispatch. Answering with a JSON-RPC error rather than staying
    // silent keeps id-correlation intact — a silently dropped frame surfaces
    // to the caller as a bogus offline-device timeout.
    //
    // ponytail: read frames are NOT deduped (a replayed read is idempotent) and
    // there is no counter bound into the frame AAD, so the ring is bounded and
    // FIFO — a relay that floods distinct nonces can eventually replay a very
    // old write frame. An AAD counter is the durable fix (see the plan).
    if (isWriteRequest(request) && await nonceRing.seen(hex(bytes.slice(0, 12)))) {
      await sendFrame(sock, { jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'duplicate frame: this write was already applied' } }, request);
      return;
    }
    await sendFrame(sock, await handleRequest(dispatcher, request), request);
  }

  // The single place a frame leaves this device, so the size cap is enforced
  // once rather than at each call site.
  //
  // An oversized frame is not merely a failed call. The relay enforces its cap
  // with conn.SetReadLimit and coder/websocket CLOSES the connection rather than
  // skipping the frame, so one big answer kills the device leg — and every call
  // after it reports "no unlocked device is online" until the tab redials,
  // straight back into the same oversized answer. A real account sat in that
  // loop with the app open and unlocked, the relay logging `message too big:
  // read limited at 65537 bytes` over and over.
  //
  // Answering with an error the agent can act on keeps the leg alive and tells
  // it how to get its data.
  async function sendFrame(sock, response, request) {
    let frame = await sealMCPFrame(key, pairingId, utf8(JSON.stringify(response)));
    if (frame.byteLength > MAX_FRAME_BYTES) {
      const opID = request?.params?.operation_id || request?.params?.op || request?.method || 'this request';
      console.warn('[mcp] response too large for the relay', opID, frame.byteLength);
      frame = await sealMCPFrame(key, pairingId, utf8(JSON.stringify({
        jsonrpc: '2.0',
        id: response.id,
        error: {
          code: -32603,
          message: `The response to ${opID} is too large to send (${frame.byteLength} bytes; the limit is ${MAX_FRAME_BYTES}). `
            + 'Ask for less in one call — a shorter date range, a smaller limit, or one id at a time — then combine the results.',
        },
      })));
    }
    if (sock.readyState === WebSocket.OPEN) sock.send(frame);
  }

  function scheduleReconnect() {
    if (stopped) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  function connect() {
    stopped = false;
    status = 'connecting';
    const sock = new WebSocket(wsURL());
    ws = sock;
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => { status = 'linked'; reconnectDelay = RECONNECT_MIN_MS; };
    sock.onmessage = (ev) => { onFrame(sock, ev.data).catch(() => {}); };
    sock.onclose = (ev) => {
      // A socket this responder has already replaced must not act on its own
      // close: resume() can redial while the previous socket is still CLOSING,
      // and letting the loser schedule a reconnect opens a SECOND device leg.
      // The relay allows one, so it evicts the healthy leg with 4409 — which
      // the handler below reads as "pairing replaced" and stops the responder
      // for good. Exactly the silent-death this whole change exists to fix.
      if (ws !== sock) return;
      status = 'idle';
      // The relay refuses this pairing — it's gone (4404) or it was replaced
      // (4409). Reconnecting can never succeed under either: stop, and let the
      // owner decide what to do with the vault record. Every other close is
      // transient — back off.
      if (ev && (ev.code === STATUS_NO_PAIRING || ev.code === STATUS_PAIRING_REPLACED)) {
        stopped = true;
        clearTimeout(reconnectTimer);
        removeWakeListeners();
        onStalePairing(ev.code);
        return;
      }
      scheduleReconnect();
    };
    sock.onerror = () => {};
  }

  // A phone freezes a backgrounded tab: timers stop, so a pending
  // scheduleReconnect never fires, and the socket is usually already dead by
  // the time the user comes back. Waiting for the (frozen) backoff timer is why
  // an app that looks unlocked and focused answers nothing until it is manually
  // reloaded. Anything meaning "the user is here again" re-dials immediately.
  //
  // ponytail: a socket that thaws still in readyState OPEN but half-open is left
  // alone here — the relay's keepalive ping reaps it within ~30s and onclose
  // then runs this path. Force-closing every OPEN socket on each tab switch
  // would churn far more than it fixes.
  function resume() {
    if (stopped) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectDelay = RECONNECT_MIN_MS;
    connect();
  }

  const onVisible = () => { if (globalThis.document?.visibilityState === 'visible') resume(); };
  function addWakeListeners() {
    globalThis.addEventListener?.('online', resume);
    globalThis.document?.addEventListener?.('visibilitychange', onVisible);
  }
  function removeWakeListeners() {
    globalThis.removeEventListener?.('online', resume);
    globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
  }

  function start() {
    addWakeListeners();
    connect();
  }

  function stop() {
    stopped = true;
    clearTimeout(reconnectTimer);
    removeWakeListeners();
    status = 'idle';
    if (ws) ws.close();
  }

  return {
    connect: start,
    stop,
    resume,
    getStatus: () => status,
    dispatcher,
  };
}

// --- Singleton responder controller -------------------------------------
// The responder's lifecycle must track the vault pairing at RUNTIME, not just
// at boot: "Connect Claude" mints a pairing (start), "Disconnect" removes it
// (stop), re-pairing replaces the key (restart) — all without a page reload.
// boot, connect, and disconnect therefore call refreshResponder(ctx) /
// stopResponder(). One Web Lock ('mcp-responder') elects a single answering
// tab across the account; the elected tab swaps its inner responder in place
// as the pairing changes.
//
// ponytail: a re-pair is not broadcast between tabs, but the elected tab no
// longer squats with a dead key — it presents its pairing id, the relay closes
// it with 4409, and it drops the election so the re-paired tab (queued on the
// lock) takes over. What remains: the losing tab does not re-elect itself, so
// on a same-device cross-tab re-pair it stays idle until its next unlock or
// reload. A BroadcastChannel/storage-event nudge is full-C4 scope.
let controllerCtx = null;
let electing = false;
let releaseLock = null;
let active = null; // { pairingId, responder }

async function reconcile() {
  if (!controllerCtx) {
    if (active) { active.responder.stop(); active = null; }
    return;
  }
  const { getPairing, purgePairing } = await import('./mcp-pairing.js');
  const pairing = await getPairing(controllerCtx);
  const nextId = pairing ? pairing.pairingId : null;
  if ((active && active.pairingId) === nextId) return; // unchanged
  if (active) { active.responder.stop(); active = null; }
  if (!pairing) return;
  const { fromBase64 } = await import('./crypto.js');
  // Dynamic: apishim.js imports createDispatcher from this module for its
  // in-tab voice dispatcher, so a static import back would close the cycle.
  const { createApiRouter } = await import('./apishim.js');
  const ctx = controllerCtx;
  const responder = createResponder({
    pairingId: pairing.pairingId,
    key: fromBase64(pairing.key),
    router: createApiRouter(controllerCtx, { via: 'mcp' }),
    now: () => Date.now(),
    onStalePairing: (code) => {
      // 4409 (replaced): the account still HAS a pairing — the vault record
      // names the replacement (or will, once this device syncs). Purging here
      // deletes the live pairing on every synced device. So step aside: drop
      // the election so the tab that re-paired — already queued on the lock —
      // takes over with the right key. Only 4404 (no pairing at all) leaves a
      // tombstone worth purging.
      if (code === STATUS_PAIRING_REPLACED) {
        stopResponder();
        return;
      }
      purgePairing(ctx).catch((e) => console.error('[mcp] stale pairing purge failed', e));
    },
  });
  active = { pairingId: pairing.pairingId, responder };
  responder.connect();
}

// refreshResponder reconciles the running responder to the vault's current
// pairing. Safe to call repeatedly; the first call that needs to answer wins
// the cross-tab election and holds it for the tab's lifetime, swapping its
// inner responder as the pairing changes.
// Returns a promise that settles once the reconcile this call triggered has
// finished (already error-logged, never rejecting). Production callers ignore
// it — a reconcile is fire-and-forget from boot/connect/disconnect. Tests must
// await it: an un-awaited reconcile outlives its test, and its dynamic
// import('./mcp-pairing.js') then resolves against a module registry a later
// beforeEach has already reset and re-mocked — so it silently runs the REAL
// getPairing against a stub ctx, throws inside SubtleCrypto.importKey, and logs
// the failure into whichever test happens to be running. See bd med-tc1.2.
export function refreshResponder(ctx) {
  controllerCtx = ctx;
  if (releaseLock || !globalThis.navigator?.locks?.request) {
    // This tab already holds the election (or Web Locks is unsupported):
    // reconcile in place.
    return reconcile().catch((e) => console.error('[mcp] responder reconcile failed', e));
  }
  if (electing) return Promise.resolve(); // election in flight; its reconcile will read ctx.
  electing = true;
  // The lock is held for the tab's lifetime, so locks.request()'s own promise
  // does not settle until release — awaiting it would hang. Settle on the
  // reconcile instead, adopting its promise.
  let settle;
  const reconciled = new Promise((resolve) => { settle = resolve; });
  navigator.locks.request('mcp-responder', () => new Promise((release) => {
    releaseLock = release;
    settle(reconcile().catch((e) => console.error('[mcp] responder reconcile failed', e)));
  })).catch((e) => {
    electing = false;
    console.error('[mcp] responder lock failed', e);
    settle();
  });
  return reconciled;
}

// stopResponder stops any running responder and releases the election so a
// later reconnect re-elects cleanly. Called from Disconnect.
export function stopResponder() {
  controllerCtx = null;
  if (active) { active.responder.stop(); active = null; }
  if (releaseLock) { releaseLock(); releaseLock = null; }
  electing = false;
}
