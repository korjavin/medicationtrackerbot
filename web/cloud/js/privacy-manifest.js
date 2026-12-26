// THE PRIVACY / EGRESS MANIFEST — bd med-yor.4 (finding P1 in
// docs/2026-07-12-gpt-5.6-sol-cloud-privacy-audit.md).
//
// One structured list, one source of truth. Every place the product tells a
// user what happens to their data is derived from THIS file:
//
//   * docs/cloud-mode.md → "Privacy boundary" — the boundary table is
//     GENERATED from renderBoundaryTable() below (`pnpm privacy:docs` rewrites
//     the block between the GENERATED markers; the guard test fails if the
//     committed doc drifts from what the manifest renders).
//   * Settings → "What can the operator see?" — web/cloud/js/privacy.js derives
//     PRIVACY_ITEMS from every non-local entry's `userCopy`. Rows with
//     `mode: 'local'` (on-device mode in the iPhone and Android apps, no account) are not a cloud account's,
//     so they are disclosed in the generated doc table only.
//   * docs/cloud-mode.md → "Metadata leakage summary" — cross-checked 1:1
//     against every entry's `docSignal` by tests/privacy.drift.test.js.
//
// It replaces the old partial `docSignal` convention, whose hole was that
// `docSignal: null` entries escaped every machine check. Here there is no such
// hole: `userCopy` is mandatory (only entries explicitly covered by a sibling's
// copy may set it null, and the guard checks the sibling names them), and every
// entry renders into the generated doc table — a manifest row with no
// user-visible disclosure is structurally impossible.
//
// WHY THIS IS NOT MERELY A SECOND HAND-WRITTEN LIST:
// tests/architecture.privacy-claims.test.js derives the *set of things that
// must be disclosed* from the code itself — the outbound-HTTP / plaintext-
// handling files under internal/cloudserver/, and every literal third-party
// host in internal/cloudserver/*.go and web/cloud/js/**. Ship a new proxy, a
// new upstream host, or a new server-side plaintext path and the guard fails
// until an entry here claims it in `code`. Two hand-written lists compared to
// each other would catch nothing; this one is anchored to real call sites.
//
// ADDING AN ENTRY: fill in every field (the shape guard is strict), cite real
// `file:line` evidence (existence is checked), claim the code anchors in
// `code`, then run `pnpm privacy:docs` and commit the regenerated table.
//
// HONESTY CONSTRAINTS (inherited from med-yor.1 — do not "simplify" these away):
//   * The vault claim is TRUE and stays stated unconditionally.
//   * The carve-outs do NOT share one activation story. The operator-default
//     food DB has no toggle; RxNav is on for an account that stored no register
//     and off on the EU register, which some new accounts start on (bd
//     med-3u28.2, med-w6gx.37); it has no BYO alternative at all.
//     Flattening them into "all opt-in" is a banned pattern in the guard.

// How much the OPERATOR (whoever runs this service) can see of an entry's data.
// Rendered into the "Who sees it" column.
export const OPERATOR_VISIBILITY = {
  none: 'nothing — never touches the operator',
  ciphertext: 'ciphertext only',
  metadata: 'metadata only',
  transient: 'plaintext, transiently in memory',
  plaintext: 'plaintext in transit',
  'at-rest': 'plaintext at rest (the operator holds the unwrapping key)',
};

// The activation class. Four egress classes, deliberately not collapsed:
// off-until-enabled, on-until-disabled, no-toggle-active-on-use, and always-on. `on-device` and
// `user-initiated` cover rows that are not ongoing egress at all.
export const ACTIVATION = {
  'opt-in-consent': 'Opt-in + explicit consent (revocable in Settings → AI & integrations)',
  'opt-in': 'Opt-in',
  'no-toggle': 'No toggle — active on use',
  'opt-out': 'On by default — a setting turns it off',
  'always-on': 'Always on',
  'user-initiated': 'Only on your action',
  'on-device': 'On-device, inherent to offline use',
};

// What kind of row this is: a real carve-out (plaintext or metadata leaves the
// vault), something that looks like one but is not, an on-device exposure that
// never leaves the device, or the vault promise itself.
export const BOUNDARY = {
  'carve-out': '',
  'not-a-carve-out': ' — *not a carve-out*',
  'on-device': ' — *stays on your device*',
  vault: ' — *the vault promise*',
};

export const PRIVACY_MANIFEST = [
  // ==========================================================================
  // The vault, and what the device itself holds.
  // ==========================================================================
  {
    id: 'vault',
    feature: 'The vault (all health records)',
    boundary: 'vault',
    data: 'Medications and doses, blood pressure, weight, food, workouts, sleep, vitals, diary notes',
    destination: 'The operator\'s sync API — as ciphertext only',
    operatorVisibility: 'ciphertext',
    retention: 'Stored until you delete the account; the operator holds no key to it, ever',
    activation: 'always-on',
    activationNote: 'the default and only storage path for a cloud account (on-device mode in the iPhone and Android apps keeps the records on the phone instead — see the local-mode rows)',
    byo: 'n/a — the DEK is generated in your browser and never leaves your devices',
    evidence: ['web/cloud/js/crypto.js:1', 'internal/cloudserver/sync.go:148'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'protected',
      title: 'Your health data',
      detail: 'Your vault is stored and synced as ciphertext, and the operator cannot read it. Optional features send parts of it outside that encryption; they are listed below.',
    },
  },
  {
    // med-yor.4 gap 1: the record TYPE and record ID of every synced op are
    // wire fields the server stores unencrypted. A histogram of them plus
    // timing is a health-inference channel on its own, and the vitals record
    // ids embed the calendar day.
    id: 'record-type-tag',
    feature: 'Record types and record ids (sync tags)',
    boundary: 'carve-out',
    data: 'Which KIND of record each sync op is (`bp`, `medication`, `hrsample`, `diary`, …) and its record id — never its contents',
    destination: 'Stored beside the ciphertext in the operator\'s oplog',
    operatorVisibility: 'metadata',
    retention: 'For the life of the op or snapshot, same as the ciphertext it labels',
    activation: 'always-on',
    activationNote: 'the tag is what lets a reading device bind the AAD without a schema change',
    byo: 'n/a',
    evidence: ['web/cloud/js/sync.js:76', 'web/cloud/js/sync.js:1359', 'web/cloud/js/sync.js:1842'],
    code: { go: [], hosts: [] },
    docSignal: 'Record types + record ids (sync tags)',
    userCopy: {
      category: 'visible',
      title: 'Which kinds of record you keep, and when',
      detail: 'Each synced item is labelled with its type and id in the clear — "a blood-pressure record", "a heart-rate day", "a diary note" — so your device can verify it on the way back. The contents stay sealed, but the labels are not nothing: a profile that is mostly blood-pressure records, arriving twice a day, suggests someone monitoring hypertension, and the vitals ids carry the calendar day. Treat the shape of your record types, and their timing, as something the operator can see.',
    },
  },
  {
    // med-yor.4 gap 3: decrypted records land in IndexedDB, and a cached LDK
    // reopens the vault with no passkey prompt and no auto-lock. Documented
    // for developers in docs/cloud-crypto.md; never said in the app until now.
    id: 'local-mirror',
    feature: 'Decrypted mirror on your device + warm unlock',
    boundary: 'on-device',
    data: 'Every record you have synced, decrypted, in this browser\'s IndexedDB — plus a cached device key that reopens the vault with no passkey prompt',
    destination: 'Nowhere through the app. In the iPhone app the phone\'s own device backup (iCloud or a computer) can include it, under Apple\'s security model',
    operatorVisibility: 'none',
    retention: 'Until you sign out, delete the account, or clear site data on that browser; there is no idle auto-lock',
    activation: 'on-device',
    activationNote: 'the app renders offline, which requires a local plaintext copy',
    byo: 'n/a',
    evidence: ['web/cloud/js/localdb.js:86', 'web/cloud/js/unlock.js:339', 'web/cloud/js/unlock.js:379', 'web/cloud/js/unlock.js:450'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'device',
      title: 'A readable copy lives on this device',
      detail: 'So the app works offline, your records are decrypted and kept in this browser\'s storage, and once a device is unlocked it stays unlocked — reopening the app does not ask for your passkey again, and there is no idle auto-lock. That is convenient on your own phone and a real risk on a shared or borrowed computer: anyone who can open this browser profile can read everything. Sign out or delete the account to clear it, and think twice before unlocking on a machine you do not control. In the iPhone app the phone\'s own backup (iCloud or a computer) can include this copy, protected the way Apple protects that backup.',
    },
  },

  // ==========================================================================
  // Operational metadata — always on, inherent to running the service.
  // ==========================================================================
  {
    id: 'push-relay',
    feature: 'Push reminder relay',
    boundary: 'not-a-carve-out',
    data: 'The time a reminder fires — plus, if you linked Telegram, the time a message you send the bot arrives, and the time a new device claims your add-device code, each of which fires a content-free wake — and an opaque blob; a reminder payload is app-layer encrypted under the push key on top of RFC 8291',
    destination: 'The operator\'s queue, then your browser vendor\'s push service (FCM / APNs / Mozilla)',
    operatorVisibility: 'ciphertext',
    retention: 'The queue entry is deleted once sent; the subscription endpoint persists until you disable push',
    activation: 'opt-in',
    activationNote: 'you grant notification permission',
    byo: 'n/a',
    evidence: ['internal/cloudserver/push.go:215', 'internal/cloudserver/relay.go:86', 'internal/cloudserver/relay.go:381'],
    code: {
      go: ['internal/cloudserver/relay.go', 'internal/cloudserver/push.go'],
      hosts: [],
    },
    docSignal: 'Reminder timing',
    userCopy: {
      category: 'visible',
      title: 'When your reminders fire',
      detail: 'A reminder is a blind alarm clock: the server knows a reminder is due at a time, but its content stays sealed. Your push subscription endpoint also tells the operator which browser vendor you use, and that vendor sees the ciphertext and its timing. Sending your bot a message also fires a wake push carrying no text at all, so an open tab records it immediately — that timing reaches your push vendor too. A new device claiming your add-device code fires one more, asking you to come back and approve it.',
    },
  },
  {
    id: 'native-push',
    feature: 'Native app push wake',
    boundary: 'carve-out',
    data: 'A push token for this phone (a stable per-install identifier issued by Apple or Google), stored next to your account; the fact that the operator pushed a content-free wake to it at a given time. On Android, asking for the token also registers a Firebase installation id with Google; it stays between the phone and Google, the operator never receives it',
    destination: 'The operator\'s relay, then Apple (APNs) or Google (FCM); on Android the phone also sends the Firebase installation id straight to Google',
    operatorVisibility: 'metadata',
    retention: 'Token: until you choose "Use this phone without an account" or "Switch account" on that phone, delete the account, or Apple or Google report the token dead (if we cannot delete the token when you leave or switch, it stays until one of the other cases applies); an account keeps only its 10 most recently used tokens. Firebase installation id: under Google\'s current rules, kept by Google until the app is removed or unused for about 9 months, then deleted by Google within 180 days; leaving the account does not delete it',
    activation: 'opt-in',
    activationNote: 'when you allow notifications in the iPhone or Android app with an account; the iPhone app does not register yet',
    byo: 'n/a',
    evidence: ['internal/cloudserver/relay.go:729', 'internal/cloudserver/nativepush.go:45', 'android/app/src/main/java/com/example/medtracker/Push.kt:80'],
    code: {
      go: ['internal/cloudserver/nativepush.go'],
      hosts: ['api.push.apple.com', 'api.sandbox.push.apple.com', 'fcm.googleapis.com', 'oauth2.googleapis.com'],
    },
    docSignal: 'Native push token',
    userCopy: {
      category: 'visible',
      title: 'Wake-ups for the phone app',
      detail: 'The phone app can be woken by a notification whose text is a fixed line ("Open the app to record what you sent" or "Open the app to keep reminders running"), never your data. The operator stores your phone\'s push token and knows when a wake was sent; Apple or Google issue the push token and see that a notification went to your phone, never its content. On Android, getting the push token also registers a Firebase installation id with Google; the operator never receives it, and under Google\'s current rules Google keeps it until the app is removed or unused for about 9 months, then deletes it within 180 days, so leaving the account does not delete it. Today only the Android app registers; the iPhone app does not yet.',
    },
  },
  {
    id: 'account-existence',
    feature: 'Account existence + subdomain',
    boundary: 'carve-out',
    data: 'That an account exists, its subdomain, and its creation date; if someone asked the operator to delete the account, the date of that request (only the operator sees it)',
    destination: 'The operator; DNS/SNI observers on the network',
    operatorVisibility: 'metadata',
    retention: 'For the life of the account; the date of a deletion request until it is cancelled',
    activation: 'always-on',
    activationNote: 'a per-user origin is how the app is served',
    byo: 'n/a',
    evidence: ['internal/cloudstore/migrations/001_init.sql:3', 'internal/cloudstore/migrations/039_delete_requested.sql:8'],
    code: { go: [], hosts: [] },
    docSignal: 'Subdomain (≈ account existence)',
    userCopy: {
      category: 'visible',
      title: 'That your account exists',
      detail: 'Your account lives at its own subdomain, so the operator (and, over the network, DNS observers) can tell an account exists. The wildcard certificate keeps the name out of public certificate logs. If someone asks the operator to delete your account, the date of that request is stored with it until the account is deleted or the request is cancelled.',
    },
  },
  {
    // med-r1j2.1: the add-a-device hand-off (protocol v2) sends a coarse
    // platform label so the origin can say "<platform> wants to join"; it is
    // kept on the enrolled credential for the devices list. Enum only — no
    // device name, model or user agent.
    id: 'device-platform-label',
    feature: 'Device platform label',
    boundary: 'carve-out',
    data: 'Whether a device you added with a code is a web browser, an Android phone or an iPhone (`web` / `android` / `ios`) — never its name, model or browser',
    destination: 'The operator, stored with that device\'s passkey record',
    operatorVisibility: 'metadata',
    retention: 'Until you remove that device; the hand-off slot carrying it is deleted within ten minutes',
    activation: 'user-initiated',
    activationNote: 'only when you add a device with a code from another device',
    byo: 'n/a',
    evidence: ['internal/cloudserver/transfer.go:42', 'internal/cloudserver/device.go:48'],
    code: { go: [], hosts: [] },
    docSignal: 'Device platform label',
    userCopy: {
      category: 'visible',
      title: 'What kind of device you added',
      detail: 'When you add a device with a code, the operator records whether it is a web browser, an Android phone or an iPhone, so your devices list can tell them apart. Nothing more specific — no device name, model or browser version.',
    },
  },
  {
    id: 'sync-metadata',
    feature: 'Sync cadence, blob sizes, IPs',
    boundary: 'carve-out',
    data: 'How often each device syncs, how big each encrypted blob is, and the IP it came from',
    destination: 'The operator',
    operatorVisibility: 'metadata',
    retention: 'Row timestamps persist with the oplog; request logs per the operator\'s retention policy',
    activation: 'always-on',
    activationNote: 'syncing is how your devices agree',
    byo: 'n/a',
    evidence: ['internal/cloudserver/sync.go:119', 'internal/cloudserver/sync.go:140', 'internal/cloudserver/rate_limit.go:30'],
    code: { go: [], hosts: [] },
    docSignal: 'Sync cadence, blob sizes, IPs',
    userCopy: {
      category: 'visible',
      title: 'When and how much you sync',
      detail: 'How often your device syncs, the size of each encrypted blob, and your IP address — the same as any sync service sees. None of it is your health content, but it is not nothing either: sync bursts, reminder times and message arrivals sketch your daily routine, and blob sizes hint at how much you record. Treat it as metadata that can be inferred from, not as "no signal".',
    },
  },
  {
    // med-1yi5.3: the blind workout-share short link (plans; gyms since
    // med-8j5w.3 — same route, same construction). The ciphertext
    // crosses the operator (stored 30 days, served to whoever opens the
    // link) but the AES key rides only in the URL fragment, which no server
    // ever sees — so this is filed as not-a-carve-out with ciphertext
    // visibility, and the metadata the operator does learn (ciphertext size,
    // which account minted the link, which account/IP resolved it and when)
    // is the docSignal row in the cloud-mode.md leakage summary. The resolve
    // fetch omits credentials (the route is unauthenticated), but the request
    // Host still identifies the resolving account — that is disclosed, not
    // hidden.
    id: 'workout-share-link',
    feature: 'Workout plan and gym share links',
    boundary: 'not-a-carve-out',
    data: 'The encrypted workout plan or gym equipment list (ciphertext only — the key never leaves the link fragment)',
    destination: "The operator's share-link store, served back to anyone who opens the link",
    operatorVisibility: 'ciphertext',
    retention: '30 days, then deleted (also deleted with the account)',
    activation: 'user-initiated',
    activationNote: 'when you tap Share on a workout plan or a gym',
    byo: 'n/a',
    evidence: ['web/static/js/features/workout/share.js:257', 'internal/cloudserver/share.go:179'],
    code: { go: ['internal/cloudserver/share.go'], hosts: [] },
    docSignal: 'Share-link ciphertext size + minting account + resolver account/IP/time',
    userCopy: {
      category: 'visible',
      title: 'Workout plans and gyms you share by link',
      detail: 'When you share a workout plan or a gym by link, it is encrypted in your browser under a key that rides only in the link fragment; the operator stores the ciphertext for 30 days and can see that you created a share, never what is in it. Opening a link inside the app reaches the operator from your own account address, so the operator can also tell which account opened which share, and when.',
    },
  },
  {
    // med-ta2n.10 (owner accepted the carve-out, med-ta2n epic notes): the
    // invite landing's "Get the app for Android" opens Google Play with the
    // whole invite URL — claim token included — as the install referrer, so
    // the freshly installed app can sign in on first launch. The App Store
    // link carries no invite. Before the account exists, so no vault data.
    id: 'invite-play-referrer',
    feature: 'Invite link → "Get the app" on Android (Play install referrer)',
    boundary: 'carve-out',
    data: 'The invite link itself, including its one-time claim token (no health data — the account is still empty)',
    destination: 'Google Play, browser-direct, which hands it to the Med Tracker app on its first launch',
    operatorVisibility: 'none',
    retention: 'Per Google Play\'s own policy; the token stops working once the invite is claimed or expires (14 days by default, CLOUD_CLAIM_TTL)',
    activation: 'user-initiated',
    activationNote: 'only when you tap "Get the app for Android" on an invite page; iPhone and "Continue in the browser" send nothing to a store',
    byo: 'n/a — tap "Continue in the browser", or install the app first and paste the invite in it',
    evidence: ['web/cloud/js/invite-landing.js:93', 'web/cloud/js/invite-landing.js:83', 'web/cloud/js/invite-landing.js:189'],
    code: { go: [], hosts: ['play.google.com', 'apps.apple.com'] },
    docSignal: null,
    userCopy: {
      category: 'leaves',
      title: 'Invite links opened on Android',
      detail: 'When you open an invite on an Android phone and tap "Get the app for Android", the invite link — with its one-time sign-in token — goes to Google Play, so the app can pick up your invite the first time it opens. It carries no health data, and the token stops working once the invite is used or expires. "Continue in the browser" and the iPhone App Store link send nothing to a store.',
    },
  },

  // ==========================================================================
  // Operator-trial provider keys — plaintext through the operator, by design.
  // ==========================================================================
  {
    id: 'trial-ai',
    feature: 'Trial AI (operator\'s AI key)',
    boundary: 'carve-out',
    data: 'The meal or activity description you typed or sent to the Telegram bot, meal PHOTOS with their captions, the names of up to 150 foods from your food list, sent with each meal parse so the model can match them, workout-sheet PHOTOS with the names in the plan they were printed from (plan, days, exercises), and exercise NAMES to sort by muscle group (a new exercise left on Auto is sent automatically if the app can\'t sort it by itself), in plaintext; an explicit trial Check key sends only a tiny health-data-free sample prompt',
    destination: 'The operator\'s server, then the operator\'s AI provider account (the AI provider the operator chose: Anthropic, or a service with an OpenAI-compatible interface; photos may go to a different one)',
    operatorVisibility: 'plaintext',
    retention: 'Not stored by the app; the provider\'s own retention applies (cloud-operations-security.md §5)',
    activation: 'opt-in-consent',
    activationNote: 'the `ai` consent scope; skipping key setup is not consent',
    byo: 'Add your own OpenAI key and the request goes browser-direct, never through the operator; a photo key alone covers only photos',
    evidence: [
      'internal/cloudserver/trial_proxy.go:287',
      'internal/cloudserver/trial.go:99',
      'web/cloud/js/aiclient.js:552',
      'web/cloud/js/aiclient.js:627',
      'web/cloud/js/aiclient.js:790',
      'web/cloud/js/aiclient.js:822',
      'web/cloud/js/aiclient.js:853',
      'web/cloud/js/aiclient.js:911',
      'web/cloud/js/aiclient.js:962',
      'web/domain/foodai.js:208',
      'web/static/js/features/workout/scan.js:53',
      'web/static/js/features/workout/library.js:572',
      'web/domain/settings.js:674',
    ],
    code: { go: ['internal/cloudserver/trial_proxy.go', 'internal/cloudserver/trial_anthropic.go'], hosts: ['api.openai.com', 'api.anthropic.com'] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Trial AI prompts, if you use the operator\'s key',
      detail: 'If you use the shared trial AI instead of your own key, these pass through the operator\'s server to the operator\'s AI provider account: your meal descriptions, workout descriptions, meal photos with their captions, the names of up to 150 foods from your food list (so the AI can match them), workout-sheet photos with the names in the plan they were printed from, and the names of exercises the AI sorts by muscle group. When you add an exercise and leave its muscle group on Auto, its name is sent automatically if the app can\'t sort it by itself. Food and activity messages and food photos you send to the Telegram bot are included. The operator chooses the AI provider: Anthropic, or a service with an OpenAI-compatible interface; photos may go to a different one than text. This only happens with your explicit consent — you are asked on first use, and can revoke it any time in Settings → AI & integrations. An explicit trial Check key sends only a tiny sample prompt, under the same consent and trial allowance. Add your own key there and these requests go straight to your own provider; a photo key alone covers only photos.',
    },
  },
  {
    // med-yor.4 gap 2: the free-text Telegram agent and the Journey narrator
    // share aiClient.chat, so on the trial key BOTH cross the operator —
    // including the vault data the agent's tools read back into the messages.
    id: 'trial-chat',
    feature: 'Trial AI assistant (Telegram free text + tool results)',
    boundary: 'carve-out',
    data: 'The Telegram message you sent, the last few messages and replies from the past hour, the short notes the assistant saved about how you phrase things, AND every record it looks up to answer you — any part of your vault (blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers, notes), including data imported from Apple Health or Health Connect — carried back into the conversation as tool results. When it logs a meal from a description, that description and the food names go to the AI provider like a meal you type (see Trial AI)',
    destination: 'The operator\'s server, then the operator\'s AI provider account (the AI provider the operator chose: Anthropic, or a service with an OpenAI-compatible interface). The answer goes to your Telegram chat (see telegram-relay)',
    operatorVisibility: 'plaintext',
    retention: 'Our server passes it on and does not store it; the last five exchanges and the notes are kept in your encrypted vault; provider retention applies',
    activation: 'opt-in-consent',
    activationNote: 'the `tg` consent scope, separate from meal parsing',
    byo: 'With your own OpenAI key the whole loop runs browser-direct',
    evidence: [
      'web/cloud/js/tg-agent.js:121',
      'web/cloud/js/tg-agent.js:174',
      'web/cloud/js/tg-agent.js:205',
      'web/cloud/js/inbox-apply.js:106',
      'web/cloud/js/inbox-apply.js:125',
      'web/cloud/js/inbox-apply.js:1223',
      'web/cloud/js/aiclient.js:1001',
      'web/cloud/js/health-import.js:27',
    ],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Telegram assistant answers, if you use the trial key',
      detail: 'When the Telegram assistant answers you on the trial key, your message, the last few messages and replies from the past hour, short notes it saved about how you phrase things, AND the records it looks up to answer you pass through the operator\'s server to the operator\'s AI provider account. It can look up any of your records, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or notes, including data imported from Apple Health or Health Connect. When it logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type. The answer is sent to your Telegram chat, so Telegram has it, with any health data in it. This has its own consent, separate from meal parsing, asked on first use and revocable in Settings → AI & integrations.',
    },
  },
  {
    // Called out separately by the audit. The narrator's own header comment
    // says it goes browser-direct: it does not — it rides the same
    // aiClient.chat trial fallback, under the same `tg` consent scope.
    id: 'gamification-narration',
    feature: 'Journey narration summaries',
    boundary: 'carve-out',
    data: 'Already-computed summaries — the weekly recap\'s weight-goal progress (goal direction, share of the way there, trend change and distance in kg, weigh-in days, milestones reached), workouts done vs scheduled, the week\'s BP mean vs target and days measured, and the chosen next-week intention; plus workout stats, chapter and experiment state, and revealed discoveries and experiment verdicts as their card text — which for the goal probes and goal-lever trials includes a weight-trend change in kg (per week, or per weigh-in step). Never raw records, dates or body weight',
    destination: 'Your own OpenAI(-compatible) endpoint, or — with no key of your own — the operator\'s server and the operator\'s AI provider account (the AI provider the operator chose: Anthropic, or a service with an OpenAI-compatible interface)',
    operatorVisibility: 'plaintext',
    retention: 'Not stored by the app; provider retention applies',
    activation: 'opt-in-consent',
    activationNote: 'shares the `tg` consent scope with the Telegram assistant; refusal degrades to the deterministic card; not reachable while the Journey screen is hidden (med-8xw5)',
    byo: 'With your own OpenAI key the summary goes browser-direct',
    evidence: [
      'web/cloud/js/gamification-narrator.js:68',
      'web/cloud/js/gamification-narrator.js:177',
      'web/cloud/js/apishim.js:1840',
      'web/cloud/js/aiclient.js:1001',
    ],
    code: { go: [], hosts: [] },
    docSignal: null,
    // bd med-8xw5: the Journey screen and its AI story switch are hidden from
    // the UI; mode.narration is kept, its only caller (journey.js) never runs.
    // When this screen returns, the same PR puts the weekly summaries back into
    // docs/privacy-policy.md 3a and the section 7 AI row (bd med-w6gx.47).
    userCopy: {
      category: 'visible',
      title: 'Journey narration (hidden for now)',
      detail: 'The Journey screen and its AI story switch are hidden from the app for now, so no narration is sent while they are hidden; your setting is kept as it was. When available, the Journey screen can turn its already-computed numbers into a few written sentences — for the weekly recap, your weight-goal progress (how far along you are, the week\'s trend change and remaining distance in kg, weigh-in days, milestones), workouts done vs scheduled, your week\'s average blood pressure vs your target, and the intention you picked for next week; experiment suggestions also carry your revealed discoveries and trial results as written, which can include how your weight trend moved in kg per week. Those summary numbers go to your own AI provider, or, with no key of your own, through the operator\'s trial account under the same consent as the Telegram assistant. Raw records are never sent, and declining just leaves the plain deterministic card in place.',
    },
  },
  {
    id: 'trial-voice',
    feature: 'Trial voice (operator\'s ElevenLabs key)',
    boundary: 'carve-out',
    data: 'Your voice audio, the transcript, and the agent conversation — including every record the agent looks up in your vault, even the parts it doesn\'t say aloud: any part of your health record (blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers, notes), data imported from Apple Health or Health Connect included. The agent\'s answers are written by the operator\'s trial AI account (your own AI provider if you set an AI key; see the voice-llm-relay row), which receives the same conversation each time you speak. When the agent logs a meal from a description, that description and the food names go to the AI provider like a meal you type (see Trial AI). A photo you send during the call does not go to ElevenLabs: your browser keeps it in memory for one turn and sends it, with the conversation so far, to the AI provider that handles photos — with no AI key of your own, through the operator\'s trial AI proxy to the trial vision model',
    destination: 'The operator mints the signed URL, then the operator\'s ElevenLabs account; the answers come from the operator\'s trial AI account, or your own AI provider if you set an AI key. Call photos: browser → the operator\'s trial AI proxy (in transit only, like trial text turns) → the trial vision model; never ElevenLabs, never the voice relay socket',
    operatorVisibility: 'plaintext',
    // The recording and 1-day settings live in the ElevenLabs account, not in code.
    retention: 'Not stored by the app. In the operator\'s ElevenLabs account the recording is not saved and the transcript is kept for about 1 day; the operator could open it in that time. Beyond that, ElevenLabs handles it under its own terms and may keep it for a time. A call photo lives only in the call tab\'s memory until the next turn is sent or the call ends; the trial proxy neither stores nor logs it',
    activation: 'opt-in-consent',
    activationNote: 'the `voice` consent scope, separate again',
    byo: 'With your own ElevenLabs key the operator does not mint the signed URL or see the audio; the answer relay still applies (voice-llm-relay). With your own AI key a call photo goes browser-direct to that provider (byo-openai)',
    evidence: [
      'internal/cloudserver/trial_proxy.go:133',
      'internal/cloudserver/trial_proxy.go:180',
      'web/static/js/features/elevenlabs-call.js:117',
      'web/static/js/features/elevenlabs-call.js:190',
      'web/static/js/features/elevenlabs-call.js:363',
      'web/static/js/features/elevenlabs-call.js:886',
      'web/cloud/js/voice-llm-responder.js:219',
      'web/cloud/js/aiclient.js:1027',
      'web/cloud/js/health-import.js:27',
    ],
    code: { go: ['internal/cloudserver/trial_proxy.go'], hosts: ['api.elevenlabs.io'] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Trial voice calls, if you use the operator\'s key',
      detail: 'Trial voice calls run on the operator\'s ElevenLabs account, so your voice audio, its transcript and the agent conversation pass through it. To answer you, the agent looks up any of your records, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or notes, including data imported from Apple Health or Health Connect. The agent\'s answers are written by the operator\'s trial AI account (the same provider as the trial AI) or, if you set an AI key, your own provider; it gets the conversation so far each time you speak, relayed through the operator\'s server. Both ElevenLabs and the AI provider get what the agent looks up, even the parts it doesn\'t say aloud. When the agent logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type. The recording is not saved. The transcript is kept in the operator\'s ElevenLabs account for about 1 day, and the operator could open it in that time. Beyond that, ElevenLabs handles it under its own terms and may keep it for a time. This requires your explicit consent: asked on first use, revocable in Settings → AI & integrations. With your own ElevenLabs key the signed URL and the ElevenLabs account are yours, but the answers still relay through the operator\'s server (see the voice-LLM relay). A photo you send during a call never goes to ElevenLabs: your browser holds it in memory and sends it, with the conversation so far, to the AI provider that handles photos — your own provider if you set an AI key, otherwise through the operator\'s trial AI proxy, which sees it in transit and neither stores nor logs it.',
    },
  },

  {
    id: 'voice-llm-relay',
    feature: 'Voice agent\'s answers pass through the operator\'s server',
    boundary: 'carve-out',
    data: 'Each voice turn ElevenLabs sends to be answered: the transcript so far, every record the agent looked up in your vault, even the parts it doesn\'t say aloud (any part of your health record, data imported from Apple Health or Health Connect included), and the agent\'s instructions. On a cloud account a photo you send during the call does not cross it: your browser adds it to the turn after the relay hands that turn over (anonymous on-device trial calls differ: see local-voice)',
    destination: 'The operator\'s server in transit only, then your browser, then your own AI provider (BYO key) or the operator\'s trial AI account (no key)',
    operatorVisibility: 'plaintext',
    retention: 'Not stored and not logged beyond account, call fingerprint, byte counts, duration, time-to-first-chunk and outcome',
    activation: 'no-toggle',
    activationNote: 'whenever a voice call runs; trial users already consented via the `voice` scope, with your own AI key there is no extra prompt; with only an ElevenLabs key (no AI key) the call asks for the `voice` consent first, because the trial AI answers',
    byo: 'Your AI key never leaves your browser; the relay cannot be end-to-end encrypted because ElevenLabs is the sender and speaks plaintext',
    evidence: [
      'internal/cloudserver/voice_llm_relay.go:832',
      'internal/cloudserver/voice_llm_relay.go:924',
      'internal/cloudserver/voice_llm_relay.go:989',
      'web/cloud/js/voice-llm-responder.js:219',
      'web/cloud/js/aiclient.js:1027',
      'web/static/js/features/elevenlabs-call.js:195',
      'web/cloud/js/health-import.js:27',
    ],
    code: { go: ['internal/cloudserver/voice_llm_relay.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Voice agent answers pass through the operator\'s server',
      detail: 'The voice agent\'s replies are written by an AI model, not by ElevenLabs. For every turn ElevenLabs sends the conversation so far, the records the agent looked up in your vault (even the parts it doesn\'t say aloud, and including data imported from Apple Health or Health Connect) and the agent\'s instructions to the operator\'s server, which passes them in transit to your unlocked browser; your browser calls your own AI provider (or, if you have no AI key of your own, the operator\'s trial AI account, which asks for your voice consent first) and streams the answer back. The operator\'s server can see that content while it passes through, because ElevenLabs sends it in plaintext and it cannot be end-to-end encrypted; it is never stored, and logs keep only sizes and timings. With your account, a photo you send during the call never crosses this relay: your browser adds it to the turn itself. Your own AI key never leaves your browser.',
    },
  },

  // ==========================================================================
  // BYO-key paths — browser-direct, the operator is never in the path.
  // ==========================================================================
  {
    id: 'byo-openai',
    feature: 'AI with your own OpenAI(-compatible) key',
    boundary: 'not-a-carve-out',
    data: 'Meal and activity descriptions, meal photos with their captions, the names of up to 150 foods from your food list, sent with each meal parse so the model can match them, workout-sheet photos with the names in the plan they were printed from, exercise names to sort by muscle group (a new exercise left on Auto is sent automatically if the app can\'t sort it by itself); for the Telegram assistant your message, the last few messages and replies from the past hour, its short notes about how you phrase things and every record it looks up; for voice calls the conversation so far, every record the agent looks up and the photos you send, which go with the conversation to your photo provider; a meal the Telegram assistant, the voice agent or a connected AI app logs from a description, with the food names, like a meal you type (looked-up records can be any part of your vault, data imported from Apple Health or Health Connect included); Journey narration summaries, plus health-data-free model-list and tiny Check key requests in Settings',
    destination: 'Your configured endpoint, browser-direct',
    operatorVisibility: 'none',
    retention: 'Whatever your provider does; the operator stores nothing',
    activation: 'no-toggle',
    activationNote: 'whenever you have a key set and use an AI feature, press "Load models", or explicitly press "Check key" with a permitted draft/saved provider key in Settings',
    byo: 'This IS the BYO path',
    evidence: [
      'web/cloud/js/aiclient.js:334',
      'web/cloud/js/aiclient.js:368',
      'web/cloud/js/aiclient.js:400',
      'web/cloud/js/aiclient.js:627',
      'web/cloud/js/aiclient.js:790',
      'web/cloud/js/aiclient.js:822',
      'web/cloud/js/aiclient.js:853',
      'web/cloud/js/aiclient.js:911',
      'web/cloud/js/aiclient.js:962',
      'web/cloud/js/aiclient.js:1001',
      'web/cloud/js/aiclient.js:1027',
      'web/cloud/js/tg-agent.js:174',
      'web/cloud/js/health-import.js:27',
    ],
    code: { go: [], hosts: ['api.openai.com'] },
    docSignal: 'Meal descriptions + photos (AI parsing)',
    userCopy: {
      category: 'leaves',
      title: 'AI meal parsing with your own key',
      detail: 'When you use your own OpenAI-compatible key, these go straight from your browser to that provider: meal descriptions, meal photos with their captions, the names of up to 150 foods from your food list, workout descriptions, workout-sheet photos with the names in the plan they were printed from, the names of exercises it sorts by muscle group (a new exercise left on Auto is sent automatically if the app can\'t sort it by itself), photos you send during a voice call (with the conversation so far), and assistant conversations. When the Telegram assistant, the voice agent or an AI app you connect logs a meal from a description, that description and the names from your food list go there too, like a meal you type. For the Telegram assistant that is your message, the last few messages and replies from the past hour, short notes it saved about how you phrase things, and the records it looks up, which can be any of your records, including data imported from Apple Health or Health Connect. Voice conversations carry the same kind of records and reach your browser through the operator\'s server first (see the voice relay). Model Choose and Check key in Settings use the same direct connection without health data. Check key makes one tiny completion request with the selected draft or saved key, saves no settings, and may incur a small provider charge.',
    },
  },
  {
    // The audit lists ElevenLabs audio / transcripts / tool names / tool
    // RESULTS as an omission: the agent and its client tools are provisioned
    // browser-direct with your vault key, and the tools hand back real vault
    // data inside the conversation — and since med-eas.82 the agent's tool set
    // reaches the whole operation catalog, not a fixed handful of domains.
    id: 'byo-elevenlabs',
    feature: 'Voice with your own ElevenLabs key',
    boundary: 'not-a-carve-out',
    data: 'Voice audio, transcripts, the tool definitions this app provisions, and the tool RESULTS — the agent can call any operation in the app catalog, so it can look up any part of your health record (blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers, diary notes), data imported from Apple Health or Health Connect included, and everything it looks up goes into the conversation, even the parts it doesn\'t say aloud',
    destination: 'api.elevenlabs.io, browser-direct; the agent\'s answers are relayed through the operator\'s server (see the voice-llm-relay row): the operator sees those turns in transit, but never the audio',
    operatorVisibility: 'plaintext',
    retention: 'ElevenLabs retains the conversation per your ElevenLabs account settings; the provisioned agent and tool definitions persist in that account until deleted',
    activation: 'no-toggle',
    activationNote: 'whenever you start a voice call with your own key set',
    byo: 'This IS the BYO path for audio and tools; the LLM leg relays through the operator\'s server in transit (voice-llm-relay)',
    evidence: [
      'web/cloud/js/elevenlabs-agent.js:12',
      'web/cloud/js/elevenlabs-agent.js:13',
      'web/cloud/js/elevenlabs-agent.js:223',
      'web/cloud/js/elevenlabs-signed-url.js:8',
      'web/static/js/features/elevenlabs-call.js:195',
      'web/static/js/features/elevenlabs-call.js:363',
      'web/cloud/js/health-import.js:27',
    ],
    code: { go: [], hosts: ['api.elevenlabs.io'] },
    docSignal: 'Voice audio, transcripts + tool results (ElevenLabs)',
    userCopy: {
      category: 'leaves',
      title: 'Voice calls with your own ElevenLabs key',
      detail: 'A voice call sends your audio to ElevenLabs and gets speech back, so ElevenLabs sees what you say and the transcript of it. It also sees the answers and every record the agent looks up to give them, even the parts it doesn\'t say aloud. The agent can look up any of your records, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or diary notes, including data imported from Apple Health or Health Connect. The app also creates an agent and its tools in your ElevenLabs account on first use. Audio, transcripts and tool calls go browser-direct. The agent\'s answers are the exception: ElevenLabs sends each turn (the transcript so far, tool results and the agent\'s instructions) to the operator\'s server, which passes it in transit to your browser; your browser asks your own AI provider (or, with no AI key set, the operator\'s trial AI account, after asking for your voice consent) and streams the reply back. The operator\'s server does not store or log that content, and your AI key never leaves your browser.',
    },
  },
  {
    id: 'food-byo',
    feature: 'Food search with your own food-DB endpoint',
    boundary: 'not-a-carve-out',
    data: 'Search terms and scanned barcodes',
    destination: 'Your configured food-DB endpoint, browser-direct',
    operatorVisibility: 'none',
    retention: 'Whatever your endpoint does',
    activation: 'no-toggle',
    activationNote: 'whenever you search food with your own endpoint set',
    byo: 'This IS the BYO path — setting an endpoint is what removes the operator',
    evidence: ['web/cloud/js/fooddb.js:98', 'web/cloud/js/fooddb.js:104'],
    code: { go: [], hosts: [] },
    docSignal: null,
    // Deliberately no separate in-app item: the `food-operator` copy names both
    // the proxied and the browser-direct path in one place, which is how a user
    // actually needs to read it (which one am I on?).
    userCopy: null,
    userCopyCoveredBy: 'food-operator',
  },

  // ==========================================================================
  // Telegram.
  // ==========================================================================
  {
    id: 'telegram-relay',
    feature: 'Telegram relay',
    boundary: 'carve-out',
    data: 'Outbound reminder and confirmation text the client composes, and the assistant\'s answers with any health data in them (imported data included), forwarded verbatim; a fixed message the server writes itself, asking you to open the app, if it hasn\'t accepted a new plan for days and your reminders are running low or have run out; the opaque medication ids a dose reminder names, stored on its queued row; with each schedule upload, the dose slots of the last 6 hours still due (slot time, opaque medication ids and the re-reminder text at your verbosity), so the relay keeps re-reminding exactly those; your chat id',
    destination: 'The operator\'s relay, then api.telegram.org',
    operatorVisibility: 'plaintext',
    retention: 'Reminder text is stored readable on the server until the server has processed the reminder or until you unlink Telegram (with detailed reminders it includes medication names), then erased from the queued entry. That can be later than the reminder\'s time, for example if our server is down or its database can\'t be updated. If the reminder repeats, the text for the repeat is kept the same way until that repeat is processed or the dose is recorded; the medication ids and dose-slot key stay on the sent row for 48 hours so a later Confirm tap still resolves, then are erased; our server log keeps your Telegram user id, the chat\'s id, your bot\'s name and id, and the size of messages you send the bot, never their text. If a reminder at the last scheduled time in your latest plan goes to Telegram, our server saves a separate copy of its scheduled time. Cancelling that reminder leaves this copy in place. We remove it when our server accepts a new plan, you unlink Telegram, or about 90 days after we received the plan, whichever comes first. For plans already on our server when this feature started, we may use the last reminder still on file for that plan. Telegram keeps the chat',
    activation: 'opt-in',
    activationNote: 'requires you to link your own bot',
    byo: 'The bot is yours; a chat bot cannot be made end-to-end encrypted',
    evidence: [
      'internal/cloudserver/push.go:407',
      'internal/cloudserver/telegram.go:1228',
      'internal/cloudserver/telegram.go:1479',
      'internal/cloudserver/telegram.go:1752',
      'internal/cloudserver/telegram.go:2506',
      'internal/cloudserver/relay.go:595',
      'internal/cloudserver/inbox.go:287',
      'web/cloud/js/inbox-apply.js:561',
    ],
    code: {
      go: [
        'internal/cloudserver/telegram.go',
        'internal/cloudserver/relay.go',
        'internal/cloudserver/inbox.go',
        'internal/cloudserver/push.go',
      ],
      hosts: ['t.me'],
    },
    docSignal: 'TG bot token, chat id, TG message text (both directions) in transit',
    userCopy: {
      category: 'visible',
      title: 'Telegram chat + reminders, if you turn them on',
      detail: 'A chat bot cannot be end-to-end encrypted, so text crosses the relay in plain text both ways. Reminders it sends carry the detail you choose — "Medication time" with no names (generic), or the medication named (detailed) — in Settings → Reminders & notifications. If our server hasn\'t accepted a new plan for days and your reminders are running low or have run out, it may send your Telegram chat a fixed message asking you to open the app. If a reminder at the last scheduled time in your latest plan goes to Telegram, our server saves a separate copy of its scheduled time to choose when to ask you to open the app. Cancelling that reminder leaves this copy in place. We remove it when our server accepts a new plan, you unlink Telegram, or about 90 days after we received the plan, whichever comes first. For plans already on our server when this feature started, we may use the last reminder still on file for that plan. The text of a coming Telegram reminder is stored on our server in a form we can read until it is sent or you unlink Telegram (it can stay longer, for example if our server is down or can\'t update its database), and a copy can stay in our backups for up to 30 days; with detailed reminders it includes medication names. The assistant\'s answers go to the chat the same way, so Telegram has them, with any health data in them. Messages you send the bot also transit the relay in the clear; the server seals each on arrival, and the RELAY itself reads only a command at the start (such as /help), never calls AI on it, and never logs it. What happens next is your own app\'s doing: an unlocked device opens the message and may hand it to an AI assistant — your own provider, or the operator\'s trial key with your consent (see "Telegram assistant answers" below). Photos are fetched through the server but never stored there. A dose reminder also carries the opaque id numbers of the medications it names, so tapping Confirm records exactly those doses — numbers only, never names, and at "detailed" the message text already spells the names out. Each schedule upload also lists the doses of the last 6 hours still untaken, the same way (ids, and the reminder text at your chosen detail), so the bot keeps reminding about those and stops for the rest; with Web Push only, nothing of this is sent.',
    },
  },
  {
    id: 'telegram-inbound',
    feature: 'Inbound Telegram message, before sealing',
    boundary: 'carve-out',
    data: 'The text (or file reference) of a message you send the bot, in server memory for the instant it takes to seal it',
    destination: 'The operator\'s relay process',
    operatorVisibility: 'transient',
    retention: 'Never stored unsealed; the sealed copy sits in your inbox, with the time it arrived, until one of your unlocked devices has handled it, you delete it in the app (offered when a device can\'t open it), or the account is deleted. While the assistant works on a free-text message, that row also holds a random number of the open page working on it, until when it may, and whether it began to save something or to answer (`claim_holder`, `claim_until_unix`, `claim_closed`): no content, no device or account name, never logged, deleted with the row. A copy of the row can stay in our backups for up to 30 days',
    activation: 'opt-in',
    activationNote: 'only if you linked Telegram',
    byo: 'n/a — Telegram delivers bot updates in the clear',
    evidence: ['internal/cloudserver/telegram.go:285', 'internal/cloudserver/inbox.go:287', 'internal/cloudserver/inbox.go:216'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'A Telegram message, briefly, before it is sealed',
      detail: 'Telegram delivers your messages to the bot in the clear, so the relay unavoidably sees an inbound message in memory for the instant it takes to seal it to your account. It is never stored unsealed. What you send your Telegram bot or import through it, and taps on its buttons, waits on our server, encrypted so that only your devices can open it, together with when it arrived, until one of your unlocked devices has handled it, you delete it in the app (offered when a device can\'t open it), or the account is deleted. While the assistant works on a message, our server also keeps a random number for the open page doing that, how long it may take, and whether it has started to save or answer. A copy can stay in our backups for up to 30 days.',
    },
  },
  {
    id: 'telegram-bot-token',
    feature: 'Telegram bot token at rest',
    boundary: 'carve-out',
    data: 'Your bot token, sealed under a key DERIVED FROM `SESSION_SECRET` — a server holding that secret can recover it. This is not vault-grade',
    destination: 'The operator\'s database',
    operatorVisibility: 'at-rest',
    retention: 'Until you unlink the bot',
    activation: 'opt-in',
    activationNote: 'stored when you link Telegram',
    byo: 'n/a',
    evidence: ['internal/cloudserver/tg_token.go:22', 'internal/cloudserver/tg_token.go:55'],
    code: { go: ['internal/cloudserver/tg_token.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Your Telegram bot token, while it is linked',
      detail: 'The token for the bot you created is kept on the server so reminders can be sent while your phone is asleep. Unlike your health data it is sealed with a key the server itself holds, so an operator with database and server access could recover it and post as your bot. Unlink Telegram to remove it.',
    },
  },

  // ==========================================================================
  // MCP (Claude connector).
  // ==========================================================================
  {
    id: 'mcp-hosted',
    feature: 'Hosted MCP (tier 2)',
    boundary: 'carve-out',
    data: 'Full MCP query AND response content, in plaintext in server memory — the operator runs the shim. The AI app you connect gets every record it looks up: any part of your vault, data imported from Apple Health or Health Connect included. When it logs a meal from a description, that description and the food names go to your AI provider (or the trial\'s) like a meal you type',
    destination: 'The operator, then the hosted AI client (claude.ai / ChatGPT)',
    operatorVisibility: 'plaintext',
    retention: 'Content not stored; the pairing key persists while remote mode is enabled',
    activation: 'opt-in',
    activationNote: 'explicit enable, deleted on Disconnect',
    byo: 'Tier 1 (local shim) gives the same capability over a blind relay',
    evidence: ['internal/cloudserver/mcp_remote.go:428', 'internal/cloudserver/mcp_endpoint.go:70', 'internal/cloudserver/mcp_endpoint.go:126', 'web/cloud/js/health-import.js:27'],
    code: { go: ['internal/cloudserver/mcp_remote.go', 'internal/cloudserver/mcp_endpoint.go'], hosts: [] },
    docSignal: 'MCP query content',
    userCopy: {
      category: 'visible',
      title: 'Claude connector queries (hosted mode only)',
      detail: 'With the local Claude connector, your queries stay sealed end-to-end. Only the opt-in hosted remote mode lets the server see queries and answers in transit; it is off unless you enable it. In both modes the AI app you connect gets every record it looks up. That can be any of your records, including data imported from Apple Health or Health Connect. When it logs a meal from a description, that description and the names from your food list go to your AI provider (or, on the free trial, the operator\'s), like a meal you type.',
    },
  },
  {
    id: 'mcp-local',
    feature: 'Local MCP (tier 1)',
    boundary: 'not-a-carve-out',
    data: 'Nothing readable by the operator. Frames are opaque; the relay sees sizes, timing and pairing ids only. The AI app you connect on your machine gets every record it looks up: any part of your vault, data imported from Apple Health or Health Connect included. When it logs a meal from a description, that description and the food names go to your AI provider (or, on the free trial, through the operator to the trial\'s) like a meal you type',
    destination: 'A blind WebSocket pipe to your own machine, then the AI app you connect there',
    operatorVisibility: 'metadata',
    retention: 'No content retained',
    activation: 'opt-in',
    activationNote: 'pairing with a local shim',
    byo: 'n/a',
    evidence: ['internal/cloudserver/mcp_relay.go:349', 'web/cloud/js/health-import.js:27'],
    code: { go: ['internal/cloudserver/mcp_relay.go'], hosts: [] },
    docSignal: 'MCP frame sizes + timing',
    userCopy: {
      category: 'visible',
      title: 'Claude connector traffic shape',
      detail: 'When the connector is active, the relay sees message sizes and timing and pairing ids — never the content, which stays sealed.',
    },
  },
  {
    id: 'mcp-pairing-key',
    feature: 'Hosted MCP pairing key at rest',
    boundary: 'carve-out',
    data: 'The pairing key, stored server-side while hosted mode is enabled',
    destination: 'The operator\'s database',
    operatorVisibility: 'at-rest',
    retention: 'Deleted on Disconnect; the token itself is never logged',
    activation: 'opt-in',
    activationNote: 'only with hosted mode',
    byo: 'n/a',
    evidence: ['internal/cloudserver/mcp_remote.go:463'],
    code: { go: [], hosts: [] },
    docSignal: 'MCP pairing key at rest (tier 2 only)',
    userCopy: {
      category: 'visible',
      title: 'Hosted connector key (hosted mode only)',
      detail: 'The hosted remote mode stores a pairing key on the server while it is enabled. It is deleted when you disconnect, and the pairing token itself is never logged.',
    },
  },

  // ==========================================================================
  // No-toggle lookups. These have NO enable step — do not describe them as
  // opt-in, and note that RxNav has no BYO alternative at all.
  // ==========================================================================
  {
    id: 'food-operator',
    feature: 'Operator-default food DB',
    boundary: 'carve-out',
    data: 'Food search terms and scanned barcodes, through a same-origin operator proxy — not browser-direct',
    destination: 'The operator, then the operator\'s food-DB instance',
    operatorVisibility: 'plaintext',
    retention: 'Not stored by the app; mind the operator\'s HTTP access logs — the term travels in the query string',
    activation: 'no-toggle',
    activationNote: 'whenever you search food without a food-DB endpoint of your own',
    byo: 'Set your own endpoint in Settings → AI & integrations and the operator leaves the path entirely',
    evidence: ['internal/cloudserver/food_proxy.go:48', 'internal/cloudserver/food_proxy.go:49'],
    code: { go: ['internal/cloudserver/food_proxy.go', 'internal/cloudserver/proxy_upstream.go'], hosts: [] },
    docSignal: 'Food/barcode search terms',
    userCopy: {
      category: 'visible',
      title: 'Food and barcode searches',
      detail: 'Unless you set your own food database in Settings → AI & integrations, searches and scanned barcodes go through the operator\'s server to the operator\'s food database — so the operator sees the search term in transit (the same exposure as searching a public food catalogue). There is no switch that turns this off; setting your own endpoint is what removes the operator, and then the query goes from your browser straight there instead.',
    },
  },
  {
    id: 'rxnav',
    feature: 'Drug lookups (RxNav)',
    boundary: 'carve-out',
    data: 'Drug-name queries, through a blind same-origin proxy',
    destination: 'The operator in transit, then RxNav (NIH)',
    operatorVisibility: 'plaintext',
    retention: 'Never logged or stored by the application; only the resolved id (rxcui) and standard name land on the medication record, in the vault. Mind the reverse proxy\'s access logs — the name travels in the query string',
    activation: 'opt-out',
    // Two activations in one row (bd med-w6gx.37): opt-out where nothing was
    // ever stored (= US), opt-in where first run or the move stored EU.
    activationNote: 'on while "Check names in" is US register, which is what an account has until something else is stored. **Opt-in** for an account that finished first run having never held a medication, with no register stored yet, or that took its records from the app used without an account (a move into an empty account, or one that replaced its records): it starts on EU register, unless US register was already picked on the phone. Restoring a backup over the records takes the register stored in that backup; a backup with none means US register. With EU register, names are checked on this phone against the EMA register and nothing is sent',
    byo: 'None — there is no BYO alternative for drug lookups',
    evidence: ['internal/cloudserver/rxnav_proxy.go:48'],
    code: {
      // proxy_upstream.go is the shared blind forwarder both same-origin
      // proxies route through, so both entries claim it.
      go: ['internal/cloudserver/rxnav_proxy.go', 'internal/cloudserver/proxy_upstream.go'],
      hosts: ['rxnav.nlm.nih.gov'],
    },
    docSignal: 'Drug-name search',
    userCopy: {
      category: 'visible',
      title: 'Drug-name lookups',
      detail: 'Drug-name searches are relayed through the operator\'s server to RxNav (NIH) — the server can see the drug name in transit but is blind by design: the application never logs or stores the query. Only the resolved drug id and its standard name are kept, on the medication record in your vault. This runs while Settings → Features → "Check names in" is US register: when you open a medication, enter its name or save it. With EU register, names are checked on this phone instead, when you press "Check name", and the name is not sent; downloading the EU list shows the server that you use it, not which medicine you checked. Your account is on US register unless EU register was picked, you finished first run having never held a medication and with no register stored yet, or your records came from the app used without an account, into an empty account or replacing its records (a register picked on the phone comes along). Restoring a backup over your records takes the register stored in that backup; a backup with none means US register. EU register data — Source: European Medicines Agency (EMA), Article 57 product data, EMA/518502/2018 Rev.90, accessed October 2026. Contact-free A-D projection; original substance/product grouping retained. EMA source acknowledgement and legal notice apply; third-party material exceptions remain. There is no way to point it at a service of your own.',
    },
  },

  // ==========================================================================
  // Server-side plaintext that is not egress at all.
  // ==========================================================================
  {
    // Found while sweeping for undisclosed paths (med-yor.4): a Mi Band .nxk
    // backup is parsed SERVER-SIDE — written to a temp file and read as
    // plaintext health data — before being sealed to the account inbox. Same
    // trust model as the Telegram inbound path, but it was disclosed nowhere.
    id: 'nxk-import',
    feature: 'Mi Band (.nxk) backup import',
    boundary: 'carve-out',
    data: 'The whole backup — heart rate, SpO2, stress, sleep, steps, workout history — written to a temporary file on the operator\'s disk and parsed in plaintext before it is sealed',
    destination: 'The operator\'s server process and its temp directory. Nothing is sent onward',
    operatorVisibility: 'transient',
    retention: 'The temp file is deleted when the request finishes; only sealed events are stored. Refused outright when no unlocked device has published an inbox key',
    activation: 'user-initiated',
    activationNote: 'when you send a backup to the Telegram bot',
    byo: 'n/a — the parser needs the raw file',
    evidence: [
      'internal/cloudserver/vitals_import_api.go:42',
      'internal/cloudserver/vitals_import_api.go:86',
      'internal/cloudserver/telegram.go:1297',
    ],
    code: {
      go: [
        'internal/cloudserver/vitals_import_api.go',
        'internal/cloudserver/vitals_import.go',
      ],
      hosts: [],
    },
    docSignal: 'Mi Band .nxk backup contents (transient, server-side)',
    userCopy: {
      category: 'visible',
      title: 'A Mi Band backup you send, while it is being read',
      detail: 'Sending a Mi Band .nxk backup to the Telegram bot is one of the places where the server opens health data itself: the file is written to a temporary file, parsed, and the results sealed to your account for an unlocked device to pick up. For the length of that request the operator can see the whole backup — heart rate, sleep, steps, workouts. The temporary file is deleted when the request finishes, nothing is sent to a third party, and the upload is refused outright if no device of yours has published a key to seal to. It only ever happens when you send a backup.',
    },
  },
  {
    id: 'feedback',
    feature: 'In-app feedback',
    boundary: 'not-a-carve-out',
    data: 'The text in the message box as you see it when you tap Send (what you type and, from "Report this answer" on an AI meal review or workout sheet scan, a first line saying what it is about and, only if you tap "Add the answer", the AI\'s answer: food names, grams and kcal, or exercise names, sets, reps and weights), plus any screenshot or voice note you attach and, only if you turn it on, the app\'s diagnostic log (app events, timings, error codes, Health import record counts, device header: app version and build, maker and model, OS and WebView version, autofill/credential provider package names; no health values, no account name) — age-encrypted in your browser to the developer\'s public key',
    destination: 'The operator stores the ciphertext blindly; the developer decrypts it offline',
    operatorVisibility: 'ciphertext',
    retention: 'Queued until the developer drains it; the app version and feedback kind travel as plaintext metadata',
    activation: 'user-initiated',
    activationNote: 'when you send feedback from inside the app',
    byo: 'n/a',
    evidence: ['web/cloud/js/feedback-submit.js:67', 'internal/cloudserver/feedback.go:65'],
    code: { go: ['internal/cloudserver/feedback.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      // Deliberately 'visible', not 'leaves': the upload goes TO the operator
      // (blindly, as ciphertext) — it is not one of the browser-direct
      // third-party calls that section promises. Caught by codex review.
      category: 'visible',
      title: 'Feedback you send from inside the app',
      detail: 'Feedback sent from the app is encrypted in your browser to the developer\'s key before it is uploaded, so the operator stores it without being able to read it — but the developer can, including any screenshot or voice note you attach. It carries no account id. Only the text in the message box and what you attach is sent; the app version and the kind of feedback travel unencrypted so the operator knows something arrived. \'Report this answer\' on an AI meal review or workout sheet scan opens the same sheet with one line already in the box; the AI\'s answer (the foods with grams and kcal, or the exercises with sets, reps and weights) goes in only if you tap \'Add the answer\', and you can edit or delete it before you send. If you turn on \'Attach the app log\', up to the last 200 lines of the app\'s diagnostic log and a short device header (app version, phone model and system version; on Android also the WebView version and the names of the phone\'s password and autofill services) go with it, encrypted to the developer like the rest of your feedback. Feedback sent to the Telegram bot instead is a different path — see below.',
    },
  },
  {
    // bd med-kk1q.5: the opt-in "Attach recent app error lines" on the cloud
    // feedback sheet. Same envelope as 'feedback' (age-encrypted in the
    // browser); its own row because it is data the user did not type.
    id: 'feedback-error-lines',
    feature: 'In-app feedback: optional recent error lines',
    boundary: 'not-a-carve-out',
    data: 'Only if you turn it on in the feedback sheet: up to the last 20 "[cloud-boot]" / "[cloud shim]" console error lines since the app was opened, each a time, the fixed message text, the error class name and a code location (the app module\'s /js/ path from a fixed list; no line number, no host). Filtered when logged: never an error message, another argument, a record id, request body, query string or anything typed; an unmapped route keeps only its HTTP method and path shape (/api/:id/…). Age-encrypted in your browser to the developer\'s public key with the rest of the feedback',
    destination: 'The operator stores the ciphertext blindly; the developer decrypts it offline',
    operatorVisibility: 'ciphertext',
    retention: 'In page memory only until sent (never stored on the device, gone on reload); then queued with the feedback until the developer drains it',
    activation: 'user-initiated',
    activationNote: 'when you turn on "Attach recent app error lines" and send feedback; starts off every time',
    byo: 'n/a',
    evidence: ['web/cloud/js/cloud-boot.js:138', 'web/cloud/js/feedback-submit.js:59'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Error lines you attach to feedback',
      detail: 'On the Send feedback sheet you can turn on \'Attach recent app error lines\'. Then up to the last 20 error lines the app logged since you opened it, about starting up or routing a request, go with your feedback, each with a time and a code location, encrypted in your browser to the developer\'s key like the rest of it. They name only what failed in the app itself, never an entry, a record id, anything you typed or your account address. The lines are kept in memory only and the switch starts off every time.',
    },
  },
  {
    // Caught by codex review on this bead: the Telegram feedback channel is NOT
    // the browser-encrypted path. The manager bot receives the message in the
    // clear, the SERVER builds the plaintext feedbackDoc and downloads the
    // attachment bytes, encrypts it server-side, and then copies the original
    // message into the developer's admin chat in full.
    id: 'feedback-telegram',
    feature: 'Feedback sent to the Telegram bot',
    boundary: 'carve-out',
    data: 'Your message text and any voice note or screenshot, in plaintext on the operator\'s server; the original message is then copied verbatim into the developer\'s Telegram admin chat',
    destination: 'The operator\'s server (plaintext), Telegram, and the developer\'s admin chat. The queued copy is encrypted server-side to the developer\'s key',
    operatorVisibility: 'plaintext',
    retention: 'The admin-chat copy stays in that Telegram chat; the queued ciphertext waits until the developer drains it',
    activation: 'user-initiated',
    activationNote: 'when you tap "Send feedback" in the manager bot and send the next message',
    byo: 'n/a — use the in-app feedback form for the browser-encrypted path',
    evidence: [
      'internal/cloudserver/feedback_telegram.go:151',
      'internal/cloudserver/feedback_telegram.go:301',
      'internal/cloudserver/feedback_telegram.go:362',
    ],
    code: { go: ['internal/cloudserver/feedback_telegram.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'Feedback you send to the Telegram bot',
      detail: 'Sending feedback through the bot is not the same as sending it from inside the app. Telegram delivers it in the clear, the server reads your text and downloads any voice note or screenshot to package it, and it then copies your original message straight into the developer\'s Telegram chat — so both the operator and the developer see the contents. Your name is not attached, but nothing about this path is encrypted before it reaches the server. Use the in-app feedback form if you would rather the operator could not read it.',
    },
  },
  {
    // bd med-ta2n.14: "Request an invite" — the in-app email form (on-device
    // mode's Settings → Sync & backup) and the manager bot's "yes" both file a
    // request the admin approves in Telegram; an approved email request is
    // mailed the claim link through the operator's SMTP relay.
    id: 'invite-request',
    feature: 'Invite requests (email form or the Telegram bot)',
    boundary: 'carve-out',
    data: 'Your email address and optional note (email form), or your Telegram chat and user id (bot); the admin\'s ping shows the address and note, or your Telegram name, @username and id. On approval, the invite email — the claim link — goes to that address. Your IP address is used in memory only to limit how often requests are sent, and is not stored',
    destination: 'The operator\'s server (plaintext), the admin\'s Telegram chat, and — for an approved email request — the operator\'s SMTP relay and your mail provider',
    operatorVisibility: 'plaintext',
    retention: 'The request row (address and note or Telegram ids, decision) is deleted 90 days after it was made; the admin-chat ping stays in that Telegram chat; the sent email is kept per the SMTP relay\'s and your mail provider\'s own policy',
    activation: 'user-initiated',
    activationNote: 'only when you send the form or answer "yes" to the bot, and only if the operator has turned requests on',
    byo: 'n/a — or skip it: an invite link someone sends you needs no request',
    evidence: [
      'internal/cloudserver/invite_request.go:101',
      'internal/cloudserver/invite_request.go:203',
      'internal/cloudserver/invite_request.go:220',
      'internal/cloudserver/mailer.go:79',
    ],
    code: { go: ['internal/cloudserver/invite_request.go', 'internal/cloudserver/mailer.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'An invite request, if you send one',
      detail: 'Asking for an invite — from the app\'s "Request an invite" form or by answering "yes" to the Telegram bot — sends the operator your email address and note (or your Telegram name, @username and id) in the clear, and the admin sees them in Telegram to approve or decline. If an emailed request is approved, the invite link is sent to that address through the operator\'s mail relay, so the relay and your mail provider see the email. Nothing from your records is sent. The request is deleted after 90 days. Your IP address is used only in memory, to limit how often requests can be sent, and is never stored.',
    },
  },
  {
    // bd med-8f4s.4 (epic med-8f4s): the Health write-back (the pulse of a bp
    // entry as a heart-rate entry: bd med-8f4s.6; completed workout sessions:
    // bd med-8f4s.5; past entries on request: bd med-8f4s.11). Both modes, so no
    // `mode`. Both shells' evidence points at their native write/delete code.
    id: 'health-write-back',
    feature: 'Also write my entries (Apple Health / Health Connect)',
    boundary: 'carve-out',
    data: 'Blood pressure entries (with the pulse you noted), weight entries, and the workouts you complete in the app (start, end and type only, no exercises, sets or weights) that you add or change in the app on this phone (typed in, given by voice or an AI app, or sent by Telegram and picked up by this phone), and, if you choose, your past entries. The plaintext values, their time and the entry\'s id are handed to the phone\'s Health store, and the id lets an edit replace its copy. Syncing an entry from another device does not by itself copy it, and readings imported from Apple Health / Health Connect are never written back',
    destination: 'The phone\'s Health store (Apple Health on iPhone, Health Connect on Android). Every app you allowed there to read blood pressure, heart rate, weight or workouts can read them. The store and those apps handle the copies under their own security and privacy settings, and the store\'s own sync or backup can copy them further',
    operatorVisibility: 'none',
    retention: 'Until you delete them in Apple Health / Health Connect. Deleting them there does not necessarily delete copies that other apps or backups already hold. While the switch is on and write access is allowed, changes you make on this phone update or remove the copies; if access is unavailable, changes may wait and are retried when access returns and you reopen the app. Switching it off stops future copying and updates, and leaves the copies there',
    activation: 'opt-in',
    activationNote: 'the "Also write my entries" switch under the Health import in Settings (iPhone and Android apps only), off by default; the phone also asks you for write access',
    byo: 'n/a',
    evidence: [
      'web/cloud/js/health-import.js:185',
      'web/cloud/js/health-import.js:390',
      'ios/App/Health.swift:152',
      'ios/App/Health.swift:198',
      'ios/App/Health.swift:309',
      'android/app/src/main/java/com/example/medtracker/HealthConnect.kt:158',
      'android/app/src/main/java/com/example/medtracker/HealthConnect.kt:177',
      'android/app/src/main/java/com/example/medtracker/HealthConnect.kt:197',
      'android/app/src/main/java/com/example/medtracker/HealthConnect.kt:536',
    ],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'leaves',
      title: 'Your entries copied to Apple Health / Health Connect, if you switch it on',
      detail: 'If you switch on "Also write my entries", the blood pressure entries (with the pulse you noted), weight entries, and the workouts you complete in the app (start, end and type only, no exercises, sets or weights) that you add or change on this phone are copied to Apple Health or Health Connect, and, if you choose, your past entries. That includes entries you type, give by voice or through an AI app, or send by Telegram and this phone picks up. The copies are outside your vault and no longer protected by its encryption: the Health store, and any app you allowed there to read them, handle them under their own security and privacy settings. Syncing an entry from another device does not by itself copy it, and readings imported from Health are never written back. While the switch is on and write access is allowed, your changes here update or remove the copies. If access is unavailable, changes may wait and are retried when access returns and you reopen the app. Turning it off stops future copying and updates. Copies already there stay until you delete them in the Health app or Health Connect, and deleting them there does not necessarily remove copies that other apps or backups already hold.',
    },
  },

  // ==========================================================================
  // On-device mode (bd med-o7zq.3; Android bd med-nt9p.32): the "Only on this
  // device" app on iPhone and Android — no account, no server. The free trial
  // rows use App Attest on iPhone and Play Integrity on Android. `mode: 'local'` keeps these rows out of the cloud
  // app's "What can the operator see?" page (privacy.js); the generated doc
  // table carries them.
  // ==========================================================================
  {
    id: 'local-records',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — your records on the phone',
    boundary: 'on-device',
    data: 'Every record you keep, plus your provider keys and settings (BYOK AI, food database), readable in the app\'s on-device storage',
    destination: 'Nowhere through the app. The phone\'s own backup can include it — iCloud or a computer on iPhone, under Apple\'s security model; on Android, Google\'s backup (only when the phone encrypts it, e.g. with the screen lock) and device-to-device transfer, under Google\'s security model. Google\'s cloud backup skips any app over 25 MB, so export a backup file to keep a copy. Only the on-device records are in the Android backup — never a cloud account\'s data',
    operatorVisibility: 'none',
    retention: 'Until you delete the app or its data; a device backup keeps its copy per Apple\'s or Google\'s backup retention',
    activation: 'on-device',
    activationNote: 'you chose "Only on this device"; there is no account and no sync',
    byo: 'n/a',
    evidence: ['web/cloud/js/local-boot.js:1', 'web/cloud/js/sync.js:2485', 'ios/App/LocalOrigin.swift:268', 'android/app/src/main/AndroidManifest.xml:60', 'android/app/src/main/res/xml/data_extraction_rules.xml:10'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'device',
      title: 'On-device mode: your records live on this phone',
      detail: 'In on-device mode there is no account and nothing is synced: your records, provider keys and settings are stored readable in the app on this phone, protected by the phone\'s lock. The phone\'s own backup can include them — iCloud or a computer on iPhone, Google\'s backup or a transfer to a new phone on Android — protected the way Apple or Google protects that backup. Do not count on it: Google\'s backup skips apps over 25 MB, and deleting the app without a backup deletes them, so export a backup file regularly.',
    },
  },
  {
    // bd med-4kmt.14. A release build does not list the bridge ops yet (bd
    // med-4kmt.14.7), so it keeps no log.
    id: 'local-log',
    mode: 'local',
    feature: 'On-device mode (Android app, test builds only for now) — the app\'s own log of your records',
    boundary: 'on-device',
    // Miles's three lines (Zulip 110829): one sentence group each, checked
    // against LocalLog.kt (rewrite at start, S12; begin; erase).
    data: 'A second copy of every on-device record as readable text: its id, type, time and content. '
      + 'What you delete, and the old text of a diary note you change, is removed from this copy at one of the next starts of the app; if the phone is too full for that, the app tries again at each start. Of a deleted entry the id, the type and the time of deletion stay. '
      + 'Older versions of other entries can stay longer, until the app next cleans up the whole copy. '
      + 'After a loss or damage the app can keep an older copy, which it does not clean up: it can still hold what you deleted or changed since. If only the copy was damaged, the old one normally goes once a new one is complete; otherwise, and after a loss, it stays. '
      + 'This copy isn\'t part of the phone\'s backup.',
    destination: 'Nowhere. A file in the app\'s private storage on the phone; not in Google\'s backup or a device-to-device transfer',
    operatorVisibility: 'none',
    retention: 'Until "Erase data on this phone", "Join and erase", or you delete the app or its data; the same for older copies it kept',
    activation: 'on-device',
    activationNote: 'only without an account; it is there so that records can be brought back when the phone\'s web engine loses its database',
    byo: 'n/a',
    evidence: ['web/cloud/js/local-log.js:1'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: null, // the same records, on the same phone
    userCopyCoveredBy: 'local-records',
  },
  {
    id: 'local-egress',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — network',
    boundary: 'not-a-carve-out',
    data: 'Nothing, except the requests to the AI provider and food database you added with your own key (the same calls as the BYO rows above) and, only if you turn on the free trial, the anonymous trial AI, the operator\'s food-database lookups and trial voice calls (the local-trial, local-food and local-voice rows below); and, through the app shell rather than the page, an invite request or feedback you send (the invite-request and local-feedback rows)',
    destination: 'Only those providers, plus our server (and, for trial voice calls, the operator\'s ElevenLabs account) while the free trial is on, and our server for an invite request or feedback you send, which the app shell posts (never the page). The app\'s CSP admits no other host, and every other server feature (sync, push relay, Telegram, MCP, voice with your own ElevenLabs key, sharing, RxNav drug lookups, Mi Band import) is off; with the trial off, so are the operator\'s food database and voice calls. Telegram is a sync feature; local mode offers it and routes to Turn on sync',
    operatorVisibility: 'none',
    retention: 'Per each provider\'s own policy',
    activation: 'opt-in',
    activationNote: 'you add a provider key in Settings → AI & integrations; its host name is handed to the app shell for the CSP, never to a server',
    byo: 'The only kind there is in this mode',
    evidence: ['web/cloud/js/local-policy.js:586', 'web/cloud/js/local-policy.js:1064', 'ios/App/LocalOrigin.swift:166', 'android/app/src/main/java/com/example/medtracker/LocalOrigin.kt:120'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'leaves',
      title: 'On-device mode: only the providers you add',
      detail: 'In on-device mode the app talks to no server of ours unless you turn on the free trial (AI, food database and voice calls) or send an invite request or feedback (the app itself sends them, not the page). Otherwise the only requests that leave the phone go to the AI provider or food database you added with your own key, and the app blocks every other host. Medication names are not checked against RxNav, and voice with your own ElevenLabs key and sharing need a cloud account. Telegram needs sync: the app offers it and routes to Turn on sync.',
    },
  },
  {
    // bd med-o7zq.15 (server half; the client bead med-o7zq.16 points the
    // evidence at the real client lines). DeviceCheck egress lives in
    // internal/appattest, which the Go host scan does not cover — attest.go
    // names the host so this anchor is checked. bd med-nt9p.32.8.3: the
    // Android twin — Play Integrity egress lives in internal/playintegrity;
    // attest.go names both Google hosts for the same reason.
    id: 'local-trial',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — anonymous trial AI (operator\'s AI key, no account)',
    boundary: 'carve-out',
    data: 'The meal or activity description you typed, meal PHOTOS with their captions and workout-sheet PHOTOS with the names in the plan they were printed from (plan, days, exercises; a photo sent during a trial voice call goes the same way, through our server in transit to the trial vision model — see local-voice), the names of up to 150 foods from your food list (so the AI can match them) and exercise names to sort by muscle group (a new exercise left on Auto is sent automatically if the app can\'t sort it by itself), or a tiny health-data-free sample prompt for an explicit trial Check key, in plaintext; plus a proof that identifies the app install, not you: on iPhone an App Attest proof and a DeviceCheck token, on Android a Google Play Integrity token',
    destination: 'The operator\'s server, then the operator\'s AI provider account (the same as the account trial AI); at enrollment the operator\'s server asks Apple DeviceCheck whether this iPhone already had a trial, or, on Android, Google Play Integrity to confirm the app install — one opaque token per enrollment goes to Google, no health data, no account',
    operatorVisibility: 'transient',
    retention: 'Prompts and photos are not stored (memory only, in transit). Stored per device trial bucket: each install\'s attested key id and public key (App Attest on iPhone, an Android Keystore key on Android), the request counters, and a SHA-256 hash of the bucket\'s trial pass (on iPhone the pass itself stays in the keychain, this device only, never iCloud-synced; on Android in the app\'s own storage, which the phone\'s Google backup includes); Apple keeps the device\'s two DeviceCheck bits; on Android, when the operator turns on device recall, Google Play keeps the device\'s recall bits (a mark that this phone had its trial). No device token or Play Integrity token or verdict is stored, except the accepted app-verdict label on the install row. Settings → Sync & backup → Erase data on this iPhone (on Android: Erase data on this phone) first asks the server to delete the trial bucket of this install\'s current key (every install row in it, the counters and the pass hash; bd med-egb3) — if that fails you are told and can cancel — and only after the server confirms drops the phone\'s attest key; the trial pass stays in the phone\'s secure storage (a pass for an older bucket the delete did not reach keeps that bucket\'s trial; a pass for the deleted bucket is refused). Only unlinkable day counts under the deleted random bucket id remain until swept. Apple\'s DeviceCheck flags, and Google\'s device recall if the operator switches it on, are kept by Apple or Google and the operator can\'t clear them. They limit how many free trials one phone can get after erasing. Anonymous feedback already queued stays on the server until the operator collects it',
    activation: 'opt-in-consent',
    activationNote: 'you turn on the trial in Settings → AI & integrations and accept the trial consent; off by default, and off means no request to our server at all',
    byo: 'Add your own AI key and requests go phone-direct to your provider, never through the operator',
    evidence: ['web/cloud/js/local-policy.js:593', 'web/cloud/js/local-trial.js:121', 'web/cloud/js/local-trial.js:153', 'web/cloud/js/local-trial.js:217', 'web/cloud/js/local-policy.js:1035','web/cloud/js/aiclient.js:189', 'web/cloud/js/aiclient.js:790', 'web/cloud/js/aiclient.js:822', 'web/cloud/js/aiclient.js:853', 'web/cloud/js/aiclient.js:911', 'web/cloud/js/aiclient.js:962', 'web/static/js/features/workout/library.js:572', 'ios/App/Attest.swift:91', 'ios/App/Attest.swift:75', 'android/app/src/main/java/com/example/medtracker/Attest.kt:126', 'internal/cloudserver/attest.go:984', 'internal/cloudserver/attest.go:1130', 'internal/cloudserver/attest.go:1245', 'internal/cloudserver/attest.go:1441', 'internal/cloudserver/attest.go:1519', 'internal/cloudserver/attest.go:739', 'internal/appattest/devicecheck.go:65', 'internal/playintegrity/playintegrity.go:310'],
    code: { go: ['internal/cloudserver/attest.go'], hosts: ['api.devicecheck.apple.com', 'playintegrity.googleapis.com', 'oauth2.googleapis.com'] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'On-device mode: the free trial AI, if you turn it on',
      detail: 'If you turn on the free trial AI in on-device mode, these go through our server to the operator\'s AI provider account: your meal and activity descriptions, meal photos with their captions, the names of up to 150 foods from your food list (so the AI can match them), workout-sheet photos with the names in the plan they were printed from, and the names of exercises the AI sorts by muscle group. When you add an exercise and leave its muscle group on Auto, its name is sent automatically if the app can\'t sort it by itself. Our server keeps no prompts or photos — only an anonymous install id and how many trial requests this phone\'s trial has used. On iPhone, Apple is asked whether this phone already had a trial, and a trial pass kept in the phone\'s keychain lets a reinstall of the app continue the same allowance instead of starting a new one. On Android, Google Play Integrity confirms the app install; one opaque token per enrollment goes to Google — no health data, no account. Settings → Sync & backup → Erase data on this iPhone (on Android: Erase data on this phone) also asks our server to delete this phone\'s trial record and its remaining allowance (if the server cannot be reached you are told and can cancel). Apple\'s DeviceCheck flags, and Google\'s device recall if the operator switches it on, are kept by Apple or Google and the operator can\'t clear them. They limit how many free trials one phone can get after erasing. Anonymous feedback you already sent stays on the server until the operator collects it. Add your own key to keep everything off our server.',
    },
  },
  {
    // bd med-o7zq.19 (server half) + med-o7zq.20 (client: fooddb.js's
    // operator port → local-policy.js LOCAL_FOOD_DB → local-trial.js foodGet).
    // Same App Attest enrollment as local-trial; GET /api/attest/food/* on the
    // base domain.
    id: 'local-food',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — anonymous trial food database (operator\'s food DB, no account)',
    boundary: 'carve-out',
    data: 'Food search terms and scanned barcodes',
    destination: 'The operator, then the operator\'s food-DB instance',
    operatorVisibility: 'transient',
    retention: 'Search terms and barcodes are not stored or logged by the app (memory only, in transit); mind the operator\'s HTTP access logs — the term travels in the query string. Stored per device trial bucket: a daily lookup count next to the local-trial record',
    activation: 'opt-in-consent',
    activationNote: 'the same free-trial switch and consent as the trial AI (one enrollment per install; a reinstall rejoins the device\'s trial with its pass: the keychain on iPhone, the phone\'s Google backup on Android); off means no request to our server at all',
    byo: 'Set your own food-DB endpoint in Settings → AI & integrations and lookups go phone-direct to it, never through the operator',
    evidence: ['web/cloud/js/fooddb.js:99', 'web/cloud/js/local-policy.js:406', 'web/cloud/js/local-trial.js:329', 'internal/cloudserver/attest.go:1693', 'internal/cloudserver/food_proxy.go:96'],
    code: { go: ['internal/cloudserver/attest.go', 'internal/cloudserver/food_proxy.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'On-device mode: the free trial food database, if you turn it on',
      detail: 'If you turn on the free trial in on-device mode, food searches and scanned barcodes go through our server to the operator\'s food database. Our server keeps no search terms or barcodes — only how many lookups this phone\'s anonymous trial made today, up to a daily limit. With the trial off, nothing is looked up and the app says so. Add your own food database to keep lookups off our server.',
    },
  },
  {
    // bd med-o7zq.22 (server half) + med-o7zq.23 (client: local-policy.js
    // swaps window.CloudVoiceLLM for a minting responder and adds the hosts,
    // local-trial.js voiceStart signs the start, elevenlabs-call.js takes the
    // signed URL from it). Same App Attest enrollment and the same trial
    // switch as local-trial; POST /api/attest/voice/start mints the
    // operator's ElevenLabs signed URL, the relay answers the turns itself.
    id: 'local-voice',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — anonymous trial voice calls (operator\'s ElevenLabs and AI keys, no account)',
    boundary: 'carve-out',
    data: 'Your voice audio, the transcript and the agent conversation — including every record the agent looks up on this phone, even the parts it doesn\'t say aloud (blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers, notes; data imported from Apple Health or Health Connect included) — and the agent\'s answers; any photo you choose to send during the call (bd med-adje), which goes with the conversation so far to the AI provider that handles photos; when the agent logs a meal from a description, that description and the food names, sent like a meal you type (see local-trial); plus the proof that identifies the app install (App Attest on iPhone, a Keystore key on Android)',
    destination: 'Audio and transcript: the operator\'s ElevenLabs account, phone-direct after our server mints the call. The agent\'s answers: ElevenLabs sends each turn to the operator\'s server, which has the operator\'s trial AI account write the answer. A call photo: phone → the operator\'s server over the call\'s relay connection, held in memory for the next turn → the operator\'s trial vision model with that turn (in transit only, like trial food photos); never ElevenLabs',
    operatorVisibility: 'transient',
    retention: 'Not stored by the app (turns transit memory only and their content is never logged; our server log keeps the size and duration of each turn, how long the call was, its conversation id at ElevenLabs and whether a photo came with it); in the operator\'s ElevenLabs account the recording is not saved and the transcript is kept for about 1 day; the operator could open it in that time. Beyond that, ElevenLabs handles it under its own terms and may keep it for a time. After the call our server asks ElevenLabs how long it lasted. The reply contains the transcript; our server reads only the call\'s status and length and keeps nothing else. Stored per device trial bucket: voice call seconds (lifetime and per day) next to the local-trial record. A call photo lives only in the server\'s memory until the next turn takes it (or the call ends), then it is discarded; it is never stored or logged',
    activation: 'opt-in-consent',
    activationNote: 'the same single free-trial switch and consent as the trial AI and food database; off means no request to our server or to ElevenLabs at all',
    byo: 'None in this mode: voice with your own ElevenLabs key needs a cloud account',
    evidence: ['web/cloud/js/local-trial.js:339', 'web/cloud/js/local-policy.js:373', 'web/cloud/js/voice-llm-responder.js:167', 'web/static/js/features/elevenlabs-call.js:190', 'web/static/js/features/elevenlabs-call.js:996', 'web/cloud/js/health-import.js:27', 'internal/cloudserver/attest.go:787', 'internal/cloudserver/attest.go:400', 'internal/cloudserver/trial_proxy.go:180', 'internal/cloudserver/trial_proxy.go:227', 'internal/cloudserver/voice_llm_relay.go:1180', 'internal/cloudserver/voice_llm_relay.go:1251', 'internal/cloudserver/voice_llm_relay.go:1278'],
    code: { go: ['internal/cloudserver/attest.go', 'internal/cloudserver/voice_llm_relay.go', 'internal/cloudserver/trial_proxy.go'], hosts: ['api.elevenlabs.io'] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'On-device mode: free trial voice calls, if you turn them on',
      detail: 'If you turn on the free trial in on-device mode, voice calls run on the operator\'s ElevenLabs account: your voice audio and its transcript go to it, and the agent\'s answers are written by the operator\'s AI provider account through our server, which receives each turn. To answer you, the agent looks up any of your records on this phone, such as blood pressure, weight, workouts, medications, food, sleep, heart rate, trackers or notes, including data imported from Apple Health or Health Connect. Both ElevenLabs and the AI provider get what it looks up, even the parts it doesn\'t say aloud. When the agent logs a meal from a description, that description and the names from your food list go to the AI provider, like a meal you type. The recording is not saved. The transcript is kept in the operator\'s ElevenLabs account for about 1 day, and the operator could open it in that time. Beyond that, ElevenLabs handles it under its own terms and may keep it for a time. You get a limited number of free minutes of calls on this phone, with a daily limit (the operator sets both); each call reserves its full time limit when it starts, and the time you don\'t use comes back after the call ends, once ElevenLabs reports how long it ran. That reply contains the transcript; our server reads only the call\'s status and length and keeps nothing else. Our server keeps no call content — only how many seconds of calls this phone\'s anonymous trial has used. A photo you send during a call goes through our server, with the conversation so far, to the AI provider that handles photos, not to ElevenLabs. Our server holds it in memory only until it is answered or the call ends; it is not stored or logged. With the trial off, the app calls neither our server nor ElevenLabs.',
    },
  },
  {
    // bd med-ta2n.19 (server: POST /api/attest/feedback) + med-ta2n.20 (client:
    // local-policy.js swaps feedback-submit.js's transport for the attest
    // client). Same age recipient and feedback_queue as the cloud 'feedback'
    // row; the row's account_id is 'attest:' + the bucket id. The shell
    // POSTs it (bridge op base.post, med-ta2n.24); the CSP is unchanged and
    // the local-egress row names this send.
    id: 'local-feedback',
    mode: 'local',
    feature: 'On-device mode (iPhone and Android apps) — feedback you send',
    boundary: 'carve-out',
    data: 'The text in the message box as you see it when you tap Send (what you type and, from "Report this answer" on an AI meal review or workout sheet scan, a first line saying what it is about and, only if you tap "Add the answer", the AI\'s answer: food names, grams and kcal, or exercise names, sets, reps and weights) plus any screenshot or voice note and, only if you turn on "Attach the app log", up to the last 200 lines of the app\'s diagnostic log (app events, timings, error codes, Health import record counts, device header: app version and build, maker and model, OS and WebView version, autofill/credential provider package names; no health values, no account name), age-encrypted on the phone to the developer\'s key; the app version; your install\'s attestation key id',
    destination: 'The operator\'s server (stores the ciphertext blindly), then the developer offline',
    operatorVisibility: 'ciphertext',
    retention: 'Until the developer drains the queue',
    activation: 'user-initiated',
    activationNote: 'when you tap Send in the feedback sheet (Settings → Send feedback, or "Report this answer" on an AI meal review or workout sheet scan); the first send on an install without a key enrolls one — the app check only; it does not use or spend the free trial',
    byo: 'n/a',
    evidence: ['web/cloud/js/feedback-submit.js:67', 'web/cloud/js/local-policy.js:468', 'web/cloud/js/local-policy.js:511', 'web/cloud/js/local-boot.js:109', 'internal/cloudserver/attest.go:679'],
    code: { go: ['internal/cloudserver/attest.go'], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'visible',
      title: 'On-device mode: feedback you send',
      detail: 'Feedback you send from the on-device app is encrypted on this phone to the developer\'s key and goes through our server, which stores it without being able to read it; the developer can, including any screenshot or voice note you attach. It carries no account, but it is signed with this app install\'s anonymous key (the same app check as the free trial), so the operator can tell two messages came from the same install. The app version travels unencrypted. \'Report this answer\' on an AI meal review or workout sheet scan opens the same sheet with one line already in the box; the AI\'s answer (the foods with grams and kcal, or the exercises with sets, reps and weights) goes in only if you tap \'Add the answer\', and you can edit or delete it before you send. If you turn on \'Attach the app log\', up to the last 200 lines of the app\'s diagnostic log and a short device header (app version, phone model and system version; on Android also the WebView version and the names of the phone\'s password and autofill services) go with it, encrypted to the developer like the rest of your feedback.',
    },
  },
  {
    id: 'local-notifications',
    feature: 'Reminder text on the lock screen (on-device mode and accounts)',
    boundary: 'on-device',
    data: 'The text of each reminder: generic ("Medication time") or, with Detailed, the full text — medication and tracker names, workout plans, your weight and goal, the weekly summary. Generic is the default on the device and for new accounts; accounts that already had reminders keep Detailed, the text they always showed. In an account a Web Push reminder carries the same text sealed under the push key (see the push relay row) until this device decrypts it',
    destination: 'The phone\'s notification scheduler (iPhone and Android apps) or the browser\'s notifications (Web Push), then the lock screen and Notification Center, readable by anyone holding the device. On Android the pending schedule (the same text, plus the medication ids a dose reminder opens) is kept in the app\'s device-protected storage, so reminders still fire after a reboot before the first unlock; that storage is readable before the unlock only below the OS (root, forensic tools). A Take or Snooze pressed on a dose reminder is queued on the phone (the dose time, its medication ids and the press time) until the app next opens unlocked and records it',
    operatorVisibility: 'none',
    retention: 'Until the reminder fires or is replaced by the next schedule; a queued Take or Snooze until the app records it, or until you switch account or erase the device',
    activation: 'opt-in',
    activationNote: 'you allow notifications; Settings → Reminders & notifications picks Generic or Detailed (Lock-screen text on the device, Reminder text in an account), as does the ask sheet',
    byo: 'n/a',
    evidence: ['web/cloud/js/reminders.js:456', 'web/cloud/js/reminders.js:620', 'web/static/js/native/local-notifications.js:78','android/app/src/main/java/com/example/medtracker/Notifications.kt:30'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'device',
      title: 'Reminders on the lock screen',
      detail: 'Reminders show on the lock screen and in notifications, where anyone holding the device can read them even while it is locked. In the iPhone and Android apps they are scheduled on the phone itself; on the web they arrive as a sealed push this device opens. Generic text only says a reminder is due; Detailed shows the full text — medication and tracker names, workout plans, your weight and goal, and the weekly summary. Pick either in Settings → Reminders & notifications. Accounts that had reminders before this choice existed start on Detailed, as they always were.',
    },
  },
  {
    // bd med-3p2h.1. The list the page hands the phone app for its home-screen
    // widget: web/domain/reminders.js computeWidgetDays, op widget.set.
    id: 'home-widget',
    feature: 'Today widget on the home screen (Android app)',
    boundary: 'on-device',
    data: 'The names (with dosage) and planned times of your medication doses for today and the next 6 days, and which are taken or skipped, and the app\'s internal ids for those medicines; after midnight also last evening\'s doses still open. The same whether reminders are on or off. Workout names and measurement times are to join the list later. Never the value of a reading, notes or stock',
    destination: 'A plain-text list in the Android app\'s own storage, outside the vault, and the widget itself: anyone who sees the unlocked home screen can read it, also while the app is locked, and so can the phone\'s home-screen app. It goes to no server and into no phone backup',
    operatorVisibility: 'none',
    retention: 'Kept only while the widget is on the home screen, until the app stores the next list in its place; deleted when you remove the last widget, sign out, erase the data on the phone or switch account. While the widget stays and the app has no medicines, also when it starts again after an erase, a note of that is kept instead: the time, the time zone, the widget\'s timing rules and the address of the vault now open, with no medicine, no dose and no address of an erased account',
    activation: 'opt-in',
    activationNote: 'you put the Today widget on your home screen',
    byo: 'n/a',
    evidence: ['web/domain/reminders.js:1093', 'web/cloud/js/reminders.js:602', 'web/static/js/native/widget.js:27'],
    code: { go: [], hosts: [] },
    docSignal: null,
    userCopy: {
      category: 'device',
      title: 'Today widget on your home screen',
      detail: 'If your version of the Android app has the Today widget and you put it on your home screen, the app keeps a readable list for it on the phone, outside the encrypted vault: your medicine names, their dosage and planned times for today and the next 6 days, doses from yesterday evening that are still open, and which doses are taken or skipped. The widget shows them to anyone who can see your unlocked home screen, also while the app is locked, and the phone\'s home-screen app can read them. The list is never sent to a server, is not in phone backups and never holds the value of a reading. It is deleted when you remove the last widget, sign out, erase the data on the phone or switch account. While the widget stays on your home screen and the app has no medicines, for example when it starts again after an erase, the app keeps only a short note saying so, with no medicine, no dose and no address of an erased account.',
    },
  },
];

// --- doc generation --------------------------------------------------------

const HEADER = [
  'Boundary',
  'What leaves the vault',
  'Who sees it',
  'Retention',
  'How it is turned on',
  'If you bring your own key',
  'Evidence',
];

function activationCell(entry) {
  const base = `**${ACTIVATION[entry.activation]}**`;
  return entry.activationNote ? `${base} — ${entry.activationNote}` : base;
}

function seenCell(entry) {
  return `${entry.destination}. Operator sees: ${OPERATOR_VISIBILITY[entry.operatorVisibility]}`;
}

function evidenceCell(entry) {
  return entry.evidence.map((e) => `\`${e}\``).join(', ');
}

// renderBoundaryTable emits the markdown block that lives between the GENERATED
// markers in docs/cloud-mode.md. scripts/gen-privacy-docs.mjs writes it;
// architecture.privacy-claims.test.js asserts the committed doc still matches.
export function renderBoundaryTable() {
  const rows = PRIVACY_MANIFEST.map((e) => [
    `**${e.feature}**${BOUNDARY[e.boundary]}`,
    e.data,
    seenCell(e),
    e.retention,
    activationCell(e),
    e.byo,
    evidenceCell(e),
  ]);
  return [
    `| ${HEADER.join(' | ')} |`,
    `|${HEADER.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

export const GENERATED_BEGIN = '<!-- BEGIN GENERATED privacy-boundary-table — source: web/cloud/js/privacy-manifest.js, regenerate: pnpm privacy:docs -->';
export const GENERATED_END = '<!-- END GENERATED privacy-boundary-table -->';
