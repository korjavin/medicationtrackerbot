# Cloud operations security, retention, and deletion policy

Operator-facing policy for the zero-knowledge cloud deployment (`cmd/cloud`).
It answers, without reverse-engineering code or infrastructure, three
questions about any account's data: **what remains after deletion, for how
long, and where was data sent.**

Scope: the self-hosted cloud (`cmd/cloud`) — the small trusted beta described
in [cloud-deployment.md](cloud-deployment.md). It is a companion to that
deployment guide (secrets, TLS, restore runbook live there) and to
[cloud-crypto.md](cloud-crypto.md) (key formats). It records the operator's
decisions of 2026-07-13; where a production choice was never confirmed, this
document marks it as a **required deployment decision** with a safe default,
not as a settled fact.

> **One-line reality check.** Of **the vault**, the server only ever *stores*
> ciphertext, the wrapped-DEK envelopes and the recovery verifier, with one
> exception named below; the DEK/NK exist only inside an unlocked browser tab. No
> log, no backup, and no subprocessor ever holds a decryptable copy of **the
> vault**, with the same exception for backups. §1–§4's retention is about
> ciphertext and metadata. Besides that metadata, two things are stored in
> plaintext, in the live database and in its backups until those expire (§3):
> the contact details and note of an invite request (§4), and, for accounts with
> Telegram reminders, the text of each coming reminder until the server has
> processed it (this can be later than its time, for example after downtime or a
> failed database update) or Telegram is unlinked (Telegram relay row of the
> boundary table).
>
> The exception, stated up front rather than buried: the **opt-in integrations**
> in §5 do handle plaintext by design — a trial-AI prompt, a voice transcript, a
> Telegram message, a hosted-MCP query. That plaintext is what the request
> carries. For the assistant, voice and hosted MCP that can be any of your
> records they look up; none of them ever gets the vault itself or its keys.
> Telegram, the trial AI/voice proxies, and hosted MCP are off until the user
> enables them; the food proxy has no separate toggle and carries a query
> whenever the user uses that feature; the RxNav proxy carries drug names only
> for accounts on the US register ("Check names in").
> The canonical enumeration, with code evidence, is
> [cloud-mode.md → Privacy boundary](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs).

## 1. Logs

### 1.1 What the application logs (and does not)

The app emits structured `slog` key=value lines. Redaction is enforced by
tests, not convention:

- **Provider keys, claim/recovery secrets, Telegram tokens, plaintext request
  bodies** — never logged. `trial.go` / `trial_proxy.go` redaction invariants
  are test-guarded.
- **Push subscription endpoints** — a durable per-device bearer capability —
  are logged only as a truncated-SHA256 fingerprint (`endpoint_fp=fp_…`), never
  the raw URL (`log_redact.go`, `TestNoRawPushEndpointInLogs`). See med-yor.6.
- **RxNav drug-name queries** — the blind RxNav proxy (`/api/rxnav/*`) carries
  drug names in the request **query string**. The app never logs them: the
  proxy uses a fixed-string log invariant and `urlErrCause` sanitization in
  `rxnav_proxy.go` / `proxy_upstream.go`, so an upstream error is logged
  without its URL. **The application log is clean; the reverse-proxy access
  log is the exposure — see §1.3.**
- **Account id** appears in most operational lines (it is not secret; it is
  the subdomain). It is deliberately *not* correlated to any plaintext.
- **Voice calls** — the size and duration of each turn; without an account also
  how long the call was, its conversation id at ElevenLabs and whether a photo
  came with it (`voice_llm_relay.go`, `attest.go`). Never what was said or shown.
- **Telegram** — the person's Telegram user id, the chat's id, their bot's name
  and id, and the size of messages they send the bot (`telegram.go`,
  `feedback_telegram.go`). Never their text.

### 1.2 Application-log retention

Every service in `docker-compose.cloud.yml` (the `x-logging` anchor) logs to
Docker's `json-file` driver with rotation configured:

```yaml
logging:
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"
```

That keeps about 30 MB of history per container; older lines are dropped, and
the log is wiped when a redeploy recreates the container. This is the
effective retention for anything in the application log (which, per §1.1, is
metadata and fingerprints — no plaintext health data, no raw capabilities).
Change it in the compose file, not per host.

### 1.3 Reverse-proxy access logs — required decision

The app's own log is redacted; **your reverse proxy's access log is not**, and
three URL shapes carry sensitive material *in the request line* that most proxies
record verbatim:

- **`/mcp/<token>/…`** — hosted MCP capability tokens travel in the **path**. A
  raw access log becomes a file of live MCP bearer tokens.
- **`/api/rxnav/*?…`** — drug-name lookups travel in the **query string**. A raw
  access log becomes a queryable record of what medications users searched.
- **`/s/<id>` and `/api/s/<id>`** — blind workout-share capability ids travel in
  the **path**. A raw access log becomes a file of live share capabilities
  (weaker than the two above: the id alone fetches only AES-GCM ciphertext
  sealed under a key that stays in the URL fragment and never reaches the
  server — but it still records who resolved which link when).

Food searches without an account also carry the search term in the **query
string**, and the trial consent and the privacy policy tell users that our server
does not store searches. An access log that records request addresses makes both
texts false.

**Required deployment decision — safe default OFF / redacted.** Traefik's
access log is off by default and the app stack does not enable it, so out of
the box there is no proxy log to leak. If you enable it:

- **Prefer dropping the path and query entirely.** Set Traefik's access-log
  `fields` to `drop` (or `redact`) `RequestPath` — which covers the
  `/mcp/<token>` segment, the `?…` RxNav query, and both share-id paths — while keeping
  `RequestHost`/status/duration for ops signal.
- **The same rule binds every intermediary.** A CDN, WAF, or L7 load balancer
  that logs paths or query strings must not retain `/mcp/*`, `/api/rxnav/*`, `/s/*`, or `/api/s/*`.
  A capability, drug name, or share id in a URL is logged by *any* hop that logs URLs.

Full config guidance and rationale live in
[cloud-deployment.md → Proxy access logs](cloud-deployment.md#7-operating-it-health-disk-3am).
This is the required-decision + retention half; that section is the keep-it-out-
of-the-log-in-the-first-place half.

## 2. SQLite storage reality — deleting a row is not erasing bytes

Cloud mode opens `cloud.db` with `PRAGMA journal_mode=WAL` (unconditional, see
[cloud-deployment.md §6](cloud-deployment.md#6-backups-and-restore)) and, on
every connection, `PRAGMA secure_delete=ON` (`storedb.Open` in
`internal/store/db/db.go`, bd med-w6gx.59). Most of what is deleted is
ciphertext, but the server also stores a few readable values, listed in the
[boundary table](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs);
this section holds for both. After a row is deleted, or a value in it is
overwritten:

- **In the live `cloud.db`** the old content is replaced with zeros, in pages
  still in use and in pages that become free. The zeroed page is written to the
  WAL when the delete commits and reaches `cloud.db` at the next checkpoint;
  until then `cloud.db` holds the old page.
- **The WAL file** (`cloud.db-wal`) can hold earlier images of the page until a
  checkpoint has run and later writes have overwritten those WAL frames, or the
  WAL is truncated.
- **An off-host replica** (litestream) holds earlier pages until its retention
  removes them. With `LITESTREAM_RETENTION_ENABLED=false`, the compose default,
  that is never (§3).

Two limits of the setting itself:

- **Copies of moved rows.** When SQLite moves a row to another page, it can
  leave a copy in the unused part of the old page, and deleting the row later
  does not zero that copy. It stays until SQLite writes over that space or
  frees the page. In a test with random inserts and deletes this was about 1 in
  1,000 deleted values (about 150 in 1,000 without the setting).
- **Content freed before the setting was on** is not cleaned retroactively. The
  `PRAGMA incremental_vacuum` that ends every snapshot compaction, any account's
  (`Repo.PutSnapshot` in `internal/cloudstore/sync.go`), cuts old free pages off
  the file over time; old content in pages still in use goes when SQLite writes
  over it.

So a deleted value normally leaves the live file at the next checkpoint, but
this is not a guarantee of erasure, and it says nothing about the WAL or about
backups.

## 3. Backups — required deployment decision

**What the repository defines** (verified 2026-07-31): `docker-compose.cloud.yml`
ships a `litestream` service wired into the stack (`depends_on: cloud`, mounting
the same `cloud_data` volume) that continuously replicates `cloud.db` to an
S3-compatible bucket. It is **env-gated, not absent**: with `R2_BUCKET`,
`LITESTREAM_ACCESS_KEY_ID` or `LITESTREAM_SECRET_ACCESS_KEY` unset it names the
missing variables and exits **non-zero** (updated 2026-09-05, bd med-lhee — it
previously exited `0`, which is how a deployment ran unreplicated for weeks
without anyone noticing). `LITESTREAM_DISABLED=1` is the explicit opt-out and
the only configuration in which a clean exit means "no backup, on purpose".

**What the repository cannot tell you** is whether any given deployment sets
those variables. Backups are therefore an operator fact, and this document does
not assert one. **Determine it for your deployment before answering a user's
"is my deleted data gone?" question** — check it with
[cloud-deployment.md → Verify replication is live](cloud-deployment.md#verify-replication-is-live),
not by assuming — because the answer differs:

- **Litestream not configured** → no backup copy, snapshot, or off-box replica
  exists, and after an account is deleted only what §2 describes can remain (for
  example in the WAL, or as copies of moved rows in the unused part of old
  pages).
- **Litestream configured** → a replica of the database exists off-box, and
  §4's deletion timeline is governed by that replica's expiry.

**One-time VACUUM on upgrade.** The first boot of a build with
`ensureIncrementalAutoVacuum` (`internal/store/db/db.go`) on a pre-existing
`cloud.db` (`auto_vacuum=NONE`) runs a full `VACUUM` inside `storedb.Open`
(whichever opener runs first — normally `cmd/cloud` boot, before the HTTP
listener starts): it holds the write lock for a few seconds per ~100 MB, needs
temp space (`/tmp` in the container) about the size of the live data, and logs one Info
line with page/freelist counts before and after. In WAL mode the rewrite goes
through the WAL, so litestream ships it as one large burst (≈ live data, not
the old file size) and keeps replicating normally; the replica shrinks once
retention ages out the pre-VACUUM generation. Later boots see
`auto_vacuum=2` and skip it. A failed VACUUM (lock held past the 5 s
busy_timeout, full disk) is a Warn, not a startup failure: the file stays at
`NONE` and the next boot retries.

**If backups are enabled, this policy binds them:**

- **Maximum retention 30 days** (operator decision 2026-10-24, bd med-9jgc;
  was 7 days). Any backup / replication target must expire every object
  within 30 days. A backup that outlives 30 days violates this policy.
- **⚠️ The shipped defaults do not satisfy that policy.** As written,
  `docker-compose.cloud.yml` defaults to `LITESTREAM_RETENTION_ENABLED=false`
  (nothing expires at all) and, when enabled, `LITESTREAM_RETENTION=1680h`
  (70 days) with `LITESTREAM_SNAPSHOT_INTERVAL=240h`. Enabling litestream
  without overriding these puts the deployment out of policy on day one.
  Either set `LITESTREAM_RETENTION_ENABLED=true` with `LITESTREAM_RETENTION`
  ≤ `720h`, or enforce the bound with an object-store lifecycle rule on the
  litestream prefix — and prefer the lifecycle rule, since it holds even if the
  replicator misbehaves.
- **Private bucket, isolated credentials.** As
  [cloud-deployment.md → Bucket security](cloud-deployment.md#6-backups-and-restore)
  requires: a private bucket with its own scoped credentials, not shared with
  any other stack.
- **No vault keys, but some plaintext.** A backup holds exactly what `cloud.db`
  holds: ciphertext, wrapped envelopes, verifiers and metadata, plus the invite
  contact details and the Telegram reminder texts that were waiting when it was
  copied. It never holds a DEK/NK.
- **Rehearsed, not assumed.** An unrestored backup is a rumour, and a
  replicator that has silently stopped looks identical to one that is working.
  Run the non-destructive
  [restore drill](cloud-deployment.md#restore-drill-non-destructive)
  periodically; it neither touches the live volume nor needs downtime.
- **After a rollback, reload or close every tab before restoring a backup.**
  A rollback changes the served bundle, but open tabs keep running the newer
  code until they reload, and their sync merge can push rows back over the
  restored file (bd med-0xad.9: an acknowledged fuller sleep day survives an
  older bundle's import; bd med-wi09.23: so does a live intake row that
  outranks the restored one, e.g. a later TAKEN). A rollback to before #1413 also shows doubled sleep
  on every day that has a live session ledger plus its day row, until rolled
  forward again.
- **A rollback to a version before migration 041** (bd med-xpso). Only newer
  versions clear the stored time of a Telegram reminder after 90 days, as the
  privacy policy promises. An unlink and a new plan clear it on any version.
  - Stop the newer server completely and wait at least two seconds before you
    start the older one. Never run both at once: a plan the older server accepts
    in the same second as the newer one's last plan would leave the old time.
  - As long as the older version stays in service, run the line below once a day.
    Whoever starts the rollback owns this until the upgrade.
  - The live database is `CLOUD_DB_PATH`, in the container `/app/data/cloud.db`
    unless set otherwise, on the `cloud_data` volume. The app image has no
    `sqlite3`: use one that can reach the volume, with the path it has there.
  - Check that it prints `expiry done`. An error, for example `no such table`
    (wrong path) or `database is locked`, means nothing was cleared: run it again.

  ```bash
  sqlite3 -cmd '.timeout 5000' /app/data/cloud.db "UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL WHERE last_schedule_tg_fire_unix IS NOT NULL AND last_schedule_unix <= unixepoch('now', '-90 days');" && echo "expiry done"
  ```

## 4. Deletion propagation

`DELETE /api/account` (session **+ fresh passkey**) removes every account-keyed
row in one transaction and tears down the Telegram webhook and MCP pairings.
What that means for each place data can live:

| Location | When it is gone |
|---|---|
| **Server database (logical)** | **Immediately.** One transaction removes every account-keyed row; the recovery verifier goes with it. |
| **Server database (physical bytes)** | **Normally at the next checkpoint.** Deleted content is zeroed in its page (`secure_delete`); the WAL and copies of rows SQLite had moved can hold it longer (§2). |
| **Backups** | **Depends on your deployment (§3).** Litestream not configured → no replica exists; the row above applies. Litestream configured → by **expiry only** (policy: ≤ 30 days). There is **no proactive purge** on account deletion — the operator does not reach into a replica to scrub a deleted account; the object ages out within the retention window. |
| **Local device (browser vault)** | Client-side, and **verified**: `clearLocalVault()` awaits `deleteDatabase` on both the encrypted mirror and the plaintext cache, resolving only on `onsuccess` and surfacing `blocked` as a recoverable "close other tabs" error. It runs **twice** — before `DELETE /api/account`, so a blocked wipe fails while the account is still intact, and after, as the load-bearing erase (`web/cloud/js/account-delete.js:70-77`, `web/static/js/features/settings.js:548-556`). Push unsubscribe and SW unregister are best-effort. |
| **Third parties (§5)** | Governed by each subprocessor's own retention — the server cannot delete data already transmitted to Telegram, an AI provider, RxNav, a food DB, or a push service. |

The user-facing takeaway the deletion UI must convey: **logical server deletion
is immediate; backup removal, where backups exist, is by expiry within 30 days;
and data already sent to a third party is retained per that party's policy, not
ours.**

### Deleting an account for someone who cannot sign in

Someone who cannot sign in cannot use the delete button. They write to the
support address, and the operator follows this rule (bd med-w6gx.46). The same
rule holds for a request that arrives another way, such as in-app or Telegram
feedback.

**The rule**

1. Any request that names an account address starts one window of 180 days for
   that account. We ask for no proof. A second request does not restart it.
2. A sign-in to the account after the request date cancels the request. Only two
   things count: a passkey sign-in, and a passkey created after the request (with
   the recovery code or from another device). A sync, an open tab, a Telegram tap
   or a sent reminder does not count. A session is not extended, so an owner who
   keeps using the app online has to sign in again well within the window.
   Removing a device that signed in after the request date cancels the request
   too, because the proof of that sign-in goes with the device.
3. After 180 days with no sign-in, the operator deletes the account. After a
   sign-in, the operator cancels the request and writes to nobody.
4. Someone who has the Emergency Kit recovers the account and deletes it in the
   app. Never ask for a recovery code, and never use one that someone sends.

**When a request arrives**

1. No account address in it: ask for the address, nothing else.
2. Run `cloud admin delete-request <address>`, with the address as it is in the
   mail: the subdomain, the host or the whole URL. It stores the date, warns the
   linked Telegram chat if there is one, and prints the date for the mail reply.
   - **It prints no date:** nothing is ready for a reply. After "failed", run it
     again until it prints one. After "not an account address", copy the address
     again; if the mail has no address of ours, go to step 1.
   - **"no such subdomain":** nothing was recorded. Check the spelling against the
     mail. Run it again if it differs; if it is the same, go on.
3. Send the fixed reply below, the same for a known and an unknown address. Never
   add whether the account exists, was warned or was signed in to.
4. Only now delete the request wherever it arrived: the mail and the reply, the
   pulled feedback file, the message in the developer's Telegram chat. Keep no
   note: the account holds the date.

If the command says someone signed in since an earlier request, that request is
over. Run `delete-request --cancel <subdomain>`, then `delete-request` again for
the new one. If it says "Telegram send failed", the date is stored; run it again
to retry the warning.

**The fixed reply**

> We got your request to delete the account at the address you gave. If there is
> an account at that address, we delete it and its data 180 days after the first
> request for it. If yours is the first, that is on or after `<date>`.
> After a technical fault we may have to start the wait again; then it takes
> longer, and we can't tell you.
>
> Signing in to the account before then cancels the request. We don't write again
> in either case.
>
> If you have your Emergency Kit, you don't have to wait. Open your account's web
> address, choose "Recover with your Emergency Kit", then delete the account in
> Settings → Your vault → Delete account. Please don't send us your recovery code.

**On the due date**

Run `cloud admin delete-due` right before you act; it lists every open request.

| It shows | Do |
|---|---|
| `signed in since: yes` | `cloud admin delete-request --cancel <subdomain>`, any day |
| `due today: yes` | `cloud admin delete --requested <subdomain>` |
| `signed in since: unclear (…)` | Never delete. Look at the fact it names (below), then fix it or cancel the request |

Always use `--requested` here. It refuses unless the account has an open request
that is due with no sign-in since, so a list that is no longer true deletes
nothing. It checks again after you confirm, so a sign-in during the prompt still
saves the account. If it refuses, the account stays.

Without the flag, the command is for every other deletion. It also refuses while a
request is open and not due, but an account with no open request is deleted after
the confirmation. If the owner asks for a deletion while signed in, cancel the
open request first.

A request is `unclear` in these cases:

- **The server's clock is behind the request date.** If the clock is wrong now, set
  it right and run `delete-due` again. If it was ahead when the request was made,
  cancel the request and start it again.
- **The request date is not a real date, or is before the account was created.**
  Cancel the request and start it again.
- **A passkey has no valid creation or sign-in date.** Nobody can say when it was
  last used. Cancel the request, or wait for a sign-in with a good date.

An account with no passkey left shows `no`, because removing a device that signed
in after the request cancels the request at that moment.

**After a rollback.** A build without that rule loses the sign-in dates of every
device removed while it runs, and its `delete` does not check the request. So a
`no` can be wrong afterwards, also for accounts that still have passkeys.

1. While such a build runs, delete no account on request.
2. Once a build with the rule runs again, run `delete-due`. A `yes` is still proof:
   cancel that request and do not start it again, or the sign-in would no longer
   count. Cancel every other open request and start it again. The due dates then
   lie later than the requester was told; do not move them back.

**Known limits**

- An owner who does not sign in for the whole window loses the account for good.
  Only accounts with a linked Telegram bot are warned.
- Anyone who knows an address can start the window. Only a sign-in stops it.
- An owner whose session has expired and who keeps using the app offline, without
  signing in, does not cancel the request.
- After `cloud.db` is restored from a backup, sign-ins made since that copy are
  missing. Do step 2 of "After a rollback" before you delete on request. Requests
  made after that copy are lost: those accounts stay until someone asks again.
- The dates come from the server's clock, and a wrong clock is not always seen. If
  it was ahead when the request was made, a sign-in before the clock reaches that
  date does not count. If it was behind, the window ends early by the same
  amount. After a clock error, cancel the requests made during it and start them
  again, except those that show `yes`: only cancel these.

### Time-boxed rows: invite requests

`invite_requests` rows (bd med-ta2n.14, `internal/cloudstore/invite_requests.go`)
hold a requester's **plaintext** email address and note (email form) or Telegram
chat/user id (manager bot), the decision and its time. No IP address is stored
(the per-IP rate limit is in memory only). They are not account-keyed — a request
precedes any account — so `DELETE /api/account` does not touch them. Each is
deleted **90 days after it was made**, swept on the next request anywhere on
the instance (no background job, so an idle instance can hold one longer). The
admin-chat ping and the sent invite email are outside the database: they stay
in that Telegram chat and with the SMTP relay / the recipient's mail provider
(§5).

| Row | Holds | Gone |
|---|---|---|
| `invite_requests` | email + note or Telegram ids, status | 90 days after creation (swept on the next request) |

### Time-boxed rows: workout share links

`share_links` rows (blind workout-share short links, `internal/cloudserver/share.go`)
become unreadable 30 days after creation (`expires_at_unix`) and are deleted on
the next share-create anywhere on the instance; with no background job, an idle
instance can hold expired ciphertext longer. Every row is removed with the
account by `DELETE /api/account` like all account-keyed rows. The stored
content is client-encrypted ciphertext (AES-GCM under a key that never reaches
the server) the server cannot read — retention here is about ciphertext size
plus the account that minted it, never plan contents.

## 5. Subprocessors — who sees what

Every party in this table sees only what its row says. **None of them can ever
access the vault, the DEK, or the NK** — those exist only inside an unlocked
browser tab and are never transmitted. There is no row in this table that
implies vault access, because none exists.

This table answers *which third party sees what, and for how long*. Google Play
(invite links on Android) and the AI app you connect through MCP are in the
boundary table, not here. For the
complementary question — *which features move plaintext past the operator, and
where in the code that happens* — see the canonical
[Privacy boundary carve-out table](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs)
in cloud-mode.md. The two are deliberately one list viewed from two angles, not
two competing inventories.

| Subprocessor | Feature | Exactly the data slice it sees | Activation |
|---|---|---|---|
| **Trial AI (operator key; the AI provider the operator chose: Anthropic, or a service with an OpenAI-compatible interface; photos may go to a different one)** | Meal, activity and workout-sheet parsing, sorting exercises, Telegram assistant, voice answers | The **content of that request**: descriptions, photos, food, exercise and plan names; for the assistant and voice, the conversation and **every record it looks up**. Routed through the operator's trial key. Full list: the trial AI and trial voice rows of the [boundary table](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs). | Only when the user uses the operator-provided trial AI and has not supplied their own key. |
| **ElevenLabs** | Voice | The **audio, the transcript and every record the agent looks up**, spoken or not. On the trial the answers come from the operator's AI provider, through the operator's server. Full list: the voice rows of the [boundary table](cloud-mode.md#privacy-boundary--the-vault-promise-and-its-carve-outs). | Only when the user invokes voice. |
| **Telegram** | Reminders, chat interface | The **reminder and chat text, the assistant's answers with any health data in them, and photos, voice notes and files** sent to the bot; for an emailed invite request, the **email address and note**, in the admin's chat. | If the user links Telegram, sends the bot feedback, or sends an invite request. |
| **RxNav (via blind proxy)** | Drug-name lookup | The **drug-name query** for that lookup. Reaches RxNav through the server's blind `/api/rxnav/*` proxy; the app never logs it (§1.1), but RxNav receives the query to answer it. | Only when a medication name lookup runs: an account on the US register opens, names or saves a medication. |
| **Food database** | Product search | The **search terms** the user types and the **barcodes** they scan. With the operator default, they reach it through the operator's same-origin `/api/food/*` proxy, so the operator also sees them in transit; with a BYO endpoint the query is browser-direct. | Only when the user searches products (degrades to local-only if unset — [cloud-deployment.md](cloud-deployment.md)). |
| **SMTP relay** (the operator's, `SMTP_HOST`) | Invite requests | The requester's **email address** and the **invite email** (claim link) **or the decline email**. | When the admin approves or declines an emailed invite request. |
| **Purelymail** (mailbox of the contact address) | Emails people send to the contact address, and the replies | The writer's **email address**, **what they write** and **our replies**. | When someone writes to the contact address by email. |
| **Push services** (browser vendor endpoints, e.g. FCM/Mozilla/Apple) | Web Push reminders | An **encrypted, opaque push payload** and the subscription endpoint. Payloads are app-layer encrypted in addition to Web Push encryption; the push service relays ciphertext it cannot read. | Whenever the user has an active push subscription. |
| **Apple (APNs) / Google (FCM)** | Wake-ups for the phone app | A **push token** for the phone and a **fixed-text wake** with none of your data, so they see that and when a notification went to the phone; on Android, Google also gets a Firebase installation id. | When the user allows notifications in the phone app with an account. |

Each party gets data only when its feature is used. For the assistant, voice and
hosted MCP that can be any record they look up, older ones included; none of
them gets the vault itself or its keys. Data transmitted is thereafter governed
by **that party's** retention and privacy terms, which the operator does not
control (§4, third-parties row).

### 5.1 Hosted MCP — what it can reach

Hosted MCP answers only while the app is open and unlocked on one of your
devices. While it is, the connected AI app can look up any record, and questions
and answers pass through our server unencrypted, in memory only; the local
connector (tier 1) keeps them unreadable to us.

### 5.2 Feedback channel — decrypt CLI (`cmd/feedbackpull`)

User feedback is end-to-end encrypted: the browser age-encrypts each submission
to `FEEDBACK_AGE_RECIPIENT` (a public key) before `POST /api/feedback`, and the
server stores only the ciphertext in `feedback_queue`. Local-mode (device-only)
installs post the same ciphertext to the attested `POST /api/attest/feedback`
(bd med-ta2n.19); those rows carry `account_id = 'attest:<trial bucket id>'`
(no account exists), are capped at 100 undrained items per bucket, and are
drained by the same CLI. Account deletion never touches them; they leave the
queue only when drained. For feedback sent from the app, plaintext is recovered
**only** on the developer's machine, never on the server. Feedback sent to the
Telegram bot reaches the server in plaintext (see below).

Setup (one-time):

```bash
age-keygen -o dev.key            # prints the recipient (age1…) to stderr
# set FEEDBACK_AGE_RECIPIENT=age1… on the cloud server (see docs/environment.md)
# keep dev.key OFF the server host — it is the only key that can read feedback
```

Inspect (read-only — safe against a copy of the cloud sqlite DB; no `-delete`):

```bash
go run ./cmd/feedbackpull -db cloud-copy.db -identity dev.key -out ./inbox
```

Drain + ack (against the **live** cloud sqlite DB — `-delete` removes queue rows,
so acking a copy would leave the real queue to be reprocessed on the next pull):

```bash
go run ./cmd/feedbackpull -db cloud.db -identity dev.key -out ./inbox -delete
```

Run `feedbackpull` built from current master: a binary older than bd med-kk1q.5
prints a doc without its error lines, and `-delete` then removes the only copy.

- `-db` (required) cloud sqlite path; `-identity` age private-key file (default
  `$FEEDBACK_AGE_IDENTITY`); `-out` attachment dir (default `./feedback`);
  `-limit` (default 100); `-delete` acks items after a successful decrypt+save;
  `-json` emits one JSON line per item instead of the human render.
- **Fail-open:** an item that fails to decrypt/parse (key rotation, corruption)
  is logged to stderr and skipped — never deleted — so one bad row can't block
  the drain or hide the rest. `-delete` acks **only** successfully-processed
  items.

**Optional admin relay (`FEEDBACK_ADMIN_CHAT_ID`).** Because the queue only gets
read when someone remembers to run the CLI, the manager bot can DM the developer
that feedback arrived. What it relays differs by origin, and the difference is
the point:

- **Web feedback: metadata only** — kind, app version, timestamp. No content, no
  ciphertext, no account id. The server cannot read web feedback and this relay
  does not change that: the DM is a "go run feedbackpull" nudge, and the age
  private key remains the only way to read the submission.
- **Telegram-origin feedback: full content** — the message is `copyMessage`d to
  the admin chat (media by `file_id`). No new exposure: the manager bot already
  held that plaintext in memory to build the doc it then encrypted (§5.2 above /
  docs/cloud-mode.md). `copyMessage` carries no "forwarded from" header, so the
  sender is not attributed in the DM.

Unset (or `0`) disables the relay entirely. Every DM is best-effort and off the
request path — a failure is a log warning and never affects the user's
submission.

## 6. Incident response and user notification

- **Log discipline first.** The redaction invariants (§1.1) and the proxy
  required-decision (§1.3) mean a leaked application log, or a correctly
  configured proxy, exposes metadata and fingerprints — not plaintext health
  data, capabilities, or keys. Preserving that property is the primary
  incident-avoidance control.
- **What a database/backup compromise exposes.** Ciphertext plus everything
  needed for an **offline** brute force against every account at once (no rate
  limit, no server in the way), plus what the database holds in readable form:
  waiting Telegram reminder texts, invite-request contact details, push tokens
  and subscription endpoints, and the account metadata of section 2 of the
  privacy policy. For the ciphertext, the mitigation is the high-entropy recovery
  material and passkey-PRF DEK, not secrecy of the ciphertext — but a bucket or
  volume disclosure is still a reportable incident.
- **User notification.** On any incident that plausibly exposed account
  ciphertext, metadata, or a subprocessor's slice, notify affected account
  holders. State plainly what class of data was involved (ciphertext vs.
  metadata vs. a specific subprocessor slice) and what, given zero-knowledge
  encryption, it does and does not reveal. Do not overclaim safety ("it was
  encrypted, nothing to worry about") — the offline-brute-force exposure above
  is real and belongs in the notice.
- **Subprocessor incidents.** A breach at a subprocessor (§5) is governed by
  that party's obligations; the operator's duty is to relay any notice that
  affects the slice users routed through the operator's trial keys or proxies.

## 7. What this document does not cover

- **In-app deletion copy.** The exact user-facing wording in the deletion /
  settings UI is not defined here; this document defines the semantics that
  copy must reflect (§4).
- **Trust boundaries and residual risk.** That is
  [security/threat-model.md](security/threat-model.md). This file is the
  operator-policy half — logs, retention, deletion, subprocessors, incident
  response — and the two are meant to be read together. The full normative set
  is indexed in [docs/README.md](README.md).
