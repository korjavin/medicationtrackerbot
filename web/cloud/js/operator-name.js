// Who runs this instance and whose AI its trial uses, for user-facing copy (bd
// med-w6gx.43). The names come from <meta> tags: cmd/cloud injects them from
// its environment (appNameTags in internal/cloudserver/privacy.go), and
// ios/bundle-web.sh packs them into the local-mode bundle at build time. No tag
// = the fallback words, never a guessed name. Classic scripts call these as
// window.operatorName() / window.trialAIProvider(), which apishim.js installs.
// Output goes through textContent only.
const FALLBACK = 'the app provider';

const meta = (name, doc) => doc?.querySelector(`meta[name="medtracker-${name}"]`)?.content.trim() || '';

export function operatorName(doc = globalThis.document) {
  return meta('operator-name', doc) || FALLBACK;
}

// trialAIProvider names who gets trial AI requests: "X’s AI provider (Company)",
// or both companies when photos go to another one than text. For the consent
// text that replaces today's once approved; nothing shows it yet.
export function trialAIProvider(doc = globalThis.document) {
  const text = meta('ai-provider-name', doc);
  const photos = meta('ai-photo-provider-name', doc);
  const provider = `${operatorName(doc)}’s AI provider`;
  if (!text) return provider;
  return `${provider} (${photos && photos !== text ? `${text} for text, ${photos} for photos` : text})`;
}

// nameOperator puts the name into copy that is written with "the operator":
// the privacy manifest, whose text also feeds the generated docs table.
export function nameOperator(text, doc) {
  const name = operatorName(doc);
  return text.replace(/\bthe operator\b/gi, (m) => (m[0] === 'T' ? name.replace(/^the /, 'The ') : name));
}
