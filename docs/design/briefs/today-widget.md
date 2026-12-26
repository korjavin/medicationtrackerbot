# Brief — Today widget (Android home screen)

Frames: `ui_kits/app-v2/screens-meds-widget.html` **WD1–WD20**. Approved by Developer 2026-12-21; app lock changed 2026-12-26.

## What it does

One glance at the home screen shows what is due now: planned doses, planned workouts, and
blood pressure / weight. A dose can be taken from the widget. A tap anywhere else opens Today.
Android first; the iOS twin is filed but not started.

## Decisions

- **Names always show** (medicine and workout names), whatever the lock-screen text setting. Values never do.
- **Except with the app lock on** (2026-12-26): no medicine names and no Take, only "2 medicines" with
  its time and **Log**, which asks for the unlock (WD19). If the widget can't be updated, the app warns (WD20).
- **Two-hour rule.** An item appears 2 hours before its time. A workout or measurement leaves when
  done, skipped or 2 hours after its time. A dose stays until settled, or until the day ends or
  4 hours after its time, whichever is later.
- **Take** from the planned time only, per time slot, with the result of Take on the notification.
  After 4 hours it becomes **Log**, which opens the take sheet.
- **Undo** for 1 minute on the widget.
- **Start** and **Log** for workouts and measurements open the app.
- **Honest states:** "All done today" only when the phone's list covers today; out of date, signed
  out and nothing planned each have their own text.
- **On the phone only:** 7 planned days, handed over while a widget is placed; removed with the last
  widget, and on sign-out, erase or account switch; kept out of phone backups.
- A Take whose dose no longer exists is reported in the app (WD17), never dropped silently.

## Not included

Readings, food, streaks, as-needed medicines, workouts without a time, watch, lock screen.
