"""THROWAWAY (bd med-lqu0): the table of one probe run, from the JSON files
ios/UITests/ZoneProbeTests.swift left in <dir>. One line per flow and
expectation, "holds" / "DOES NOT HOLD" / "not measured", so that two runs (1.0
and a cure) compare line by line. Usage: zone-table.py <dir>"""
import datetime
import glob
import json
import os
import plistlib
import re
import sys
from zoneinfo import ZoneInfo

ZONES = ('Europe/Berlin', 'America/New_York')
base = sys.argv[1]


def step(flow, *names):
    """The first of the named steps whose page was read, with its list if any has one."""
    pages = []
    for name in names:
        path = os.path.join(base, f'{flow}-{name}.json')
        if os.path.exists(path):
            page = json.load(open(path))['page']
            if isinstance(page, dict):
                pages.append(page)
    return next((p for p in pages if p.get('doses')), pages[0] if pages else None)


def iso_ms(s):
    return datetime.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() * 1000


def iso(s):
    return int(iso_ms(s) / 1000)


def wall(unix, zone):
    return datetime.datetime.fromtimestamp(unix, ZoneInfo(zone))


def hm(unix):
    return wall(unix, 'UTC').strftime('%d %H:%MZ')


def times(page):
    return {t for m in page.get('meds') or [] for t in re.findall(r'\d\d:\d\d', str(m[1]))}


def clock(slots, now, known):
    """Whose clock the planned moments are on, from those more than 12 h ahead."""
    slots = [s for s in slots if s > now + 43200]
    if not slots or not known:
        return None
    hits = [z for z in ZONES if all(wall(s, z).strftime('%H:%M') in known for s in slots)]
    return hits[0] if len(hits) == 1 else 'mixed'


def upcoming(page):
    return [iso(d[5]) for d in page['doses'] if d[4] == 'upcoming'] if page and page.get('doses') else []


def slots(page):
    return [r[0] for r in page.get('pending') or []] if page else []


def store(flow, name):
    """iOS's own copy of the reminders, read without the app: {(slot, rings at)} waiting, {slot} shown."""
    found = {}
    for kind in ('Pending', 'Delivered'):
        paths = glob.glob(os.path.join(base, f'store-{flow}-*-{name}', 'UserNotifications', '*', f'{kind}Notifications.plist'))
        if not paths:
            return None
        found[kind] = set()
        for path in paths:
            objs = plistlib.load(open(path, 'rb')).get('$objects') or []
            for o in objs:
                if isinstance(o, dict) and 'NS.keys' in o:
                    d = {objs[k.data]: objs[v.data] for k, v in zip(o['NS.keys'], o['NS.objects']) if isinstance(objs[k.data], str)}
                    if str(d.get('tag')).startswith('s:'):
                        found[kind].add((int(d['tag'][2:]), int(d.get('fireAtUnix') or 0)))
    return found['Pending'], {s for s, _ in found['Delivered']}


def after_take(flow, what, ring, now, got, before):
    """Nothing may ring for the taken dose any more; the other doses keep theirs."""
    if not got:
        for k in ('no repeat of it waits', 'none of it on the screen', "the other doses' reminders are still there"):
            line(flow, f'{what}: {k}', None)
        return
    waiting, shown = got
    mine = sorted(at for s, at in waiting if s == ring)
    line(flow, f'{what}: no repeat of it waits', not mine, str([hm(t) for t in mine]))
    line(flow, f'{what}: none of it on the screen', ring not in shown, f'shown {[hm(s) for s in sorted(shown)]}')
    # 31 h: the page's own reading ends at 32 h.
    want = {r for r in before[0] if r[0] != ring and now < r[1] and r[0] < now + 31 * 3600} if before else None
    gone = sorted(want - waiting) if want else []
    line(flow, f"{what}: the other doses' reminders are still there", not gone if want else None,
         f'{len(want or [])} before, gone {[(hm(s), hm(t)) for s, t in gone]}')


def again(page, away):
    """Open doses, and reminders ahead, of a medicine on a day it was taken on."""
    if not page or not page.get('doses'):
        return None, None
    now = page['now'] / 1000
    taken = {}
    for d in page['doses']:
        if d[4] == 'taken':
            taken.setdefault((d[0], d[1]), set()).add(iso(d[5]))
    listed = [f'{d[0]} {d[1][5:]} {d[2]} {d[4]}' for d in page['doses'] if d[4] != 'taken' and (d[0], d[1]) in taken]
    planned = set()
    for slot, _, body in page.get('pending') or []:
        day = wall(slot, away).strftime('%Y-%m-%d')
        for (name, on), at in taken.items():
            if name in body and on == day and slot not in at and slot > now - 86400:
                planned.add(f'{name} {hm(slot)}')
    return listed, sorted(planned)


def raw(flow, name):
    path = os.path.join(base, f'{flow}-{name}.json')
    return json.load(open(path)) if os.path.exists(path) else {}


def ended(flow, ring, last, before):
    """The case with the app really ended: proof that no process of it lived when Take
    was pressed, and the other open dose. False = no proof, so nothing else counts."""
    ran, gone, press = raw(flow, '4-restart-10s').get('appPid'), raw(flow, '5-ended'), raw(flow, '5-at-press')
    what = '5 the app had really ended before Take was pressed'
    # An empty list proves something only if the same look found the app while it ran.
    if not ran or not gone or not press or 'true' not in gone['want']:
        line(flow, what, None, f"running {ran}, after the end {gone.get('appPid')} ({gone.get('want')}), at the press {press.get('appPid')}")
        return False
    ok = not gone['appPid'] and not press['appPid'] and press.get('appState') == 1  # XCUIApplication.State.notRunning
    line(flow, what, ok, f"process {ran} while it ran, after the end {gone['appPid']} at {gone['ios']['utc']}, at the press {press['appPid']}"
         f" at {press['ios']['utc']}, state {press.get('appState')}; when opened {raw(flow, '6-open-now').get('appPid')}")
    doses = (last or {}).get('doses')
    early = [d for d in (step(flow, '0-home') or {}).get('doses') or [] if d[0] == 'QA Early' and d[4] == 'due']
    slot = iso(early[-1][5]) if early else None
    state = next((d[4] for d in doses if d[0] == 'QA Early' and iso(d[5]) == slot), 'not in the list') if doses and slot else None
    line(flow, '6 opened, after 10 s: the other open dose, QA Early, is due in the list', None if state is None else state == 'due', str(state))
    left = {r for r in before[0] if r[0] == slot and r[1] > last['now'] / 1000} if before and last else set()
    have = {(r[0], int(r[1])) for r in last.get('pending') or []} if last else set()
    line(flow, '6 opened, after 10 s: the reminders of QA Early still wait', left <= have if left else None,
         f'{len(left)} before the press, {len(left & have)} now')
    return ok


rows = []


def line(flow, what, ok, seen=''):
    rows.append((flow, what, 'not measured' if ok is None else 'holds' if ok else 'DOES NOT HOLD', seen))


def table(flow):
    home = step(flow, '0-home')
    if not home or not home.get('ring'):
        return line(flow, 'everything', None)
    away, ring = home['ring']['zone'], home['ring']['unix']
    known = times(home)
    past = home.get('past') or []
    line(flow, '0 older doses are there, all taken', bool(past) and all(p.endswith(' taken') for p in past), f'{len(past)} doses')
    back = step(flow, '2-back-now', '2-back-10s') or {}
    came = [e for e in back.get('events') or [] if e['what'] == 'visible']
    line(flow, '2 the page had the new zone at visible', came[-1]['zone'] == away if came else None, came[-1]['zone'] if came else '')
    stages = [('2 after the return', ('2-back-16s', '2-back-10s')), ('3 ten s after marking a dose', ('3-taken-10s',)),
              ('4 after the restart', ('4-restart-10s',)), ('6 opened after the ring', ('6-open-10s',))]
    for what, names in stages:
        page = step(flow, *names)
        now = page['now'] / 1000 if page else 0
        for kind, moments in (('list', upcoming(page)), ('reminders', slots(page))):
            seen = clock(moments, now, known)
            line(flow, f'{what}: {kind} in the new zone', None if seen is None else seen == away, seen or '')
        if page and page.get('doses'):
            # 31 h: both are read 32 h ahead. In 24 h a flight west leaves one dose to compare.
            a = {s for s in upcoming(page) if now < s < now + 31 * 3600}
            b = {s for s in slots(page) if now < s < now + 31 * 3600}
            line(flow, f'{what}: list and reminders name the same moments, 31 h', a == b,
                 f'list only {[hm(s) for s in sorted(a - b)]}, reminders only {[hm(s) for s in sorted(b - a)]}' if a != b else f'{len(a)}')
        else:
            line(flow, f'{what}: list and reminders name the same moments, 31 h', None)
        listed, planned = again(page, away)
        line(flow, f'{what}: no taken dose listed again', None if listed is None else not listed, ', '.join(listed or []))
        line(flow, f'{what}: no taken dose planned again', None if planned is None else not planned, ', '.join(planned or []))
    page = step(flow, '4-restart-10s')
    if page and page.get('doses'):
        today = wall(page['now'] / 1000, away).strftime('%Y-%m-%d')
        later = [f'{d[2]} {d[3]} {d[4]}' for d in page['doses'] if d[0] == 'QA Later' and d[1] == today]
        waiting = sorted({hm(r[0]) for r in page['pending'] if 'QA Later' in r[2] and wall(r[0], away).strftime('%Y-%m-%d') == today})
        line(flow, "4 after the restart: today's QA Later in the list", bool(later), f'list {later}, reminders {waiting}')
        state = next((d[4] for d in page['doses'] if d[0] == 'QA Ring' and iso(d[5]) == ring), 'not in the list')
        planned = any(r[0] == ring for r in page['pending'])
        line(flow, '4 after the restart: QA Ring in the list and planned', state != 'not in the list' and planned, f'list {state}, reminder {planned}')
    else:
        line(flow, "4 after the restart: today's QA Later in the list", None)
        line(flow, '4 after the restart: QA Ring in the list and planned', None)

    first, last = step(flow, '6-open-now'), step(flow, '6-open-10s')
    seen = [e for e in (first or {}).get('events') or [] if e['what'] == 'visible' and isinstance(e.get('delivered'), list)]
    rang = None
    if seen:
        rang = ring in seen[-1]['delivered'] or any(a.get('slotUnix') == ring for a in seen[-1].get('actions') or [])
        # A press removes the reminder and the page may have saved it already.
        rang = rang or any(d[0] == 'QA Ring' and iso(d[5]) == ring and d[4] == 'taken' for d in first.get('doses') or [])
    if 'ended' in flow and first and not seen:  # a page that starts anew has no "visible" event
        noted = raw(flow, '5-take').get('want')
        rang = True if noted == 'pressed' else rang
    line(flow, '5 QA Ring rang', rang, f"{hm(home['ring'].get('at', ring))}, dose of {hm(ring)}")
    # Was Take really pressed? Without the test's own note: a press takes the reminder away.
    pressed, path = bool(seen) and ring not in seen[-1]['delivered'], os.path.join(base, f'{flow}-5-take.json')
    if os.path.exists(path):
        pressed = json.load(open(path))['want'] == 'pressed'
    if flow.endswith('-take') and not pressed:
        line(flow, '6 the dose taken on the reminder is saved', None, 'Take was not pressed; the lines below are the plain opening')
    take = flow.endswith('-take') and pressed
    before = store(flow, '4-restart')
    if 'ended' in flow and not ended(flow, ring, last, before):
        return line(flow, 'the lines after the press', None, 'the app had not ended, or no proof of it')
    if take and os.path.exists(path):  # the first cure run has no such note
        # 5 s after the press; the app waits in the background and was not opened.
        at = datetime.datetime.fromisoformat(json.load(open(path))['ios']['utc'].replace('Z', '+00:00')).timestamp() + 5
        after_take(flow, '5 Take pressed, app not opened', ring, at, store(flow, '5-after-take'), before)
        if 'ended' in flow:
            for s in (20, 50, 120):
                after_take(flow, f'5 Take pressed {s} s ago, app not opened', ring, at + s - 5, store(flow, f'5-after-take-{s}s'), before)
    for what, page in (('6 opened, at once', first), ('6 opened, after 10 s', last)):
        doses = page.get('doses') if page else None
        state = next((d[4] for d in doses if d[0] == 'QA Ring' and iso(d[5]) == ring), 'not in the list') if doses else None
        waiting = sum(r[0] == ring for r in page.get('pending') or []) if page else 0
        shown = any(r[0] == ring for r in page.get('delivered') or []) if page else False
        note = f'list {state}, reminder shown {shown}, repeats {waiting}, dialog {(page or {}).get("dialog")}'
        ok = bool(rang and doses)
        if take:
            after_take(flow, what, ring, page['now'] / 1000 if page else 0,
                       ({(r[0], int(r[1])) for r in page['pending']}, {r[0] for r in page['delivered']}) if page else None, before)
            line(flow, f'{what}: the dose taken on the reminder is saved', state == 'taken' if ok else None, note)
        else:
            line(flow, f'{what}: the ringing dose is due in the list', state == 'due' if ok else None, note)
            line(flow, f'{what}: its reminder and repeats are still there', (shown and waiting > 0) if ok else None, note)


def noticed(page, zero, wrote, back, late=False):
    """Who noticed the zone, `wrote` ms after `zero`: the timer only if it ran in the second
    before (on a late return: after `zero`, when the page still had the old zone) and nothing
    else could have: no request since, and not the app's own replan at every return."""
    ticks = [t - zero for t in page.get('ticks') or [] if t > zero - 6000]
    log = page.get('requests', page.get('calls'))
    asked = [[c[0] - zero, c[1]] for c in log or [] if c[0] > zero - 1000]
    by = next((t for t in reversed(ticks) if 0 <= wrote - t <= 1000 and not (late and t <= 0)), None)
    if by is None:
        who = 'NOT the timer: it did not run between the new zone and the write'
    elif back and by <= 0 <= wrote:
        who = "the timer or the app's own replan at the return"
    elif [c for c in asked if by <= c[0] <= wrote]:
        who = 'the timer or a request'
    elif 'requests' not in page and wrote > 0:  # probe 9978cafbb saw only some of the requests
        who = 'the timer or a request (not all were recorded)'
    else:
        who = 'the timer'
    return f"noticed by {who}; timer {ticks}, app requests{'' if 'requests' in page else ' (not all)'} {asked}"


def at_wall(date, time, zone):
    return int(datetime.datetime.fromisoformat(f'{date}T{time}').replace(tzinfo=ZoneInfo(zone)).timestamp())


def expected(home):
    """The doses as the app listed them at home, with the daily times of the next three
    days added (the list ends at 32 h): [name, date, time, zone, instant]."""
    doses = [[d[0], d[1], d[2], d[3], iso(d[5])] for d in home['doses']]
    today = wall(home['now'] / 1000, home['zone'])
    for i in range(1, 4):
        date = (today + datetime.timedelta(days=i)).strftime('%Y-%m-%d')
        for m in home['meds']:
            for t in re.findall(r'\d\d:\d\d', str(m[1])):
                if not any(d[0] == m[0] and d[1] == date and d[2] == t for d in doses):
                    doses.append([m[0], date, t, home['zone'], at_wall(date, t, home['zone'])])
    return doses


def flown(doses, at, zone):
    """The same doses after the phone's zone changed at `at`: what lay before the flight
    stands; the rest comes at the same clock time of the same day in the new zone, or
    stays where it was if that moment had passed already at the landing."""
    out = []
    for name, date, time, old, unix in doses:
        new = at_wall(date, time, zone)
        out.append([name, date, time, zone, new] if unix > at and new > at else [name, date, time, old, unix])
    return out


def names(doses):
    return ', '.join(f'{n} {hm(u)}' for n, u in sorted(doses, key=lambda d: d[1])) or 'none'


def changed(flow):
    """A medicine changed shortly before the flight. What was really due is worked out from
    the list at home (expected, flown), not from the app's answer after the flight."""
    home = step(flow, '0-home')
    case = (home or {}).get('changed')
    if not case or not home.get('doses'):
        return line(flow, 'everything', None, f"{(home or {}).get('error') or ''}")
    med, away, now = case['name'], home['ring']['zone'], home['now'] / 1000
    only_old = set(case['from']) - set(case['to'])
    ahead = [d for d in home['doses'] if d[0] == med and d[4] == 'upcoming']
    rung = [r[0] for r in home['pending'] if med in r[2] and r[0] > now]
    old = [d[2] for d in ahead if d[2] in only_old] + [hm(s) for s in rung if wall(s, home['zone']).strftime('%H:%M') in only_old]
    line(flow, f'0 at home: {med} is changed, no dose or reminder ahead at an old time', bool(ahead and rung) and not old,
         f"{'+'.join(case['from'])} to {'+'.join(case['to'])}, {(now - case['at'] / 1000) / 60:.0f} min before this reading; at an old time {old}")
    start = step(flow, '2-back-now') or step(flow, '2-back-16s') or {}
    came = [e['at'] / 1000 for e in start.get('events') or [] if e['what'] in ('visible', 'zone') and e['zone'] == away]
    if not came:
        return line(flow, 'the flight', None, 'the page never saw the new zone')
    line(flow, '2 the change came before the flight', case['at'] / 1000 < came[0], f"{(came[0] - case['at'] / 1000) / 60:.0f} min")
    due = flown(expected(home), came[0], away)
    for what, name in (('2 after the return', '2-back-16s'), ('4 after the restart', '4-restart-10s')):
        page = step(flow, name)
        parts = ((med, lambda n: n == med), ('the other medicines', lambda n: n != med))
        if not page or not page.get('doses'):
            for who, _ in parts:
                for k in ('no never-due dose listed', 'no never-due dose planned', 'every really due dose listed', 'every really due dose ahead planned'):
                    line(flow, f'{what}: {who}: {k}', None)
            line(flow, f'{what}: list and reminders name the same moments, 31 h', None)
            continue
        now = page['now'] / 1000
        near = lambda u: abs(u - now) < 31 * 3600
        known = [m[0] for m in page['meds']]
        for who, mine in parts:
            want = {(d[0], d[4]) for d in due if mine(d[0]) and near(d[4])}
            listed = {(d[0], iso(d[5])) for d in page['doses'] if mine(d[0]) and near(iso(d[5]))}
            planned = {(n, r[0]) for r in page['pending'] for n in known if n in r[2] and mine(n) and near(r[0])}
            line(flow, f'{what}: {who}: no never-due dose listed', not listed - want, names(listed - want))
            line(flow, f'{what}: {who}: no never-due dose planned', not planned - want, names(planned - want))
            line(flow, f'{what}: {who}: every really due dose listed', not want - listed, f'missing {names(want - listed)}')
            miss = {d for d in want - planned if d[1] > now}
            line(flow, f'{what}: {who}: every really due dose ahead planned', not miss, f'missing {names(miss)}')
        a = {s for s in upcoming(page) if now < s < now + 31 * 3600}
        b = {s for s in slots(page) if now < s < now + 31 * 3600}
        line(flow, f'{what}: list and reminders name the same moments, 31 h', a == b,
             f'list only {[hm(s) for s in sorted(a - b)]}, reminders only {[hm(s) for s in sorted(b - a)]}' if a != b else f'{len(a)}')


def screen(flow):
    """The open screen nobody touches: list (read off the screen) and reminders, 10 s after the change."""
    home = step(flow, '0-home') or {}
    known = times(home)
    due = expected(home) if home.get('doses') else None
    ready = step(flow, '0-ready') or {}
    wants = ('America/New_York', 'Europe/Berlin', 'America/New_York') if flow == 'screen' else ('Europe/Berlin',)
    for i, want in enumerate(wants, 1):
        path = os.path.join(base, f'{flow}-{i}-10s.json')
        page = json.load(open(path))['page'] if os.path.exists(path) else None
        f = page.get('frozen') if isinstance(page, dict) else None
        lines = [f'{i} to {want}: {k}' for k in ('the LIST on the untouched screen is right 10 s later', 'the REMINDERS are right 10 s later',
                                                 'list on the screen and reminders name the same moments, to the end of tomorrow')]
        why = None
        if not f or f['zone'] != want or not f.get('zoneAt'):
            why = 'no reading 10 s after this change'
        elif page.get('document') != ready.get('document'):
            why = 'the page was loaded anew since the timeline was opened'
        elif any(e['what'] == 'hidden' and e['at'] > f['zoneAt'] - 2000 for e in page['events']):
            why = 'the app was not in front all the time'
        elif any(f['zoneAt'] - 2000 < t < (f.get('remindersAt') or f['at']) for t in page.get('asked') or []):
            why = 'the probe itself asked the app for something meanwhile'
        elif due is None:
            why = 'no list at home to compare with'
        if f and due and f['zone'] == want:
            due = flown(due, f['zoneAt'] / 1000, want)
        if why:
            for k in lines:
                line(flow, k, None, why)
            continue
        zero, now = f['zoneAt'], f['at'] / 1000
        wrote = [round(iso_ms(z[3]) - zero) for z in page.get('zoneChanges') or [] if z[2] == want and iso_ms(z[3]) > zero - 5000]
        by = f"read {f['at'] - zero} ms after the page saw the zone; {noticed(page, zero, wrote[-1], False) if wrote else 'the app wrote no change down'}"
        last = (wall(now, want) + datetime.timedelta(days=1)).strftime('%Y-%m-%d')
        ahead = {(d[1], d[4]) for d in due if d[4] > now and wall(d[4], want).strftime('%Y-%m-%d') <= last}
        open_ = {iso(d[5]) for d in home['doses'] if d[4] == 'due'}
        if f['rows'] is None:
            line(flow, lines[0], None, 'the timeline was not on the screen')
            line(flow, lines[2], None)
        else:
            on = [(r[0], r[1], [int(m) for m in re.findall(r'-(\d+)(?:-tz_step)?(?: |$)', r[2])], r[3]) for r in f['rows']]
            seen = {s for state, _, ids, _ in on if state == 'upcoming' for s in ids}
            folds = {d: int((re.findall(r'(\d+) doses?', t) or [0])[0]) for d, t in f['folds'] or []}
            wrong = [f'shown but not due {hm(s)}' for s in sorted(seen - {u for _, u in ahead})]
            wrong += [f'due but not shown {hm(u)}' for d, u in sorted(ahead) if u not in seen and d not in folds]
            for d, n in folds.items():
                here = sum(len(ids) for state, date, ids, _ in on if state == 'upcoming' and date == d)
                if n + here != sum(x == d for x, _ in ahead):
                    wrong.append(f'{d} folded with {n} doses')
            # The clock time a row shows is the new zone's (or names the other zone: "15:00 · Berlin").
            wrong += [f'{hm(s)} shown as {title}' for state, _, ids, title in on if state == 'upcoming' for s in ids
                      if ' · ' not in title and wall(s, want).strftime('%H:%M') != title]
            openNow = {s for state, _, ids, _ in on if state == 'due' for s in ids}
            wrong += [f'open dose of home gone {hm(s)}' for s in sorted(open_ - openNow)]
            wrong += [f'open dose never due {hm(s)}' for s in sorted(openNow - open_ - {d[4] for d in due if d[4] <= now})]
            line(flow, lines[0], not wrong if on else None,
                 f"{len(seen)} ahead and {len(openNow)} open on the screen{', folded ' + str(folds) if folds else ''}; {', '.join(wrong) or 'all as due'}; {by}")
            end = at_wall(last, '23:59', want)
            rung = {s for s in (r[0] for r in f.get('pending') or []) if now < s <= end}
            line(flow, lines[2], None if folds or not seen or 'pending' not in f else seen == rung,
                 f'screen only {[hm(s) for s in sorted(seen - rung)]}, reminders only {[hm(s) for s in sorted(rung - seen)]}' if seen != rung else f'{len(seen)}')
        plan = clock([r[0] for r in f.get('pending') or []], now, known)
        gone = sorted({u for _, u in ahead} - {r[0] for r in f.get('pending') or []})
        extra = sorted({r[0] for r in f.get('pending') or [] if r[0] < now + 31 * 3600} - {d[4] for d in due})
        line(flow, lines[1], None if plan is None else plan == want and not gone and not extra,
             f'reminders {plan}, missing {[hm(u) for u in gone]}, never due {[hm(u) for u in extra]}')


def moved_clock(flow):
    """The part zone-clock: what each step says, in the page's zone. Judged by a reader."""
    def when(path):
        d = json.load(open(path))
        return d['page'].get('now', 0) if isinstance(d['page'], dict) else iso_ms(d['ios']['utc']) if d.get('ios') else 0
    for path in sorted(glob.glob(os.path.join(base, f'{flow}-*.json')), key=when):
        d = json.load(open(path))
        name, page = os.path.basename(path)[len(flow) + 1:-5], d['page']
        if not isinstance(page, dict):
            line(flow, name, None if d['want'].startswith('not') else True, d['want'])
            continue
        z, now = page['zone'], page['now'] / 1000
        t = lambda u: wall(u, z).strftime('%d %H:%M')
        doses = page.get('doses')
        plan = {}
        for r in page.get('pending') or []:
            plan.setdefault(r[0], []).append(wall(r[1], z).strftime('%H:%M'))
        rows.append((flow, name, wall(now, z).strftime('%d %b %H:%M:%S ') + z, 'ON SCREEN ' + ('no timeline' if not (page.get('screen') or {}).get('rows') else ', '.join(f'{x[1][5:]} {x[3]} {x[0]}' for x in page['screen']['rows']) + ''.join(f' [folded {x[1]}]' for x in page['screen']['folds'] or []))
                     + ' | data ' + ('not read' if doses is None else ', '.join(f'{t(iso(x[5]))} {x[4]}' for x in doses))
                     + ' | planned ' + (', '.join(f"{t(k)} rings {'/'.join(v)}" for k, v in sorted(plan.items())) or 'none')
                     + f" | shown {[t(r[0]) for r in page.get('delivered') or []]} presses waiting {len(page.get('actions') or [])} dialog {page.get('dialog')}"))


def returns():
    """Case D: one line per return to the front."""
    late = tries = fixed = 0
    known = times(step('returns', '0-home') or {})
    for path in sorted(glob.glob(os.path.join(base, 'returns-*-16s.json'))):
        data = json.load(open(path))
        page, want, name = data['page'], data['want'], os.path.basename(path)[8:10]
        end = page.get('quietEnd') if isinstance(page, dict) else None
        events = page['events'] if end else []
        seen = [i for i, e in enumerate(events) if e['what'] == 'visible']
        if not seen or events[seen[-1]]['at'] < end['visibleAt'] - 500:
            line('returns', f'{name} to {want}', None)
            continue
        at = seen[-1]
        came = events[at]
        hidden = [e['at'] for e in events[:at] if e['what'] == 'hidden']
        # A zone change the page saw before it was hidden: the probe's list read may have told the app.
        since = max([0] + [e['at'] for e in events[:at] if e['what'] == 'visible'])
        early = any(e['what'] == 'zone' and hidden and since < e['at'] < hidden[-1] and e['zone'] == want for e in events[:at])
        gap = max([e['ms'] for e in events if e['what'] == 'gap' and hidden and e['at'] >= hidden[-1]] or [0])
        told = [f"{e['what']} +{e['at'] - came['at']} ms {e['zone'].split('/')[1]}"
                + (f" plans {clock(e['slots'], e['at'] / 1000, known)}" if isinstance(e.get('slots'), list) else '')
                for e in events[at + 1:] if e['what'] in ('scheduled', 'zone')]
        # From iOS at the 15 s reading. Never from `quietEnd`: a list read under way
        # at the return makes that snapshot seconds, not 15 s, after it.
        plan = clock(slots(page), page['now'] / 1000, known)
        listed = clock(upcoming(page), page['now'] / 1000, known)
        # That read asks the app for the list, so it may have told it the zone.
        now = step('returns', f'{name}-now') or {}
        early = early or end['at'] - end['visibleAt'] < 14000 or (now.get('readAt') or 0) > came['at'] > (now.get('listAskedAt') or 0)
        # When the app wrote the change down, and who noticed it (newer probe).
        wrote = [round(iso_ms(z[3]) - came['at']) for z in page.get('zoneChanges') or [] if z[2] == want and iso_ms(z[3]) > (hidden or [0])[-1] - 5000]
        if wrote:
            told.append(f'the app wrote the change down at {wrote} ms')
        if 'ticks' in page and wrote:
            told.append(noticed(page, came['at'], wrote[-1], True, came['zone'] != want))
        fixed += came['zone'] != want and plan == want
        tries += 1
        late += came['zone'] != want
        ten = page.get('at10') or {}
        plan10 = clock(ten['slots'], ten['at'] / 1000, known) if ten.get('visibleAt') == end['visibleAt'] else None
        line('returns', f'{name} to {want}: reminders in the new zone 10 s later', None if plan10 is None else plan10 == want, plan10 or '')
        line('returns', f'{name} to {want}: reminders in the new zone 15 s later', None if plan is None else plan == want,
             f"{'LATE, ' if came['zone'] != want else ''}{'the probe itself read the list at the return, ' if early else ''}away {(came['at'] - hidden[-1]) / 1000 if hidden else -1:.1f} s, page stopped {gap / 1000:.1f} s, zone at visible {came['zone']}"
             f"; {'; '.join(told) or 'no schedule'}; at 15 s zone {end['zone']}, reminders {plan}; list read then {listed}")
    line('returns', 'the page had the new zone at visible every time', late == 0 if tries else None, f'{late} late of {tries} returns, reminders right 15 s later in {fixed} of them')


flows = sorted(os.path.basename(p)[:-len('-0-home.json')] for p in glob.glob(os.path.join(base, '*-0-home.json')))
for f in flows:
    try:
        (returns() if f == 'returns' else screen(f) if f.startswith('screen') else moved_clock(f) if f.startswith('clock-') else changed(f) if f.startswith('changed-') else table(f))
    except Exception as e:  # a broken file is one line, the other flows go on
        line(f, f'table failed: {type(e).__name__}: {e}', None)
for r in rows:
    print('ZONE TABLE | ' + ' | '.join(r))
