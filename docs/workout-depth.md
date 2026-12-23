# Workout depth — intentions & design

Status: **implemented** — all four phases of epic `med-qj4` are closed; this document is the design rationale and the reference for the per-set data model.

## Why this exists

Our workout module today is a **schedule-and-adherence** tracker: plan a rotating
routine, get reminders, mark exercises done. That is genuinely useful and
differentiated (reminders, rotation, health context, first-party MCP), but for a
user whose mental model is *"I lift and I want to progress the weight,"* we are
missing the entire layer that modern strength loggers are built around.

We benchmarked the two apps a strength user would actually compare us to. Both are
built on the same table-stakes spine:

1. **Per-set logging** — every set's weight × reps (+ effort), not one number per exercise.
2. **Analysis** — estimated 1RM, personal-record detection, per-exercise progress graphs.
3. **Non-destructive history** — a logged workout is a frozen record; editing the plan never rewrites the past.
4. **(Optionally) progression** — suggest/auto-apply the next target.

Our goal is **parity with that spine** — enough that we are a credible strength
logger, not a novelty. We are explicitly **not** trying to out-feature the
category leaders on their own turf.

## What "on par" means (and what it doesn't)

**The parity bar is a clean per-set logger with analysis and honest history — not a
programmable progression engine.** A category-leading logger reaches "good" without
a scripting language; its manual routines don't even auto-progress. So we chase the
spine, and treat progression as a modest, opt-in add-on.

**Out of scope (deliberate):**
- **Social feed / following / leaderboards** — off-mission. This is a personal
  health app, not a social network. We will not build a feed.
- **Apple Watch / Wear OS apps** — nice-to-have, not parity-blocking.
- **A full progression scripting DSL** (à la Liftoscript) — wrong audience and a
  large maintenance surface. Presets (linear, double-progression) cover the real
  use; a DSL is not how you reach parity, it is how one competitor *differentiates*.

## Current state (honest baseline)

- **Aggregate-only logging.** `workout_exercise_logs` stores one row per exercise
  per session — scalar `sets_completed`, `reps_completed`, `weight_kg`, unique on
  `(session_id, exercise_name)`. There is no set-level structure. The legacy MCP
  `workout_log` tool *accepted* a rich `per_set:[{reps, weight_kg}]` payload but
  `mergePayloadValues` collapsed it to `sets=count, reps=MAX, weight=MAX` before
  storage — the detail was discarded.
- **No analysis.** No estimated 1RM, no PR detection, no per-exercise weight/1RM
  graph. Only volume/tonnage aggregation and a sessions-per-week chart.
- **Destructive history.** A session stores no exercise snapshot; past sessions
  re-render from the *current* variant, so editing a plan (or renaming a library
  exercise) retroactively changes what history shows. `workout_schedule_snapshots`
  captures only schedule metadata (days/time/name), not exercises or weights.

## Intentions, by phase

Each phase is a sub-epic under `med-qj4`. Phases 2–4 are blocked by Phase 1.

### Phase 1 — Per-set logging foundation (`med-qj4.1`)

**Intent:** store each SET — `{set_index, weight_kg, reps, rpe?, set_type}` where
`set_type ∈ {normal, warmup, drop, failure}` — instead of one aggregate row.

**Why it's first:** it is the foundation everything else needs. You cannot compute a
real estimated 1RM, detect a "best 5-rep set" PR, or graph strength over time from a
single `weight=MAX` number. Warm-up sets must also be *excluded* from PR/volume math,
which requires knowing which sets were warm-ups — impossible today. Notably, our MCP
ingestion already accepts per-set data; we are currently throwing it away. Phase 1 is
largely *stop discarding what we already receive* plus a persistence + UI change.

**Scope:** implemented in the workout domain (`web/domain/workout.js`
exercise-log record), the cloud router (`apishim.js`), the shared in-workout UI
(`web/static/js/features/workout/sessions.js`), and the MCP log path (stop
collapsing).

### Phase 2 — Non-destructive workout history (`med-qj4.2`)

**Intent:** a completed session becomes an **immutable record** — snapshot its
exercise list + targets at completion, so a later plan edit never rewrites it.

**Why:** trust. A training log that silently changes your past when you edit a
routine is worse than useless — it lies about what you did. Both benchmark apps solve
this by storing each logged workout as an independent record decoupled from the
template; we should too. This also unblocks honest "plan as it was on date X".

### Phase 3 — Analysis: estimated 1RM, PRs, per-exercise graphs (`med-qj4.3`) — implemented

**Intent:**
- **Estimated 1RM** via the **Epley formula** (`1RM ≈ weight × (1 + reps/30)`) —
  the de-facto standard both benchmarks use. We adopt it rather than inventing our
  own so numbers are comparable and trusted.
- **PR detection** — heaviest weight, best estimated 1RM, best set volume, best
  session volume, most reps, and per-rep-count "set records." A live "new PR" cue.
- **Per-exercise graphs** — estimated-1RM-over-time and top-weight-over-time, added
  to the existing chart component (today only sessions/volume).

**Why:** this is the **highest payoff for the least effort** once per-set exists —
it is pure read-side computation over stored sets. And PRs are the single biggest
motivation/retention lever in strength training: seeing "best-ever 5-rep squat" is
why people keep a log at all. It is cheap for us and central for the user.

**As implemented:**
- **Estimated 1RM** — Epley `1RM = weight × (1 + reps/30)`, computed on read; a set
  over ~10–12 reps degrades the estimate, but a low-confidence flag is deferred to
  the goal-aware sub-epic (`med-qj4.6.4`).
- **PR types** — heaviest weight, best est-1RM, best set volume (`weight × reps` in
  one set), best session volume (Σ over a session's non-warmup sets), most reps, and
  per-rep-count set-records (`{<reps>: <weight>}`). **Warm-ups (`set_type==='warmup'`)
  are excluded from every fold.**
- **Compute-on-read, no storage/migration** — sets are immutable; the pure module
  `web/domain/workout-analysis.js` exports `estimated1RM`, `exercisePRs(logs)`, and
  `exerciseSeries(logs)` (per-session best est-1RM / top-weight / volume). Purity is
  enforced by `architecture.domain-purity.test.js`.
- **Per-exercise history read** — `listExerciseLogsByName(name, {limit})` in
  `web/domain/workout.js` filters LOG records by `exercise_name`, joins each log's
  session for `scheduled_date`, and returns newest-first `[{date, sets, session_id}]`.
  Exposed via the router only (a UI read, not an MCP op) as
  `GET /api/workout/exercises/history?name=` in `web/cloud/js/apishim.js`.
- **UI** — `wg-workout-chart` gained `est-1rm` / `top-weight` metrics; a new
  per-exercise detail view (`web/static/js/features/workout/exercise-detail.js`)
  renders the records summary + graphs, and a "PR" cue badge appears on a
  record-beating completed set in the session log card. The static frontend has no
  bundler, so the detail view dynamic-imports `/domain/workout-analysis.js` (served
  under `/domain/`).

### Phase 4 — Progression rules, opt-in (`med-qj4.4`)

**Intent:** a per-exercise progression rule `{none | linear | double-progression}`.
After a completed session, compute the suggested next target. Upgrade the existing
`PropagateExerciseToSchedule` seam from "mirror last performance" to "apply the rule."
Optionally expose a **dry-run MCP `workout_progression_preview`** ("what would next
week look like?") — a small idea worth borrowing from the category.

**Why (and why modest):** closing the loop from "I logged" to "here's next week"
is what turns a logger into a coach. But full programmability is over-engineering
for our audience; presets deliver the value. Opt-in per exercise so we never
force a scheme onto someone who just wants to log.

## Data-model decision (Phase 1) — implemented

Per-set is stored **cloud-first** as a **nested `sets:[…]` array on the existing
`exerciselog` record body** (not a new record type). Each entry is
`{set_index, weight_kg>=0, reps>=0, rpe?(1–10), set_type∈{normal,warmup,drop,failure}}`.
Vault records are opaque JSON blobs, so nesting needs **zero** sync / records-port /
apishim-route / MCP-catalog changes — a new `workoutset` type would have added
tag/CRUD/route/catalog/cascade wiring for a collection that has no independent
lifecycle (it is always read/written with its parent log).

The flat scalar aggregates are **derived from `sets` and kept on every write** —
`sets_completed=len(sets)`, `reps_completed=max(reps)`, `weight_kg=max(weight_kg)` —
so `propagateExerciseToSchedule`, stats, and history keep working unchanged. When
`sets` is absent the writer preserves today's flat behavior. Implemented in
`web/domain/workout.js` (`createLog`/`updateLog`/`validateExerciseValues`/`toLogResponse`)
and the shared per-set UI in `web/static/js/features/workout/sessions.js`.

`set_type` is stored but **not yet acted on** — warm-up exclusion from PR/volume math
is Phase 3; storing it now avoids a later migration of historical logs.

## Progression rules (Phase 4) — implemented

Opt-in per-exercise progression is stored **cloud-first** as an additive
`progression_rule` field on the existing `workoutexercise` record body —
`{type:'none'|'linear'|'double', increment_kg>=0, min_reps?, max_reps?}`. Like
Phase 1's `sets`, the record is an opaque vault blob, so this needs **no**
migration / sync / route / MCP-catalog change. Validated by
`normalizeProgressionRule()` (defaults to `none`) and round-tripped through
`createExercise` / `updateExercise` / `toExerciseResponse` (emitted only when
`type !== 'none'`), all in `web/domain/workout.js`.

**The `propagate` upgrade.** `propagateExerciseToSchedule` — the existing "mirror
last performance" write-back — now branches on the rule after a completed log:

- `none` → today's mirror behavior: logged reps and weight become the plan's; more
  sets than planned raise `target_sets`, fewer never lower it (med-puzn).
- `linear` → if every non-warmup set met `target_reps_max` and set count `>=
  target_sets`, bump `target_weight_kg += increment_kg`.
- `double` → within `[min_reps, max_reps]`: climb reps toward `max_reps`; once all
  work sets hit `max_reps`, bump `target_weight_kg += increment_kg` and reset reps
  to `min_reps`.

The completed log's per-set `sets` array is threaded in from `createLog`/`updateLog`
so the rule inspects real per-set reps; it falls back to `reps_completed` (max) when
`sets` is absent. Compute lives in `propagate` (not `completeSession`) because
`propagate` already loads the exercise and runs per-completed-log.

**Editor UI.** The Exercise page of the plan editor (`web/static/index.html`,
`[data-workout-page="exercise"]`) carries a progression seg (hidden
`#workout-exercise-progression` + `.wg-seg[data-seg-for]`) and an increment input,
wired through the three touch points in `web/static/js/features/workout/exercises.js`
(`showEditExercisePage` set, `showAddExercisePage` clear, `buildExercisePayload` read).

**Dry-run preview (optional, done).** `progressionPreview` in `web/domain/workout.js`
runs the same rule math over each exercise's latest completed log **without writing**,
exposed as the cloud-only MCP op `workouts.progression_preview` (GET
`/api/workout/progression-preview`) via the med-eas.56 seam
(`web/cloud/js/mcp-catalog.cloud-extra.js` + `apishim.js createApiRouter`), so
`mcp-catalog.generated.js` stays untouched (drift-safe).

**In-session suggestion (`med-h5u3`).** Each live-session exercise card
(`_maybeAttachSuggestChip` in `web/static/js/features/workout/sessions.js`) asks
the editor's `suggestExerciseTarget` by plan row
(`GET /api/workout/exercises/suggest-target?name=&exercise_id=&session_id=`),
once per row per session; the session's own logs are skipped as history and
loads resolve at its stamped gym, as in `propagate`. The row supplies the goal (`effectiveGoal`) and, when it has an
opt-in rule, the plan itself, so the chip matches what `propagate` will write;
a rule-less row gets the editor's goal-preset answer. A collapsed
`Try <kg>` chip shows while a pending set's weight differs; it expands to the
editor's suggestion card. Apply drafts the pending rows of **this session
only** — no plan write; ticking the sets and `propagate` carry it forward.

The presets shipped goal-agnostic (rep target only); they are now goal-differentiated — see below (`med-qj4.6.3`, revised `med-qj4.10`, which removed the effort gate so the load bump fires on the rep target alone).

## Goal-aware foundation (`med-qj4.6.1`) — implemented

A **`training_goal` dimension** seeds sensible defaults per the repetition-continuum
evidence. The goal is asked at **routine (workout group) creation** —
`{strength | hypertrophy | endurance | general}`, **default `hypertrophy`**.
Exercises **inherit** the routine goal and can **override per-exercise**. The goal is
**stored** (group field + optional per-exercise override) and drives
defaults/emphasis only — it changes **nothing** about how a set is stored.

**Goal → default table** (the science basis, in `web/domain/workout-goals.js`):

| goal | reps_min | reps_max | target_rir | progression preset |
|------|----------|----------|------------|--------------------|
| strength | 3 | 6 | 2 | linear |
| hypertrophy (default) | 8 | 12 | 1 | double |
| endurance | 15 | 25 | 1 | double |
| general | 8 | 12 | — | none |

**Defaults module.** `web/domain/workout-goals.js` is a pure, browser-global-free map
(`GOAL_DEFAULTS`) plus `defaultsForGoal(goal)` (falls back to hypertrophy) and
`normalizeGoal(goal)` (validates against `TRAINING_GOALS`, defaults hypertrophy).
Purity is enforced by `architecture.domain-purity.test.js`. `GOAL_DEFAULTS` /
`defaultsForGoal` are staged for the goja side and the later goal-differentiated
progression/graphs/insight (`med-qj4.6.3/.4/.5`); today only `normalizeGoal` /
`TRAINING_GOALS` have callers (`web/domain/workout.js`). The plain-script editor
cascade can't import ES modules, so it duplicates the table as
`WORKOUT_GOAL_DEFAULTS` in `exercises.js` — the two are hand-synced.

**Storage (additive vault blobs, no migration).** `training_goal` on the
`workoutgroup` record (default hypertrophy) round-trips through `createGroup` /
`updateGroup` / `toGroupResponse`; an optional `training_goal` override on the
`workoutexercise` record round-trips through `createExercise` / `updateExercise` /
`toExerciseResponse` (**emitted only when set** — absent means inherit from the
routine). All in `web/domain/workout.js`, validated via `normalizeGoal`.

**Selectors.** The Plan page (`web/static/index.html` +
`web/static/js/features/workout/groups.js`) carries a goal seg over the hidden
`#workout-group-goal` (Strength/Muscle/Endurance/General), wired through
`openWorkoutPlanPage` populate (default hypertrophy) and the `saveWorkoutGroup`
payload. The Exercise page (`web/static/js/features/workout/exercises.js`) adds a seg
over `#workout-exercise-goal` with a **"From plan"** default plus the four goals,
wired through `showEditExercisePage` / `showAddExercisePage` /
`buildExercisePayload`.

**Cascade (fill-only).** On goal-selector change — and when the exercise editor opens
with a goal — the effective goal (the override, else the routine's goal) pre-fills the
target **rep-range** (`reps_min`/`reps_max`) and the **progression preset**
(`workout-exercise-progression`) from the editor's `WORKOUT_GOAL_DEFAULTS[effectiveGoal]`
(the hand-synced copy of `GOAL_DEFAULTS`). All fields stay
editable; the cascade only fills defaults, never locks. (RIR is in the defaults table
for the later sub-epics but not surfaced — the exercise editor has no target-RIR field
yet.)

## Effort: one stored field (`med-qj4.6.2`) — implemented

**`rpe` (per set, 1–10) is the canonical STORED effort field** — it is already
persisted, validated (`normalizeSets` in `web/domain/workout.js`), synced and in users'
vaults. RIR is a *view* of it, not a second column: `RIR = 10 − RPE`. No new field, no
migration. `web/domain/workout-goals.js` owns the only conversion —
`rirFromRpe` / `rpeFromRir` / `formatEffort(rpe)` (`8 → 'RPE 8 · 2 RIR'`), all
returning `null` for absent/blank/non-finite effort so "no effort logged" stays
distinguishable from a value. Goal defaults think in RIR (`target_rir`), stored sets
think in RPE; these three functions are where the two meet, so progression
(`med-qj4.6.3`), graphs (`.4`) and the insight (`.5`) never re-derive `10 - x`.

## Goal-differentiated progression (`med-qj4.6.3`, revised `med-qj4.10`) — implemented

The Phase-4 presets are now parameterized by the **effective goal** (the exercise's
`training_goal` override, else its routine's, else hypertrophy — `effectiveGoal` in
`web/domain/workout.js`, same precedence as the editor cascade). Two parameters, both
from `GOAL_DEFAULTS`, no new mechanism:

- **Rep band (fill-only).** `reps_min`/`reps_max` fill in *only* where the user left a
  target unset — an explicit positive target on the exercise (or the anchored window on
  the rule) always wins. `0` is `createExercise`'s "unset" default, so it counts as
  absent: an exercise with no rep target now gates on the goal band instead of the
  meaningless `reps >= 0`.
- **No effort gate on the load bump (the substance, `med-qj4.10`).** A **load bump** fires when `reps >= target`, whatever the RPE. Effort
  is judged and shown on the **top (*hardest-rated*) work set** (`topRpe`). Reps still need EVERY set (`minReps`, the "all sets must qualify" rule); effort reads the single hardest-rated set. Warm-up and drop sets are excluded as
  before. RPE is optional per set and rating only the top set is normal practice
  ("RIR 0–2 on the top set"), so an **unrated set is no opinion** — it never reads
  as "easy".
  Hitting the reps with reps still in reserve still earns the bump. Double-progression's
  **rep climb is unchanged**: below the window ceiling, reps in reserve prescribes more
  reps at the same load; at the ceiling the load bumps and reps reset to the floor. The
  goal's `target_rir` still drives the effort insight (`med-qj4.6.5`) and the RPE cue
  rendering — just not this rule.

**Nothing changes for anyone who hasn't opted in** (rule `none`/absent still just
mirrors), and nothing changes for a log with **no RPE** — the bump fires on the rep
target alone, so users who don't log RPE keep the pre-`.6.3` behavior exactly.

`workouts.progression_preview` now reports `training_goal` and `effort` (the source
log's top work set, formatted, or `null`) per entry, so a `changed: false` stays
readable rather than mysterious.

## Success criteria (the spine, done)

A cloud user can: log each set (weight × reps, mark warm-ups, optional RPE); see a
correct estimated 1RM and get a PR cue when they beat a record; open a per-exercise
graph of strength over time; trust that editing a routine never rewrites a past
workout; and optionally have the next target suggested. No social, no watch, no DSL.

## Science basis — loading, effort, and goals (med-qj4.5)

Source: Schoenfeld, Grgic, Van Every, Plotkin (2021), "Loading Recommendations for
Muscle Strength, Hypertrophy, and Local Endurance: A Re-Examination of the Repetition
Continuum." *Sports* 9(2):32. DOI 10.3390/sports9020032 · PMC7927075 · PubMed 33671664.

**What the evidence says (departing from the classic continuum):**
- **Strength is load-dependent** — heavy (>60% 1RM) beats light for 1RM (meta ES ≈ 0.58),
  but the advantage largely vanishes on non-specific tests (isometric ES ≈ 0.16) — so
  it's substantially a *specificity* effect: train heavy, in the movement you want strong.
- **Hypertrophy is load-INdependent across ~30–85%+ 1RM** — high-vs-low-load difference
  is trivial (ES ≈ 0.03) **provided sets are taken to/near failure**. Below ~30% 1RM gains
  drop (≈half at 20%). Moderate (8–12) is the *efficient* default, not a magic zone.
- **Local endurance** — evidence weak/equivocal; the classic light=endurance mapping
  mostly isn't supported on relative tests.
- **Elevated above load:** proximity-to-failure (RIR/RPE), volume (hard sets, ~linear for
  hypertrophy), specificity, individual variation. One line: *pick load by
  preference/joint-tolerance/time, drive sets near failure, accumulate volume.*

**Default rep/load/effort by goal** (seed defaults behind `training_goal`):

| Goal | Reps | %1RM | Sets | Target RIR |
|------|------|------|------|-----------|
| Strength | 3–6 | 80–90% | 3–5 | RIR 1–3 |
| Hypertrophy (default) | 6–15 (anchor 8–12) | ~65–80% | 3–4 | RIR 0–2 (near failure) |
| Endurance | 15–25+ | ~40–60% | 2–3 | RIR 0–2 on the top set |

**How this becomes product** (the **goal-aware sub-epic, med-qj4.6**, layered on the
4-phase core): a `training_goal {strength|hypertrophy|endurance|general}` dimension —
**asked at routine (group) creation, default Hypertrophy, inherited by exercises with a
per-exercise override** — drives default rep-range + target RIR + progression preset +
graph emphasis + a near-failure effort insight. It changes defaults/emphasis only,
never how a set is stored. Progression **bumps the load once the rep target is met**
(reps ≥ target), whatever the RPE — the effort insight analyses the same logged effort separately (rolling median RIR),
it just no longer vetoes the bar. Full progression scripting (a DSL) remains out of
scope.

## Equipment inventory (med-niix.1) — implemented

**Equipment = a set of achievable loads** (kg, what you log for one rep — per
hand for dumbbells). The progression engine proposes `logged + increment_kg`
with no idea what loads the user can actually build ("I can't add 1 kg, I can
add 2"); the inventory is the constraint it will snap to once an exercise is
bound (med-niix.2). This stage ships the list alone — no UI (med-niix.3), no link to
exercises (med-niix.5, optional binding). Agent access to the inventory is
covered below (med-niix.4).

**Model** (owner-approved 2026-09-22). One vault record type `equipment`
(random recordId, numeric `id` via the workout.js pattern). Two kinds:

- `fixed: { kind:'fixed', name, loads_kg:[...] }` — fixed dumbbells/
  kettlebells, machine stacks, dial-adjustable dumbbells. The UI offers a
  min/max/step generator; the record stores only the list.
- `plated: { kind:'plated', name, bar_kg, sides:1|2, pair:bool,
  plates:[{kg, count}] }` — a barbell (sides:2), a plate-loaded kettlebell
  (sides:1), plate-loaded dumbbells (sides:2, pair:true, each plate type usable
  `floor(count/(sides*2))` times per implement). Each barbell owns its plate
  list; three bars with different diameters are three records.
  Optional `max_plates_per_side` (1–100, absent = unlimited) is the sleeve
  capacity: how many plates fit on one sleeve (the kettlebell's single
  sleeve, each sleeve of each dumbbell in a pair). `achievableLoads` keeps
  only sums some build reaches within it (the knapsack tracks the fewest
  plates per side), and `loadingFor` falls back from an over-capacity greedy
  build to the fewest-plates witness, returning null when even that
  overflows — so the progression snap, the session chip, the print sheet and
  auto-match never suggest more plates than the sleeve holds. Like
  `location_id`, omitting it on update preserves the stored value; `null`
  removes the limit. The editor labels it "Max plates per side" (blank = no
  limit).

Both kinds carry an optional `implement` label (`barbell | dumbbell |
kettlebell | other`, med-v75c.1) — display-only; geometry stays in sides/pair,
plated writes default it when absent, and legacy plated rows derive that same
default on read. Plates belong to the implement: each record owns its plate
list, there is no shared pool. The editor exposes one shared Type select
(barbell/dumbbell/kettlebell/other) for both kinds; for plated it maps onto
sides/pair (other loads like a barbell).

**Domain** (`web/domain/equipment.js`, pure, injected ports only):
`createEquipmentDomain({ records, now })` with list/get/create/update/delete,
plus `achievableLoads(equipment)` (bounded knapsack over 0.25-kg quanta for
plated — symmetric loading only, a lone single plate on a sides:2 bar
contributes nothing; `// ponytail` marks the ceilings), `minStep(loads)`, and
`snapLoad(loads, current, desired)` (nearest rung strictly above current to
`current+desired`, tie → lower, null at max). Responses carry the record plus
computed `loads_kg`, `min_step_kg`, `max_kg`. Served at
`GET/POST /api/workout/equipment` and `:id GET/PUT/DELETE` via
`web/cloud/js/apishim.js`, and carried in the vault under
`workouts.equipment` (`web/domain/vault.js`; the golden fixture carries one plated and one fixed record).

The active session reuses the same math on every exercise card (med-v75c.2):
the card resolves its plan row → library → equipment record once per
session open and renders a plate-loading chip — the `loadingFor` glyph plus
text for the working weight (`log.weight_kg`), re-solved on every set-weight
edit. When the exact kg is unreachable the chip falls back to the nearest
achievable rung (`nearestLoads(loads, kg)` → `{ below, above }`, tie →
below) and shows its loading with a delta line (`72 kg (-1 kg)`); fixed gear
gets a text-only `nearest: N kg` one-liner off-rung, and unbound gear leaves
the card unchanged. Completed sessions frozen behind a snapshot never consult
the live variant for the row → library link, so their plan-row cards stay
chipless (med-qj4.2.1 no-fetch contract); in-progress sessions keep the chip
even when a mid-workout plan edit has materialized a snapshot.

Mid-workout equipment swap (med-j6pn, kit W4/W4b): on an in-progress
session the strip names its equipment on a source line and carries a swap
button; a card with nothing to load keeps a dashed no-equipment line with the
same button. The button opens a picker sheet (Auto + the inventory at the
session's gym, `inventoryAt`). A pick is persistent, not per-session: a
plan-backed log writes the plan row's `equipment_id` (the P3 override), and a
library-sourced log writes the library row's binding. Auto writes null. The
strip and the weight suggestion re-solve at once, and a toast offers Undo
(`_setSessionExerciseEquipment` in `features/workout/sessions.js`).

**MCP** (med-niix.4, via the `mcp-catalog.cloud-extra.js` seam —
no registry entry, so `mcp-catalog.generated.js` is untouched):
`workouts.equipment.list` (read; records carry computed `loads_kg`,
`min_step_kg`, `max_kg`), `workouts.equipment.create` (write; `name` + `kind`
required, kind-specific fields per the create body schema),
`workouts.equipment.update` (write `PUT :id`; full replacement like
`medications.update` — read via list first, unknown ids no-op to `true`), and
`workouts.equipment.delete` (write `DELETE :id`; unknown ids no-op to `true`).
List/create response examples are pasted from the real router JSON;
update/delete examples are the literal `true` their handlers return.

**Binding** (med-niix.5, optional). `equipment_id`
(nullable numeric) on `exerciselibrary` rows links an exercise to one
inventory record, and the binding is what med-niix.2 keys progression off.
A plan row may carry its own `equipment_id` override (med-3gln), which wins
over the library binding (`equipmentIdForExercise` in
`web/domain/equipment.js`). Domain (`web/domain/workout.js`):
`createLibraryItem` / `updateLibraryItem` round-trip the field,
`toLibraryResponse` emits it only when set. Deleting equipment performs no
cascade write; a dangling id reads as unbound (the plan-editor hint resolves
it against the inventory and shows nothing). `equipment_id` is a cloud field:
legacy files predate it, and identity comparisons strip the per-row key. The library editor
(`#exercise-library-modal`) gets an Equipment `<select>` (None + inventory
names, read through the equipment module's shared cachedFetch list);
the plan editor's Exercise page gets the same select (chosen from its
Equipment value row)
through the shared fill helper (med-niix.8) — its helper text shows the
picked gear's step/max from the API verbatim, and saving writes the library
row (no write on no change), so the gear applies to the exercise in every plan.

**Auto-match** (med-x295). With no explicit binding (no row override, no
library binding), the gear is picked from the inventory on every read —
never stored, so it follows inventory and target changes.
`equipmentForExercise(exercise, library, inventory, kg)` in
`web/domain/equipment.js` is the one rule progression
(`resolveEquipmentLoads`, kg = `target_weight_kg`, the logged weight for a
library-log suggestion), the print sheet
(kg = the row target) and the session chip (kg = the logged weight) call;
it returns `{ item, auto }`. Explicit bindings always win, and a dangling
explicit id stays unbound — it never falls through to auto, so a deleted
binding cannot silently switch gear. Auto derives the implement from the
exercise name — the library row's name when linked, else the row's own
(`implementForExerciseName`: `barbell`, `ez bar`/`ez-bar`,
`trap bar`, `landmine`, RU `штанг` → barbell; `dumbbell`, `гантел` →
dumbbell; `kettlebell`, `гир(я|и|е|ю|ей|ями|ях|ям)` → kettlebell; first
match in that order; no word → no auto) and considers only inventory items
whose read-side implement (`implementOf`: the stored label, else the plated
default) equals it and whose `loads_kg` is non-empty; `other`/unlabelled
items never auto-match. Tie-break: with kg > 0 the smallest distance from kg
to the item's nearest rung (an exact rung beats every miss; nearest rung tie
→ below), then the smaller `min_step_kg`, then the lower id. Progression
entries carry `equipment.auto: true` for an auto pick (explicit ones keep
`{ id, name, min_step_kg }`); the print sheet prefixes the plate line with
`auto: <name>` and the session chip adds a `.wg-plates__auto` span. The
name rule is a deliberate ceiling: 487/515 catalog barbell/dumbbell/
kettlebell rows carry the implement word in the name; a catalog-backed port
comes only if a real miss shows up. No opt-out beyond binding explicitly.

**Locations / gyms** (med-8j5w.1). Flat `location` records plus an optional
`equipment.location_id` (absent = portable; a dangling id reads as portable,
so deleting a gym writes nothing to its gear), and the active gym as its own
`activelocation` singleton — all in `web/domain/equipment.js`. `inventoryAt`
is the one location filter, and `equipmentForExercise` takes the
`{ locationId, liveLocationIds }` context: an explicit binding to gear at
another live gym falls through to auto-match within the gym; no gym (or a
deleted one) means the whole inventory, exactly the rule above. Sessions stamp
`location_id` + `location_name` at their first performance (presence-based,
see `isLocationStamped` / `locationStamp` in `web/domain/workout.js`):
propagate resolves at the session's gym, preview/suggest at the active one.
Routes: `/api/workout/locations` (+ `/:id`, `/active`) and
`PUT /api/workout/sessions/location` in `web/cloud/js/apishim.js`. MCP
(med-8j5w.4, `mcp-catalog.cloud-extra.js`): `workouts.locations.list`,
`workouts.locations.active.get`, `workouts.locations.set_active`; the
equipment ops carry `location_id`. Gym create/rename/delete stays UI-only.
Share a gym (med-8j5w.3): `GET /api/workout/locations/:id/export` +
`POST /api/workout/locations/import` (`web/domain/workout-share.js`; MCP
`workouts.locations.export` / `.import`), behavior in docs/features.md.
UI (med-8j5w.2, `features/workout/equipment.js` owns the gym reads/writes):
the Equipment tab groups by gym (+ Portable), the next-workout card carries
the "At:" active-gym switch, the session header the session's gym; all of it
is absent with zero gyms, and a failed gym read never reads as zero gyms.

**Snap** (med-niix.2). Progression always runs as before; binding only adds a
constraint on the proposed load. The exercise's `equipment_id` (row override,
else the library row's binding) resolves to
the inventory record once per propagate/preview/suggest pass (never per set),
and the two load-bump sites (`weightBase + rule.increment_kg`, linear and the
double rep-reset) snap through `snapLoad(loads, weightBase, increment)`:
candidates are the achievable rungs strictly above the logged weight, the
winner is nearest to logged+increment (tie → lower), and null (already at max)
holds the logged weight with reason `at_max` — the double rep reset still
fires at the held load. Kettlebells jumping 16→24 bump to 24 and reset reps
(owner decision — no "step too large" hold). Unbound exercises are
byte-identical to the unsnapped engine; `none`/mirror rules never snap.
`progressionPreview` and `suggestExerciseTarget` entries carry
`equipment: {id, name, min_step_kg} | null` and
`snap: {raw_kg, snapped_kg, reason: null | 'at_max'}` so a proposal that
differs from logged+increment explains itself; only the patch half is ever
written back to the plan.

**Sheet** (med-niix.6, polish — no progression impact). Once an exercise is
bound to plated equipment, the printed plan sheet shows HOW to load the bar:
under the target weight it draws a small monochrome SVG (sleeve line, one
rect per plate per side — one sleeve only for `sides:1` gear — height
proportional to kg, kg label under each) plus the text line
`20 + 20 · 1.25 / side` as the accessible/print fallback (`(kg)` suffixed
when the sheet prints in lb). The math stays single-sourced in `loadingFor(equipment, kg)` in
`web/domain/equipment.js` (heaviest-first greedy over the merged plate rows
with the per-implement divisor, knapsack witness fallback, null when the kg
is not achievable, past the knapsack span ceiling, or the gear is fixed):
the async caller (`printWorkoutPlan`) loads `/api/workout/exercise-library`
and the inventory via `window.WorkoutEquipment.list()`, resolves each row
through `exercise_library_id` → `equipment_id` like the plan-editor hint,
imports the domain module through the namespaced `loadEquipmentDomain` seam
(same pattern as the QR import), and hands the pure builder one option —
`loadingByExerciseId` (`{ [exerciseId]: { bar_kg, per_side, sides } }`).
`buildWorkoutPlanDocument` only draws what it is handed; a failed read or
import prints the sheet exactly as before, with no glyphs. Unbound, fixed,
bodyweight, bar-only, and unachievable targets draw nothing; the glyph rules
ride the adopted print-frame stylesheet (the inline `<style>` is refused
under CSP, so `printDoc` gets them exactly when a glyph rendered), and plain
sheets stay byte-identical down to the CSS.

**MCP**: the Go registry is untouched — no write op takes `equipment_id`
(validation ignores extra fields, so agents cannot set the binding; it stays
UI-only). The cloud list response does carry it on library rows (read side of
the same `toLibraryResponse`), and an update body that omits the key preserves
the stored binding rather than clearing it. Agent access to the inventory
itself stays on the med-niix.4 `workouts.equipment.*` ops.
