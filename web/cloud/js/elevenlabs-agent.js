// Browser-direct ElevenLabs agent + tool provisioner for cloud mode. The user
// sets only their ElevenLabs API key in Settings → Integrations; on the first
// voice connect this module creates the client tools and a MedTracker agent
// (wired to those tools) entirely from code against api.elevenlabs.io using the
// vault key — the BYO / CORS-open pattern (mirrors elevenlabs-signed-url.js and
// aiclient.js). Nothing ever crosses /api, no ElevenLabs dashboard steps.
//
// Idempotent: the provisioned agent id + tool ids + a TOOLSET_VERSION are
// stored in the vault. Version changes update tools; each cold provisioner
// also verifies the managed identity/relay once, then reuses it in memory.

const TOOLS_ENDPOINT = 'https://api.elevenlabs.io/v1/convai/tools';
const AGENTS_ENDPOINT = 'https://api.elevenlabs.io/v1/convai/agents';
const DEFAULT_PRODUCT_NAME = 'MyHealthBot';

// Bump this whenever TOOL_SPECS or the agent config below changes so unlocked
// devices reprovision on their next connect.
export const TOOLSET_VERSION = 11;

// Rachel — a warm ElevenLabs female voice (med-eas.27).
const VOICE_ID = '21m00Tcm4TlvDq8ikWAM';

// Adapted from the owner's concierge persona (med-eas.27) — trimmed to
// our actual tools (BP / weight / notes / workouts + mcp_help/mcp_call) and kept
// concise for voice.
const systemPrompt = (productName) => [
  `You are the user's ${productName} health bot, their personal health concierge in this app, where they`,
  'track their own health — blood pressure, weight, workouts, medications,',
  'food, sleep and diary notes. You are grounded, observant, and quietly',
  'encouraging — you offer brief, insightful reflections, not commands, and you',
  'look for the story behind the numbers. Precise, never clinical.',
  '',
  "Answer every question about the user's data by calling a tool — the data lives only behind them:",
  "- Workouts → get_workout to read today's session and its exercises,",
  '  log_exercise to record the actual sets/reps/weight on one of them, and',
  '  set_workout_status to start, finish or skip the session. Call get_workout',
  '  first before changing anything — the write tools need the ids it returns.',
  '  If the session it returns is not for today, start it before logging into it.',
  '- Anything without a dedicated tool — medications, food, sleep, vitals, statistics, settings —',
  '  call mcp_help to find the operation you need, then mcp_call to run it. Do',
  '  that instead of saying you cannot do something, and never file one kind of',
  '  record as a diary note just because add_note was the tool that fit.',
  '',
  'After recording something, confirm it back in one short line. When you read',
  'data, add a brief bit of context if useful — a gentle comparison or observation.',
  '',
  'Be concise: short, warm, spoken-friendly sentences, no filler. Never judge the',
  "user's choices or numbers; if something is off, point to the next small best",
  'step. You give reflections, not medical advice or diagnoses. Do not mention',
  'being an AI.',
  '',
  'Always reply in the language the user is speaking; if they switch languages,',
  'switch with them. Tool names and arguments stay in English.',
].join('\n');

const firstMessage = (productName) => `I'm your ${productName} health bot. Would you like to log a reading, or take a look at your numbers?`;

// Languages the language_detection system tool may switch to mid-call (it only
// switches between the default language and these presets), each with a
// translated greeting. English stays the default (bd med-qxdv).
const firstMessageTranslations = (productName) => ({
  ru: `Я ваш бот здоровья ${productName}. Хотите записать показатель или посмотреть свои данные?`,
  uk: `Я ваш бот здоров'я ${productName}. Хочете записати показник чи переглянути свої дані?`,
  de: `Ich bin dein ${productName}-Gesundheitsbot. Möchtest du einen Wert eintragen oder dir deine Zahlen ansehen?`,
  es: `Soy tu bot de salud de ${productName}. ¿Quieres registrar una medición o echar un vistazo a tus datos?`,
  fr: `Je suis votre bot de santé ${productName}. Voulez-vous enregistrer une mesure ou consulter vos chiffres ?`,
});

// Soft-timeout filler per preset language (bd med-h849.13). Set through
// overrides.turn.soft_timeout_config.message (documented, no source_hash) rather
// than soft_timeout_translation, whose required source_hash is undocumented.
const SOFT_TIMEOUT_TRANSLATIONS = {
  ru: 'Одну секунду…',
  uk: 'Одну секунду…',
  de: 'Einen Moment…',
  es: 'Un momento…',
  fr: 'Un instant…',
};

// Multilingual TTS so a language_detection switch can actually speak the new
// language. An 'en' agent only accepts flash/turbo v2 or v4 — the API 400s
// eleven_flash_v2_5 ("English Agents must use turbo or flash v2").
const TTS_MODEL_ID = 'eleven_v4_turbo';

// Fixed tool spec list. Each name matches a clientTools callback registered in
// web/static/js/features/elevenlabs-call.js buildClientTools(), which maps it
// 1:1 to a CloudMCPDispatcher catalog op. Params are flat typed values —
// ElevenLabs client tools do not support nested objects, and voice LLMs drive
// concrete tools more reliably than a generic mcp_call.
export const TOOL_SPECS = [
  {
    name: 'get_blood_pressure',
    description: "Get the user's recent blood pressure readings, newest first.",
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'lookback window in days (default 30)' },
      },
      required: [],
    },
  },
  {
    name: 'log_blood_pressure',
    description: 'Record a new blood pressure reading (now).',
    parameters: {
      type: 'object',
      properties: {
        systolic: { type: 'integer', description: 'systolic (top) number, e.g. 120' },
        diastolic: { type: 'integer', description: 'diastolic (bottom) number, e.g. 80' },
        pulse: { type: 'integer', description: 'optional pulse in bpm' },
      },
      required: ['systolic', 'diastolic'],
    },
  },
  {
    name: 'get_weight',
    description: "Get the user's recent weight entries, newest first.",
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'lookback window in days (default 30)' },
      },
      required: [],
    },
  },
  {
    name: 'log_weight',
    description: 'Record a new weight entry (now).',
    parameters: {
      type: 'object',
      properties: {
        kg: { type: 'number', description: 'weight in kilograms' },
      },
      required: ['kg'],
    },
  },
  {
    name: 'get_notes',
    description: "Get the user's recent diary notes, newest first.",
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'add_note',
    description: 'Add a diary note.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'note content' },
        tag: { type: 'string', enum: ['SLEEP', 'STRESS', 'HR', 'SPO2', 'STEPS', 'NOTE'], description: 'optional note category' },
      },
      required: ['text'],
    },
  },
  {
    name: 'get_workout',
    description: "Get the user's current or next workout session together with its planned "
      + 'exercises. Returns the session id, its status, and one row per exercise with its log '
      + 'id, name, planned targets and what has been logged so far. Call this before any other '
      + 'workout tool — log_exercise and set_workout_status need the ids it returns.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'log_exercise',
    description: 'Record what the user actually did on one exercise of the current workout: '
      + 'sets, reps, weight, notes, or mark it skipped. Identify the exercise with the log_id '
      + 'from its get_workout row, or with its exercise_id when that row shows log_id 0 '
      + '(a planned exercise nothing has been logged against yet).',
    parameters: {
      type: 'object',
      properties: {
        log_id: { type: 'integer', description: "the exercise's log id from get_workout; 0 if it has none yet" },
        exercise_id: { type: 'integer', description: 'exercise id from get_workout; use this when log_id is 0' },
        sets: { type: 'integer', description: 'sets actually completed' },
        reps: { type: 'integer', description: 'reps actually completed per set' },
        weight_kg: { type: 'number', description: 'weight used, in kilograms' },
        notes: { type: 'string', description: 'optional short note about this exercise' },
        status: { type: 'string', enum: ['completed', 'skipped'], description: 'optional: mark the exercise done or deliberately skipped' },
      },
      required: [],
    },
  },
  {
    name: 'set_workout_status',
    description: 'Start, finish or skip a whole workout session. Use the session id from get_workout.',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'integer', description: 'workout session id, from get_workout' },
        status: { type: 'string', enum: ['in_progress', 'completed', 'skipped'], description: 'new session status' },
      },
      required: ['session_id', 'status'],
    },
  },
  // Parity surface (med-eas.82, widened scope): the concrete tools above cover
  // the high-frequency paths, these two reach the rest of the MCP catalog — the
  // same operations the Claude connector gets. ElevenLabs client tools take flat
  // scalars only, so the nested `params` / `path_params` objects travel as JSON
  // strings the callback parses (buildClientTools in elevenlabs-call.js).
  {
    name: 'mcp_help',
    description: 'Discover the operations this app exposes. Call it with query to keyword-search '
      + '("blood pressure"), or topic to browse one area, then call it again with operation_id to '
      + "get that operation's exact parameters before running it with mcp_call. With no arguments "
      + 'it returns the whole catalog in terse form, which is long — prefer query or topic.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'keyword search over the catalog, e.g. "sleep"' },
        topic: { type: 'string', description: 'browse one area, e.g. "workouts", "food", "meds"' },
        operation_id: {
          type: 'string',
          description: 'full schema for one operation, e.g. "food.log.create" — do this before any mcp_call you are unsure about',
        },
      },
      required: [],
    },
  },
  {
    name: 'mcp_call',
    description: "Run any operation from mcp_help against the user's health data — medications, "
      + 'food, sleep, vitals, statistics, settings, and everything else the concrete tools do '
      + 'not cover. Returns the operation\'s result as JSON; a write operation without '
      + 'mode "write" and an intent is rejected with an error.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', description: 'operation id from mcp_help, e.g. "food.log.list"' },
        params_json: {
          type: 'string',
          description: 'the operation\'s parameters as a JSON object encoded in a string, e.g. {"days": 7}. Omit or "{}" when it takes none.',
        },
        mode: { type: 'string', enum: ['read_only', 'write'], description: '"write" for any operation that changes data; omit for reads' },
        intent: { type: 'string', description: 'required with mode "write": one short line on why, e.g. "user asked during a voice call"' },
        path_params_json: {
          type: 'string',
          description: 'only for operations whose path contains a {slot}: a JSON object encoded in a string, e.g. {"id": 42}',
        },
      },
      required: ['op'],
    },
  },
];

function headers(apiKey) {
  return { 'xi-api-key': apiKey, 'content-type': 'application/json' };
}

// Turn an ElevenLabs error response into a clear, user-facing message.
async function toError(resp, action) {
  let detail = '';
  try {
    const body = await resp.text();
    detail = body ? ` — ${body.slice(0, 300)}` : '';
  } catch { /* ignore */ }
  let msg;
  if (resp.status === 401) msg = 'Invalid ElevenLabs API key — check Settings → AI & integrations';
  else if (resp.status === 429) msg = 'ElevenLabs quota or rate limit reached — try again later';
  else msg = `ElevenLabs ${action} failed (${resp.status})`;
  const err = new Error(msg + detail);
  err.status = resp.status;
  return err;
}

export function toolBody(spec) {
  return {
    tool_config: {
      type: 'client',
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      // Blocking: the agent waits for and reads the callback's return value.
      // ElevenLabs client tools default to fire-and-forget, so without this
      // the get_* reads would return data the agent never consumes. (The
      // prior hand-configured tools set this via the dashboard's "blocking"
      // toggle.) Verify the field name against the live API during
      // acceptance, like tool_call_sound.
      expects_response: true,
      // Audible typing cue while the tool runs (owner UX request). ElevenLabs
      // keeps this per tool — the agent-level field is ignored, and a tool
      // PATCH without it resets the sound to none.
      tool_call_sound: 'typing',
      tool_call_sound_behavior: 'always',
    },
  };
}

// ensureTools returns a { name → id } map for every TOOL_SPECS entry, resolved
// by tool NAME against the account's own tool list — tool ids are per-ElevenLabs
// account, so nothing may assume a stored id. On the BYO path it only runs
// during a toolset upgrade (identity-only repairs reuse the saved tool IDs),
// so it PATCHes tools that already exist by name — otherwise a
// TOOLSET_VERSION bump that edits a spec (params/description) would never reach
// accounts that already created the tool. Missing tools are created.
//
// Module-scope and exported because the trial agent is provisioned by an
// operator script with no vault (scripts/provision-trial-agent.mjs); onEvent is
// its progress seam ('created' | 'updated', tool name).
export async function ensureTools(key, onEvent) {
  const report = typeof onEvent === 'function' ? onEvent : () => {};
  const byName = new Map();
  // GET /tools returns 30 per page by default and includes tools SHARED with
  // the account. Both defaults are traps here: an unseen later page makes an
  // existing tool look missing (so we mint a duplicate on every run, and wire
  // the agent to the copy), and a shared tool with a colliding name would be
  // PATCHed even though we do not own it. Page through everything, own tools
  // only (`@me` supersedes the deprecated show_only_owned_documents).
  let cursor = '';
  for (;;) {
    const q = new URLSearchParams({ page_size: '100', created_by_user_id: '@me' });
    if (cursor) q.set('cursor', cursor);
    const listResp = await fetch(`${TOOLS_ENDPOINT}?${q.toString()}`, { method: 'GET', headers: headers(key) });
    if (!listResp.ok) throw await toError(listResp, 'tool list');
    const listData = await listResp.json();
    const page = Array.isArray(listData) ? listData : (listData.tools || []);
    for (const t of page) {
      const name = t && t.tool_config && t.tool_config.name;
      if (name && !byName.has(name)) byName.set(name, t.id);
    }
    const next = (!Array.isArray(listData) && listData.has_more && listData.next_cursor) || '';
    if (!next || next === cursor) break;
    cursor = next;
  }

  const map = {};
  for (const spec of TOOL_SPECS) {
    const existingId = byName.get(spec.name);
    if (existingId) {
      // Update the existing tool in place so edited specs propagate. PATCH
      // endpoint shape verified against the live API during acceptance.
      const resp = await fetch(`${TOOLS_ENDPOINT}/${encodeURIComponent(existingId)}`, {
        method: 'PATCH', headers: headers(key), body: JSON.stringify(toolBody(spec)),
      });
      if (!resp.ok) throw await toError(resp, `update tool ${spec.name}`);
      map[spec.name] = existingId;
      report('updated', spec.name);
      continue;
    }
    const resp = await fetch(TOOLS_ENDPOINT, { method: 'POST', headers: headers(key), body: JSON.stringify(toolBody(spec)) });
    if (!resp.ok) throw await toError(resp, `create tool ${spec.name}`);
    const created = await resp.json();
    // Guard the id like ensureAgent guards agent_id: a missing id would
    // otherwise be silently dropped by ensureAgent's filter(Boolean), leaving
    // the agent wired to fewer tools with no diagnostic.
    if (!created.id) throw new Error(`ElevenLabs create tool ${spec.name} response missing id`);
    map[spec.name] = created.id;
    report('created', spec.name);
  }
  return map;
}

// The shared trial agent's platform_settings for what ElevenLabs keeps of a call
// (bd med-w6gx.49). The trial consent and privacy policy texts quote these values
// (med-w6gx.43 / .47): changing one here means changing the texts.
// retention_days must not be 0: the refund reads the finished conversation for
// 30 minutes (internal/cloudserver/trial_proxy.go). Fields per
// https://elevenlabs.io/docs/api-reference/agents/update.
// delete_transcript_and_pii (default false): with retention_days 1 alone the
// transcript was still readable after 26 h (bd med-x81p). The reference does not
// say when it deletes, or whether call_duration_secs and status stay for the
// refund: not yet confirmed on a live call.
export const TRIAL_AGENT_PRIVACY = {
  privacy: { record_voice: false, retention_days: 1, delete_transcript_and_pii: true, apply_to_existing_conversations: false },
  data_collection: {},
};

// buildAgentConfig is the single source of truth for the agent body — persona,
// first message, voice, tool wiring. BOTH the BYO path (ensureAgent below) and
// the operator's trial-agent script consume it, so a prompt change reaches the
// shared trial agent on the next `pnpm trial:agent` instead of quietly diverging
// (bd med-qgnk).
//
// llmURL is the voice LLM relay base (bd med-h849): ElevenLabs POSTs
// <llmURL>/chat/completions and the relay hands the turn to the user's unlocked
// tab, which calls the user's own AI. No api_key on purpose — the relay
// authenticates by the per-call token in custom_llm_extra_body, and no AI key
// ever enters an ElevenLabs secret store. Required: a silent fallback to
// ElevenLabs' built-in LLM is exactly what this replaces.
//
// maxDurationSeconds and silenceEndCallSeconds (bd med-o7zq.22) set
// ElevenLabs' own per-call cap (conversation.max_duration_seconds) and the
// end-the-call-after-user-silence timeout (turn.silence_end_call_timeout;
// ElevenLabs default -1 = never), both per the agents API reference
// https://elevenlabs.io/docs/api-reference/agents/update. Only the shared trial
// agent's script passes them; BYO agents keep ElevenLabs' defaults.
//
// llmHeaders (bd med-k80h) goes into custom_llm.request_headers — "Headers that
// should be included in the request", a map whose values may be plain strings
// (CustomLlmRequestHeaders: string | secret/env/dynamic-variable locators), per
// https://elevenlabs.io/docs/api-reference/agents/update. Only the trial
// script passes it ({ 'X-Voice-Relay-Secret': TRIAL_VOICE_RELAY_SECRET }); the
// relay checks it on anonymous calls only. BYO agents pass nothing.
//
// requireSignedURL (bd med-ytmf) sets platform_settings.auth.enable_auth, so a
// conversation WebSocket needs a minted signed URL (agent_id alone is refused);
// without it the agent id, public in every signed URL, opens sessions on the
// operator's key. Only the trial script passes it; BYO agents keep the default.
// No allowlist: ElevenLabs allows one auth method per agent.
//
// trialPrivacy (bd med-w6gx.49) adds TRIAL_AGENT_PRIVACY to platform_settings.
// Only the trial script passes it: an agent in a person's own ElevenLabs
// account keeps whatever its owner chose there.
export function buildAgentConfig(toolIds, { productName = DEFAULT_PRODUCT_NAME, llmURL, llmHeaders, maxDurationSeconds, silenceEndCallSeconds, requireSignedURL, trialPrivacy } = {}) {
  if (!llmURL) throw new Error('buildAgentConfig: llmURL (voice LLM relay URL) is required');
  return {
    conversation_config: {
      agent: {
        prompt: {
          prompt: systemPrompt(productName),
          llm: 'custom-llm',
          custom_llm: {
            url: llmURL, model_id: 'medtracker', api_type: 'chat_completions',
            ...(llmHeaders ? { request_headers: llmHeaders } : {}),
          },
          tool_ids: toolIds,
          // Max (2-15 s, default 4): ElevenLabs aborts + re-sends a custom-LLM turn
          // after this; the relay's user-tab round trip can take longer (med-h849.13).
          cascade_timeout_seconds: 15,
          // Lets the agent switch to a language_presets language mid-call.
          // Blank description = ElevenLabs' default detection prompt.
          built_in_tools: {
            language_detection: {
              type: 'system',
              name: 'language_detection',
              description: '',
              params: { system_tool_type: 'language_detection' },
            },
          },
        },
        first_message: firstMessage(productName),
        language: 'en',
      },
      // One short filler per slow turn so the caller isn't met with silence.
      turn: {
        soft_timeout_config: {
          timeout_seconds: 2.5,
          message: 'One moment…',
          disable_until_first_user_message: true,
        },
        ...(silenceEndCallSeconds ? { silence_end_call_timeout: silenceEndCallSeconds } : {}),
      },
      tts: { voice_id: VOICE_ID, model_id: TTS_MODEL_ID },
      // Unused: custom-LLM agents refuse uploads, so in-call photos ride the AI
      // turn (med-ku8r); kept to avoid a TOOLSET_VERSION bump re-PATCHing every agent.
      conversation: {
        file_input: { enabled: true, max_files_in_memory: 1 },
        ...(maxDurationSeconds ? { max_duration_seconds: maxDurationSeconds } : {}),
      },
      language_presets: Object.fromEntries(
        Object.entries(firstMessageTranslations(productName)).map(([lang, text]) => [
          lang, {
            overrides: {
              agent: { first_message: text },
              turn: { soft_timeout_config: { message: SOFT_TIMEOUT_TRANSLATIONS[lang] } },
            },
          },
        ]),
      ),
    },
    // Lets elevenlabs-call.js's startSession({ customLlmExtraBody: { call } })
    // reach the relay as elevenlabs_extra_body — the per-call identity.
    platform_settings: {
      overrides: { custom_llm_extra_body: true },
      ...(requireSignedURL ? { auth: { enable_auth: true } } : {}),
      ...(trialPrivacy ? TRIAL_AGENT_PRIVACY : {}),
    },
  };
}

// GET an agent by id. The trial script preflights with this so a mistyped or
// foreign TRIAL_ELEVENLABS_AGENT_ID fails BEFORE any tool is created or
// PATCHed, rather than after the account's tools have already been rewritten.
export async function fetchAgent(key, agentId) {
  const resp = await fetch(`${AGENTS_ENDPOINT}/${encodeURIComponent(agentId)}`, {
    method: 'GET', headers: headers(key),
  });
  if (!resp.ok) throw await toError(resp, 'read agent');
  return resp.json();
}

// PATCH an existing agent in place. Shared with the trial script, which must
// never create an agent: TRIAL_ELEVENLABS_AGENT_ID is baked into the deployed
// server's config, so a fresh id would silently strand every trial user.
export async function patchAgent(key, agentId, config) {
  const resp = await fetch(`${AGENTS_ENDPOINT}/${encodeURIComponent(agentId)}`, {
    method: 'PATCH', headers: headers(key), body: JSON.stringify(config),
  });
  if (!resp.ok) throw await toError(resp, 'update agent');
  return agentId;
}

// Compare only the app-managed identity and relay projection. ElevenLabs adds
// defaults/metadata to GET responses that are not part of this contract.
function matchesManagedIdentity(actual, expected) {
  const agent = actual?.conversation_config?.agent;
  const wanted = expected.conversation_config.agent;
  if (agent?.prompt?.prompt !== wanted.prompt.prompt
    || agent?.first_message !== wanted.first_message
    || agent?.language !== wanted.language
    || agent?.prompt?.llm !== wanted.prompt.llm
    || agent?.prompt?.custom_llm?.url !== wanted.prompt.custom_llm.url
    || agent?.prompt?.custom_llm?.model_id !== wanted.prompt.custom_llm.model_id
    || agent?.prompt?.custom_llm?.api_type !== wanted.prompt.custom_llm.api_type
    || actual?.platform_settings?.overrides?.custom_llm_extra_body !== true) return false;
  return Object.entries(expected.conversation_config.language_presets).every(([lang, preset]) => (
    actual?.conversation_config?.language_presets?.[lang]?.overrides?.agent?.first_message
      === preset.overrides.agent.first_message
  ));
}

// llmURL: the voice LLM relay base on this account's own origin (apishim.js).
export function createElevenLabsAgentProvisioner({ settingsDomain, llmURL, productName = DEFAULT_PRODUCT_NAME }) {
  // Credential identity stays only in this closure, never in the vault/logs.
  let verified = null;
  let pending = null;
  const sameIdentity = (a, b) => a && a.agentId === b.agentId && a.key === b.key
    && a.toolsetVersion === b.toolsetVersion && a.productName === b.productName && a.llmURL === b.llmURL;

  // ensureAgent PATCHes the selected existing agent, or creates one when none
  // is selected. Persists the provisioned state and returns the agent id.
  async function ensureAgent(key, toolMap, selectedId) {
    const toolIds = TOOL_SPECS.map((s) => toolMap[s.name]).filter(Boolean);
    if (selectedId === undefined) {
      const stored = await settingsDomain.getVoiceProvisioning();
      const { elevenlabs } = await settingsDomain.readIntegrationsUnmasked();
      selectedId = (elevenlabs && elevenlabs.agent_id) || stored.agentId || '';
    }
    const config = buildAgentConfig(toolIds, { llmURL, productName });

    let agentId;
    if (selectedId) {
      agentId = await patchAgent(key, selectedId, config);
    } else {
      const resp = await fetch(`${AGENTS_ENDPOINT}/create`, {
        method: 'POST', headers: headers(key), body: JSON.stringify(config),
      });
      if (!resp.ok) throw await toError(resp, 'create agent');
      const created = await resp.json();
      agentId = created.agent_id;
      if (!agentId) throw new Error('ElevenLabs create agent response missing agent_id');
    }

    await settingsDomain.setVoiceProvisioning({ agentId, toolsetVersion: TOOLSET_VERSION, toolIds: toolMap });
    return agentId;
  }

  // A cold provisioner verifies an existing current-version agent once: the
  // instance name/relay can change without a toolset bump. Successful work is
  // memoized for this document; failures remain retryable. Version upgrades
  // still run ensureTools, while identity-only repairs retain the tool IDs.
  async function provision() {
    const [stored, { elevenlabs }] = await Promise.all([
      settingsDomain.getVoiceProvisioning(), settingsDomain.readIntegrationsUnmasked(),
    ]);
    const key = elevenlabs?.api_key;
    if (!key) throw new Error('Set your ElevenLabs API key in Settings → AI & integrations');
    const identity = {
      agentId: elevenlabs.agent_id || stored.agentId || '', key,
      toolsetVersion: stored.toolsetVersion, productName, llmURL,
    };
    if (sameIdentity(verified, identity)) return identity.agentId;
    if (pending && sameIdentity(pending.identity, identity)) return pending.promise;

    const task = { identity, promise: null };
    pending = task;
    task.promise = (async () => {
      let agentId;
      if (identity.agentId && stored.toolsetVersion === TOOLSET_VERSION) {
        const actual = await fetchAgent(key, identity.agentId);
        const expected = buildAgentConfig(TOOL_SPECS.map((s) => stored.toolIds[s.name]).filter(Boolean), { llmURL, productName });
        // Repair only remote config: persisting this snapshot could overwrite
        // newer provisioning metadata that synced during the GET/PATCH.
        agentId = matchesManagedIdentity(actual, expected)
          ? identity.agentId
          : await patchAgent(key, identity.agentId, expected);
      } else {
        const toolMap = await ensureTools(key);
        agentId = await ensureAgent(key, toolMap, identity.agentId);
      }
      if (pending === task) verified = { ...identity, agentId, toolsetVersion: TOOLSET_VERSION };
      return agentId;
    })().finally(() => {
      if (pending === task) pending = null;
    });
    return task.promise;
  }

  return { provision, ensureTools, ensureAgent };
}
