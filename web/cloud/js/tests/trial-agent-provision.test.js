// scripts/provision-trial-agent.mjs rewrites a LIVE shared production agent, so
// the safety properties are the ones worth pinning: dry run by default with no
// network call, a loud refusal instead of creating an agent when the id is
// missing, no API key on stdout/stderr, and no second copy of the prompt (bd
// med-qgnk). Driven as a subprocess because that is exactly how an operator
// runs it.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOL_SPECS, TOOLSET_VERSION, TRIAL_AGENT_PRIVACY, buildAgentConfig, toolBody } from '../elevenlabs-agent.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/provision-trial-agent.mjs');
const FAKE_KEY = 'sk_trial_fake_key_do_not_use';
const LLM_URL = 'https://app.example.com/api/voice-llm';

function run(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    // A bare env keeps a real operator key out of the assertions below.
    env: { PATH: process.env.PATH, ...env },
  });
}

describe('scripts/provision-trial-agent.mjs', () => {
  it('is wired as pnpm trial:agent', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['trial:agent']).toBe('node scripts/provision-trial-agent.mjs');
  });

  it('dry-runs by default: prints the payload, calls nothing, exits 0', () => {
    // The fake key would 401 against api.elevenlabs.io, so a zero exit here is
    // also the assertion that no request was made.
    const r = run([], { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`TOOLSET_VERSION ${TOOLSET_VERSION}`);
    expect(r.stdout).toContain('Dry run — nothing was sent.');
    for (const spec of TOOL_SPECS) expect(r.stdout).toContain(spec.name);
    expect(r.stdout).toContain('"record_voice": false');
    expect(r.stdout).toContain('"retention_days": 1');
    expect(r.stdout).toContain('"delete_transcript_and_pii": true');
    expect(r.stdout).toContain('"data_collection": {}');
  });

  it('prints the shared agent body rather than its own copy of the prompt', () => {
    const r = run(['--dry-run']);
    expect(r.status, r.stderr).toBe(0);
    const shared = buildAgentConfig([], { llmURL: LLM_URL }).conversation_config.agent;
    expect(r.stdout).toContain(shared.first_message);
    expect(r.stdout).toContain(shared.prompt.prompt.split('\n')[0]);
    // No prompt text may be re-declared in the script itself — a second copy is
    // the drift this bead exists to prevent.
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).not.toContain(shared.first_message);
    expect(src).not.toContain(shared.prompt.prompt.split('\n')[0]);
  });

  it('uses the instance identity in the shared prompt and every greeting, including the script preview', () => {
    for (const productName of ['Example Health', undefined]) {
      const name = productName || 'MyHealthBot';
      const cc = buildAgentConfig([], { llmURL: LLM_URL, productName }).conversation_config;
      expect(cc.agent.prompt.prompt.split('\n')[0]).toBe(
        `You are the user's ${name} health bot, their personal health concierge in this app, where they`,
      );
      expect(cc.agent.first_message).toBe(`I'm your ${name} health bot. Would you like to log a reading, or take a look at your numbers?`);
      const preview = run([], { PRIVACY_NAME: productName || '' });
      expect(preview.status, preview.stderr).toBe(0);
      expect(preview.stdout).toContain(cc.agent.first_message);
      for (const preset of Object.values(cc.language_presets)) {
        expect(preset.overrides.agent.first_message).toContain(name);
        expect(preview.stdout).toContain(preset.overrides.agent.first_message);
      }
    }
    expect(TOOLSET_VERSION).toBeGreaterThan(10);
  });

  it('ships a multilingual agent: v4_turbo TTS, language detection, ru preset, mirror-language prompt (bd med-qxdv)', () => {
    const cc = buildAgentConfig([], { llmURL: LLM_URL }).conversation_config;
    expect(cc.agent.language).toBe('en');
    expect(cc.tts.model_id).toBe('eleven_v4_turbo');
    expect(cc.agent.prompt.built_in_tools.language_detection.params.system_tool_type).toBe('language_detection');
    expect(cc.language_presets.ru.overrides.agent.first_message).toBeTruthy();
    expect(cc.agent.prompt.prompt).toContain('reply in the language the user is speaking');
    expect(TOOLSET_VERSION).toBeGreaterThanOrEqual(6);
  });

  it('points the agent at the voice LLM relay, never ElevenLabs\' built-in LLM (bd med-h849.3)', () => {
    const cfg = buildAgentConfig([], { llmURL: LLM_URL });
    expect(cfg.conversation_config.agent.prompt.llm).toBe('custom-llm');
    expect(cfg.conversation_config.agent.prompt.custom_llm).toEqual({
      url: LLM_URL, model_id: 'medtracker', api_type: 'chat_completions',
    });
    // Owner decision: no AI key / secret ever goes into ElevenLabs.
    expect(cfg.conversation_config.agent.prompt.custom_llm).not.toHaveProperty('api_key');
    expect(cfg.platform_settings.overrides.custom_llm_extra_body).toBe(true);
    expect(TOOLSET_VERSION).toBeGreaterThanOrEqual(8);
    // No silent fallback to the built-in LLM.
    expect(() => buildAgentConfig([])).toThrow(/llmURL/);
  });

  it('requires a signed URL on the trial agent only; BYO configs leave auth untouched (bd med-ytmf)', () => {
    expect(buildAgentConfig([], { llmURL: LLM_URL }).platform_settings).not.toHaveProperty('auth');
    const trial = buildAgentConfig([], { llmURL: LLM_URL, requireSignedURL: true }).platform_settings;
    expect(trial.auth).toEqual({ enable_auth: true });
    expect(trial.overrides.custom_llm_extra_body).toBe(true);
    const r = run([], { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake' });
    expect(r.stdout).toContain('"enable_auth": true');
  });

  it('sets the turn-timeout knobs so slow relay turns are not aborted at ~8 s (bd med-h849.13)', () => {
    const cc = buildAgentConfig([], { llmURL: LLM_URL }).conversation_config;
    expect(cc.agent.prompt.cascade_timeout_seconds).toBe(15);
    expect(cc.turn.soft_timeout_config).toEqual({
      timeout_seconds: 2.5, message: 'One moment…', disable_until_first_user_message: true,
    });
    expect(TOOLSET_VERSION).toBeGreaterThanOrEqual(9);
    // Every preset language gets its own filler, so the caller never hears English.
    for (const [lang, preset] of Object.entries(cc.language_presets)) {
      const msg = preset.overrides.turn.soft_timeout_config.message;
      expect(msg, lang).toBeTruthy();
      expect(msg, lang).not.toBe('One moment…');
    }
    const r = run([], { TRIAL_VOICE_LLM_URL: LLM_URL });
    expect(r.stdout).toContain('"cascade_timeout_seconds": 15');
    expect(r.stdout).toContain('"soft_timeout_config"');
  });

  it('dry run prints TRIAL_VOICE_LLM_URL and the custom_llm block', () => {
    const r = run([], { TRIAL_VOICE_LLM_URL: LLM_URL });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`TRIAL_VOICE_LLM_URL: ${LLM_URL}`);
    expect(r.stdout).toContain('"custom-llm"');
    const unset = run([]);
    expect(unset.status, unset.stderr).toBe(0);
    expect(unset.stdout).toContain('TRIAL_VOICE_LLM_URL: (unset');
  });

  it('caps the shared trial agent per call; BYO configs stay uncapped (bd med-o7zq.22)', () => {
    const byo = buildAgentConfig([], { llmURL: LLM_URL }).conversation_config;
    // file_input (bd med-ku8r) is on for both; only the cap differs.
    const FILE_INPUT = { enabled: true, max_files_in_memory: 1 };
    expect(byo.conversation).toEqual({ file_input: FILE_INPUT });
    expect(byo.turn).not.toHaveProperty('silence_end_call_timeout');
    const capped = buildAgentConfig([], { llmURL: LLM_URL, maxDurationSeconds: 300, silenceEndCallSeconds: 30 }).conversation_config;
    expect(capped.conversation).toEqual({ file_input: FILE_INPUT, max_duration_seconds: 300 });
    expect(capped.turn.silence_end_call_timeout).toBe(30);
    const dflt = run([], { TRIAL_VOICE_LLM_URL: LLM_URL });
    expect(dflt.status, dflt.stderr).toBe(0);
    expect(dflt.stdout).toContain('"max_duration_seconds": 120');
    expect(dflt.stdout).toContain('"silence_end_call_timeout": 30');
    const set = run([], { TRIAL_VOICE_LLM_URL: LLM_URL, TRIAL_VOICE_MAX_CALL_SECONDS: '120' });
    expect(set.stdout).toContain('"max_duration_seconds": 120');
    const bad = run([], { TRIAL_VOICE_MAX_CALL_SECONDS: '0' });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('TRIAL_VOICE_MAX_CALL_SECONDS');
  });

  it('sends the relay hop secret header from the trial agent only, never printing it (bd med-k80h)', () => {
    const SECRET = 'hop-secret-do-not-print';
    expect(buildAgentConfig([], { llmURL: LLM_URL }).conversation_config.agent.prompt.custom_llm)
      .not.toHaveProperty('request_headers');
    expect(buildAgentConfig([], { llmURL: LLM_URL, llmHeaders: { 'X-Voice-Relay-Secret': SECRET } })
      .conversation_config.agent.prompt.custom_llm.request_headers).toEqual({ 'X-Voice-Relay-Secret': SECRET });
    const set = run([], { TRIAL_VOICE_LLM_URL: LLM_URL, TRIAL_VOICE_RELAY_SECRET: SECRET });
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain('"X-Voice-Relay-Secret": "<TRIAL_VOICE_RELAY_SECRET>"');
    expect(set.stdout + set.stderr).not.toContain(SECRET);
    const unset = run([], { TRIAL_VOICE_LLM_URL: LLM_URL });
    expect(unset.stdout).not.toContain('request_headers');
  });

  it('never prints the hop secret when the agent PATCH fails and ElevenLabs echoes the body (bd med-k80h)', () => {
    const SECRET = 'hop-secret-do-not-print';
    // Fake ElevenLabs: empty tool list, tools created, agent readable, and the
    // agent PATCH answers 422 echoing the rejected custom_llm, so the secret
    // lands inside toError's 300-byte detail.
    const mock = `globalThis.fetch = async (url, opts = {}) => {
      const m = opts.method || 'GET';
      const json = (status, b) => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status });
      if (String(url).includes('/tools')) return m === 'GET' ? json(200, { tools: [] }) : json(200, { id: 'tool_x' });
      if (m === 'PATCH') return json(422, { detail: [{ msg: 'invalid', input: JSON.parse(opts.body).conversation_config.agent.prompt.custom_llm }] });
      return json(200, { access_info: { role: 'admin' } });
    };`;
    const r = run(['--apply'], {
      TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake', TRIAL_VOICE_LLM_URL: LLM_URL,
      TRIAL_VOICE_RELAY_SECRET: SECRET, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(mock)}`,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('update agent failed (422)');
    expect(r.stdout + r.stderr).not.toContain(SECRET);
  });

  it('refuses --apply without TRIAL_VOICE_LLM_URL', () => {
    const r = run(['--apply'], { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TRIAL_VOICE_LLM_URL is not set');
    expect(r.stdout).toBe('');
  });

  it('sets the typing tool-call sound per tool — ElevenLabs ignores the agent-level field', () => {
    for (const spec of TOOL_SPECS) {
      expect(toolBody(spec).tool_config).toMatchObject({ tool_call_sound: 'typing', tool_call_sound_behavior: 'always' });
    }
  });

  it('refuses to apply — never creates an agent — when the agent id is unset', () => {
    const r = run(['--apply'], { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TRIAL_ELEVENLABS_AGENT_ID is not set');
    expect(r.stdout).toBe('');
  });

  it('refuses two modes at once rather than silently applying', () => {
    for (const args of [['--apply', '--dry-run'], ['--apply', '--check'], ['--check', '--dry-run']]) {
      const r = run(args, { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake' });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stdout).toBe('');
    }
  });

  describe('trial agent privacy settings (bd med-w6gx.49)', () => {
    const SECRET = 'hop-secret-do-not-print';
    const GOOD = { privacy: { ...TRIAL_AGENT_PRIVACY.privacy }, data_collection: {} };
    const withPrivacy = (over) => ({ ...GOOD, privacy: { ...GOOD.privacy, ...over } });

    // Fake ElevenLabs, per https://elevenlabs.io/docs/api-reference/agents/get:
    // GET answers the whole agent, custom_llm.request_headers (the relay secret)
    // included, and privacy carries more fields than we set. The agent never
    // changes, so `settings` is also what the read-back after a PATCH sees.
    // Each request is logged as "REQ <method>" for the no-write assertions.
    function runLive(args, settings, { getAnswer, env } = {}) {
      const agent = {
        access_info: { role: 'admin' },
        conversation_config: { agent: { prompt: { custom_llm: { request_headers: { 'X-Voice-Relay-Secret': SECRET } } } } },
        platform_settings: settings,
      };
      const [status, body] = getAnswer || [200, JSON.stringify(agent)];
      const mock = `globalThis.fetch = async (url, opts = {}) => {
        const m = opts.method || 'GET';
        console.log('REQ ' + m);
        const json = (b) => new Response(JSON.stringify(b), { status: 200 });
        if (String(url).includes('/tools')) return m === 'GET' ? json({ tools: [] }) : json({ id: 'tool_x' });
        if (m === 'PATCH') return json({});
        return new Response(${JSON.stringify(body)}, { status: ${status} });
      };`;
      const r = run(args, {
        TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: 'agent_fake', ...env,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(mock)}`,
      });
      const out = r.stdout + r.stderr;
      for (const leak of [FAKE_KEY, SECRET, 'request_headers']) expect(out).not.toContain(leak);
      return { status: r.status, out, requests: out.match(/^REQ \w+$/gm) || [] };
    }

    it('are set on the trial agent only; BYO configs are unchanged', () => {
      expect(TRIAL_AGENT_PRIVACY).toEqual({
        privacy: { record_voice: false, retention_days: 1, delete_transcript_and_pii: true, apply_to_existing_conversations: false },
        data_collection: {},
      });
      const byo = buildAgentConfig([], { llmURL: LLM_URL });
      expect(byo.platform_settings).toEqual({ overrides: { custom_llm_extra_body: true } });
      expect(buildAgentConfig([], { llmURL: LLM_URL, trialPrivacy: true }))
        .toEqual({ ...byo, platform_settings: { ...byo.platform_settings, ...TRIAL_AGENT_PRIVACY } });
    });

    it('--check passes on a matching agent with one GET, needing only the key and the agent id', () => {
      const live = { ...withPrivacy({ zero_retention_mode: false, delete_audio: false }), analysis_items: null };
      // An apply-only setting must not stop a check, even a broken one.
      const r = runLive(['--check'], live, { env: { TRIAL_VOICE_MAX_CALL_SECONDS: 'bad' } });
      expect(r.status, r.out).toBe(0);
      expect(r.requests).toEqual(['REQ GET']);
      for (const missing of ['TRIAL_ELEVENLABS_API_KEY', 'TRIAL_ELEVENLABS_AGENT_ID']) {
        const refused = runLive(['--check'], live, { env: { [missing]: '' } });
        expect(refused.status).toBe(1);
        expect(refused.out).toContain(`${missing} is not set`);
        expect(refused.requests).toEqual([]);
      }
    });

    it.each([
      ['recording on', withPrivacy({ record_voice: true }), ['privacy.record_voice: live true, expected false']],
      ['no retention limit', withPrivacy({ retention_days: -1 }), ['privacy.retention_days: live -1, expected 1']],
      ['transcript never deleted', withPrivacy({ delete_transcript_and_pii: false }), ['privacy.delete_transcript_and_pii: live false, expected true']],
      ['transcript deletion missing', withPrivacy({ delete_transcript_and_pii: undefined }), ['privacy.delete_transcript_and_pii: live missing, expected true']],
      ['applies to existing calls', withPrivacy({ apply_to_existing_conversations: true }), ['privacy.apply_to_existing_conversations: live true, expected false']],
      ['one field missing', withPrivacy({ record_voice: undefined }), ['privacy.record_voice: live missing, expected false']],
      ['no privacy object', { data_collection: {} }, ['privacy.record_voice: live missing', 'privacy.retention_days: live missing', 'privacy.delete_transcript_and_pii: live missing', 'privacy.apply_to_existing_conversations: live missing']],
      ['data collection on', { ...GOOD, data_collection: { mood: { type: 'string' } } }, ['data_collection: live 1 field(s), expected empty']],
      ['data collection missing', { privacy: GOOD.privacy }, ['data_collection: live missing, expected empty']],
      ['data collection still attached as an analysis item', { ...GOOD, analysis_items: { data_collection: [{ id: 'x' }] } }, ['analysis_items.data_collection: live 1 item(s), expected empty']],
      ['no platform_settings', undefined, ['privacy.record_voice: live missing', 'data_collection: live missing']],
    ])('--check fails and names the field: %s', (_name, live, lines) => {
      const r = runLive(['--check'], live);
      expect(r.status).toBe(1);
      for (const line of lines) expect(r.out).toContain(`platform_settings.${line}`);
      // Nothing else is reported as different.
      expect(r.out.match(/: live /g).length).toBe(live ? lines.length : 5);
      expect(r.requests).toEqual(['REQ GET']);
    });

    it('--check fails without quoting the answer when the agent cannot be read', () => {
      const denied = runLive(['--check'], GOOD, { getAnswer: [422, `{"request_headers":"${SECRET}"}`] });
      expect(denied.status).toBe(1);
      expect(denied.out).toContain('read agent failed (422)');
      // JSON.parse quotes the text it could not parse.
      const garbled = runLive(['--check'], GOOD, { getAnswer: [200, SECRET] });
      expect(garbled.status).toBe(1);
      expect(garbled.out).toContain('no usable answer');
    });

    it('--apply reads the agent back after the PATCH and fails when the old values are still there', () => {
      const env = { TRIAL_VOICE_LLM_URL: LLM_URL, TRIAL_VOICE_RELAY_SECRET: SECRET };
      const ok = runLive(['--apply'], GOOD, { env });
      expect(ok.status, ok.out).toBe(0);
      expect(ok.requests.slice(-2)).toEqual(['REQ PATCH', 'REQ GET']);
      const stale = runLive(['--apply'], withPrivacy({ record_voice: true, retention_days: -1 }), { env });
      expect(stale.status).toBe(1);
      expect(stale.out).toContain('privacy.record_voice: live true, expected false');
      expect(stale.out).toContain('privacy.retention_days: live -1, expected 1');
    });
  });

  it('never prints the API key', () => {
    for (const args of [[], ['--apply']]) {
      const r = run(args, { TRIAL_ELEVENLABS_API_KEY: FAKE_KEY, TRIAL_ELEVENLABS_AGENT_ID: '' });
      expect(r.stdout + r.stderr).not.toContain(FAKE_KEY);
    }
  });
});
