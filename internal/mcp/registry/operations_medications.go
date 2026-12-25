package registry

import "encoding/json"

// MedicationOperations returns medication tracking operations.
//
// Verification gate (per Task 12 of the executor plan): medication writes are
// only exposed because both prerequisites are satisfied:
//
//  1. User identity cannot be spoofed: the bridge endpoint always overrides the
//     user context with the configured allowed user (see internal/server/mcp_bridge.go).
//     Tests in mcp_bridge_test.go verify this.
//  2. Write audit behavior is preserved: writes flow through the existing HTTP
//     handlers and domain services (MedicationService.LogMedicationAt,
//     MedicationStore.CreateRestock), which already populate change events
//     and audit fields.
//
// Path-templated IDs (e.g. POST /api/medications/{id}) are supported by the
// bridge via PathParams + the bridge's SubstitutePath; tests in
// internal/server/mcp_bridge_test.go verify substitution and rejection of
// missing/extra/escaped values.
func MedicationOperations() []*Operation {
	return []*Operation{
		// --- Reads ---
		{
			ID:     "medications.list",
			Topic:  "medications",
			Method: "GET",
			Path:   "/api/medications",
			Risk:   RiskRead,
			ParamsSchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "archived": {"type": "string", "description": "Pass 'true' to include archived medications"}
  }
}`),
			Description:     "List the user's medications. By default returns only active medications; pass archived=true for the full set. Use this to find an existing medication's id before update/delete/restock.",
			ResponseSummary: "JSON array of Medication rows with id, name, dosage, schedule, archived, supplement, start_date, end_date, inventory_count, rxcui, normalized_name, and optional read-only ema (a saved EU register reference {for_name, substances, revision, data_date, sha256}; dated, not a verification; meaningful only while for_name equals name).",
			ResponseExample: `[
  {"id": 1, "name": "Mounjaro", "dosage": "5 mg", "schedule": "{\"type\":\"weekly\",\"days\":[6],\"times\":[\"10:00\"]}", "archived": false, "supplement": false, "start_date": "2026-05-09T00:00:00Z", "end_date": null, "inventory_count": 4, "rxcui": "2601723", "normalized_name": "tirzepatide"}
]`,
			Example: `result = api.call("medications.list")
output(result)`,
		},
		{
			ID:     "medications.history",
			Topic:  "medications",
			Method: "GET",
			Path:   "/api/history",
			Risk:   RiskRead,
			ParamsSchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "days":   {"type": "integer", "minimum": 1, "description": "Look back this many days (default 3)"},
    "med_id": {"type": "integer", "description": "Filter to a single medication by id"}
  }
}`),
			Description:     "List intake log rows over a recent window, filterable by med_id. Each row's status is one of 'PENDING' (not yet due), 'TAKEN' (logged), 'SKIPPED' (user explicitly skipped), or 'MISSED' (passed without action). Use this to find intake_id values for medications.snooze / medications.skip / medications.cancel_intake.",
			ResponseSummary: "JSON array of IntakeLog rows with id, medication_id, scheduled_at (RFC3339), taken_at (RFC3339 or null), status (PENDING|TAKEN|SKIPPED|MISSED).",
			ResponseExample: `[
  {"id": 5012, "medication_id": 1, "scheduled_at": "2026-04-29T10:00:00Z", "taken_at": "2026-04-29T10:05:00Z", "status": "TAKEN"},
  {"id": 5013, "medication_id": 1, "scheduled_at": "2026-05-06T10:00:00Z", "taken_at": null, "status": "PENDING"}
]`,
			Example: `result = api.call("medications.history", params={"days": 7})
output(result)`,
		},
		{
			ID:              "medications.next_intake",
			Topic:           "medications",
			Method:          "GET",
			Path:            "/api/medications/next-intake",
			Risk:            RiskRead,
			Description:     "Compute the next scheduled intake across all active medications, in the user's timezone.",
			ResponseSummary: "Object {scheduled_at (RFC3339, the cluster's earliest), medication_ids[], medication_names[], medication_scheduled_at[] (each med's own RFC3339 instant, parallel to medication_ids)}; null when no active medication has an upcoming dose.",
			ResponseExample: `{"scheduled_at": "2026-05-06T10:00:00Z", "medication_ids": [1], "medication_names": ["Mounjaro"], "medication_scheduled_at": ["2026-05-06T10:00:00Z"]}`,
			Example: `result = api.call("medications.next_intake")
output(result)`,
		},
		{
			ID:              "medications.restocks.list",
			Topic:           "medications",
			Method:          "GET",
			Path:            "/api/medications/{id}/restocks",
			Risk:            RiskRead,
			PathParams:      []string{"id"},
			Description:     "List restock events for a medication, newest first.",
			ResponseSummary: "JSON array of Restock rows with id, medication_id, quantity, note, restocked_at.",
			ResponseExample: `[
  {"id": 22, "medication_id": 1, "quantity": 30, "note": "Pharmacy refill", "restocked_at": "2026-04-20T15:00:00Z"}
]`,
			Example: `result = api.call(
    "medications.restocks.list",
    path_params={"id": 1},
)
output(result)`,
		},
		{
			ID:     "medications.inventory.low",
			Topic:  "medications",
			Method: "GET",
			Path:   "/api/inventory/low",
			Risk:   RiskRead,
			ParamsSchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "days": {"type": "integer", "minimum": 1, "description": "Threshold in days remaining (default 7); medications projected to run out within this window are returned"}
  }
}`),
			Description:     "List active medications whose inventory is projected to run out within the given days threshold.",
			ResponseSummary: "JSON array of medications enriched with days_remaining (float).",
			ResponseExample: `[
  {"id": 1, "name": "Mounjaro", "dosage": "5 mg", "inventory_count": 4, "days_remaining": 28.0}
]`,
			Example: `result = api.call("medications.inventory.low", params={"days": 14})
output(result)`,
		},

		// --- Writes: medication CRUD ---
		{
			ID:     "medications.create",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["name", "dosage", "schedule"],
  "properties": {
    "name":            {"type": "string", "description": "Display name; deduped (case-insensitive) against the user's existing meds (active+archived)"},
    "dosage":          {"type": "string", "description": "Free-form dosage label, e.g. \"5 mg\" or \"1 tablet\""},
    "schedule":        {"type": "string", "description": "JSON-encoded ScheduleConfig string. Shape: {\"type\":\"daily|weekly|as_needed\",\"days\":[0..6],\"times\":[\"HH:MM\",...]}. days uses 0=Sunday..6=Saturday and is required for type=weekly. Legacy bare \"HH:MM\" string is also accepted (treated as type=daily). Examples: \"{\\\"type\\\":\\\"daily\\\",\\\"times\\\":[\\\"08:00\\\",\\\"20:00\\\"]}\", \"{\\\"type\\\":\\\"weekly\\\",\\\"days\\\":[6],\\\"times\\\":[\\\"10:00\\\"]}\", \"{\\\"type\\\":\\\"as_needed\\\"}\""},
    "supplement":      {"type": ["boolean", "null"], "description": "Optional flag marking the entry as a supplement instead of a medication"},
    "start_date":      {"type": ["string", "null"], "description": "RFC3339 timestamp; doses before this are not scheduled"},
    "end_date":        {"type": ["string", "null"], "description": "RFC3339 timestamp; doses after this are not scheduled (use to cap a fixed-duration course)"},
    "tz_shift_policy": {"type": "string", "enum": ["", "flexible", "medium", "strict"], "description": "How to reconcile this medication on timezone change. Empty defaults to medium."}
  }
}`),
			Description:     "Create a new medication with a schedule. Routes through the standard create handler: deduped against existing meds, RxNorm-normalized when possible.",
			ResponseSummary: "Object {id, status:\"created\"}.",
			Example: `# Mounjaro 5 mg every Saturday at 10:00 for 4 weeks starting next Saturday.
import json
schedule = json.dumps({"type": "weekly", "days": [6], "times": ["10:00"]})
result = api.call(
    "medications.create",
    body={
        "name": "Mounjaro",
        "dosage": "5 mg",
        "schedule": schedule,
        "start_date": "2026-05-09T00:00:00Z",
        "end_date":   "2026-05-30T23:59:59Z",
    },
)
output(result)`,
		},
		{
			ID:         "medications.update",
			Topic:      "medications",
			Method:     "POST",
			Path:       "/api/medications/{id}",
			Risk:       RiskWrite,
			PathParams: []string{"id"},
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["name", "dosage", "schedule"],
  "properties": {
    "name":            {"type": "string"},
    "dosage":          {"type": "string"},
    "schedule":        {"type": "string", "description": "JSON-encoded ScheduleConfig (see medications.create for the shape)"},
    "archived":        {"type": "boolean", "description": "Set true to archive (also clears pending intakes); set false to keep active"},
    "supplement":      {"type": ["boolean", "null"]},
    "start_date":      {"type": ["string", "null"]},
    "end_date":        {"type": ["string", "null"]},
    "inventory_count": {"type": ["integer", "null"], "description": "Stock tracking: null stops tracking; a number on an untracked medication starts tracking at that count. On a tracked medication the number is ignored: correct the stock with medications.stock_audit, add pills with medications.restock"},
    "pack_size":       {"type": ["integer", "null"], "description": "Optional pills per pack (offers a one-tap +1 pack refill); omit to keep, null to clear"},
    "tz_shift_policy": {"type": "string", "enum": ["", "flexible", "medium", "strict"]}
  }
}`),
			Description:     "Update a medication via FULL REPLACEMENT (not partial update). The schema marks name, dosage, schedule as required because they cannot be sent empty; every other field decodes to a zero value (false / empty string / null) and OVERWRITES the stored row. Required workflow: (1) call medications.list to fetch the current row, (2) mutate only the field(s) you want to change, (3) send the merged COMPLETE object back. Use this to archive (set archived=true), rename, or change schedule. Sending a partial body will silently clear fields you didn't include.",
			ResponseSummary: "Object {status:\"updated\"}.",
			Example: `# Archive a medication: list, find the row, flip archived=true, send everything back.
meds = api.call("medications.list", params={"archived": "true"})
target = next(m for m in meds if m["name"] == "Mounjaro" and m["dosage"] == "7.5 mg")
target["archived"] = True
api.call(
    "medications.update",
    path_params={"id": target["id"]},
    body={
        "name":            target["name"],
        "dosage":          target["dosage"],
        "schedule":        target.get("schedule", ""),
        "archived":        True,
        "supplement":      target.get("supplement"),
        "start_date":      target.get("start_date"),
        "end_date":        target.get("end_date"),
        "inventory_count": target.get("inventory_count"),
        "tz_shift_policy": target.get("tz_shift_policy", ""),
    },
)
output({"archived": target["id"]})`,
		},
		{
			ID:              "medications.delete",
			Topic:           "medications",
			Method:          "DELETE",
			Path:            "/api/medications/{id}",
			PathParams:      []string{"id"},
			Risk:            RiskWrite,
			Description:     "Permanently delete a medication. Only allowed when the medication is already archived AND has no intake history; otherwise the handler returns 409 (use medications.update with archived=true first, and accept that medications with logged intakes can only be archived).",
			ResponseSummary: "Empty body on success (HTTP 200); 409 with reason when the medication is active or has history.",
			Example: `api.call("medications.delete", path_params={"id": 7})
output({"deleted": 7})`,
		},

		// --- Writes: per-intake controls ---
		{
			ID:     "medications.log_past",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/log-past",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["medication_id", "taken_at"],
  "properties": {
    "medication_id": {"type": "integer", "description": "Medication to log against"},
    "taken_at":      {"type": "string", "description": "RFC3339 timestamp the dose was taken"},
    "extra":         {"type": "boolean", "description": "true: the person clearly said that this was an extra dose, or no planned dose fits. Required for a medication with planned doses; as-needed medications don't need it"}
  }
}`),
			Description:     "Record a single dose of an as-needed medication, or an extra dose of one with planned doses. SIDE EFFECTS: decrements inventory_count and emits a change event. To add future doses, use medications.create with a schedule instead. Find the medication_id via medications.list first. For a medication with planned doses it is refused and nothing is saved unless the call has \"extra\": true. To record a planned dose, also a past one, use medications.doses.act with action \"take\" on the dose from medications.doses.list. If the answer has open_planned_dose, a planned dose near this time is still open. When the person did not clearly say that this was an extra one, ask whether it was that dose, and change nothing until they answer. If it was, do BOTH, or it counts as two doses: medications.confirm_schedule with scheduled_at = its planned_at, medication_ids = [medication_id] and taken_at = this log's taken_at; then medications.intake.update setting this log's id to SKIPPED (not medications.cancel_intake, which leaves it as an open dose). If it was an extra dose, do nothing more.",
			ResponseSummary: "IntakeLog object with id, medication_id, scheduled_at, taken_at, status; plus open_planned_dose {occ_id, planned_at} when a planned dose of the same medication near taken_at is still open, absent otherwise.",
			ResponseExample: `{"id": "intake-manual-1777450000000-482913", "medication_id": 1, "scheduled_at": "2026-04-29T08:05:00.000Z", "taken_at": "2026-04-29T08:05:00.000Z", "status": "TAKEN", "source": "schedule", "open_planned_dose": {"occ_id": "intake-1-1777449600", "planned_at": "2026-04-29T08:00:00.000Z"}}`,
			Example: `result = api.call(
    "medications.log_past",
    body={"medication_id": 1, "taken_at": "2026-04-29T08:05:00Z", "extra": True},
)
output(result)`,
		},
		{
			ID:     "medications.snooze",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/snooze",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["intake_id"],
  "properties": {
    "intake_id":        {"type": "integer", "description": "Pending intake to snooze"},
    "duration_minutes": {"type": "integer", "minimum": 1, "description": "Defaults to 10 if omitted or non-positive"}
  }
}`),
			Description:     "Snooze a pending intake reminder so it fires again later (at most 7 days out). Only a dose already due can be snoozed: a future one fails with not_due. Looks up the intake via medications.history first when you need the id.",
			ResponseSummary: "Object {status: 'snoozed', snoozed_until}. Fails with not_found, not_pending or not_due.",
			Example: `api.call(
    "medications.snooze",
    body={"intake_id": 123, "duration_minutes": 15},
)
output({"snoozed": 123})`,
		},
		{
			ID:     "medications.skip",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/skip",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["intake_id"],
  "properties": {
    "intake_id": {"type": "integer", "description": "Pending intake to mark as skipped"}
  }
}`),
			Description:     "Mark a pending intake as SKIPPED. Errors with 409 if the intake is no longer pending.",
			ResponseSummary: "Empty body on success (HTTP 200); 409 if not pending.",
			Example: `api.call("medications.skip", body={"intake_id": 123})
output({"skipped": 123})`,
		},
		{
			ID:     "medications.cancel_intake",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/cancel-intake",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["intake_ids"],
  "properties": {
    "intake_ids": {"type": "array", "items": {"type": "integer"}, "description": "One or more TAKEN intake ids to revert back to PENDING"}
  }
}`),
			Description:     "Revert one or more TAKEN intakes back to PENDING (undo). Inventory is rolled back inside the handler.",
			ResponseSummary: "Empty body on success (HTTP 200).",
			Example: `api.call("medications.cancel_intake", body={"intake_ids": [123, 124]})
output({"reverted": 2})`,
		},
		{
			ID:     "medications.intake.delete",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/delete-intake",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["intake_ids"],
  "properties": {
    "intake_ids": {"type": "array", "items": {"type": ["string", "integer"]}, "description": "The occId of each coming dose to skip, from medications.doses.list. Only an open dose whose time is still ahead; any other id is passed over, and the counts show it."}
  }
}`),
			Description:     "SKIPS the named coming doses. It never deletes a planned dose: each one stays in the history as skipped, sends no reminder, leaves the stock as it is, and the person can set it back in the app before its time. Tell the person \"skipped\", with the medicine and the time of each dose from the answer. A dose already taken is not changed: the answer names it with status TAKEN and its taken_at, so say that it is recorded as taken, when, and that it can be set back in the app. To stop a medicine, offer to archive it or to give it an end date (medications.update), never a row of skips. medications.doses.act with action \"skip\" does the same. Find the ids with medications.doses.list.",
			ResponseSummary: "Object {status, skipped_count, requested_count, doses: [{medication, scheduled_at, status, taken_at?}]}. status is 'skipped' when any dose was skipped, else 'unchanged'. doses lists each dose skipped (SKIPPED) and each named one already taken (TAKEN, with taken_at). An id in neither was not found or not an open coming dose: nothing was written for it.",
			ResponseExample: `{"status": "skipped", "skipped_count": 1, "requested_count": 1, "doses": [{"medication": "Metformin", "scheduled_at": "2026-10-24T07:00:00.000Z", "status": "SKIPPED"}]}`,
			Example: `result = api.call("medications.intake.delete", body={"intake_ids": ["intake-3-1792825200"]})
output(result)`,
		},
		{
			ID:              "medications.trigger_next_intake",
			Topic:           "medications",
			Method:          "POST",
			Path:            "/api/medications/trigger-next-intake",
			Risk:            RiskWrite,
			Description:     "Do not use: stores nothing. Always answers with an error that names the open doses. To record a dose that was taken, also one taken early, find its occId with medications.doses.list and call medications.doses.act with action \"take\".",
			ResponseSummary: "Always an error naming the doses that are due and the next ones ahead; nothing is stored.",
			Example: `doses = api.call("medications.doses.list", params={"from": "2026-07-06T00:00:00Z", "to": "2026-07-06T23:59:59Z"})
api.call("medications.doses.act", body={"occ_ids": [doses[0]["occId"]], "action": "take"})
output({"taken": doses[0]["occId"]})`,
		},
		// confirm_schedule, intake.update and doses.act (mcp-catalog.cloud-extra.js)
		// also read `early`: take a dose more than an hour ahead. Keep it out of the
		// schemas: a model that sees it sends it unasked. The refusal tells it
		// (refuseEarlyDose in web/domain/medintake.js; bd med-e8y6).
		{
			ID:     "medications.confirm_schedule",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/medications/confirm-schedule",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "intake_ids":     {"type": "array", "items": {"type": "integer"}, "description": "Confirm these specific intakes (preferred when known)"},
    "scheduled_at":   {"type": "string", "description": "RFC3339; required when intake_ids is omitted"},
    "medication_ids": {"type": "array", "items": {"type": "integer"}, "description": "Used together with scheduled_at to confirm by (med, time)"},
    "taken_at":       {"type": "string", "description": "RFC3339 time the dose was actually taken; defaults to now"}
  }
}`),
			Description:     "Mark intakes as TAKEN. Pass intake_ids when known; otherwise pass scheduled_at + medication_ids and the handler will look up matching intakes. Decrements inventory and clears reminders.",
			ResponseSummary: "Empty body on success (HTTP 200).",
			Example: `api.call("medications.confirm_schedule", body={"intake_ids": [123]})
output({"confirmed": 123})`,
		},
		{
			ID:     "medications.intake.update",
			Topic:  "medications",
			Method: "POST",
			Path:   "/api/intakes/update",
			Risk:   RiskWrite,
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["updates"],
  "properties": {
    "updates": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id", "status"],
        "properties": {
          "id":       {"type": "integer", "description": "Intake row id"},
          "status":   {"type": "string", "enum": ["PENDING", "TAKEN", "SKIPPED", "MISSED"]},
          "taken_at": {"type": "string", "description": "RFC3339; required when status=TAKEN, otherwise ignored"}
        }
      }
    }
  }
}`),
			Description:     "Bulk status update for one or more intakes. Inventory is adjusted automatically when a status transitions to/from TAKEN. Use medications.confirm_schedule for the simpler \"mark taken\" path.",
			ResponseSummary: "JSON (HTTP 200): `updated` (count persisted), `failed` (count), and `failures` ([{id, reason}] for each row that did NOT persist; reasons: not_found_or_forbidden, no_row_matched, update_error). Check `failed > 0` — failed rows are reported, not silently skipped.",
			ResponseExample: `{"updated": 1, "failed": 0, "failures": []}`,
			Example: `result = api.call(
    "medications.intake.update",
    body={"updates": [{"id": 123, "status": "SKIPPED"}]},
)
output({"updated": result["updated"], "failed": result["failed"]})`,
		},
		// --- Timezone transition plans ---
		// When the user changes their timezone in settings, the scheduler creates
		// a TZ transition plan describing how each active medication's schedule
		// should be reconciled. The plan stays PENDING until the user explicitly
		// approves or rejects it. Use medications.tz_plan.current to discover
		// whether a plan is in flight, then act on it via approve/reject.
		{
			ID:              "medications.tz_plan.current",
			Topic:           "medications",
			Method:          "GET",
			Path:            "/api/tz-plan/current",
			Risk:            RiskRead,
			Description:     "Return the active timezone transition plan (PENDING_APPROVAL/NOTIFIED/APPROVED) and its remaining steps, or {plan: null} when no plan is in flight.",
			ResponseSummary: "JSON object with `plan` (object or null) and `steps` (array of remaining transition doses).",
			ResponseExample: `{
  "plan": {"id": 12, "status": "PENDING_APPROVAL", "from_tz": "America/New_York", "to_tz": "Europe/London"},
  "steps": [
    {"medication_id": 1, "old_scheduled_at": "2026-05-06T10:00:00Z", "new_scheduled_at": "2026-05-06T15:00:00Z"}
  ]
}`,
			Example: `result = api.call("medications.tz_plan.current")
if result["plan"]:
    output({"id": result["plan"]["id"], "status": result["plan"]["status"]})
else:
    output({"plan": None})`,
		},
		{
			ID:              "medications.tz_plan.approve",
			Topic:           "medications",
			Method:          "POST",
			Path:            "/api/tz-plan/{id}/approve",
			PathParams:      []string{"id"},
			Risk:            RiskWrite,
			Description:     "Approve a pending timezone transition plan, letting the medication scheduler execute the reconciliation. PREREQUISITE: only call when medications.tz_plan.current returns a plan whose status is 'PENDING_APPROVAL' or 'NOTIFIED' — pass that plan's id. Returns 409 if the plan is no longer pending.",
			ResponseSummary: "Empty body on success (HTTP 200).",
			Example: `api.call("medications.tz_plan.approve", path_params={"id": 12})
output({"approved": 12})`,
		},
		{
			ID:              "medications.tz_plan.reject",
			Topic:           "medications",
			Method:          "POST",
			Path:            "/api/tz-plan/{id}/reject",
			PathParams:      []string{"id"},
			Risk:            RiskWrite,
			Description:     "Reject a pending timezone transition plan; the stored timezone is reverted to the previous value. PREREQUISITE: only call when medications.tz_plan.current returns a plan whose status is 'PENDING_APPROVAL' or 'NOTIFIED' — pass that plan's id. Returns 409 if the plan is no longer pending.",
			ResponseSummary: "Empty body on success (HTTP 200).",
			Example: `api.call("medications.tz_plan.reject", path_params={"id": 12})
output({"rejected": 12})`,
		},
		{
			ID:         "medications.restock",
			Topic:      "medications",
			Method:     "POST",
			Path:       "/api/medications/{id}/restock",
			Risk:       RiskWrite,
			PathParams: []string{"id"},
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["quantity"],
  "properties": {
    "quantity": {"type": "integer", "minimum": 1, "description": "Units added to inventory"},
    "note":     {"type": "string", "description": "Optional free-form note (e.g. pharmacy, batch)"}
  }
}`),
			Description:     "Record pills added to a medication (a refill in its stock ledger), increasing its inventory_count. inventory_count is derived: the last count + refills since − doses taken since.",
			ResponseSummary: "Object {status:\"restocked\", quantity_added, inventory_count}.",
			Example: `api.call(
    "medications.restock",
    path_params={"id": 1},
    body={"quantity": 30, "note": "Pharmacy refill"},
)
output({"restocked": 1})`,
		},
		{
			ID:         "medications.stock_audit",
			Topic:      "medications",
			Method:     "POST",
			Path:       "/api/medications/{id}/stock-audit",
			Risk:       RiskWrite,
			PathParams: []string{"id"},
			BodySchema: json.RawMessage(`{
  "type": "object",
  "required": ["count"],
  "properties": {
    "count": {"type": "integer", "minimum": 0, "description": "Pills the user has right now (a physical count)"}
  }
}`),
			Description:     "Record a stock count for a medication: the count becomes the new starting point, doses taken after it are subtracted and refills after it added. Earlier history is not rewritten. Starts tracking an untracked medication.",
			ResponseSummary: "Object {status:\"counted\", inventory_count}.",
			Example: `api.call(
    "medications.stock_audit",
    path_params={"id": 1},
    body={"count": 45},
)
output({"counted": 1})`,
		},
	}
}
