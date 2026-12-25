// Package domainweb embeds the runtime-agnostic domain modules
// (web/domain) so cmd/cloud can serve them at /domain/ — the path
// web/cloud/js/apishim.js imports them from (../../domain/*.js resolves to
// /domain/*.js in the browser). Kept a separate embed rather than folded into
// web/cloud or web/static because web/domain is the goja-shared source layer
// mandated by CLAUDE.md (C6 runs it server-side); it must not be conflated
// with browser-only code.
package domainweb

import "embed"

//go:embed bp.js weight.js notes.js settings.js vitals.js medschedule.js medications.js medintake.js stock.js tzplan.js reminders.js food.js foodai.js foodmacros.js foodname.js foodportion.js workout.js workoutsession.js workout-goals.js gamification.js vault.js tgcommand.js analysis.js brief.js workout-analysis.js workout-suggest.js activityai.js exercisetag.js workoutsheet.js workout-share.js paginate.js equipment.js trackers.js healthimport.js healthsource.js lineage.js weight-sanity.js ema-catalogue.js
var FS embed.FS
