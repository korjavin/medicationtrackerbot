// Two copies of one workout (bd med-ds3k, RDS3K). Its own file: sync.js needs
// the rule on every page, the rest of workout.js only the app does.

import { bodyKey } from './healthsource.js';

// Both live, `a` finished and `b` not: `b` comes from a device that did not
// know. Every writer keeps completed_at, so a workout that was reopened or
// skipped after its finish still has it.
export function finishStands(a, b) {
  return !a.deleted && !b.deleted && !!a.completed_at && !b.completed_at;
}

// Not at 0: a day the app filled in and nobody touched is stored there and has to
// stay there (CLAUDE.md rule 12), or a file's row could not replace it in a Merge
// import. Two different ones are left apart, as plain LWW does.
export function tiedSessions(a, b) {
  return !a.deleted && !b.deleted && a.clientTs > 0 && a.clientTs === b.clientTs;
}

// One stamp, one of the two deleted: the delete wins (bd med-m7ts). Any stamp: a
// delete is never a day the app filled in.
export function deleteTie(a, b) {
  return a.clientTs === b.clientTs && !a.deleted !== !b.deleted;
}

// The sync reducer for 'workoutsession' (sync.js MERGE_POLICY): a finished
// workout beats an unfinished one, anything else is plain clientTs LWW, a delete
// on either side included (at one stamp: the delete). The whole row wins, no fields are mixed.
// Two live rows with one stamp are ordinary: devices that each repair their own
// copy over the same unfinished row stamp alike (sync.js repairStamp). There a
// reopen or skip beats the finish it was made on, then the larger body, so every
// device picks the same row. The same body keeps `local`.
export function mergeWorkoutSession(local, incoming) {
  if (!local || finishStands(incoming, local)) return incoming;
  if (finishStands(local, incoming)) return local;
  if (deleteTie(local, incoming)) return incoming.deleted ? incoming : local;
  if (!tiedSessions(local, incoming)) return incoming.clientTs > local.clientTs ? incoming : local;
  const after = (r) => !!r.completed_at && r.status !== 'completed';
  if (after(local) !== after(incoming)) return after(incoming) ? incoming : local;
  return bodyKey(incoming) > bodyKey(local) ? incoming : local;
}
