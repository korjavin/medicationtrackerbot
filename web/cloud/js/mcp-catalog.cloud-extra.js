// Cloud-only MCP operations that have no Go registry counterpart, merged into
// the responder's CATALOG at its import site (mcp-responder.js). Kept separate
// from mcp-catalog.generated.js — that file is generated from the Go registry
// and drift-guarded by internal/mcp/catalogjs/drift_test.go, so hand-editing it
// fails CI. Extras live here instead (docs/plans/20260717-cloud-analysis-pathb.md).
//
// Cloud-only ops with no Go registry counterpart (served by apishim.js's
// createApiRouter over web/domain modules). The two composite analyses mirror
// bot mode's analyze_cardiovascular / analyze_fitness top-level MCP tools
// (removed with bot mode), but are computed in-tab over
// vault data by web/domain/analysis.js. Same op-entry shape as the generated
// catalog: {id, topic, method, path, risk, description, response_summary,
// required, params_schema, body_schema, response_example} — `required` mirrors
// what catalogjs.go:88 bakes into the generated file (the op's path params
// plus the union of the schemas' `required` lists), so a hand-written write op
// must supply it itself for compactEntry to show it. Only compactEntry reads
// it: the write-block (mcp-responder.js requiredMissing) reads the schemas'
// own `required` lists directly, and path presence is enforced by
// substitutePath — so a hand-written write op needs its body_schema /
// params_schema `required` populated for the block to fire.

const ANALYSIS_PARAMS = {
  type: 'object',
  properties: {
    start_date: {
      type: 'string',
      description: 'Start date in YYYY-MM-DD format. Defaults to 90 days before end_date if both start_date and days are omitted.',
    },
    end_date: {
      type: 'string',
      description: 'End date in YYYY-MM-DD format. Defaults to today if omitted.',
    },
    days: {
      type: 'integer',
      description: 'Number of days to look back from end_date. Alternative to start_date — e.g. days=30 means last 30 days. Ignored if start_date is provided.',
    },
    exclude_notes: {
      type: 'boolean',
      description: 'If true, omit diary notes from the response. Default false.',
    },
  },
};

// Shared write body for workouts.equipment.create / .update: the domain
// validates the same payload on both (web/domain/equipment.js
// validateEquipmentInput) — update is a full replacement, not a patch, so the
// two schemas are one object.
const EQUIPMENT_WRITE_BODY = {
  type: 'object',
  required: ['name', 'kind'],
  properties: {
    name: {
      type: 'string',
      description: 'Implement name, e.g. "Ohio bar" or "Hex DBs". Required, non-blank.',
    },
    kind: {
      type: 'string',
      enum: ['fixed', 'plated'],
      description: 'fixed takes loads_kg (dumbbells, kettlebells, machine stacks); plated takes bar_kg + sides + plates (barbells, plate-loaded implements). Decides which other fields are required.',
    },
    implement: {
      type: 'string',
      enum: ['barbell', 'dumbbell', 'kettlebell', 'other'],
      description: 'Optional label for both kinds: what the implement is (a fixed 8 kg kettlebell, a machine stack via other). Plated writes default it from sides/pair when omitted (kettlebell for sides:1, dumbbell for a pair, else barbell); fixed writes leave it absent. Display-only — loading math reads sides/pair. Unlike the kind-specific fields, implement is preserved on update when omitted: a sparse update never wipes a stored label.',
    },
    loads_kg: {
      type: 'array',
      items: { type: 'number' },
      description: 'fixed only, required: every achievable load in kg, e.g. [10, 12, 14, 16].',
    },
    bar_kg: {
      type: 'number',
      description: 'plated only, required: the bare bar/implement weight in kg.',
    },
    sides: {
      type: 'integer',
      enum: [1, 2],
      description: 'plated only, required: 2 for a barbell, 1 for a plate-loaded kettlebell.',
    },
    pair: {
      type: 'boolean',
      description: 'plated only, optional: true for plate-loaded dumbbell pairs (each plate type usable floor(count/4) times per implement).',
    },
    plates: {
      type: 'array',
      description: 'plated only, optional: [{kg, count}] owned by this bar — three bars with different sleeve diameters are three records.',
      items: {
        type: 'object',
        required: ['kg', 'count'],
        properties: {
          kg: { type: 'number' },
          count: { type: 'integer' },
        },
      },
    },
    max_plates_per_side: {
      type: ['integer', 'null'],
      description: 'plated only, optional: sleeve capacity — the most plates that physically fit on ONE sleeve (the single sleeve of a plate-loaded kettlebell, each sleeve of each dumbbell in a pair), 1-100. Achievable loads (loads_kg, max_kg) and plate loading only use builds within it. Absent/null = no limit. Preserved on update when omitted; send null to remove the limit.',
    },
    location_id: {
      type: ['integer', 'null'],
      description: 'Optional gym (workouts.locations.list id) this implement lives at; null = portable, available at every gym. Must name a live location. Preserved on update when omitted; send null to make it portable.',
    },
  },
};

// Location response shape shared by the locations ops (web/domain/equipment.js
// toLocationResponse); the id is illustrative, as with equipment below.
const LOCATION_EXAMPLE = {
  id: 1, name: 'Home', created_at: '2026-10-01T12:00:00.000Z', updated_at: '2026-10-01T12:00:00.000Z',
};
const ACTIVE_LOCATION_SUMMARY = 'Object {location_id, location}: the active gym\'s id and its {id, name, created_at, updated_at} record, both null when no gym is active (never set, cleared, or the gym was deleted).';

export const CLOUD_EXTRA = [
  {
    id: 'health.analyze_cardiovascular',
    topic: 'health',
    method: 'GET',
    path: '/api/health/cardiovascular-analysis',
    risk: 'read',
    description: 'Comprehensive cardiovascular health analysis. Returns blood pressure readings with daily averages, active medications and adherence, sleep duration and quality, heart rate and SpO2 averages, and personal diary notes — all in one call. Heart rate and SpO2 are averages only here, without times: for single readings, or when the last one was, use health.overview. Maximum 90 days per query. Use it when a question spans several of these domains (e.g. whether a medication change affected BP or sleep); a single-metric read is cheaper with health.bp.list. Computed client-side over your vault; a disabled/empty section is listed in the `warning` field rather than aborting.',
    response_summary: 'Object {period, blood_pressure?, medications?, sleep?, heart_rate?, spo2?, diary_notes?, warning?}. blood_pressure has avg_systolic/avg_diastolic (integer means) + days_measured; medications has adherence_rate (taken/resolved×100) computed over SCHEDULED medications only — an as-needed medication (or one whose schedule cannot be parsed) has no doses to miss, so its intake rows are excluded from the rate entirely, though they still appear in intake_log (whose rows carry medication_name/dosage/scheduled_at/status plus taken_at and taken_ago when taken, and manual:true on a manually logged past dose, whose scheduled_at is a copy of its taken_at rather than a real slot); sleep has avg_duration_minutes/avg_deep_minutes; heart_rate has avg/min/max/readings_count; spo2 has avg/min/readings_count. A section is omitted (and named in `warning`) when its feature is disabled or it has no data.',
    params_schema: ANALYSIS_PARAMS,
    response_example: {
      period: '2026-04-07 to 2026-07-06',
      blood_pressure: {
        readings: [{ measured_at: '2026-07-06T08:00:00Z', systolic: 122, diastolic: 79, pulse: 68 }],
        avg_systolic: 124,
        avg_diastolic: 80,
        days_measured: 12,
      },
      medications: {
        active: [{ name: 'Lisinopril', dosage: '10mg', schedule: '08:00' }],
        intake_log: [{ medication_name: 'Lisinopril', scheduled_at: '2026-07-06T08:00:00Z', taken_at: '2026-07-06T08:05:00Z', taken_ago: '25 min ago', status: 'TAKEN' }],
        adherence_rate: 92.5,
      },
      sleep: {
        logs: [{ day: '2026-07-06', total_minutes: 450, deep_minutes: 110 }],
        avg_duration_minutes: 438,
        avg_deep_minutes: 96,
      },
      heart_rate: { avg: 62, min: 48, max: 148, readings_count: 320 },
      spo2: { avg: 97, min: 93, readings_count: 96 },
    },
  },
  {
    id: 'health.analyze_fitness',
    topic: 'health',
    method: 'GET',
    path: '/api/health/fitness-analysis',
    risk: 'read',
    description: 'Comprehensive fitness and nutrition analysis. Returns workout sessions (gym and outdoor), daily step counts, daily calorie/protein/carb/fat totals (food names omitted for privacy), weight trend, and personal diary notes — all in one call. All weights are returned in kilograms (kg) — fields use the _kg suffix (current_kg, change_kg, weight_kg, trend_kg). The user\'s display unit preference does not affect this tool. Maximum 90 days per query. Use this for questions about training, nutrition balance, weight progress, or activity levels. Computed client-side over your vault; a disabled/empty section is listed in the `warning` field rather than aborting.',
    response_summary: 'Object {period, workouts?, steps?, nutrition?, weight?, diary_notes?, warning?}. workouts has total_sessions + completion_rate (completed/total×100, mi-band counted completed); steps has avg_daily_steps over days-with-data; nutrition has avg_daily_calories/avg_daily_protein over per-day macro sums (food names dropped), with days the user flagged as incompletely tracked left out of daily_totals and the averages and listed in excluded_days; weight has current_kg/change_kg/trend_direction (gaining/losing/stable ±0.1 kg, or insufficient_data), kg only. A section is omitted (and named in `warning`) when its feature is disabled or it has no data.',
    params_schema: ANALYSIS_PARAMS,
    response_example: {
      period: '2026-04-07 to 2026-07-06',
      workouts: {
        sessions: [{
          type: 'miband', group_name: 'Outdoor Running', scheduled_date: '2026-07-06', status: 'completed', steps: 5400, calories: 320,
        }],
        total_sessions: 8,
        completion_rate: 87.5,
      },
      steps: {
        daily: [{
          date: '2026-07-06', steps: 8421, calories: 2100, distance: 6300,
        }],
        avg_daily_steps: 7800,
      },
      nutrition: {
        daily_totals: [{
          date: '2026-07-06', calories: 2100, protein_g: 120, carbs_g: 210, fat_g: 70,
        }],
        avg_daily_calories: 2050,
        avg_daily_protein: 118,
        excluded_days: ['2026-07-04'],
      },
      weight: {
        logs: [{ measured_at: '2026-07-06', weight_kg: 74.8, trend_kg: 75.1 }],
        current_kg: 74.8,
        change_kg: -1.2,
        trend_direction: 'losing',
      },
    },
  },
  {
    id: 'workouts.progression_preview',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/progression-preview',
    risk: 'read',
    description: 'Dry-run the opt-in progression rules without saving anything. For every scheduled exercise carrying a progression rule (linear or double), this finds its most recent completed log and computes the suggested next plan target — the same math applied automatically when a session is completed, but read-only. Use it to preview whether the next session will add weight or bump the rep target. Progression is goal-differentiated (no effort gate): a load bump needs the rep target met, whatever the RPE; the goal supplies the rep band (strength 3-6, hypertrophy 8-12, endurance 15-25). When the exercise has equipment — bound explicitly (its plan row or library row carries equipment_id; a dangling id reads as unbound), or, with no binding at all, auto-matched from the inventory by the implement word in the exercise name (barbell/dumbbell/kettlebell) and the target weight — the proposed load snaps to the achievable rung nearest to logged+increment among the rungs strictly above the logged weight (tie goes lower; an already-maxed log holds the weight with snap.reason at_max) — see the equipment and snap fields on each entry. Exercises with no rule (or rule "none", which just mirrors last performance) and exercises with no completed log yet are omitted. Computed client-side over your vault.',
    response_summary: 'Object {exercises: [...]}. Each entry has exercise_id, exercise_name, variant_id, rule {type, increment_kg, ...}, training_goal (the effective goal: the exercise override, else its routine\'s), effort (the top, hardest-rated work set of the source log as "RPE 8 · 2 RIR", or null when no RPE was logged), equipment ({id, name, min_step_kg} of the bound inventory record, plus auto: true when the item was auto-matched by implement + weight rather than bound; null when nothing is bound or matched), snap ({raw_kg: the unsnapped logged+increment proposal where the load bump fires — the held weight where it does not, null with no logged-weight anchor or under a mirroring rule; snapped_kg: the proposed load after snapping, null when the patch proposes no weight; reason: at_max when the log already sits on the top rung so the weight holds, else null}), current {target_sets, target_reps_min, target_reps_max, target_weight_kg}, proposed (same shape, with the rule applied), and changed (boolean — whether proposed differs from current). changed:false means the proposal matched the plan — usually a missed rep target (or set count), never too-easy effort. An empty exercises array means no rule-carrying exercise has a completed log to project from.',
    params_schema: { type: 'object', properties: {} },
    response_example: {
      exercises: [{
        exercise_id: 12,
        exercise_name: 'Bench Press',
        variant_id: 3,
        rule: { type: 'linear', increment_kg: 2.5 },
        training_goal: 'strength',
        effort: 'RPE 9 · 1 RIR',
        equipment: null,
        snap: { raw_kg: 62.5, snapped_kg: 62.5, reason: null },
        current: {
          target_sets: 4, target_reps_min: 6, target_reps_max: 6, target_weight_kg: 60,
        },
        proposed: {
          target_sets: 4, target_reps_min: 6, target_reps_max: 6, target_weight_kg: 62.5,
        },
        changed: true,
      }],
    },
  },
  // The occurrence projection + explicit dose actions (bd med-wi09.1/.2),
  // served by apishim.js over web/domain/medintake.js.
  {
    id: 'medications.doses.list',
    topic: 'medications',
    method: 'GET',
    path: '/api/doses',
    risk: 'read',
    description: 'Every medication dose in a time window with its state — stored doses plus the forecast of not-yet-recorded future slots. Each row\'s occId is what medications.doses.act takes. A due dose stays due until acted on; there is no missed state.',
    response_summary: 'Array of {occId, medId, name, dosage, plannedAt, localDate, localTime, source (schedule|tz_step|manual), state (upcoming|due|snoozed|taken|skipped), takenAt?, takenAgo? (how long ago that was, counted at the answer\'s counted_at), snoozedUntil?}, ascending by plannedAt.',
    params_schema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'RFC3339 window start; default 24 hours ago.' },
        to: { type: 'string', description: 'RFC3339 window end; default 7 days ahead.' },
      },
    },
    response_example: [{
      occId: 'intake-3-1761202800', medId: 3, name: 'Metformin', dosage: '500 mg', plannedAt: '2026-10-23T07:00:00.000Z', localDate: '2026-10-23', localTime: '09:00', source: 'schedule', state: 'taken', takenAt: '2026-10-23T07:04:00.000Z', takenAgo: '14 h 5 min ago',
    }],
  },
  {
    id: 'medications.doses.act',
    topic: 'medications',
    method: 'POST',
    path: '/api/doses/act',
    risk: 'write',
    description: 'Act on exact doses by occId (from medications.doses.list or medications.history ids); nothing else is touched. take: pending or not-yet-recorded → taken (−1 stock), only when the person says they took it: "take it at 9 instead of 8" changes the plan (medications.update), and if it is unclear, ask. skip: pending or not-yet-recorded → skipped. undo: taken/skipped → pending (+1 stock if it was taken). edit_time: change taken_at of a taken dose. snooze: a due (pending or not-yet-recorded) dose → snoozed until `until`, else now + `minutes` (default 10); the dose stays pending, a dose not due yet fails not_due. A dose already in the target state is counted unchanged, so repeating a bulk take is safe.',
    response_summary: 'Object {updated, unchanged, failed, failures: [{id, reason (not_found|not_pending|not_taken|not_due)}], doses: [the written intake rows, with taken_at and taken_ago when taken]}. Check failed > 0.',
    required: ['occ_ids', 'action'],
    body_schema: {
      type: 'object',
      required: ['occ_ids', 'action'],
      properties: {
        occ_ids: { type: 'array', items: { type: ['string', 'integer'] }, description: 'Exact dose occIds.' },
        action: { type: 'string', enum: ['take', 'skip', 'undo', 'edit_time', 'snooze'] },
        taken_at: { type: 'string', description: 'RFC3339; take: when it was taken (default now); edit_time: required.' },
        minutes: { type: 'integer', minimum: 1, description: 'snooze: duration in minutes (default 10, at most 7 days); ignored when until is set.' },
        until: { type: 'string', description: 'snooze: RFC3339 instant the snooze ends, in the future and within 7 days. The reminder fires then.' },
      },
    },
    response_example: {
      updated: 1, unchanged: 0, failed: 0, failures: [], doses: [{ id: 'intake-3-1761202800', medication_id: 3, scheduled_at: '2026-10-23T07:00:00.000Z', status: 'TAKEN', source: 'schedule', taken_at: '2026-10-23T07:04:00.000Z', taken_ago: '25 min ago' }],
    },
  },
  // Doctor-visit brief (med-5k6t). Cloud-only for the same reason as the two
  // analyses above: /api/brief is served by apishim.js's createApiRouter over
  // web/domain/brief.js, and the legacy Go server has no handler for it. In the
  // shared registry this op would ride DefaultOperations into bot mode's
  // mcp_help and 404 on every call from the bridge.
  {
    id: 'health.brief',
    topic: 'health',
    method: 'GET',
    path: '/api/brief',
    risk: 'read',
    description: 'Assemble the doctor-visit brief: ONE read folding medications + adherence, blood pressure, weight, sleep/resting-HR vitals, diary notes, and optionally food and workouts over the last 30/90/180 days. Use this instead of chaining health.bp.list + health.weight.list + medications.history when the user asks for an appointment summary or "everything since my last visit". Computed client-side over your vault from the same folds the app screens show, so it can never disagree with them. A selected section with no data yields nulls/empty arrays rather than an error.',
    response_summary: 'Object with range{days,from,to,generated_at} plus one key per SELECTED section: medications[] (name, dosage, schedule_summary, started_at, adherence_pct, as_needed, times_taken) and overall_adherence_pct plus adherence_detail{missed,delayed,avg_delay_minutes} for meds — an as-needed medication (or one whose schedule cannot be parsed) has as_needed true, adherence_pct null and times_taken = number of doses logged in the window, and is excluded from overall_adherence_pct; adherence_pct/overall_adherence_pct are also null when nothing was scheduled in the window. adherence_detail is the overall-only breakdown behind that percentage: missed = SKIPPED + overdue PENDING doses, delayed = doses taken more than 60 minutes after their slot, avg_delay_minutes = mean lateness over those delayed doses (null when none were). Manually logged past doses have no real slot, so they count toward the percentage but never toward delayed/avg_delay_minutes; as-needed medications contribute nothing to adherence_detail at all. It has no per-medication counterpart; bp{count, systolic/diastolic/pulse{avg,min,max} or null, goal, readings[] oldest-first}; weight{start,end,delta,unit:"kg",points[]}; vitals{avg_sleep_minutes,resting_hr,sleep_daily[]} — sleep_daily is the per-LOCAL-day sleep fold (the same one the Vitals screen charts): one entry per day with a logged session, date-ascending, {date:"YYYY-MM-DD",total_mins,deep_mins,light_mins,rem_mins,awake_mins,heart_rate_avg} with 0 for phases the tracker did not report and a minutes-weighted heart_rate_avg (0 when none was recorded); avg_sleep_minutes/resting_hr are per-SESSION means over the same window, so they will not equal a mean over sleep_daily on days with more than one session; notes[{id,date,text}] capped at 50 — this op always returns EVERY note in the window, including any the user excluded from a printed brief in the app (that per-note picker is presentational only), because you already have unrestricted note access via the notes ops. food{days_logged,days_excluded,avg_kcal,avg_protein,avg_carbs,avg_fat,targets} (days the user flagged as incompletely tracked are left out of days_logged and the averages; days_excluded counts them) workouts{session_count,per_week,current_streak_weeks,totals,weekly_activity,top_exercises} and trackers[{name,emoji,unit,target{op,value,period},progress{total,target,met}}] (one per active tracker, CURRENT day/week/month progress — not a window fold; [] when the user has none) appear ONLY when named in sections. session_count counts COMPLETED sessions in the window and per_week is that divided by the window in weeks; everything after it is passed through byte-identical from the same workouts.stats.read fold the Workouts screen charts (range = the same 30d/90d/180d window the brief itself uses), so the two can never disagree: current_streak_weeks is range-INDEPENDENT (a property of the whole history, not the window), totals{volume_kg,hard_sets,easy_sets,reps,pr_count} and weekly_activity[{week,completed,skipped}] (ISO-Monday buckets spanning at least 12 weeks, so WIDER than a 30-day window) are in-range aggregates, and top_exercises[{exercise_name,session_count}] is the top-8 by volume trimmed to NAME + session count only — the brief deliberately drops total_volume_kg/max_weight_kg because a bodyweight exercise reports 0 kg there; call workouts.stats.read directly if you need the weights. weekly_activity and top_exercises are null, never [], on an empty window. An unselected section is absent from the response, not null.',
    params_schema: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          enum: [30, 90, 180],
          description: 'Window length in days (default 90). Any other value falls back to 90 rather than erroring.',
        },
        sections: {
          type: 'string',
          description: 'Comma-separated subset of meds,bp,weight,vitals,notes,food,workouts,trackers. Default: meds,bp,weight,vitals,notes — food, workouts and trackers are opt-in and cost a read only when named. Unknown names are ignored.',
        },
      },
    },
    // Captured from the real router (createApiRouter → /api/brief) against the
    // med-5k6t.1 test vault, default sections.
    response_example: {
      range: {
        days: 90, from: '2026-05-22T12:00:00.000Z', to: '2026-08-20T12:00:00.000Z', generated_at: '2026-08-20T12:00:00.000Z',
      },
      medications: [
        {
          name: 'Ibuprofen', dosage: '200mg', schedule_summary: 'as needed', started_at: '2026-03-01T00:00:00.000Z', adherence_pct: null, as_needed: true, times_taken: 2,
        },
        {
          name: 'Lisinopril', dosage: '10mg', schedule_summary: 'Mon, Thu at 09:00', started_at: '2026-02-01T00:00:00.000Z', adherence_pct: 50, as_needed: false, times_taken: 1,
        },
        {
          name: 'Metformin', dosage: '500mg', schedule_summary: 'daily at 08:00, 20:00', started_at: '2026-01-05T00:00:00.000Z', adherence_pct: 75, as_needed: false, times_taken: 3,
        },
      ],
      // 4 of 6 scheduled doses — the as-needed medication's rows are excluded
      // from the overall rate, not folded in at 100%.
      overall_adherence_pct: 66.7,
      // The 2 doses behind the missing 33.3% — both skipped outright, none of
      // the 4 kept ones more than an hour late.
      adherence_detail: { missed: 2, delayed: 0, avg_delay_minutes: null },
      bp: {
        count: 3,
        systolic: { avg: 130, min: 120, max: 140 },
        diastolic: { avg: 85, min: 80, max: 90 },
        pulse: { avg: 65, min: 60, max: 70 },
        goal: { target_systolic: 130, target_diastolic: 85 },
        readings: [
          {
            measured_at: '2026-08-18T09:00:00Z', systolic: 120, diastolic: 80, pulse: 60,
          },
          {
            measured_at: '2026-08-20T09:00:00Z', systolic: 130, diastolic: 85, pulse: null,
          },
        ],
      },
      weight: {
        start: 82,
        end: 80.5,
        delta: -1.5,
        unit: 'kg',
        points: [
          { measured_at: '2026-08-10T12:00:00.000Z', weight: 82 },
          { measured_at: '2026-08-19T12:00:00.000Z', weight: 80.5 },
        ],
      },
      vitals: {
        avg_sleep_minutes: 450,
        resting_hr: 60,
        sleep_daily: [
          {
            date: '2026-08-18', light_mins: 0, deep_mins: 0, rem_mins: 0, awake_mins: 0, total_mins: 420, heart_rate_avg: 58,
          },
          {
            date: '2026-08-19', light_mins: 0, deep_mins: 0, rem_mins: 0, awake_mins: 0, total_mins: 480, heart_rate_avg: 62,
          },
        ],
      },
      notes: [{ id: '1755600000000', date: '2026-08-19', text: 'dizzy after the morning dose' }],
    },
  },
  // Portable plan share (med-uo64). Cloud-only for the same reason as the
  // analyses above: /api/workout/plans/export and /api/workout/plans/import
  // are served by apishim.js's createApiRouter over web/domain/workout-share.js,
  // and the legacy Go server has no handler for either path. In the shared
  // registry these ops would ride DefaultOperations into bot mode's mcp_help
  // and 404 on every call from the bridge.
  {
    id: 'workouts.plans.export',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/plans/export',
    risk: 'read',
    description: 'Export a whole workout plan as one portable v1 JSON token — names, not ids. Feed the token to workouts.plans.import on any account to hand the plan to another user or move it between accounts. Absent optionals are omitted so the token stays small.',
    response_summary: 'Object {v, plan}. plan has name, description?, is_rotating, days_of_week, scheduled_time, training_goal?, days [{name, description?, rotation_order?, exercises: [{name, sets, reps_min, reps_max?, weight_kg?, order_index, progression_rule?, training_goal?}]}], and library [{name, body_part?, notes?}] (the tags of the exercises the plan references, matched by name on import).',
    params_schema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: {
          type: 'integer',
          description: 'Workout group (plan) ID to export.',
        },
      },
    },
    // Captured from the real router (createApiRouter → /api/workout/plans/export)
    // for a one-day, two-exercise plan; the double rule is shown normalized
    // (min_reps/max_reps anchored) exactly as exportPlan emits it.
    response_example: {
      v: 1,
      plan: {
        name: 'Share Me',
        description: 'sender plan',
        is_rotating: true,
        days_of_week: '[1,3]',
        scheduled_time: '18:00',
        training_goal: 'strength',
        days: [{
          name: 'Day A',
          description: 'push focus',
          rotation_order: 0,
          exercises: [
            {
              name: 'Bench Press', sets: 4, reps_min: 8, reps_max: 10, weight_kg: 60, order_index: 0,
              progression_rule: { type: 'double', increment_kg: 2.5, min_reps: 8, max_reps: 10 },
              training_goal: 'strength',
            },
            { name: 'Overhead Press', sets: 3, reps_min: 8, order_index: 1 },
          ],
        }],
        library: [{ name: 'Bench Press', body_part: 'chest' }, { name: 'Overhead Press' }],
      },
    },
  },
  {
    id: 'workouts.plans.import',
    topic: 'workouts',
    method: 'POST',
    path: '/api/workout/plans/import',
    risk: 'write',
    description: 'Import a portable v1 plan token from workouts.plans.export. ALWAYS creates a NEW plan — never merges into an existing one. A case-insensitive name collision suffixes the copy ("My Plan (2)", "My Plan (3)", …). Exercises are matched to the recipient exercise library case-insensitively by trimmed name (their casing wins); misses are created and tagged with the token library body_part/notes.',
    response_summary: 'Object {id, name, days, exercises, exercises_created, exercises_matched}. id/name are the NEW plan; days is the day count; exercises is the total exercise count, split into exercises_created (new library rows) + exercises_matched (existing rows reused).',
    required: ['v', 'plan'],
    body_schema: {
      type: 'object',
      required: ['v', 'plan'],
      properties: {
        v: {
          type: 'integer',
          description: 'Share format version — always 1.',
        },
        plan: {
          type: 'object',
          required: ['name', 'days'],
          properties: {
            name: { type: 'string', description: 'Plan name (required, non-blank).' },
            description: { type: 'string' },
            is_rotating: { type: 'boolean' },
            days_of_week: { type: 'string', description: 'JSON-encoded weekday array, e.g. "[1,3]".' },
            scheduled_time: { type: 'string', description: 'HH:MM reminder time.' },
            training_goal: {
              type: 'string',
              enum: ['strength', 'hypertrophy', 'endurance', 'general'],
            },
            days: {
              type: 'array',
              description: 'At most 20 days, at most 50 exercises per day.',
              items: {
                type: 'object',
                required: ['name', 'exercises'],
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string' },
                  rotation_order: { type: 'integer' },
                  exercises: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['name', 'sets', 'reps_min'],
                      properties: {
                        name: { type: 'string' },
                        sets: { type: 'integer', description: 'Target sets, at most 20.' },
                        reps_min: { type: 'integer' },
                        reps_max: { type: 'integer' },
                        weight_kg: { type: 'number' },
                        order_index: { type: 'integer' },
                        progression_rule: {
                          type: 'object',
                          required: ['type'],
                          properties: {
                            type: { type: 'string', enum: ['none', 'linear', 'double'] },
                            increment_kg: { type: 'number' },
                            min_reps: { type: 'integer' },
                            max_reps: { type: 'integer' },
                          },
                        },
                        training_goal: {
                          type: 'string',
                          enum: ['strength', 'hypertrophy', 'endurance', 'general'],
                        },
                      },
                    },
                  },
                },
              },
            },
            library: {
              type: 'array',
              description: 'Tags for the referenced exercises, matched by name: [{name, body_part?, notes?}].',
              items: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string' },
                  body_part: { type: 'string' },
                  notes: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    response_example: {
      id: 12, name: 'Push Pull (2)', days: 2, exercises: 6, exercises_created: 1, exercises_matched: 5,
    },
  },
// Equipment inventory (med-niix.4). Cloud-only like the analyses above:
// /api/workout/equipment is served by apishim.js's createApiRouter over
// web/domain/equipment.js, and there is no Go store for equipment — so no
// registry op, and mcp-catalog.generated.js stays untouched.
  {
    id: 'workouts.equipment.list',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/equipment',
    risk: 'read',
    description: 'List the equipment inventory: every fixed/plated implement with its achievable loads, across all gyms (filter client-side by location_id: an item is available at a gym when its location_id is that gym, absent, or names no live location — see workouts.locations.list). Each record carries the computed loads_kg plus min_step_kg (the smallest gap between any two consecutive achievable loads — a global minimum, not necessarily the step available at the user\'s current load, so always pick the next value from loads_kg; null when the implement has fewer than two achievable loads) and max_kg, so progression can snap to achievable loads without recomputing.',
    response_summary: 'Array of equipment records {id, user_id, name, kind, created_at, updated_at, loads_kg, min_step_kg, max_kg} (min_step_kg null when the implement has fewer than two achievable loads), plus bar_kg/sides/pair/plates on plated records (and max_plates_per_side when the sleeve capacity is set — loads_kg/max_kg already respect it), plus implement (barbell/dumbbell/kettlebell/other) when the record carries the label — plated reads always do (legacy rows derive it from sides/pair), plus location_id when the item is bound to a gym (absent = portable).',
    params_schema: { type: 'object', properties: {} },
    // Captured from the real router (createApiRouter → /api/workout/equipment)
    // for a fixed dumbbell set; the numeric id below is illustrative (ids are
    // minted per record), every other field pasted from the handler JSON.
    response_example: [{
      id: 1,
      user_id: 1,
      name: 'Hex DBs',
      kind: 'fixed',
      created_at: '2026-07-06T12:00:00.000Z',
      updated_at: '2026-07-06T12:00:00.000Z',
      loads_kg: [10, 12, 14, 16],
      min_step_kg: 2,
      max_kg: 16,
      implement: 'dumbbell',
      location_id: 1,
    }],
  },
  {
    id: 'workouts.equipment.create',
    topic: 'workouts',
    method: 'POST',
    path: '/api/workout/equipment',
    risk: 'write',
    description: 'Add an implement to the equipment inventory: fixed (loads_kg list — dumbbells, kettlebells, machine stacks, dial-adjustable dumbbells) or plated (bar_kg + sides + plates — barbells, plate-loaded kettlebells/dumbbells; each barbell owns its plate list). Both kinds accept an optional implement label (barbell/dumbbell/kettlebell/other). Returns the record with computed loads_kg, min_step_kg, max_kg.',
    response_summary: 'The created equipment record {id, user_id, name, kind, created_at, updated_at, loads_kg, min_step_kg, max_kg} (min_step_kg null when the implement has fewer than two achievable loads), plus bar_kg/sides/pair/plates (and max_plates_per_side when set) when kind is plated, plus implement when the write carried the label (plated writes always do — defaulted from sides/pair).',
    required: ['name', 'kind'],
    body_schema: EQUIPMENT_WRITE_BODY,
    // Captured from the real router (createApiRouter → POST
    // /api/workout/equipment); the numeric id is illustrative, as above.
    response_example: {
      id: 1,
      user_id: 1,
      name: 'Hex DBs',
      kind: 'fixed',
      created_at: '2026-07-06T12:00:00.000Z',
      updated_at: '2026-07-06T12:00:00.000Z',
      loads_kg: [10, 12, 14, 16],
      min_step_kg: 2,
      max_kg: 16,
    },
  },
  {
    id: 'workouts.equipment.update',
    topic: 'workouts',
    method: 'PUT',
    path: '/api/workout/equipment/{id}',
    path_params: ['id'],
    risk: 'write',
    description: 'Replace an equipment record by id. FULL REPLACEMENT (same validation as create): read the record via workouts.equipment.list first and send the merged complete object back — a kind change drops the other kind\u2019s fields. An unknown id is a no-op returning true, mirroring the workout domain contract.',
    response_summary: 'Boolean true. The updated record is not returned — re-read workouts.equipment.list.',
    required: ['id', 'name', 'kind'],
    body_schema: EQUIPMENT_WRITE_BODY,
    // The real handler returns boolean true; there is no shaped payload to
    // show, so the example is the literal value.
    response_example: true,
  },
  {
    id: 'workouts.equipment.delete',
    topic: 'workouts',
    method: 'DELETE',
    path: '/api/workout/equipment/{id}',
    path_params: ['id'],
    risk: 'write',
    description: 'Delete an equipment record by id. An unknown id is a no-op returning true.',
    response_summary: 'Boolean true.',
    required: ['id'],
    // The real handler returns boolean true; see the update op above.
    response_example: true,
  },
  // Workout locations / gyms (med-8j5w.4): read + switch only. Served by
  // apishim.js over web/domain/equipment.js like the equipment ops above.
  {
    id: 'workouts.locations.list',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/locations',
    risk: 'read',
    description: 'List the user\'s gyms (workout locations), sorted by name. Pair with workouts.equipment.list (each item\'s location_id) to see the gear per gym, and with workouts.locations.active.get for the current gym. No gyms = every item is available everywhere.',
    response_summary: 'Array of {id, name, created_at, updated_at}.',
    params_schema: { type: 'object', properties: {} },
    response_example: [LOCATION_EXAMPLE],
  },
  {
    id: 'workouts.locations.active.get',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/locations/active',
    risk: 'read',
    description: 'Read the active gym (synced across devices). A session is stamped with it when it starts (or at its first logged set if it was never started) and later switches do not move a stamped session, and progression preview/suggest snaps to its gear plus portable items.',
    response_summary: ACTIVE_LOCATION_SUMMARY,
    params_schema: { type: 'object', properties: {} },
    response_example: { location_id: 1, location: LOCATION_EXAMPLE },
  },
  {
    id: 'workouts.locations.set_active',
    topic: 'workouts',
    method: 'PUT',
    path: '/api/workout/locations/active',
    risk: 'write',
    description: 'Switch the active gym. Started (stamped) sessions keep their gym; sessions not yet started pick up the new gym when they start. location_id must name a live gym from workouts.locations.list; null clears it (no gym: the whole inventory applies).',
    response_summary: `${ACTIVE_LOCATION_SUMMARY} Reflects the new state.`,
    required: ['location_id'],
    body_schema: {
      type: 'object',
      required: ['location_id'],
      properties: {
        location_id: { type: ['integer', 'null'], description: 'Gym id to activate, or null to clear.' },
      },
    },
    response_example: { location_id: 1, location: LOCATION_EXAMPLE },
  },
  // Share a gym (med-8j5w.3): the gym twin of workouts.plans.export/import,
  // served by apishim.js over web/domain/workout-share.js.
  {
    id: 'workouts.locations.export',
    topic: 'workouts',
    method: 'GET',
    path: '/api/workout/locations/{id}/export',
    path_params: ['id'],
    risk: 'read',
    description: 'Export a gym and the equipment bound to it as one portable v1 JSON token — names, not ids (portable gear is not included). Feed it to workouts.locations.import on any account to hand the gym to a training partner.',
    response_summary: 'Object {v, location}. location has name and equipment [{name, kind, implement?, loads_kg (fixed) | bar_kg, sides, pair, plates [{kg, count}], max_plates_per_side? (plated)}].',
    required: ['id'],
    response_example: {
      v: 1,
      location: {
        name: 'Home',
        equipment: [
          { name: 'Hex DBs', kind: 'fixed', implement: 'dumbbell', loads_kg: [10, 12, 14, 16] },
          {
            name: 'Ohio bar', kind: 'plated', implement: 'barbell', bar_kg: 20, sides: 2, pair: false,
            plates: [{ kg: 20, count: 4 }, { kg: 2.5, count: 2 }],
          },
        ],
      },
    },
  },
  {
    id: 'workouts.locations.import',
    topic: 'workouts',
    method: 'POST',
    path: '/api/workout/locations/import',
    risk: 'write',
    description: 'Import a portable v1 gym token from workouts.locations.export. ALWAYS creates a NEW gym (no merge; a duplicate name is allowed) with every item bound to it. The whole token is validated first (at most 50 items, each with the workouts.equipment.create rules), so a bad token writes nothing. Does not switch the active gym.',
    response_summary: 'Object {id, name, equipment}: the NEW gym\'s id and name, and the number of items created.',
    required: ['v', 'location'],
    body_schema: {
      type: 'object',
      required: ['v', 'location'],
      properties: {
        v: { type: 'integer', description: 'Share format version — always 1.' },
        location: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', description: 'Gym name (required, non-blank, at most 100 chars).' },
            equipment: {
              type: 'array',
              description: 'At most 50 items, same fields as workouts.equipment.create minus location_id (every item lands at the new gym).',
              items: {
                ...EQUIPMENT_WRITE_BODY,
                properties: Object.fromEntries(
                  Object.entries(EQUIPMENT_WRITE_BODY.properties).filter(([k]) => k !== 'location_id'),
                ),
              },
            },
          },
        },
      },
    },
    response_example: { id: 2, name: 'Home', equipment: 2 },
  },
];

// CLOUD_EXTRA_PARAMS: params that exist ONLY in cloud mode, merged into the
// generated catalog's schemas at the responder's import site.
//
// `offset` is the paging channel for these lists (med-vgw). It is implemented
// in web/cloud/js/apishim.js's createApiRouter, which is a cloud-mode component
// — the legacy bot server's Go handlers for the same routes parse `limit` (and
// notes' before_id cursor) and ignore `offset` entirely. Declaring it in the
// shared Go registry would therefore advertise a param that silently returns
// page one forever in bot mode, which is worse for an agent than no paging at
// all: it looks like it is walking a history while re-reading the same rows.
// So it lives here, where only cloud consumers see it.
//
// food.products.list / .frequent are deliberately absent: handleGetFoodProducts
// (internal/server/food_handlers.go) really does parse offset, so those two keep
// it in the shared registry where it is true of both modes.
const OFFSET_PARAM = (noun, extra = '') => ({
  type: 'integer',
  minimum: 0,
  description: `${noun} to skip before this page (default 0). Walk the whole history by advancing it `
    + `one page size at a time until a short or empty page comes back.${extra}`,
});

export const CLOUD_EXTRA_PARAMS = {
  'health.bp.list': { offset: OFFSET_PARAM('Readings') },
  'health.weight.list': { offset: OFFSET_PARAM('Entries') },
  'health.notes.list': { offset: OFFSET_PARAM('Notes', ' Prefer before_id when notes may be written while you page.') },
  'health.sleep.list': { offset: OFFSET_PARAM('Sessions') },
  'health.weight.goal.history.list': { offset: OFFSET_PARAM('Goals') },
  'workouts.sessions.list': { offset: OFFSET_PARAM('Sessions') },
  'workouts.miband.list': { offset: OFFSET_PARAM('Workouts') },
};
