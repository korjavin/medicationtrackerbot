// Two copies of one workout (bd med-ds3k, RDS3K). Its own file: sync.js needs
// the rule on every page, the rest of workout.js only the app does.

// Both live, `a` finished and `b` not: `b` comes from a device that did not
// know. Every writer keeps completed_at, so a workout that was reopened or
// skipped after its finish still has it.
export function finishStands(a, b) {
  return !a.deleted && !b.deleted && !!a.completed_at && !b.completed_at;
}

// The sync reducer for 'workoutsession' (sync.js MERGE_POLICY): a finished
// workout beats an unfinished one, anything else is plain clientTs LWW, a delete
// on either side included. The whole row wins, no fields are mixed.
export function mergeWorkoutSession(local, incoming) {
  if (!local || finishStands(incoming, local)) return incoming;
  if (finishStands(local, incoming)) return local;
  return incoming.clientTs > local.clientTs ? incoming : local;
}
