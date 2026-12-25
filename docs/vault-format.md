# Vault format v1 — full-user export/import (C2e)

The canonical, no-lock-in backup format. One file holds **one user, all domains**,
exportable and importable by the cloud client. A
gzipped JSON file on disk (optionally `.age`-encrypted, see
[cloud-mode.md](cloud-mode.md)) is always the exit door. Legacy bot-mode
exports remain importable (see the frozen fixture below).

## On-disk shapes

The UI writes `medtracker-vault-<date>.json.gz`, or `.json.gz.age` when a
passphrase is given. **gzip happens before encryption** — age ciphertext is
high-entropy and doesn't compress, so the other order saves nothing. Read either
one with standard tools:

```sh
gunzip -c medtracker-vault-2026-07-08.json.gz | jq .
age -d medtracker-vault-2026-07-08.json.gz.age | gunzip | jq .
```

Compression is not cosmetic: a two-year vault is 21 MB of pretty-printed JSON
and **0.7 MB gzipped** (30x — the per-sample vitals streams dominate the volume
and compress extremely well). Import caps the picked file at 64 MB client-side
(`MAX_BACKUP_BYTES`), so a large backup is only restorable *because* it's
compressed.

Import sniffs magic bytes rather than the filename, so all four shapes work and
pre-compression backups keep importing: `.json`, `.json.gz`, `.json.age`,
`.json.gz.age`.

This document is the vault contract. The cloud client (`window.CloudVault`)
targets the shapes below, and the Vitest suite pins the golden fixture
`tests/fixtures/vault-v1.json` against it.

## Design rule: the format is the API wire shape

Field names and value formats match what each domain's `/api/*` contract already
emits — which is also, verbatim, what the cloud record bodies store (C1/C2
convention). There is no third dialect: the cloud exporter is a records-walk +
regroup. The deleted Go exporter was a repo-walk + the same JSON marshaling its
handlers did; its storage-boundary conversions are documented under
[Time formats](#time-formats) so legacy files stay readable.

## Envelope

```json
{
  "format": "medtracker-vault",
  "version": 1,
  "exported_at": "2026-07-08T12:00:00Z",
  "data": { ... }
}
```

- `format` — always the literal `"medtracker-vault"`. Import rejects anything else with 400.
- `version` — integer `1`. Import rejects unknown versions with 400.

  **Newer exporter, older importer.** A vault can reach an older bundle without
  a file: the account → local move (bd med-o7zq.36) hands the account's export
  to the app bundled in the iOS/Android shell, which may predate it. The same
  rules hold there: unknown `data` keys and unknown tombstone record types are
  skipped, and an unknown `version` fails before anything is replaced (the
  local pickup then alerts and the account copy stays the retry).
- `exported_at` — RFC3339 UTC. Informational only; **not** part of the round-trip equality contract.
- `data` — one key per domain, described below. A domain key may be absent or its
  arrays empty; import treats absent and empty as equivalent.

## Record identity model

Import is **replace-only** (wipe target user, then insert), so leaf-record ids never
have to survive a round-trip — the importer is free to re-mint them.

Replace-only is what the backup-file Restore does (Settings → Restore offers no merge).
The mode-switch pickups (local ↔ account) ask Merge / Replace. `importAll` also takes
`{mode:'merge'}` (bd med-o7zq.38, `mergeRecords` in `web/domain/vault.js`):
the union by recordId where the receiver wins every collision, except that a
live floored placeholder (`clientTs` 0) yields to the file's row, a dose both
sides hold keeps the later answer (below), and a live workout the file has finished
(`completed_at`) and the receiver has not is the file's row (bd med-ds3k); a receiver
tombstone holds its slot, a file tombstone lands only in an empty one, and an
Apple Health row also holds its canonical `-hk-` id. So the file's copy is
dropped for every deterministic id the receiver already has: singletons
(`features`, `integrations`, `apitokens`, `bpgoal`, …), derived
slots (`intake-<med>-<slot>`, `session-<group>-<date>`, `-hk-` rows,
`daystats-<day>` and other per-day aggregates, `trackerlog:<tracker>:<date>`,
gamification weeks and milestones), and secrets — `integrations` / `apitokens` land only when the
receiver has none, and are then whole rows (no per-key union). The vitals day
batches (`hrsample-<day>`, `spo2sample-<day>`) are the
exception: when both sides hold a day, the file's samples are unioned into the
receiver's row by instant (the receiver's sample wins a shared instant), so a
reading only the file has is not lost. The general `settings` singleton is the
other one (bd med-w6gx.37): the receiver's fields win, one held as null included,
and the file fills the fields the receiver lacks. Two exceptions, which also hold
when the receiver has no `settings` row and takes the file's. A merge into an
account (`keepRegister`) never takes `med_register`: the account's stays, absent
included; the account → phone pickup takes it like any other field. And in both
directions `timezone` and the `dismissed_tz_suggestion*` fields stay out while
the receiver holds a live medication: a filled zone is a pin, beats `tzfloor`
and would move dose times with no plan. The file's `tztransition`, `tzplan` and
`tzhistory` rows come in only together with its zone: when the receiver holds a
live medication or a `timezone` of its own, or the file names no `timezone`, they
are left out too, because `lineage.js` would read them as changes of the
receiver's zone. `medsched` and dose history always come in; the file's doses
with no stored row (missed ones) are then recomputed in the receiver's zone.
When the receiver keeps its zone and the merge adds a dose logged in another one
(bd med-1kro, `mergeAcrossZones`), its `tz` moves to `merged_tz`, and its
medicine gets one `medsched` row that cancels the receiver-zone slots those
doses settle (same local time and date, else the nearest free slot of that
date), so a logged day never shows its dose as due. A medicine the merge itself
adds is planned from the merge day only: its earlier unlogged days show nothing,
not "missed", so its adherence for that time can read higher. A dose with no
zone (a very old client's) cancels nothing and can keep a false due on past
days. A dose whose file entry has no `record_id` (an older app's file, bd
med-9j4d) may be a corrected hand log, so it settles only a slot at or before the
merge instant, never one still ahead: a dose taken early on the merge day can
show as upcoming again. `vaultToRecords` reports those doses to the caller
(`guessed`), which hands them to `mergeRecords`; nothing about it is stored.
Both unions keep the receiver's `clientTs`.

A dose of a time zone plan (`source: tz_step`) sits under its slot id where the app stored it,
and under that id + `-tz_step` where an import did. In a Merge the file's row takes the slot id
when the receiver holds that dose live there (bd med-i81p, `alignPlanDoses`), so the rules below
apply to it. This needs one row on each side. When a side holds the dose twice (an older app's
Merge left that), the file also has a schedule row at that instant, which is another dose, or the
receiver has deleted its `-tz_step` row, every row keeps its id. No stored row is renamed.

Two live `intake` rows with one id (bd med-yhhj, `fileDoseWins`), planned doses and
hand logs alike:

- a row somebody acted on (`rev` above 0, or an `acted_at`; without `rev`, any status but
  `PENDING`) beats one nobody did, so taken beats planned or snoozed;
- `TAKEN` beats `SKIPPED`, whatever the times (Skip is offered on an open dose only, so
  that side did not know of the take), unless the skip corrects that take: its `undone_at`
  is later than the take. Without `undone_at`, or when the `note` names a take after it (an
  older app copied it along), the `note` decides: it must name that take or a later one.
  With neither, `TAKEN` wins (`skipCorrects` in `medintake.js`);
- of two other such rows the later action wins, by `acted_at`; a `TAKEN` row whose `via` is
  not `app` or `mcp` counts from its `taken_at` when that is earlier (the tap, not the
  moment the app applied it). A `TAKEN` row without `acted_at` counts from its `taken_at`,
  any other row without one is earlier than any with one;
- if that decides nothing, `TAKEN` beats any other status, else the receiver's row stays.

A receiver's row that stays is not touched, and a snooze in the file is not taken over.
A file's row that wins keeps its own fields except `rev`, which becomes the receiver's
count plus one (1 for a planned dose with no row yet, when the receiver has the
medicine): `rev` counts the actions of one store, and the file's count could beat a
newer action from another device of the account. An undone dose gets 0 when nobody acted
on it in the receiver: it was open there and stays open, so it must not beat a Take on
another device.

Re-minted leaf
ids never collide, so a leaf row on both sides lands twice, except a hand-logged
dose that carries its `record_id` and a restock: a second Merge finds it, and a copy the
receiver deleted stays deleted. The other leaf kinds (hand-entered bp and weight, weight
goals, food logs, exercise logs, diary notes, count tracker logs) still land again at every
Merge of the same data (bd med-zpkl).

Restocks (bd med-zpkl), one after the other:

- by id: the file's `record_id` lands as `restock-<number>`, and a receiver's row under the
  bare number holds that id too. The receiver's row stands, a tombstone included;
- else by the whole body (`heldRestocks`): a live receiver restock with equal fields,
  `restocked_at` exactly as stored included, that no row of the file names by id stands for
  one row of the file. It covers a file without `record_id` and a copy an older app merged
  under a new id. Two equal rows on one side stay two, and so do two rows that both have the
  id they were entered with (its first digits are `restocked_at` in ms, an import's are not);
- anything else is added. A refill entered by hand on both sides has two times and stays two.

Limits: a restock deleted in the receiver comes back from a file without `record_id`; two
devices of one account that merge such a file before they sync both add it; rows an older app
already doubled stay; two refills entered on two devices, equal in every field, the recorded
time included, count as one when a side no longer has the id its row was entered with (an older
app gave it a new one, or the file has no `record_id`). An app records the time to the
millisecond. A refill from the old bot has whole seconds and a medicine id of 1..n, and always
an import's id: there a loss needs two separate bot databases with the same medicine number,
amount, note and second. And when an older app doubled a refill before the stock ledger's
first count (the seed), that count hides the double: one Merge with the side that was not
doubled can raise the stock once, and later Merges leave it there.

Merge is meant for
two vaults with separate histories, not for a backup of the same one. Ids the
import numbers 1..n per file — `foodproduct-<n>` (a native product exports as a
synthetic 1..n), `tzhistory-<n>`, `tzplanhistory-<n>` — are not identity: when
the receiver holds that id with another body (or a tombstone), the file's row
moves to the next free number and its food logs' `product_id` follow it; an
equal body is the same row and the receiver's copy wins. Ids the vault carries
verbatim (medication, workout and tracker ids) are minted from the clock plus
randomness, so separate histories do not share them; bot-era small numeric ids
are the exception and are not remapped.

- **FK-parent records carry a numeric `id`** and are referenced by numeric id:
  `medication`, `food product`, workout `group`/`variant`/`exercise`/`library`,
  workout `session`. It is preserved as a body field alongside the string
  recordId. References
  (`intake.medication_id`, `foodlog.product_id`, `exercise.variant_id`,
  `exercise_log.session_id`/`exercise_id`, `rotation.group_id`, …) use these numbers.
- **Leaf records omit `id`** — bp readings, weight logs, food logs, diary notes,
  restocks, intakes, exercise logs, miband workouts, sleep/day-stat/sample rows.
  Nothing references them; import mints fresh ids, except where it reads `record_id` (next
  item) or derives the id from the row (below). A file may carry an `id` on a leaf
  record but import ignores it and it is not part of the round-trip equality contract.
- **`record_id`** (optional, bd med-9j4d) — the store's own recordId, unchanged: a string, or
  a number where the store's id is one (a restock still under the bare number an older app gave
  it; once imported its id is the string `restock-<number>`). It is written on
  every intake, restock, bp reading, weight log, weight goal, food log, exercise log,
  diary note and tracker log. Import reads it on **intakes and restocks only** (see
  [`medications`](#medications)); on the other kinds it is ignored and the id is minted or
  derived as before. It is never stored as a body field. The version stays 1: an older app
  ignores the field, keeps it as an unknown body field and exports it again, so a newer app
  reading that file still gets the original id. Once such a row has synced to a newer app,
  that app's export writes the store's id over the kept one. Files without the field stay
  importable forever.
- **Deterministic re-mint on cloud import** — a scheduled intake's cloud recordId is
  `intake-<medId>-<slotUnixSeconds>`, a scheduled session's is
  `session-<groupId>-<localDate>`, a rotation's is `rotation-<groupId>` — derived from
  content, so a device that already has that slot converges by LWW instead of double-logging.
  An Apple Health bp reading / weight log (`source: "apple_health"` with a `source_id`)
  is re-minted as `bp-hk-<uuid>` / `weight-hk-<uuid>` for the same reason: the next
  Health scan finds it instead of adding it again. Sleep logs keyed by their day
  (`source_id` = `day`, Apple Health or a converted Mi Band day, bd med-0xad.4) and miband
  workouts (bd med-w6gx.7) likewise become `sleep-hk-<day>` / `miband-hk-<uuid>`, a
  workout's body `id` 1e14 + the UUID's last 48 bits, a band no other miband id
  reaches (healthsource.js `healthNumericId`).

## `data` keys

Every timestamp is the wire form the owning domain already uses. Unless a field
is called out as unix-seconds or milliseconds, it is an **RFC3339 string**.
`YYYY-MM-DD` "day" strings are bare local calendar dates, passed through unparsed.

### `medications`

```json
"medications": {
  "items": [ { medication } ],
  "intakes": [ { intake } ],      // flat list across all meds
  "restocks": [ { restock } ],
  "schedules": [ { medsched } ],  // optional, cloud-only — omitted when empty
  "stock": [ { stock } ]          // optional, cloud-only — omitted when empty
}
```

- **medication** — `id` (number, FK glue), `name`, `dosage`, `schedule`, `archived`
  (bool), `supplement` (bool), `start_date` / `end_date`
  (str|null) — the instant bounds the doses, the text before the `T` is the day shown. A day picked
  in the form is stored with minutes and offset, no seconds (bd med-69lj): `2026-12-31T00:00+01:00` /
  `2026-12-31T23:59+01:00`. A value sent with a time is kept as sent, and older records hold
  `…T00:00:00.000Z` or a bare day, so accept every ISO 8601 form — `rxcui` (str), `normalized_name` (str), `inventory_count`
  (num|null), `tz_shift_policy` (`flexible`|`medium`|`strict`), `created_at` (RFC3339),
  optional `pack_size` (positive integer|null, bd med-wi09.13), optional `ema` (the saved
  EU register reference, bd med-3u28.10: `{for_name, substances, revision, data_date,
  sha256}`, all strings, sha256 64 lowercase hex; absent when none; carried through as
  is, readers ignore a malformed one). Since the stock ledger
  `inventory_count` is a mirror kept for older clients (null = stock not tracked);
  the current stock is derived from `stock` (below).
- **intake** — `medication_id` (number → medication.id), `scheduled_at` (RFC3339),
  `taken_at` (RFC3339|null), `status` (`PENDING`|`TAKEN`|`SKIPPED`), `snoozed_until`
  (RFC3339|null), `source` (`schedule`|`tz_step`), plus `tz_plan_id` (number|absent →
  `tz.transition_plans[].id`) and `tz_step_number` (number|absent), set only when
  `source` is `tz_step` — such a dose that loses its plan link is permanently invisible
  to every medication read. Cloud merge fields (bd med-wi09.11, all optional — a row
  without `rev` is legacy): `rev` (number), `acted_at` (RFC3339), `via`
  (`app`|`mcp`|`telegram`|`native`, or `mcp-remove` on a coming dose the assistant took
  off the plan, bd med-kjl9), `tz` (IANA zone of the action), `merged_tz`
  (the same, on a dose a merge brought in from another zone; `tz` is then absent and
  names no zone for its day, bd med-1kro), `snoozed_at` (RFC3339), and on occasion `note` (str), `undone_at`
  (RFC3339, when a take of this dose was last undone or set to skipped; never cleared, read by
  a merge only, bd med-yhhj) and `conflict` (object); `status` may also be
  `UNTAKEN` (an explicit undo, read as pending). See
  [cloud-mode.md → Sync protocol](cloud-mode.md#sync-protocol). `record_id` tells a planned
  dose from a hand log on import:
  - it starts with `intake-manual-`: a hand log. The id is kept when it has the exact shape
    `intake-manual-<digits>-<digits>`, else a new one is minted;
  - any other value: a planned dose, `intake-<medId>-<slotUnixSeconds>` derived from the
    row's own fields, never copied (a non-`schedule` source is appended,
    `intake-<medId>-<slot>-tz_step`, since both legitimately share one slot). So a dose
    marked with "Mark all taken", whose `taken_at` equals `scheduled_at`, stays planned;
  - absent (an older file) or not a string: guessed. `taken_at` equal to `scheduled_at` is a hand log with
    a new `intake-manual-<ms>-<n>` id, anything else a planned dose.
- **restock** — `medication_id` (number), `quantity` (num), `note` (str), `restocked_at` (RFC3339).
  Written only by clients older than the stock ledger; still counted as a refill. Import
  stores it as `restock-<number>` from a `record_id` that is a positive whole number or
  already has that form (bd med-zpkl): the bare number has the form of a medication's id, and
  the store is keyed by id alone. Any other value, or none, gets a new `restock-<number>`.
- **stock** (bd med-wi09.13) — the stock ledger, one immutable row per movement: `id`
  (the recordId, `stock-<medId>-<ms>-<rand>`), `medication_id` (number → medication.id),
  `kind` (`refill`|`audit`), `n` (refill: pills added) or `count` (audit: pills counted),
  `at` (RFC3339), optional `note` (str). A **seed** audit (`seed: true`, id suffix
  `seed<count>`) is the old `inventory_count` taken over at the first stock-moving write.
  Current stock = the starting audit's count (the latest real audit, else the earliest
  seed) + refills (and legacy restocks) after it − `TAKEN` intakes whose `taken_at` is
  after it. Exported in (`at`, `id`) order. Import keeps the id; an id without the
  `stock-` prefix fails the import before the wipe.
- **medsched** (bd med-wi09.9) — schedule history, one immutable row per
  schedule/policy change: `id` (the recordId, `medsched-<medId>-<fromSec>-<rand>`;
  the generation a med was created with uses the suffix `base`, `from` =
  `created_at`), `medication_id` (number → medication.id), `schedule`,
  `tz_shift_policy`, `from` (RFC3339, when it took effect), and on an edit row
  (not `base`) `boundary` (bd med-wi09.10, see **boundary** under `tz`; absent on
  rows written before it). An archive/unarchive writes a row too (bd
  med-wi09.12) carrying `archived` (boolean, the state from `from` on);
  doses are derived, so these rows are what keep an archived med's days
  empty. Absent on every other row. A merge across time zones writes a row (bd
  med-1kro, id suffix `merge`) with `merged: true`, the schedule unchanged and its
  own `boundary`; when the merge also added the medicine, `regen_floor` (RFC3339):
  no dose before it is recomputed, and from it on this row's schedule holds. A later
  merge leaves a `merged` row out for a medicine the receiver holds. The store's
  links between a medicine and its rows (`card_ts`, `sched_row`, `of`, `prev`, `named`, bd
  med-2cxg) name rows of one vault: they are not exported, and an import drops
  them from `items` and `schedules`. Exported in effective
  order (`from`, then `id`). Import keeps the id; an id without the
  `medsched-` prefix fails the import before the wipe.

### `bp`

```json
"bp": {
  "readings": [ { reading } ],
  "goal": { "target_systolic": num|null, "target_diastolic": num|null } | null
}
```

- **reading** (leaf, no `id`) — `measured_at` (RFC3339), `systolic` (num), `diastolic`
  (num), `pulse` (num|null), `site` (str), `position` (str), `ignore_calc` (bool),
  `notes` (str), `tag` (str), optional `source` (str, `"apple_health"` on readings
  imported from Apple Health; absent otherwise) and `source_id` (str, the HealthKit
  sample UUID — import re-mints such a reading as `bp-hk-<uuid>` instead of a fresh
  id, so the next Health scan recognises it). `category` is **derived** (recomputed on read from
  systolic/diastolic) — omitted from the format; import never trusts it.

### `weight`

```json
"weight": {
  "logs": [ { log } ],
  "goals": [ { goal } ],
  "unit_pref": "kg" | "lb" | null
}
```

- **log** (leaf, no `id`) — `measured_at` (RFC3339), `weight` (num), `body_fat`
  (num|null), `muscle_mass` (num|null), `notes` (str), optional `source` / `source_id` (as bp; re-minted as `weight-hk-<uuid>`).
  `weight_trend` is **derived**
  (rolling average) — omitted.
- **goals** (leaf, no `id`) — the full append-only goal history, **oldest first**.
  Each: `target_weight` (num), `target_date` (`YYYY-MM-DD`), `set_at` (RFC3339),
  `start_weight` (num|null). The newest row is the current goal.

### `food`

```json
"food": {
  "logs": [ { log } ],
  "products": [ { product } ],
  "incomplete_days": [ "YYYY-MM-DD", ... ]
}
```

Food targets are a settings singleton — see `settings.food_targets`, not repeated here.

- **log** (leaf, no `id`) — `eaten_at` (RFC3339), `name` (str), `weight` (num, grams),
  `calories`, `carbs`, `protein`, `fat` (num), `is_meal` (bool),
  `product_id` (number → product.id | null).
- **product** — `id` (number, FK glue), `name` (str), `barcode` (str|null), `carbs_100g`,
  `protein_100g`, `fat_100g`, `energy_kcal_100g` (num, per-100g), `usage_count` (int),
  `is_meal` (bool), `total_weight_g` (num), `created_at` (RFC3339), `last_used_at` (RFC3339),
  and cloud-only (med-5jq.3) `name_key` (str, the name's match key, `web/domain/foodname.js`
  `foodKey`; absent on older rows; matching always recomputes it from `name`) and
  `aliases` (string[], match keys a confirmed link stored for this product, or since med-5jq.6 the key of the food-DB's raw name on a product created by a first barcode scan; absent until one is). Both carried verbatim;
  older clients ignore them, and keep them through an edit (they spread the row).
- **incomplete_days** (optional, cloud-only) — sorted local calendar days the user
  flagged as "tracking incomplete" (`fooddaystatus` records, `web/domain/food.js`).
  Omitted when none are flagged; unflagged days are dropped (delete-by-absence).

### `workouts`

```json
"workouts": {
  "groups": [ { group } ],
  "variants": [ { variant } ],
  "exercises": [ { exercise } ],
  "library": [ { library_entry } ],
  "rotations": [ { rotation } ],
  "sessions": [ { session } ],
  "exercise_logs": [ { exercise_log } ],
  "miband": [ { miband_workout } ],
  "equipment": [ { equipment } ],
  "locations": [ { location } ],
  "active_location_id": 61
}
```

Workout entities carry a numeric body `id` (FK glue; `-1` is the ad-hoc sentinel for
`group_id`/`variant_id` on sessions). All dates RFC3339 unless noted.

- **group** — `id`, `user_id`, `name`, `description`, `is_rotating` (bool),
  `days_of_week` (JSON-string array, e.g. `"[1,3,5]"`, default `"[]"`),
  `scheduled_time` (`"HH:MM"`), `notification_advance_minutes` (int), `active` (bool),
  `created_at`, `updated_at`.
- **variant** — `id`, `group_id`, `name`, `rotation_order` (int|null), `description`, `created_at`.
- **exercise** — `id`, `variant_id`, `exercise_name`, `target_sets` (int),
  `target_reps_min` (int), `target_reps_max` (int|null), `target_weight_kg` (num|null),
  `order_index` (int), `exercise_library_id` (num, omitted when unset — the
  library row the name resolves through; preserved so renames keep propagating
  after import).
- **library_entry** — `id`, `user_id`, `name`, `default_sets` (int),
  `default_reps_min` (int), `default_reps_max` (int|null), `default_weight_kg`
  (num|null), `equipment_id` (num|null, omitted when unset — the optional
  library-level equipment binding, med-niix.5), `notes`, `aliases` (string[],
  omitted when empty — other spellings that resolve to this row on read, so
  history logged under them folds into it; med-l5yr.1), `created_at`,
  `updated_at`.
  - An older bundle that renames a row keeps `aliases` (it spreads the row) but
    records no alias for the old name, so history under the old name stays split
    until the user merges it.
  - Deleting a row drops its aliases with it: logs under those aliases fall back
    to per-name groups. Logs are never rewritten, so nothing is lost.
- **equipment** — `id`, `user_id`, `name`, `kind` (`fixed`|`plated`); fixed
  carries `loads_kg` (num array), plated carries `bar_kg` (num), `sides` (1|2),
  `pair` (bool), `plates` (`[{kg, count}]`), and optionally
  `max_plates_per_side` (int, omitted when unlimited — the sleeve capacity; a
  non-integer value reads as unlimited); `created_at`, `updated_at`;
  `location_id` (num, omitted when portable — carried verbatim even when it
  names a deleted location, which reads as portable).
  Cloud inventory (med-niix.1): legacy bot files predate it and simply omit the key.
- **location** (med-8j5w.1) — `id`, `user_id`, `name`, `created_at`, `updated_at`;
  re-mints as `location-<id>`. `active_location_id` (num|null) is the
  active-gym singleton, present only when the account has one; a file without
  it clears the active gym on the replace import.
- **rotation** — `group_id`, `current_variant_id`, `last_session_date` (RFC3339|null),
  `updated_at`, `moved_by_session_ids` (num[], optional: the last 10 sessions whose skip or
  completion moved the plan on, newest first; med-909d; absent in older files).
  No stored `id`; re-mints deterministically as `rotation-<groupId>`
  (one row per group) on cloud import.
- **session** — `id`, `user_id`, `group_id` (`-1` = ad-hoc), `variant_id` (`-1` ad-hoc),
  `scheduled_date` (RFC3339 carrying the **local** offset, e.g.
  `2026-07-08T00:00:00+02:00` — the date prefix is the local calendar day,
  deliberately not UTC), `scheduled_time` (`"HH:MM"`), `status` (`pending`|`notified`|
  `in_progress`|`pre_skipped`|`completed`|`skipped`), `started_at`, `completed_at`,
  `snoozed_until` (RFC3339|null), `snooze_count` (int), `notification_message_id`
  (num|null), `notes` (str), and once stamped (med-8j5w.1) `location_id`
  (num|null) + `location_name` (str|null). Scheduled sessions re-mint deterministically as
  `session-<groupId>-<YYYY-MM-DD>` (local date prefix); ad-hoc keep/mint a random id.
- **exercise_log** (leaf, no `id`) — `session_id` (num → session.id), `exercise_id`
  (num → exercise.id), `exercise_name`, `sets_completed` (int|null), `reps_completed`
  (int|null), `weight_kg` (num|null), `status` (`''`|`completed`|`skipped`), `notes`,
  `logged_at` (RFC3339), `source` (`schedule`|`library`).
- **miband_workout** (leaf, no `id`) — `activity_type` (num), `activity_name`, `source_start_ms`
  (**milliseconds** epoch), `source_end_ms` (**milliseconds** epoch), `tz_offset`
  (seconds), `duration_sec`, `distance_m`, `steps`, `calories`, `heart_rate_avg`,
  `spo2_avg` (num), `pause_ms` (ms), `source` (str; `"apple_health"` on workouts imported
  from Apple Health, which also carry `source_id`, the HKWorkout UUID). Legacy bot exports also emit `gps`
  (array | null) — each point `point_index` (int), `ts_ms` (**milliseconds**), `latitude`,
  `longitude`, `altitude` (num), `is_pause` (bool) — but **cloud import drops it** (see the
  skip list), so a cloud re-export omits it. The wire `start_time`/`end_time` RFC3339
  strings are **derived** from `source_start_ms` + `tz_offset` and omitted; the format
  stores the raw ms + offset.

### `vitals`

Flat per-sample arrays — the format hides the cloud day-batching (see
[Vitals day-batching](#vitals-day-batching)).

> **Cloud import downsamples old samples.** `vaultToRecords` collapses
> `heart`/`spo2` samples older than **60 days** to one per UTC hour,
> `value` = round(mean). The shape is unchanged, so nothing downstream cares. The
> cloud UI only ever renders hourly buckets over a 7d/30d window, so beyond that
> window per-minute resolution is carried only to be discarded — on a real 3-year
> archive it was 105 MiB, 57% of the vault. 60d leaves a month of margin on the
> 30d window. One loss, invisible: a bucket's min/max collapse to its mean
> (only surfaced inside the still-raw 30d window). The transform is idempotent,
> so re-importing a cloud export never drifts.

```json
"vitals": {
  "sleep": [ { sleep_log } ],
  "day_stats": [ { day_stat } ],
  "heart": [ { sample } ],
  "spo2": [ { sample } ]
}
```

- **sleep_log** — one per **sleep day** (bd med-0xad.4). `start_time` (RFC3339), `end_time` (RFC3339), `timezone_offset` (num),
  `day` (`YYYY-MM-DD`), `light_minutes`, `deep_minutes`, `rem_minutes`,
  `awake_minutes`, `total_minutes`, `turn_over_count`, `heart_rate_avg`, `spo2_avg`
  (num), `user_modified` (bool), `notes` (str), optional `source` / `source_id`
  (`source_id` = its `day`, re-minted as `sleep-hk-<day>`; `source` is `apple_health`
  or `miband`). Entries per Mi Band session (no `source_id`) are the ledger and
  are exported beside the day row (bd med-0xad.9): import mints them as
  `sleep-<start_time_ms>` and the app's projection pass (`vitals.js`
  `unifyLegacy`) folds them into the day row on its next boot.
- **stress** — older files carry `vitals.stress` samples: import accepts and ignores
  them, export never writes the key. No version bump (still v1).
- **day_stat** — `day` (`YYYY-MM-DD`), `steps`, `calories`, `distance` (num).
- **sample** (heart/spo2) — `date_time` (RFC3339), `tz_offset` (seconds;
  absent on samples imported from Apple Health / Health Connect, no reader uses it),
  `value` (num), optional `type` (int sample-kind discriminator, omitted when 0), and
  optional `info` (str). Storage is unix-seconds INTEGER server-side;
  the format uses RFC3339, matching the vitals wire form and the cloud sample body.

### `diary`

```json
"diary": { "notes": [ { note } ] }
```

- **note** (leaf, no `id`) — `content` (str), `tag` (str|null — one of
  `SLEEP`/`STRESS`/`HR`/`SPO2`/`STEPS`/`NOTE`), `created_at` (RFC3339).

### `trackers`

```json
"trackers": { "items": [ { tracker } ], "logs": [ { log } ] }   // optional, cloud-only — omitted when empty
```

- **tracker** — the `tracker` record body plus its recordId as `id` (logs reference
  it); fields per `web/domain/trackers.js`. Archived trackers are carried.
- **log** (leaf) — count: `trackerId`, `at` (RFC3339), `amount`; check: `trackerId`,
  `date` (`YYYY-MM-DD` local), `done`. Import re-mints a check log's
  `trackerlog:<trackerId>:<date>` id and a fresh id per count log.

### `tz`

```json
"tz": {
  "current": "Europe/Berlin" | null,
  "history": [ { "timezone": str, "changed_at": RFC3339 } ],
  "transition_plans": [ { plan } ],
  "transitions": [ { transition } ]   // optional, cloud-only — omitted when empty
}
```

- **transitions** (bd med-wi09.9) — zone history, one immutable row per actual zone
  change (a flexible-only change, or a plan's Apply): `id` (the recordId,
  `tztransition-<switchSec>-<rand>`), `old_tz`, `new_tz`, `switch_at` (RFC3339),
  `steps` (the plan's steps in the `transition_plans` step shape; `[]` for a
  flexible-only change), `boundary` (below; null on rows written before bd
  med-wi09.10).
- **boundary** (bd med-wi09.10, on `transitions` and edit `schedules` rows) — the
  dose lineage decided once at the change by `web/domain/lineage.js`: an array,
  one entry per medication that had a slot cancelled or a cancelled one planned anew
  (bd med-sogi, med-mvvg: then `kept` alone may be filled), `{medId, kept: [occId],
  cancelled: [occId], replacement: {cancelledOccId: occId | null}}`. occIds are
  scheduled-intake ids (`intake-<medId>-<slotUnixSeconds>`), so they survive
  export/import (re-minted identically). Carried verbatim; older clients ignore it.
  Exported in effective order (`switch_at`, then `id`). Import keeps the id; an
  id without the `tztransition-` prefix fails the import before the wipe.

- **transition_plans** — **every** `tz_transition_plans` row, **oldest first** (not just
  the active/pending one): the wipe deletes them all, and past plans feed history
  analysis. Each plan: `id` (number|absent — preserved verbatim on import so
  `intake.tz_plan_id` keeps resolving; cloud-native plans carry none and get a fresh id),
  `old_tz` (IANA), `new_tz` (IANA), `status`
  (`PENDING_APPROVAL`|`APPROVED`|`REJECTED`|`COMPLETED`), `created_at` (RFC3339),
  `approved_at` (RFC3339|absent), `notified_at` (RFC3339|absent), `plan_hash` (str),
  `inputs_json` (str — the raw stored JSON blob, passed through unparsed),
  `user_action` (str|absent), `steps` (array of `{medication_id (num → medication.id),
  step_number (int), scheduled_at (RFC3339), note (str)}`, plus optional `med_name`
  (str) and `total_steps` (int) — the cloud body carries them, the bot wire re-derives
  them, so both are tolerated-optional). The cloud stored body keeps camelCase +
  `scheduledAtMs` (ms epoch); the format uses the snake_case + RFC3339 wire form the
  tz-plan API emits (`uiTZPlanStep`: `plan_id`/`medication_id`/`step_number`/
  `scheduled_at`/`note`), and cloud import/export converts at the boundary. On cloud
  import the newest active/pending plan lands at `tzplan-current`; the rest are carried
  as `tzplanhistory-<idx>` passthrough records.

### `settings`

```json
"settings": {
  "timezone": "Europe/Berlin",
  "dismissed_tz_suggestion": "",            // the newest dismissed detected zone (older readers compare it)
  "dismissed_tz_suggestions": ["UTC", ...],  // every dismissed zone since the last zone change, oldest first, max 10; absent when empty (med-wi09.26)
  "height_cm": 180,                          // absent when unset
  "height_unit": "ftin",                     // absent when unset
  "show_bmi": false,                         // absent when unset
  "med_register": "eu",                      // absent when unset (med-3u28.6)
  "features": { "food": false, "bp": true, ... },
  "tab_order": ["bp","weight","food","health","workouts","meds"],
  "food_targets": { "calories": int, "carbs": int, "protein": int, "fat": int } | null,
  "integrations": { integrations },          // absent when include_secrets=0
  "med_reminder_pref": { "enabled": bool } | null,
  "bp_reminder": { reminder_state } | null,
  "weight_reminder": { reminder_state } | null,
  "reminder_delivery": { "delivery": "webpush"|"telegram"|"both", "verbosity": "generic"|"detailed" },  // absent when none stored
  "reminder_repeat": { "med": "off"|"default", "workout": ..., "bp": ..., "weight": ... }  // absent when none stored
}
```

- **height_cm** / **height_unit** / **show_bmi** — body settings for the adult BMI
  (epic med-a6fb), fields on the `settings` general singleton (`web/domain/settings.js`
  `BODY_FIELDS`). `height_cm`: integer cm, 100–250. `height_unit`: `"cm"` | `"ftin"`
  (display only; storage is always cm). `show_bmi`: bool. Each is **absent when unset**
  (the default applies: no height, `cm`, `true`) — never `null`; legacy files omit them
  and import with no height. An invalid value (e.g. non-numeric height) is ignored on
  import. `bmi_nudge_dismissed` lives on the same singleton but is **not** exported.
- **med_register** — Settings → "Check names in" (bd med-3u28.6): `"us"` | `"eu"`, on
  the same singleton through the same `BODY_FIELDS` entry, so the same rules apply:
  absent when unset (US), invalid ignored on import. The golden fixture has none.
  A restore adds nothing; only the phone → account move stores `"eu"` for a file
  without one, when it replaces the store (bd med-w6gx.37).
- **features** — object map of feature-flag booleans (`food`, `bp`, `weight`,
  `medication`, `workout`, `health`, `gamification`, `weekly_digest`, …). Mirrors the
  `features` singleton `flags`.
- **med_reminder_pref** — cloud singleton (`{enabled}`). Legacy bot files predate it
  and omit it.
- **bp_reminder** / **weight_reminder** — the user-set half of the
  `bp_reminder_state` / `weight_reminder_state` rows: `enabled` (bool),
  `preferred_reminder_hour` (int 0–23; absent = the default, BP 20 / weight 9 — a
  declined one-time offer stores no hour), `snoozed_until` (RFC3339|null),
  `dont_remind_until` (RFC3339|null). The transient scheduler/Telegram columns
  (`last_notification_sent_at`, `notification_message_id`) and the row metadata are
  **not** carried. Cloud's `bpreminderpref` / `weightreminderpref` records keep the
  two mute instants on the body: import stores the strings verbatim, cloud's own
  snooze writes store epoch ms, the reader accepts both (an unparseable value is no
  mute), and export renders a number as RFC3339 (`0` → `null`).
  `weight_reminder` may also carry `cadence` (`weekly` | `daily`, the weigh-in
  cadence — `web/domain/reminders.js` `WEIGHT_CADENCES`); absent means weekly.
- **reminder_delivery** — the `reminderdeliverypref` singleton (bd med-5vy0.4,
  `web/domain/reminders.js`): where reminders go and how much the lock screen /
  Telegram text says. Exported only when the record stores a `verbosity` — an
  explicit choice or the Generic default (clientTs 1). The Detailed floor
  (`lockscreen_default`, `verbosity` absent, clientTs 0) is derived and is
  recomputed on the target, so it is **never** exported; a store holding only
  the floor, or no record, omits the key. Import writes `{delivery, verbosity}`
  at import time, so it beats any floor (CLAUDE.md rule 12); a block whose
  `delivery` or `verbosity` is not one of the listed values is ignored, never
  fatal. An imported `"telegram"` is stored as `"both"`: the target may have no
  linked Telegram chat, and Telegram-only would silently stop every reminder;
  web push keeps working until the user links Telegram. On a merge import the
  receiver's record wins, the clientTs-1 Generic default included; only the
  Detailed floor (clientTs 0) gives way to the file's block. A file without a valid block (every backup before med-5vy0.4) leaves
  the destination's record alone on replace, like `protection`. Older importers
  read named `settings` fields only and drop the key.
- **reminder_repeat** — the `reminderrepeatpref` singleton (bd med-inf4.2,
  `web/domain/reminders.js` `getRepeatPref`): whether the phone repeats an unanswered
  reminder, per kind. Each of `med`, `workout`, `bp`, `weight` is `"off"` or
  `"default"`; a missing kind, or any other string, reads as `"default"` (so a value a
  later version adds stays importable). Export carries each kind's stored string
  verbatim and omits the key when no record is stored (nothing ever writes a default
  record). Import writes the kinds whose value is a string, at import time; a
  non-object block is ignored. A file without the key, or with a non-object one
  (every backup before med-inf4.2), leaves the destination's record alone on replace,
  like `reminder_delivery` (med-inf4.12). Older importers read named `settings`
  fields only and drop the key.
- **integrations** — the user's own provider keys, stored **unmasked**:
  `openai: {api_key, url, model, vision_api_key, vision_url, vision_model}`,
  `food: {api_key, url, domain}`, `elevenlabs: {api_key, agent_id}`. This makes the
  backup **secret-bearing** — the export UI nudges toward a passphrase. Cloud-side
  these are read module-to-module (never across the `/api` shim); bot-side the export
  runs over the authed session where the server already holds them. **Omitted entirely**
  when the export is taken with secrets off (see [The secrets toggle](#the-secrets-toggle)).

`food_targets` is the single canonical slot for the food target singleton (the `food`
domain block carries only logs + products).

### `gamification`

```json
"gamification": {
  "targets": [ { target } ],
  "ledger":  [ { ledger_entry } ],
  "state":   { state } | null,
  "milestones": [ { milestone } ],  // optional — omitted when empty
  "weeks": [ { week_plan } ],        // optional — omitted when empty
  "journal": { journal },            // optional — omitted when absent
  "target_overrides": [ { band_target } ],  // optional — omitted when empty
  "experiments": [ { experiment } ], // optional — omitted when empty
  "modes": [ { mode } ]              // optional — omitted when empty
}
```

Cloud mode carries `targets` / `ledger` / `state` verbatim as one passthrough record
(like `tzhistory`) purely for backup fidelity. `milestones` and `weeks` are the
exceptions: each row becomes its own `gamificationmilestone` / `gamificationweek`
record, read by the Goal Line card, the Journey timeline and the weekly review.
The four cloud-only live-state keys (med-8tur.11) map back onto the records
`web/domain/gamification.js` reads; a legacy bot export never carries them, an older
cloud file omits them (and imports none), and an older client ignores them on import.

- **target** (leaf, no `id`; `metric_key` is the natural key) — `metric_key` (str),
  `low_val`, `high_val`, `falloff` (num|null), `mode` (str|null), `updated_at` (RFC3339).
  Only metrics the user overrode have a row; the guideline defaults live in code.
- **ledger_entry** (leaf, no `id`) — `day` (RFC3339, always UTC midnight — the stored
  `day_unix`), `ring` (str), `source_metric` (str), `kind` (str), `hp` (int),
  `detail` (str|null), `created_at` (RFC3339). `(day, ring, source_metric, kind)` is the
  natural key (the table's UNIQUE tuple).
- **state** — singleton: `lifetime_hp`, `level`, `current_streak`, `longest_streak`,
  `freezes`, `insight_tier` (int), `last_scored_day` (RFC3339|null), `backfilled_at`
  (RFC3339|null), `updated_at` (RFC3339). Cached/derivable, but only from health data
  the user may no longer have — so it travels.
- **milestone** (cloud-only, med-8tur.5; leaf, no `id`) — a reached Goal Line marker
  (docs/gamification.md §0.3.5): `goal_set_at` (RFC3339 — the owning goal's `set_at`,
  the natural key into `weight.goals[]`, since import re-mints goal recordIds),
  `ordinal`, `count` (int), `is_halfway`, `is_goal`, `acknowledged` (bool), `earned_at`
  (local `YYYY-MM-DD`), `acknowledged_at` (ms, present once acknowledged).
  `(goal_set_at, ordinal)` is the natural key. Older files omit the key; a legacy bot
  export never carries it.
- **week_plan** (cloud-only, med-8tur.4; leaf, no `id`) — the weekly review's choice
  for one ISO week (docs/gamification.md §0.3.4): `week` (`<isoWeekYear>-W<ww>`, the
  natural key; the recordId is rebuilt from it), `intention_id` (str|null),
  `cadence` (`{weigh_in: "weekly"|"daily", bp_days: int|null}`), `paused` (bool),
  `picked_at` (ms), `goal_set_at` (RFC3339|null — the goal active at pick time; import
  re-attaches `episode_id` by it). Older files omit the key.
- **journal** (cloud-only) — the `gamificationjournal` singleton body (recordId
  `journal`) verbatim: `seen_discoveries`, `chapter`, `closed_chapters`, `traits`,
  `keystones`.
- **band_target** (cloud-only; leaf, `metric_key` is the natural key) — one Health
  Score band override from the `gamificationtargets` singleton (recordId `targets`):
  `metric_key`, `low_val`, `high_val`, `falloff` (num|null). Distinct from the legacy
  passthrough `targets` above.
- **experiment** (cloud-only) — one `gamificationexperiment` record body plus `id` (its
  recordId, kept verbatim: keystones reference `experiment-<id>`): `template_id`,
  `status` (`active`|`resolved`|`cancelled`), `started_at`, `duration_days`, and the
  resolution/cancellation fields once set.
- **mode** (cloud-only) — one `gamificationmode` record body plus `id` (its recordId);
  `recovery: true` pauses experiments.

### `api_tokens`

```json
"api_tokens": [ { "name": str, "token_hash": str, "created_at": RFC3339, "last_used_at": RFC3339|null } ]
```

Absent when the export is taken with secrets off. Only the **hash** exists in the DB
(the plaintext is unrecoverable) — and exporting the hash is exactly what lets an
already-minted MCP/API token keep authenticating after a server move. Cloud mode has no
API tokens and carries the array as a passthrough record.

### `protection`

```json
"protection": { "last_backup_at": RFC3339|null, "nudge_dismissed_at": [RFC3339, …] }   // optional, cloud-only — omitted unless the record has a backup stamp or a dismissal (or the export is itself a backup); an empty block imports as absent
```

The W4 protect-your-data nudge state (bd med-ta2n.4): the `protection` singleton
(`{lastBackupAt, nudgeDismissedAt}`, ms) written when a local-mode backup file is
shared with a confirmed result (Web Share resolved) and by the Today card's ×.
Save to device never reports a cancelled picker, so it writes no `lastBackupAt`;
its per-device `wg.backup.last` stamp only snoozes the nudge 14 days. A local
export stamps its own `last_backup_at` (`recordsToVault` `backupAt`), so a
restored backup remembers being one. The local → cloud move stash carries no
`protection` block: the nudge is local-only.
The record's `kitNudge` (`{lastShownAt, lastShownRecordCount, optedOut}`, the cloud
Emergency Kit nudge, bd med-ta2n.15) is account state like `emergencykit` and is
never exported: a record holding only `kitNudge` emits no block. An older client
exports such a record as an empty block (`null` / `[]`); the importer treats a block
with no parseable backup stamp and no parseable dismissal as absent, so the
destination keeps its record. Importing a file whose block does carry W4 state
replaces the record, so an account's kit-nudge snooze/opt-out resets (the nudge can
show again; the Settings Kit chip is unaffected).
A file without the key (every older backup) leaves the destination's record alone:
`managedTypesForImport` drops `protection` from the replace, like the secret blocks.
An unparseable timestamp is dropped on import, never fatal. Older clients ignore
the key (unknown `data` keys are skipped — pinned by a round-trip test).

### `tombstones`

```json
"tombstones": [ { "recordType": "workoutsession", "recordId": "session-10-2026-07-09" } ]
```

Derived-slot suppression signals (bd med-jtaj). `intake-<medId>-<slot>` and
`session-<groupId>-<date>` slots are derived by readers — the dose projection
(`medintake.js` `project`, which hides a tombstoned slot; bd med-wi09.12) and
`getNext` (`putIfAbsent`, which treats any raw row — tombstone included — as
occupying the slot). A tombstone there means "deliberately
deleted, do not re-materialize"; dropping it on export resurrects the day and its
reminder on the next import. Every other type is delete-by-absence (a missing row
stays missing after the replace-only import), so only `intake` and
`workoutsession` tombstones are carried — plus Apple Health imports
(`bp-hk-<uuid>`, `weight-hk-<uuid>`, bd med-w6gx.6; `miband-hk-<uuid>`, `sleep-hk-<day>`,
bd med-w6gx.7), which a full Health rescan
re-derives the same way, so a reading deleted before the backup stays deleted.
Clients that predate these types skip them on import (the unknown-type rule
below) — so a file restored and re-exported by such a client has lost them, and
a later full Health rescan resurrects those readings (known residual, not
fixable retroactively).

- Only exact derived-slot ids are carried: `intake-<medId>-<unixSec>` (mirroring
  medintake.js `slotId`), `session-<groupId>-<YYYY-MM-DD>` (mirroring workout.js
  `sessionRecordId`, the same shape the reminder horizon probes), and
  `bp-hk-<uuid>` / `weight-hk-<uuid>` / `miband-hk-<uuid>` (lowercase UUID, mirroring healthsource.js
  `healthRecordId`), `sleep-hk-<YYYY-MM-DD>`. Manually-keyed
  rows (`intake-manual-…`, `session-adhoc-…`, ordinary `sleep-<start>`) and suffixed import ids
  (`intake-<m>-<s>-tz_step`, which nothing looks up) delete-by-absence: their
  tombstones are dropped on export. On import, entries for UNKNOWN record types are
  skipped (forward-compat: an older app importing a newer backup must not choke
  on slot types it doesn't know yet), while a KNOWN slot type with a non-matching
  id shape fails the import with `Corrupt backup` before the wipe.
- Each entry is identity-only (`recordType`, `recordId`); import re-stamps them as
  bodyless `deleted` rows, exactly what `records.del` writes. No `clientTs` is
  carried — the import clock stamps them.
- The key is optional and omitted when empty: old files predate it and import
  exactly as before (no tombstones). Absent and `[]` compare equal.
- A tombstone colliding with a live row of the SAME type loses — the live row wins.
  A tombstone sharing its recordId with a live row of ANOTHER type fails the import:
  the record store is keyed by recordId alone, so it would overwrite that row.

## The secrets toggle

`exportAll(records, {includeSecrets: false})` omits the two secret-bearing blocks —
`settings.integrations` and top-level `api_tokens` — so the file can be shared or stored
casually. The export UI's checkbox is **checked by default** (include); unchecked omits
the blocks.

With secrets included, the export emits the blocks **even when the account has none**
(`"integrations": {}`, `"api_tokens": []`). Only an *absent* block means "leave the
destination alone", so a restore over an old install can clear stale keys and tokens.

Import semantics for those two blocks are deliberately **not** replace-only, an
exception to the wipe-then-insert rule (the only other one is `protection`, above:
an absent block keeps the destination's record):

| Block in file | Import effect |
|---|---|
| absent | target's existing values **left untouched** (no wipe) |
| present | target's values **replaced** by the file's (empty array / empty strings clear them) |

A secrets-free vault must not silently unconfigure the destination's provider keys or
revoke its API tokens. Note that absent and "present but blank" are therefore distinct:
`"integrations": {"openai": {"api_key": "", …}}` **clears** the keys.

## Time formats

The format is uniform RFC3339 / `YYYY-MM-DD` on the wire. The table below records
the storage-boundary conversions the deleted Go side performed — kept so legacy
files stay readable:

| Domain field | Legacy server storage | Vault wire form |
|---|---|---|
| `intake.scheduled_at` / `taken_at` / `snoozed_until` | unix-**seconds** INTEGER | RFC3339 |
| `vitals` sample `date_time` (heart/spo2) | unix-**millis** INTEGER (`time.UnixMilli`) | RFC3339 |
| `weight.goal.set_at` | unix-seconds INTEGER | RFC3339 |
| `miband.source_start_ms` / `source_end_ms` / `gps.ts_ms` | **milliseconds** INTEGER | **milliseconds** (kept as-is) |
| everything else | DATETIME text | RFC3339 passthrough |

## Skip list — intentionally never exported

The tables below are intentionally never exported. A deleted Go test
(`TestVaultWipeAndExportAgree`) once pinned this list against the user-wipe
manifest in both directions, because "wiped but not exported" is silent data
loss on a replace-import; the golden fixture + Vitest round-trip is now the
only guard.

| Skipped | Reason |
|---|---|
| `push_subscriptions`, cloud `nk` push key | device-bound crypto; a new install re-subscribes |
| `login_nonces` | short-lived auth material |
| `change_events`, per-domain download cursors | SSE/poll sync bookkeeping, rebuilt on demand |
| `intake_reminders` | Telegram message ids, meaningless on another server |
| `miband_gps_tracks` | **Legacy bot exports carry it** nested under `workouts.miband[].gps`; **cloud import drops it** (`vaultToRecords`). It was 44% of a real vault (~77 MiB / 168 tracks) and no code renders a route, yet it rode in every cloud snapshot and was structured-cloned on every `records.list()`. Accepted loss: GPS tracks do not survive a cloud round-trip. |
| `workout_schedule_snapshots` | **write-only table.** In the deleted Go store no reader ever consumed it — no handler, no MCP op, no frontend. Nothing can read the data, so carrying it would preserve nothing. |
| cloud-only `voiceprovisioning` | plumbing with no `/api` route |
| cloud-only `firstrun` (onboarding done) | **derived on import** instead (bd med-suu2): `vaultToRecords` emits `firstrun = { first_run_complete: true }` at `clientTs: 0` when the file holds user content (`hasUserContent`), so a restore never re-shows onboarding and a blank file never marks it done. Not vault-managed, so the replace keeps a destination's existing flag. Exporting it instead would change the v1 shape and still miss every older backup. |
| tombstones for non-derived-slot types | delete-by-absence: a missing row stays missing after the replace-only import, so only `intake` / `workoutsession` and Apple Health `bp` / `weight` / `miband` / `sleep` (`-hk-`) tombstones are carried (see [`tombstones`](#tombstones)) |

Also never exported: **derived fields** recomputed on read — bp `category`, weight
`weight_trend`, miband `start_time`/`end_time`, workout schedule materialization.

`api_tokens` and `bp`/`weight` reminder-state were on this list in the first draft of v1
and are now **carried** (see above): the reminder rows hold user-set preferences the wipe
destroys, and the token hashes are what keep a minted token working after a server move.

## Round-trip contract & tolerated normalizations

Export → import → export (and each single hop) must be
**identity on `data`**, modulo:

- **`exported_at`** — regenerated per export, excluded from equality.
- **Ordering** — arrays compare as sets keyed by identity (id / deterministic key);
  export order is not significant.
- **Absent vs null vs empty** — an absent domain key, an empty array, and (for optional
  scalar fields) absent vs `null` compare equal.
- **Tombstones** — `data.tombstones` round-trips identity (sorted by `type:id`);
  absent and empty compare equal, like every other optional block.
- **Derived fields** — anything in the skip list's "derived" bullet is recomputed, not
  compared. A reader that re-adds `category`/`weight_trend` does not break equality.
- **Deterministic re-minting** — cloud import re-mints scheduled-intake, scheduled-session,
  and rotation recordIds by rule, so a legacy file (no recordIds) and its cloud
  round-trip converge to the same ids rather than duplicating. Sleep days re-mint as
  `sleep-hk-<day>`; a legacy per-session sleep entry and miband rows
  re-mint on their natural keys (`sleep-<start_time_ms>`, `miband-<source_start_ms>`) — the
  same keys the `.nxk` migration path mints — so a full-vault import followed by a Mi Band
  `.nxk` migration of the same night/session converges to one record instead of double-
  counting.
- **`record_id`** — kept on intakes and restocks (a bare number becomes `restock-<number>`);
  on the other kinds that carry it, each import mints a new one, so it is not compared there
  (derived ids excepted: a check day's tracker log, an Apple Health bp reading or weight log). An
  intake from a file without the field exports with one. Legacy bot files omit it.
- **Cloud-only equipment** — `workouts.equipment`, `workouts.locations`,
  `workouts.active_location_id`, the per-row
  `library.equipment_id` / `exercises.equipment_id`, `library.aliases` and the session
  `location_id` / `location_name` stamp are cloud inventory
  (med-niix.1/med-niix.5/med-3gln/med-8j5w.1). Legacy bot
  files omit them; equality holds after stripping, the way
  `med_reminder_pref` is stripped.
- **Cloud-only food day flags** — `food.incomplete_days` (med-0sgs). Legacy bot
  files omit it; stripped the same way. Likewise a product's `name_key` and
  `aliases` (med-5jq.3).
- **Cloud-only trackers** — `trackers` (med-1vy5). Legacy bot files omit it;
  stripped the same way.
- **Cloud-only nudge state** — `protection` (med-ta2n.4). Legacy bot files omit
  it; stripped the same way. A local export stamps its own `last_backup_at`.
- **Cloud-only history** — `medications.schedules` and `tz.transitions`
  (med-wi09.9). Older files omit them and import no history; older clients
  ignore both keys. Stripped the same way.
- **Cloud-only stock ledger** — `medications.stock` and `pack_size` on a medication
  (med-wi09.13). Older files omit them; older clients ignore both. Stripped the same way.
- **Timestamp offsets** — timestamps compare as **instants**, not as text. (Legacy
  bot import normalized every timestamp to UTC before storing it
  (`2026-07-07T12:00:00+02:00` → `2026-07-07T10:00:00Z`), because
  `modernc.org/sqlite` wrote a non-UTC `time.Time` in a text form its own reader
  could not parse — leaving the row unreadable. The two DATE columns
  (`scheduled_date`, `last_session_date`) carry a *calendar date*, not an
  instant, and are stored as midnight-UTC of the date the file recorded.)

## The golden fixture

`tests/fixtures/vault-v1.json` is a small hand-curated vault exercising every domain,
every deterministic-id case (scheduled + manual intake — plus an `UNTAKEN` intake
carrying the merge fields, an undo `note` and a `conflict` flag, med-wi09.11 — tz transition plan, workout
scheduled session + rotation), a vitals day-batch boundary (samples spanning two calendar
days), an integrations key, two derived-slot tombstones (a deleted workout day +
a deleted dose, med-jtaj), and a `protection` block (no backup, one old
dismissal — so the seeded QA vault shows the W4 card, med-ta2n.4). The Vitest cloud round-trip test pins this one file —
any field-name drift fails the pin. A second fixture,
`tests/fixtures/vault-v1-botexport.json`, is FROZEN (its generator was deleted with
the bot runtime): real legacy export output, kept to prove old exports remain
importable. Since bd med-0xad.4 the main fixture carries no `vitals.stress`; the bot
export keeps its stress block, which import ignores. The main fixture's one sleep entry is
a bot-era session (no `source_id`, `timezone_offset` in seconds east): import still mints
it as `sleep-<start_ms>`, and the round-trip test runs the conversion pass over it.

Each kind that carries `record_id` has at least one row with it and one without, so the
fixture pins this version's files and older ones (bd med-9j4d).

Every list-shaped block carries **≥2 rows** on purpose (two gamification targets, two
ledger rows, two band overrides, two experiments — one active + one resolved, two modes, two api tokens, two tz plans — one `COMPLETED` + one `PENDING_APPROVAL`, two
schedule-history rows — the `base` generation + one edit, two stock rows — a seed audit +
one refill, two zone transitions — one
flexible-only + one applied plan with steps) so
an exporter that drops all but the newest row fails the pin rather than passing it. The
reminder blocks cover both shapes: `bp_reminder` has a non-null `snoozed_until`,
`weight_reminder` has nulls. `reminder_repeat` carries all four kinds with one `"off"`.
