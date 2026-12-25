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
    line(flow, '5 QA Ring rang', rang, f"{hm(home['ring'].get('at', ring))}, dose of {hm(ring)}")
    # Was Take really pressed? Without the test's own note: a press takes the reminder away.
    pressed, path = bool(seen) and ring not in seen[-1]['delivered'], os.path.join(base, f'{flow}-5-take.json')
    if os.path.exists(path):
        pressed = json.load(open(path))['want'] == 'pressed'
    if flow.endswith('-take') and not pressed:
        line(flow, '6 the dose taken on the reminder is saved', None, 'Take was not pressed; the lines below are the plain opening')
    take = flow.endswith('-take') and pressed
    before = store(flow, '4-restart')
    if take:
        # 5 s after the press; the app waits in the background and was not opened.
        at = datetime.datetime.fromisoformat(json.load(open(path))['ios']['utc'].replace('Z', '+00:00')).timestamp() + 5
        after_take(flow, '5 Take pressed, app not opened', ring, at, store(flow, '5-after-take'), before)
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
        # When the app wrote the change down, and the timer's ticks around it (newer probe).
        wrote = [round(iso_ms(z[3]) - came['at']) for z in page.get('zoneChanges') or [] if z[2] == want and iso_ms(z[3]) > (hidden or [0])[-1] - 5000]
        ticks = [t - came['at'] for t in page.get('ticks') or [] if t > came['at'] - 6000]
        calls = [[c[0] - came['at'], c[1]] for c in page.get('calls') or [] if c[0] > came['at'] - 1000]
        if wrote:
            told.append(f'the app wrote the change down at {wrote} ms')
        if 'ticks' in page:  # who noticed: the timer, if it ran just before and nothing was asked since
            by = next((t for t in reversed(ticks) if wrote and 0 <= wrote[-1] - t <= 300), None)
            asked = [c for c in calls if by is not None and by <= c[0] <= wrote[-1]]
            told.append(f"noticed by {'the timer' if by is not None and not asked else 'something else, or not clear'}, timer {ticks}, app requests {calls}")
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
        returns() if f == 'returns' else table(f)
    except Exception as e:  # a broken file is one line, the other flows go on
        line(f, f'table failed: {type(e).__name__}: {e}', None)
for r in rows:
    print('ZONE TABLE | ' + ' | '.join(r))
