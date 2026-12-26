# Architecture

**Status:** normative and current. **Last verified against the code:**
2026-07-31.

This is the shipped system: a cloud service (`cmd/cloud`) built around a
**zero-knowledge vault**, serving one installable PWA per account over
per-account subdomains. All health logic runs in the browser; the server stores
ciphertext and operates relays.

That guarantee is scoped to the vault. A handful of **optional integrations**
deliberately reach outside it and carry plaintext past the operator by design —
they are enumerated with code evidence in the generated
[privacy boundary table](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs),
and §8 below explains why that table is generated rather than written. Never
describe the whole service as zero-knowledge.

Companions: [threat-model.md](security/threat-model.md) (trust boundaries and
residual risks), [cloud-crypto.md](cloud-crypto.md) (key formats and
ceremonies), [cloud-mode.md](cloud-mode.md) (per-subsystem detail and the
generated privacy boundary table),
[cloud-deployment.md](cloud-deployment.md) (running it),
[frontend.md](frontend.md) (the browser app's own structure).

## 1. Shape of the system

```
┌──────────────────────── the user's device ─────────────────────────┐
│  Installed PWA, served from https://<petname>-<rand>.app.<domain>  │
│                                                                    │
│  web/static/         the UI — screens, design system, offline      │
│        │  /api/* (in-process, never a network call)                │
│  web/cloud/js/apishim.js   routes /api/* into the domain layer     │
│        │                                                           │
│  web/domain/*.js     the domain layer: pure ES modules, injected   │
│        │             ports (records, now, timeZone) — no globals   │
│  web/cloud/js/sync.js + localdb.js                                 │
│        │             encrypted oplog client + IndexedDB mirror     │
│  web/cloud/js/crypto.js    DEK, envelopes, record AEAD             │
│  web/cloud/sw.js           service worker: push decrypt under NK   │
└───────────────────────────────┬────────────────────────────────────┘
                                │ TLS. On the vault path every body
                                │ is ciphertext the server cannot open.
┌───────────────────────────────▼────────────────────────────────────┐
│  cmd/cloud → internal/cloudserver                                  │
│    · wildcard host routing, per-account CSP                        │
│    · WebAuthn registration / login, envelopes, device lifecycle    │
│    · encrypted oplog + snapshot compaction (ciphertext in, out)    │
│    · blind push relay: (fire_at, ciphertext) → Web Push            │
│    · sealed inbound mailbox                                        │
│    · optional Telegram relay, optional MCP relay, voice-LLM relay  │
│    · plaintext-carrying proxies, each disclosed: trial AI/voice,   │
│      operator-default food DB, RxNav                               │
│  internal/cloudstore → cloud.db (SQLite)                           │
└───────────────────────────────┬────────────────────────────────────┘
                                │
        push services · Telegram · AI/voice providers · RxNav · food DB
```

The load-bearing property: **`/api/*` is not a network protocol here.** The UI
issues the same calls it always did, and `apishim.js` answers them in-process
from the local decrypted mirror. The network is used only to move ciphertext.

## 2. Code layout

**Entry point**

- `cmd/cloud/` — the service. Also carries the admin CLI subcommands
  (`invite`, `list`, `inspect`, `reset-claim`, `revoke`, `delete`); there is no
  admin HTTP surface.

Other `cmd/` directories exist for developer and operator tooling — notably
`cmd/mcpshim` (the local MCP shim users run on their own machine),
`cmd/genmcpcatalog` and `cmd/genvapid` (code/key generation), and
`cmd/feedbackpull` (drains the blind feedback queue on the developer's machine,
the only place the age private key lives). What a published image contains is a
build-and-release question, not an architectural one — see
[cloud-deployment.md](cloud-deployment.md).

**Server** (`internal/`)

- `cloudserver/` — all HTTP handling: host routing and security headers
  (`router.go`), WebAuthn ceremonies (`webauthn.go`), envelopes and device
  lifecycle (`device.go`, `transfer.go`, `recovery.go`), encrypted sync
  (`sync.go`), push subscriptions + the relay loop (`push.go`, `relay.go`),
  the sealed inbox (`inbox.go`), invites (`invite.go`, `provision.go`),
  Telegram (`telegram.go`, `tg_token.go`), MCP (`mcp_relay.go`,
  `mcp_remote.go`, `mcp_endpoint.go`), the voice LLM relay (`voice_llm_relay.go`), and the disclosed plaintext proxies
  (`trial_proxy.go`, `food_proxy.go`, `rxnav_proxy.go`,
  `vitals_import_api.go`).
- `cloudstore/` — `cloud.db` repository: accounts, credentials, envelopes,
  recovery verifiers, oplog + snapshots, push queues, inbox events, invites,
  feedback. **Own migrations** in `internal/cloudstore/migrations/`, over the
  shared `internal/store/db` helpers.
- `mcp/registry` (the operation catalog that the browser MCP responder is
  generated from), `domain/nxk` (Mi Band backup parser), `tgclient` (Telegram
  Bot API client), `mcpshim` (MCP relay framing), `exercisecatalog` (static
  exercise catalog generator input).

**Browser** (`web/`)

- `web/domain/*.js` — the domain layer. **Runtime-agnostic by rule**: injected
  ports only, no `window`/`document`/`fetch`/`indexedDB`. Enforced by
  `architecture.domain-purity.test.js`. `bp`, `weight`, `medications`,
  `intake`, `medschedule`, `reminders`, `tzplan`, `food`, `foodai`, `workout`,
  `vitals`, `notes`, `settings`, `tgcommand`, `vault`.
- `web/cloud/js/` — the cloud runtime: `crypto.js`, `sync.js`, `localdb.js`,
  `apishim.js` (the `/api/*` router), `cloud-boot.js` (boot + warm unlock),
  `unlock.js`, `signup.js`, `devices.js`, `push.js`, `aiclient.js`,
  `fooddb.js`, `mcp-responder.js`, `privacy-manifest.js`, `privacy.js`.
- `web/static/` — the UI: screens, the Wandergeek design system, offline
  plumbing. It talks only to `/api/*`.
- `web/cloud/sw.js` — service worker. Decrypts push payloads under NK. It
  never holds the DEK, which is why notification actions are handed to a page
  rather than POSTed by the worker.

## 3. Data model

### 3.1 In the vault (the browser's authority)

The vault is a set of **records**, each `{recordType, recordId, body}`. Bodies
use the same field names the UI already spoke, so there is no third dialect
between the UI, the domain layer, and the export format
([vault-format.md](vault-format.md)).

Conventions that carry real weight:

- **Deterministic record ids where multi-device dedup matters.**
  `intake-<medId>-<slotUnix>`, `session-<groupId>-<date>`,
  `rotation-<groupId>`. Two devices racing the same materialization write the
  same id; last-writer-wins picks one body and both converge.
- **Singletons** carry a fixed recordId — settings, feature flags, tab order,
  food targets, integrations keys, reminder prefs, trial consent.
- **Day-batched vitals.** `hrsample` / `spo2sample` store one
  record per stream-day holding that day's samples, so a 90-day import does
  not explode into thousands of ops. The domain layer expands them in memory.

### 3.2 On the server (`cloud.db`)

Accounts and subdomains, WebAuthn credentials, DEK envelopes, the recovery
verifier hash, the append-only encrypted oplog and its snapshots, push
subscriptions and the scheduled-push queue, sealed inbox events, transfer
slots, invites, egress-host allowlists, and the blind feedback queue.

Everything in envelopes, oplog, snapshots, and scheduled pushes is ciphertext
under keys derived from secrets the server never sees.

**Migrations** live in `internal/cloudstore/migrations/`, run with goose,
numbered sequentially, and are applied on startup. Never modify an existing
migration; add a new one.

## 4. Sync

- **Encrypted oplog.** Each write produces `{account_seq, device_id,
  record_type_tag, nonce, ciphertext}`. The server assigns the monotonic
  `account_seq`; clients push local ops and pull `since=<cursor>`.
  `account_seq` is bound into the record AAD, so server-side reordering or
  replay is detectable at decrypt time.
- **The type tag is plaintext.** It is what lets a reading device bind the AAD
  without a schema negotiation — and it is a real inference channel, treated as
  such in [threat-model.md §6.1](security/threat-model.md#61-the-plaintext-record-type-channel).
- **Conflict resolution is client-side** — the server cannot merge what it
  cannot read. Last-writer-wins per record on `clientTs`, which is a *merge
  token, not a wall clock*: writes subtract a server-referenced clock offset,
  and a write to a record this device can already see is stamped
  `max(correctedNow, existing.clientTs + 1)` so editing what you can see always
  beats what you are overwriting.
- **Snapshots + compaction.** The server cannot compact ciphertext, so clients
  periodically upload a full encrypted snapshot (`gzip(utf8(JSON))` before
  AES-GCM) and the server drops ops below that seq. Caps: 64 KiB per op, 64 MiB
  decoded snapshot ciphertext (`internal/cloudserver/sync.go:22,35`).
- **Local durability.** Writes queue to a `pending` store first. Three
  consecutive *permanent* 4xx failures set `syncWedged`, which pauses the
  re-post loop rather than retrying forever; transient failures never wedge.
  The app then says "Sync has stopped" and offers "Try again".
  "Reset local sync" clears `records`/`pending`/`sync_meta` in one IDB
  transaction and re-bootstraps from the server snapshot.
  A **426** on an op push or snapshot POST (the writer gate, epic `med-wi09`,
  or an outdated page's import upload, bd `med-y5xo`) is neither: it sets an in-memory `updateRequired` that pauses pushes for the
  page load (pulls continue, `pending` kept and exportable, no streak, no
  snapshot error) and shows "Update required — reload to keep syncing" with a
  Reload action instead of the reset hint (the SW is asked for the current
  build as the banner goes up); the reloaded build re-posts the queue.
- **Ledger cut + writer gate** (bd `med-wi09.8`). `accounts.ledger_cut_seq/_at`
  is set once, by the first op tagged `ledgercut:*` (its seq + server time),
  and returned on every `GET /api/sync/ops` page. After the cut, an op batch
  containing a `medication|settings|tzplan|stock|medsched|tztransition`
  tag, or a snapshot POST, without `X-Ledger: 2` → 426 `update_required`,
  nothing written (op AADs bind client-predicted seqs, so a batch is stored
  whole or not at all); pulls and everything else stay open. `intake` is not
  gated: an old bundle's dose writes land and the intake reducer ranks them
  legacy (a `PENDING` placeholder never promotes or un-takes; an old `TAKEN`
  beats a regenerated due). Activated by
  `med-wi09.12`: every write POST sends `X-Ledger: 2`, and each boot
  `putIfAbsent`s the floored `ledgercut` singleton (`at` = now), whose first
  push sets the server cut; a pull adopts the server's `ledger_cut_at` into it.
  From then on doses are **derived, not materialized**: there is no dose
  sweep and no `PENDING` placeholder write. `medintake.js`'s projection
  regenerates occurrences from the cut day's local midnight out of medication
  history (`lineage.js` `regenerateWindow`: `medsched` + `tztransition` + the
  approved tz plan; with no transitions, each past day in the zone its
  evidence was stamped in, never the device clock; on the cut day a stored
  row at the same med + instant covers the slot) and stored rows are
  evidence only — a post-cut `PENDING`
  row on a slot history does not yield (an old client's prediction) is
  ignored. An action on a derived dose writes at its exact id
  (confirm-or-create). Settled past days are cached per records port and
  zone, re-checked on every read against `sync.js`'s write journal
  (`changesSince`), which other tabs feed over a BroadcastChannel. Details:
  [cloud-mode.md → Sync protocol](cloud-mode.md#sync-protocol).

## 5. Reminders

The server is a **blind alarm clock**. It cannot compute "when is the next
dose" — the client does:

1. The client computes every reminder for the next horizon and uploads
   `(fire_at, app_ciphertext)` rows, replace-all per sync. A row already due
   but not sent yet survives the replace (bd med-4tkg): the relay sends it at
   its next tick, unless the upload names the same instant again. What the
   upload leaves out as already past is decided on the server's time, the
   device clock minus the measured skew when that is 10 s or more (bd med-zhrx); the phone's own
   schedule keeps the device clock.
2. At `fire_at` the relay wraps that ciphertext in RFC 8291 Web Push
   encryption per subscription and sends. Two independent layers: the push
   service cannot read RFC 8291 payloads, and the server cannot read the app
   layer.
3. The service worker decrypts the app layer under NK and shows a rich
   notification; with no NK available it shows a generic one.
4. Every app open refreshes the horizon. If the user never opens the app the
   horizon lapses — the server *does* know last-sync time, so it sends a
   generic escalating warning rather than silently stopping.

Inside the iOS app (no Web Push in WKWebView) the same horizon is also
scheduled on the device as local notifications, capped at iOS's 64 — see
[docs/ios.md](ios.md#reminders-as-local-notifications-bd-med-w6gx5).

After each device schedule the page also hands the shell the list behind the
phone's home-screen widget (`widget.set`), when the shell lists that op — see
[docs/cloud-mode.md](cloud-mode.md#widget-list-bd-med-3p2h1).

**Telegram dose reminders and the re-fire chain.** A med reminder sent over
Telegram carries `Confirm`/`Snooze` buttons whose `callback_data` is the slot
stem `s:<slotUnix>`, and the relay re-arms an hourly re-fire after every send
until ~6h past the slot. Because 64 bytes of `callback_data` cannot hold a set
of medication ids, the identity of the meds a reminder names rides on the
**queued row** instead (`scheduled_pushes.tg_med_ids`, cleartext like
`tg_text`), is copied down the re-fire chain, and is sealed into the tap event.
So (bd med-kbpf):

- a **Confirm tap cancels the chain server-side, immediately** — the tap is the
  user's explicit statement, and the event names the doses;
- the **drain confirms by exact identity** (bd med-wi09.4): per named med, the
  deterministic `intake-<medId>-<slotUnix>` row (tombstoned → no-op), else the
  dose projection's row for that med at that very second — never a
  neighbouring dose. A med that resolves to nothing gets nothing; the message
  becomes "This reminder is out of date — open the app to log it" and the app
  queues the MT6 note (Meds → Timeline at that med with the reminder's time,
  nothing preselected) for the next Timeline open, offering it in a toast — a
  background drain never switches the section the user is on. A forecast dose
  with no row yet (the drain beat the slot) is confirmed at its exact id;
- the drain **re-arms one re-fire** (`POST /api/telegram/rearm-refire`) only if
  a named med is still due afterwards. An in-app confirm, which produces no
  tap, still cancels via `POST /api/telegram/cancel-refire`.

An in-app terminal transition (dose confirm, workout complete/skip/start, a BP
or weight reading logged in the app) calls
`cancel-refire` with the reminder's own stem, which drops the pending re-fire
**and** best-effort deletes the last live message for `s:`/`w:`/`bp:`/`wt:`
alike — the stem is validated with `tgclient.ValidCallbackStem`, and the message
id comes from the sent row's `tg_message_id` (recorded by `MarkPushSent`, and
scrubbed on the same 48h sweep, which is also Telegram's bot-delete window).
For the measure reminders the shim rebuilds the stem from the pref itself
(`measureReminderStem`, `web/domain/reminders.js`): today's slot at the
configured local hour, and only once that hour has passed — a slot still ahead
has not been sent, so there is nothing live to cancel. It also applies the
horizon's own satisfaction window (12h for BP, 7d for weight) to the reading's
`measured_at`, so backdating a catch-up entry does not delete a reminder the
user never answered (med-9bmb).

The sent row keeps the callback stem and the ids (only `ct`/`tg_text` are
scrubbed on send), so a tap resolves for 48h after the last send —
`ScrubSentPushIdentity`, run by the relay's hourly sweep, expires them at the
same window the retired `slotmeds` records used. An unlink of the bot clears
the ids at once, on sent rows too (med-w6gx.58). A tap with no ids (a reminder
pushed before this shipped, one older than that window, or one from before an
unlink of the same bot) saves nothing, rather than guessing from a time band:
the relay answers it with an alert ("Nothing added by this tap. Check your log
in the app."), seals no event, and leaves the
message and the slot's repeats as they are (med-w6gx.61). A failed lookup is
not "no ids": it asks for another tap.

A tap acts only on the medicines its own message named (med-f4qe). A Confirm
negates the sent row's `tg_message_id` instead of clearing it: the message is no
longer live, so an in-app cancel never deletes it, but a repeated tap still finds
its row. When no row has the message's id (an older server cleared it, or the
answer to the send was lost), the tap is answered like one with no ids: the
slot's other rows can be another medicine's, so they never stand in.

**Subscription eviction** is reconciled on every boot: `ensurePushSubscription()`
demands a live `pushManager.getSubscription()` and re-subscribes if it is gone,
which also heals the server row. A `pushsubscriptionchange` handler is the
belt; it is not reliable enough to be the only layer.

**Per-account VAPID keys** mean a relay bug that misrouted account A's payload
to account B's endpoint is rejected by the push service itself — a third
enforcement layer.

## 6. Identity and account lifecycle

- **Registration is invite-only, always.** There is no public signup surface.
  An invite pre-provisions the account and yields a one-time claim URL.
- **The subdomain and `account_id` are server-assigned** at provisioning time
  (`internal/cloudserver/provision.go:83`, `:87`). Only *key* material — DEK,
  KEKs, PRF outputs, recovery code — is client-generated; the client reads the
  server-assigned id out of the WebAuthn options
  (`web/cloud/js/signup.js:141-144`).
- **Per-account origin.** Browser storage, service workers, and push
  subscriptions are per-origin, so each install is isolated by the platform
  with no multi-account state to manage. The unguessable name is a moat, not
  authentication.
- **Unlock** is a passkey ceremony; warm unlock uses a per-device
  non-extractable key so sync does not demand a biometric per launch. Full
  ceremonies in [cloud-crypto.md](cloud-crypto.md).
- **Account deletion** removes every account-keyed row in one transaction
  (coverage discovered from the schema, not a hand-kept list) and wipes the
  local vault twice — before the server call, so a blocked wipe fails while the
  account is still intact, and after, as the load-bearing erase.

## 7. MCP

The operation catalog in `internal/mcp/registry` is generated into
`web/cloud/js/mcp-catalog.generated.js` by `cmd/genmcpcatalog`; a drift test
fails CI when the checked-in file is stale or an op is neither catalogued nor
explicitly excluded.

Every catalogued op is dispatched **through the same router the UI uses** —
`createDispatcher({ router })` over `apishim.js`'s `createApiRouter`, keyed by
the catalog entry's own `method` + `path`. There is no second dispatch table
and no domain logic in the responder: an op needing behavior the domain layer
lacks gets it added to `web/domain/*.js`, shared with the UI.

Two connection tiers, and the difference is a trust decision:

- **Tier 1** — a local shim (`cmd/mcpshim`) over a blind WebSocket relay.
  Frames are opaque; the relay sees sizes, timing, and pairing ids.
- **Tier 2** — the operator runs the shim so hosted clients can connect
  directly. The server therefore sees query and response content in transit.
  Off by default, per-account, consent-gated.

Both require a live, unlocked tab to answer. There is no server-side fallback,
by construction — the server has nothing to read.

## 8. Privacy boundaries are generated, not written

`web/cloud/js/privacy-manifest.js` is the single source of truth for what
leaves the vault. The boundary table in
[cloud-mode.md](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs)
is generated from it (`pnpm privacy:docs`) and Settings → *What can the
operator see?* is rendered from it.

`web/cloud/js/tests/architecture.privacy-claims.test.js` scans the real call
sites — outbound HTTP, `proxyUpstream`, `webpush.Send`, `tgclient.`,
`SealAndQueue`, `nxk.` in `internal/cloudserver/*.go`, plus every literal
third-party host in the Go and browser sources — and fails CI on anything no
manifest entry claims. Adding an egress path means adding a manifest entry with
real `file:line` evidence and user-facing copy, then regenerating.

Do not flatten the activation classes when summarizing: the operator-default
food DB has **no toggle**; RxNav is **on for an account that stored no register
and off on the EU register**, which some new accounts start on (bd
med-w6gx.37), and has **no bring-your-own alternative at all**.

## 9. Conventions

- **The Android/Capacitor build is frozen.** It is gone from `master`: no
  feature work and no revival (`window.Capacitor` is banned, CLAUDE.md rule
  10); the iOS app is a separate Swift shell ([ios.md](ios.md)). bd `med-2ue`.
- **Logging.** `log/slog` with contextual args (`slog.Error("msg", "error",
  err)`), never `log.Printf`. Never log message content, provider keys, claim
  or recovery secrets, raw push endpoints (fingerprint them —
  `internal/cloudserver/log_redact.go`), or drug-name query strings.
- **Frontend tests are integration-first**, driven through the owning feature
  suite. See [frontend.md → Testing posture](frontend.md#testing-posture).
- **The domain layer stays pure.** No browser globals in `web/domain/`. This is
  the seam that keeps the layer embeddable outside a browser, and it is
  test-enforced.
- **Server tests** use `httptest` against the real `cloudstore` on an in-memory
  SQLite database.
