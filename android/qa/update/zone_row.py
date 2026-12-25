# ---------- zone test of 1.0 (tmp-zone-1.0): Berlin -> New York -> Berlin, no account, UI only
BER, NYC, LON = 'Europe/Berlin', 'America/New_York', 'Europe/London'
PLAN = {'Aspirin': '08:00', 'Zinc': '13:00', 'Cipro': '17:00', 'Doxy': '22:30'}
STEPS, LASTPID, CATAT = [], [''], [0]


def lt(t, z):
    from zoneinfo import ZoneInfo
    return datetime.fromtimestamp(t, ZoneInfo(z))


def setzone(z):
    sh('settings put global auto_time_zone 0; settings put global auto_time 0'); at = len(catlines())
    log('set zone', z, sh(f'cmd alarm set-timezone {z}')); time.sleep(3)
    got = sh('getprop persist.sys.timezone'); check(got == z, 'setup: the phone is in the zone', (got, sh('date')))
    return at


def stored():
    """The reminder rows the app has stored in the phone (root), as [(fire, slot, body)]."""
    x = sh(f'cat /data/user_de/0/{PKG}/shared_prefs/reminders.xml'); r = []
    for e in ET.fromstring(x).iter('string'):
        if e.get('name') == 'rows': r = [(o['fireAtUnix'], o.get('slotUnix'), o['body']) for o in json.loads(e.text)]
    return sorted(r, key=lambda o: o[0])


def follows(rows):
    """Whose clock do the first rings (fire == slot) of the medicines follow?"""
    c = {BER: 0, NYC: 0, LON: 0, 'neither': 0}
    for f, s, b in rows:
        if s != f: continue
        for n_ in PLAN:
            if n_ in b:
                z = [z for z in (BER, NYC) if lt(f, z).strftime('%H:%M') == PLAN[n_]]
                c[z[0] if z else 'neither'] += 1
    return c


def plan(rows, hours=30):
    t = now(); o = []
    for f, s, b in rows:
        if f > t + hours * 3600: continue
        kind = 'first' if s == f else ('repeat of ' + lt(s, 'UTC').strftime('%d %H:%MZ') if s else 'other')
        o.append(f"{lt(f, 'UTC'):%d %H:%MZ} = {lt(f, BER):%d %H:%M} Berlin = {lt(f, NYC):%d %H:%M} New York | {kind} | {b[:70]!r}")
    return o


def rowsnow(what):
    r = stored(); log('PLAN', what, sh('date'), len(r), 'rows, first rings follow', follows(r), '\n    ' + '\n    '.join(plan(r))); return r


def front():
    """As a tap on the app's icon: a living app comes back as it was left."""
    sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
    sh(f'am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n {PKG}/com.example.medtracker.MainActivity', timeout=90)


def timeline():
    nav('Meds'); tap(any='Timeline', scroll=False); time.sleep(1.5)
    ns = nodes(); f = find(ns, any='Later today.*')
    if f:
        tapat(f[0]); time.sleep(1.2)
        if len(texts()) < len(texts(ns)): tapat(f[0]); time.sleep(1.2)  # it was unfolded already


def tl(ns=None): return [t for t in texts(ns) if not t.startswith('#') and t not in ('Med Tracker', 'Meds', 'Settings', 'Primary', 'Today', 'Food', 'Train', 'Health', 'My meds')]


def read(step, zone, rows=None, tab=True):
    """One line of the table: phone zone and time, pid, stored reminders, list as it stands, then the list opened anew."""
    e = {'step': step, 'zone': sh('getprop persist.sys.timezone'), 'phone': sh('date'), 'utc': now(), 'pid': pid(), 'pid_before': LASTPID[0]}
    r = rows if rows is not None else stored(); e['rows'] = r; e['follows'] = follows(r); e['plan'] = plan(r)
    e['alarm'] = alarms()
    ns = nodes(); shot(step + '-as-is'); e['list_as_is'] = tl(ns)
    if tab:
        nav('Today'); time.sleep(1.5); e['today'] = tl(); shot(step + '-today')
        timeline(); e['timeline'] = tl(); shot(step + '-timeline')
    e['follows_after_reading'] = follows(stored())
    new = catlines()[CATAT[0]:]; CATAT[0] += len(new) - 1
    e['app_log'] = [l.strip()[:200] for l in new if 'Notifications' in l and ('schedule items' in l or 'fire posted' in l)]
    e['process_log'] = [l.strip()[:260] for l in new if PKG in l and re.search(r'am_(kill|proc_died|proc_start|crash|anr|freeze|unfreeze)|wm_(create|relaunch|restart|destroy)_', l)]
    LASTPID[0] = e['pid'] or LASTPID[0]; STEPS.append(e)
    json.dump(STEPS, open(f'{OUT}/steps.json', 'w'), indent=1, ensure_ascii=False)
    log('STEP', step, json.dumps({k: v for k, v in e.items() if k != 'rows'}, ensure_ascii=False, indent=1)); return e


def back(step, zone):
    front(); time.sleep(6); r = stored(); time.sleep(6); return read(step, zone, r)


def taketl(name):
    """Take on the Timeline: the page reads a row as one button, Take is at its right end."""
    timeline(); r = [x for x in there(15, any=f'\\d\\d:\\d\\d.*{name}.*Take') if x['c'] != 'WebView']
    if not r: fail(f'{name} has no Take on the Timeline')
    ns = nodes(); r = [x for x in find(ns, any=f'\\d\\d:\\d\\d.*{name}.*Take')] or r
    r = [x for x in r if re.search(r'Due \d+m ago', x['t'] or x['d'])] or r  # an older open dose of the same medicine is not meant
    r.sort(key=lambda x: (x['b'][2] - x['b'][0]) * (x['b'][3] - x['b'][1]))
    log('row to take', r[0]['t'] or r[0]['d'], r[0]['b']); shot(f'before-take-{name}')
    b = r[0]['b']; sh(f'input tap {b[2] - 90} {(b[1] + b[3]) // 2}'); return now()


def mark(step, zone, name):
    before = stored(); t = taketl(name); time.sleep(max(0, 10 - (now() - t))); after = stored()
    f = lambda rs: {(a, b, c) for a, b, c in rs}; w = lambda s: plan(sorted(s, key=lambda o: o[0]))
    log('MARKED', name, 'at', t, 'rows gone', w(f(before) - f(after)), 'rows new', w(f(after) - f(before)))
    e = read(step, zone, after); check(any(name in x and 'Taken' in x for x in e['timeline'] + e['list_as_is']) or name not in ' '.join(e['list_as_is']), f'setup: {name} is marked as taken', e['timeline']); return e


def leave(): sh('input keyevent KEYCODE_HOME'); time.sleep(30); log('in the background, pid', pid(), sh(f"dumpsys activity processes {PKG} | grep -iE 'isFrozen|curProcState' | head -4"))


def ringcheck(step, at, secs=75):
    """App in the background; what rings around the moment `at`?"""
    sh('input keyevent KEYCODE_HOME'); time.sleep(3); t = datetime.strptime(at, '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc).timestamp()
    if now() < t - 45: clock(datetime.fromtimestamp(t - 40, timezone.utc).strftime('%Y-%m-%d %H:%M:%S'))
    elif now() > t: check(False, f'setup: {step} too late for the ring', sh('date'))
    m = len(catlines()); s0 = posted(); time.sleep(3); until(at, secs)
    log('RING', step, sh('date'), 'posted now', [(a, tag, lt(int(tag[2:]), 'UTC').strftime('slot %d %H:%MZ') if re.fullmatch(r's:\d+', tag) else '') for a, tag in enq(m)], 'shade before', s0, 'shade after', posted())
    sh('cmd statusbar expand-notifications'); time.sleep(2); shot(step + '-shade'); collapse()


def fly(z, landing):
    p = pid(); leave(); clock(landing); time.sleep(5); setzone(z); time.sleep(30)
    log('landed, pid before', p, 'after', pid(), sh('date')); check(p and p == pid(), 'the process outlived the flight (Android did not end it)', (p, pid()))
    log('shade on landing', posted()); return p


def row_zone():
    adb('uninstall', PKG); setzone(BER); clock('2026-12-28 20:00:00'); install(OLD); check(version()[0] == '2839', 'setup: the released 1.0', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders()
    for i, (m, hm) in enumerate(PLAN.items()): addmed(m, f'{i + 1}mg', hm)
    # D: control, no change of zone. Monday evening's dose, then Tuesday morning's
    leave(); clock('2026-12-28 21:31:00'); front(); web(); read('D0-berlin-mon', BER); mark('D0-berlin-mon-marked', BER, 'Doxy')
    leave(); clock('2026-12-29 07:01:00'); back('D1-berlin', BER); mark('D2-berlin-marked', BER, 'Aspirin')
    leave(); back('D3-berlin-front-again', BER)
    closeapp(); front(); web(); time.sleep(6); read('D4-berlin-restarted', BER)
    # A: Berlin 09:00 -> New York 11:10 (17:10 Berlin), process alive
    fly(NYC, '2026-12-29 16:10:00'); back('A1-newyork-front', NYC); mark('A2-newyork-marked', NYC, 'Cipro')
    leave(); back('A3-newyork-front-again', NYC)
    # B: the app ended and started again; does Aspirin, taken at 08:00 Berlin, ring at 12:00 New York?
    closeapp(); check(not pid(), 'setup: the app is ended', pid()); front(); web(); time.sleep(6); read('B1-newyork-restarted', NYC)
    ringcheck('B-ring-1200-newyork', '2026-12-29 17:00:00')
    clock('2026-12-29 18:01:00'); front(); web(); time.sleep(6); mark('B2-newyork-marked', NYC, 'Zinc')
    leave(); back('B3-newyork-front-again', NYC)
    # the evening and the next morning in New York, doses taken on time
    ringcheck('NY-ring-2230', '2026-12-30 03:30:00'); front(); web(); time.sleep(6); mark('N1-newyork-evening', NYC, 'Doxy')
    leave(); clock('2026-12-30 13:01:00'); front(); web(); time.sleep(6); mark('N2-newyork-morning', NYC, 'Aspirin')
    # C: New York 08:15 -> Berlin 21:45 (15:45 New York), process alive
    fly(BER, '2026-12-30 20:45:00'); back('C1-berlin-front', BER); mark('C2-berlin-marked', BER, 'Zinc')
    leave(); back('C3-berlin-front-again', BER)
    closeapp(); check(not pid(), 'setup: the app is ended', pid()); front(); web(); time.sleep(6); read('C4-berlin-restarted', BER)
    ringcheck('C-ring-2230-berlin', '2026-12-30 21:30:00'); front(); web(); time.sleep(6); mark('C5-berlin-marked', BER, 'Doxy')
    leave(); back('C6-berlin-front-again', BER)
    log('ALL RINGS', [(lt(a, 'UTC').strftime('%d %H:%M:%SZ'), tag) for a, tag in enq()])




def opened_after_ring(step, zone, at):
    """A reminder rings, the person opens the app from its icon: is the dose there, does the reminder stay?"""
    ringcheck(step + '-ring', at); front(); web(); time.sleep(6)
    log('SHADE', step, 'after opening the app', posted()); e = read(step, zone); collapse(); return e


def row_zone2():
    """Only the open end of row_zone: doses that ring in the new zone before anything was marked there."""
    adb('uninstall', PKG); setzone(BER); clock('2026-12-28 20:00:00'); install(OLD); check(version()[0] == '2839', 'setup: the released 1.0', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders()
    for i, (m, hm) in enumerate(PLAN.items()): addmed(m, f'{i + 1}mg', hm)
    leave(); clock('2026-12-29 07:01:00'); back('S1-berlin', BER); mark('S2-berlin-marked', BER, 'Aspirin')
    # the app stays alive over the flight and is not ended: Zinc rings 13:00 New York
    fly(NYC, '2026-12-29 16:10:00'); back('E1-newyork-front', NYC)
    opened_after_ring('E2-alive-zinc-1300', NYC, '2026-12-29 18:00:00')
    leave(); back('E3-alive-front-again', NYC)
    # ended and started: is Zinc there now? Then Cipro rings 17:00 New York, nothing marked yet
    closeapp(); check(not pid(), 'setup: the app is ended', pid()); front(); web(); time.sleep(6); read('E4-restarted', NYC)
    opened_after_ring('E5-restarted-cipro-1700', NYC, '2026-12-29 22:00:00')
    # Doxy 22:30 New York taken with the button on the reminder
    ringcheck('E6-doxy-2230-ring', '2026-12-30 03:30:00'); shadebtn('Doxy', 'Take'); time.sleep(8); collapse()
    log('SHADE after Take on the reminder', posted()); front(); web(); time.sleep(6); read('E6-doxy-taken-on-reminder', NYC)
    # next morning
    opened_after_ring('E7-aspirin-0800', NYC, '2026-12-30 13:00:00')
    log('ALL RINGS', [(lt(a, 'UTC').strftime('%d %H:%M:%SZ'), tag) for a, tag in enq()])


# ---------- the cured 1.0 (tmp-zone-1.0-cure)
# Expectations come from the person's day, written before the first run, not from what the cured app prints:
#  * one dose of each medicine for each calendar day: never asked twice, never missing;
#  * a dose whose moment came during the flight has been asked for there: it stays open, once, until answered, and is not asked again on the ground;
#  * every later dose rings at its usual hour on the clock of the place where the person is;
#  * eastbound, Wednesday's Cipro (17:00) had not come yet at take-off and 17:00 is past at landing: it must still be asked for once, that evening
#    (the app's written rule keeps the moment it had, 17:00 New York = 23:00 Berlin; another moment would be reported, not called wrong by itself).
# Doses are written 'DD HH:MM Name' on the clock of the zone named beside them.
TAKES = []


def utc(s, z):
    from zoneinfo import ZoneInfo
    from datetime import timedelta  # day 32 is 1 January
    return (datetime.strptime('2026-12-01 ' + s[3:8], '%Y-%m-%d %H:%M') + timedelta(days=int(s[:2]) - 1)).replace(tzinfo=ZoneInfo(z)).timestamp()


def named(b): return next((m for m in PLAN if m in b), b)


def tag(dose, z): return f's:{int(utc(dose, z))}'


def expect(step, e, zone, coming, pending, late=()):
    """coming: every dose of the next 23 h; pending: medicines open in the list, one entry for each open dose; late: open doses whose repeats may still come."""
    t, end = e['utc'], e['utc'] + 23 * 3600
    firsts = sorted((f, named(b)) for f, s, b in e['rows'] if s == f and t < f <= end)
    want = sorted((utc(d, zone), d[9:]) for d in coming if t < utc(d, zone) <= end)
    show = lambda r: [f'{lt(f, zone):%d %H:%M} {m}' for f, m in r]
    check(firsts == want, f'{step}: reminders of the next 23 h at the local hours', f'want {show(want)} got {show(firsts)}')
    okslots = {int(f) for f, _ in want} | {int(utc(d, z)) for d, z in late}
    stray = [x for x in ((f, s, b) for f, s, b in e['rows'] if s != f and t < f <= end) if x[1] not in okslots]
    check(not stray, f'{step}: no repeat of any other dose', plan(stray))
    for part in ('list_as_is', 'timeline'):
        l = e[part]; j = ' | '.join(l)
        check('Times are' not in j, f'{step}: {part} is on the local clock', [x for x in l if 'Times are' in x])
        n_ = re.search(r'ACTIVE(?: · (\d+) PENDING)?', j)
        if n_: check(int(n_[1] or 0) == len(pending), f'{step}: {part} has {len(pending)} open doses {pending}', l)
        head = re.search(r'TODAY · \w+ (\d\d)\.(?:12|01)', j)
        day = head and head[1] == lt(t, zone).strftime('%d')
        if head and part == 'timeline': check(day, f'{step}: {part} stands on the local day', head[0])
        elif head and not day: log('NOTE', step, 'the list left open over midnight still shows', head[0])  # the released 2839 does this too (run 51792870447, E7)
    bad = [x for x in e['timeline'] if re.search(r'Skip Take', x) and not any(m in x for m in pending)]
    check(not bad, f'{step}: nothing else asks for a Take', bad)


def cure_begin():
    """The same start as the uncured flight: Monday evening's Doxy and Tuesday's Aspirin taken in Berlin."""
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); setzone(BER); clock('2026-12-28 20:00:00'); install(OLD)
    check(version()[0] == os.environ['OLD_CODE'], 'setup: the build under test', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders()
    for i, (m, hm) in enumerate(PLAN.items()): addmed(m, f'{i + 1}mg', hm)
    leave(); clock('2026-12-28 21:31:00'); front(); web(); takeapp('S0-berlin-mon', BER, '28 22:30 Doxy')
    leave(); clock('2026-12-29 07:01:00'); front(); web(); time.sleep(6)
    e = takeapp('S1-berlin-tue', BER, '29 08:00 Aspirin'); expect('S1', e, BER, BERLIN, [])


BERLIN = ['29 13:00 Zinc', '29 17:00 Cipro', '29 22:30 Doxy', '30 08:00 Aspirin', '30 13:00 Zinc', '30 17:00 Cipro', '30 22:30 Doxy']
WEST = ['29 22:30 Doxy', '30 08:00 Aspirin', '30 13:00 Zinc', '30 17:00 Cipro', '30 22:30 Doxy', '31 08:00 Aspirin', '31 13:00 Zinc']  # New York
EAST = ['30 22:30 Doxy', '30 23:00 Cipro', '31 08:00 Aspirin', '31 13:00 Zinc', '31 17:00 Cipro', '31 22:30 Doxy']  # Berlin
FLOWN_W = [('29 13:00 Zinc', BER), ('29 17:00 Cipro', BER)]
FLOWN_E = [('30 13:00 Zinc', NYC)]


def takeapp(step, zone, dose, z=None):
    t = now(); e = mark(step, zone, dose[9:]); TAKES.append((utc(dose, z or zone), dose[9:], t, 'app')); return e


def takeshade(dose, z):
    t = now(); shadebtn(dose[9:], 'Take'); TAKES.append((utc(dose, z), dose[9:], t, 'reminder')); time.sleep(8); collapse()
    check(tag(dose, z) not in [a for a, _ in posted()], f'{dose}: Take on the reminder takes it off the shade', posted())


def hear(dose, zone):
    """The dose really rings, once, at its minute, with the app in the background."""
    t = utc(dose, zone); m = len(catlines()); ringcheck('ring-' + dose.replace(' ', '-').replace(':', ''), lt(t, 'UTC').strftime('%Y-%m-%d %H:%M:%S'))
    r = [(a, g) for a, g in enq(m) if re.fullmatch(r's:\d+', g)]
    check([g for a, g in r if t - 5 <= a <= t + 75] == [tag(dose, zone)], f'{dose} {zone} rings at its minute, alone', [(lt(a, zone).strftime('%d %H:%M:%S'), g) for a, g in r])


def silent(what, at, zone, but=()):
    """Nothing rings at that minute, except a repeat of the open doses `but`."""
    t = utc(at, zone); m = len(catlines()); ringcheck(what, lt(t, 'UTC').strftime('%Y-%m-%d %H:%M:%S'))
    r = [(lt(a, zone).strftime('%d %H:%M:%S'), g) for a, g in enq(m) if t - 5 <= a <= t + 75 and re.fullmatch(r's:\d+', g)]
    check(not [g for _, g in r if g not in [tag(d, z) for d, z in but]], f'{at} {zone}: nothing rings but repeats of {list(but)}', r)


def due_after_open(step, zone, dose, coming, pending, late=()):
    """Rang, and the person opens the app: listed as due, the reminder and its repeats stay."""
    front(); web(); time.sleep(6); e = read(step, zone); g = tag(dose, zone); f = int(utc(dose, zone))
    check(g in [a for a, _ in posted()], f'{step}: the reminder stays after the app is opened', posted())
    reps = [x for x in e['rows'] if x[1] == f and x[0] > e['utc']]; check(len(reps) == 4, f'{step}: its 4 repeats stay', plan(reps))
    check(any(re.search(rf'{dose[3:8]}.*{dose[9:]}.*Skip Take', x) for x in e['timeline']), f'{step}: listed as due at {dose[3:8]} with Take', e['timeline'])
    expect(step, e, zone, coming, pending, [(dose, zone), *late]); return e


def restart(): closeapp(); check(not pid(), 'setup: the app is ended', pid()); front(); web(); time.sleep(6)


def ledger(step, rung):
    """The end of the row: each press saved once, for its own dose, at the moment of the press; the set of doses that ever rang."""
    v = backup('end')[0]; got = []
    log('tz part of the backup', json.dumps(v['data'].get('tz')))
    for m in PLAN:
        for i in intakes(v, m)[1]:
            log('saved', m, json.dumps(i))
            if str(i.get('status')).upper() == 'TAKEN': got.append((epoch(i['scheduled_at']), m, epoch(i['taken_at'])))
    f = lambda a, m, b: f"{m} of {lt(a, 'UTC'):%d %H:%MZ} taken {lt(b, 'UTC'):%d %H:%M:%SZ}"
    left = list(got); miss = []
    for a, m, t, how in TAKES:
        hit = next((x for x in left if x[0] == a and x[1] == m and -5 <= x[2] - t <= 90), None)
        if hit: left.remove(hit)
        else: miss.append(f(a, m, t) + ' by ' + how)
    check(not miss and not left, f'{step}: every Take is saved once, at its moment', f'pressed but not saved so: {miss}; saved but not pressed so: {[f(*x) for x in left]}; all: {[f(*x) for x in sorted(got)]}')
    want = {tag(d, z) for d, z in rung}; r = {g for _, g in enq() if re.fullmatch(r's:\d+', g)}; w = lambda s: sorted(lt(int(g[2:]), 'UTC').strftime('%d %H:%MZ') for g in s)
    check(r == want, f'{step}: the doses that rang over the whole row, none missing, none extra', f'missing {w(want - r)} extra {w(r - want)}')
    log('ALL RINGS', [(lt(a, 'UTC').strftime('%d %H:%M:%SZ'), g) for a, g in enq()])


STARTED = [('28 22:30 Doxy', BER), ('29 08:00 Aspirin', BER)]


def row_alive():
    """West, the app never ended: opened after landing, a dose marked, front again; the evening and the next morning heard."""
    cure_begin(); fly(NYC, '2026-12-29 16:10:00')
    e = back('A1-newyork-front', NYC); expect('A1', e, NYC, WEST, ['Zinc', 'Cipro'], FLOWN_W)
    e = takeapp('A2-newyork-marked', NYC, '29 17:00 Cipro', BER); expect('A2', e, NYC, WEST, ['Zinc'], FLOWN_W[:1])
    leave(); e = back('A3-newyork-front-again', NYC); expect('A3', e, NYC, WEST, ['Zinc'], FLOWN_W[:1])
    silent('no-second-zinc', '29 13:00 Zinc', NYC); silent('no-second-cipro', '29 17:00 Cipro', NYC)
    hear('29 22:30 Doxy', NYC); due_after_open('A4-evening-doxy', NYC, '29 22:30 Doxy', WEST, ['Zinc', 'Doxy'])
    e = takeapp('A5-evening-marked', NYC, '29 22:30 Doxy'); expect('A5', e, NYC, WEST, ['Zinc'])
    hear('30 08:00 Aspirin', NYC); due_after_open('A6-morning-aspirin', NYC, '30 08:00 Aspirin', WEST, ['Zinc', 'Aspirin'])
    leave(); takeshade('30 08:00 Aspirin', NYC); front(); time.sleep(8); e = read('A7-morning-taken-on-reminder', NYC); expect('A7', e, NYC, WEST, ['Zinc'])
    ledger('alive', [*STARTED, *FLOWN_W, ('29 22:30 Doxy', NYC), ('30 08:00 Aspirin', NYC)])


def row_restart():
    """West: Zinc and Cipro ring in the air; one answered there and one on the ground before the app is opened; then the app is ended and started."""
    cure_begin(); leave(); hear('29 13:00 Zinc', BER); takeshade('29 13:00 Zinc', BER); hear('29 17:00 Cipro', BER)
    fly(NYC, '2026-12-29 16:10:00'); takeshade('29 17:00 Cipro', BER)
    restart(); e = read('B1-newyork-restarted', NYC); expect('B1', e, NYC, WEST, [])
    silent('no-second-zinc', '29 13:00 Zinc', NYC); front(); web(); time.sleep(6); e = read('B2-newyork-1301', NYC); expect('B2', e, NYC, WEST, [])
    silent('no-second-cipro', '29 17:00 Cipro', NYC)
    hear('29 22:30 Doxy', NYC); due_after_open('B3-evening-doxy', NYC, '29 22:30 Doxy', WEST, ['Doxy'])
    leave(); takeshade('29 22:30 Doxy', NYC); front(); time.sleep(8); e = read('B4-evening-taken-on-reminder', NYC); expect('B4', e, NYC, WEST, [])
    closeapp(); hear('30 08:00 Aspirin', NYC); due_after_open('B5-morning-aspirin', NYC, '30 08:00 Aspirin', WEST, ['Aspirin'])
    e = takeapp('B6-morning-marked', NYC, '30 08:00 Aspirin'); expect('B6', e, NYC, WEST, [])
    ledger('restart', [*STARTED, *FLOWN_W, ('29 22:30 Doxy', NYC), ('30 08:00 Aspirin', NYC)])


def row_return():
    """There and back: the evening, the night and the next day after the landing in Berlin. 28 h 35 min lie between the landings."""
    cure_begin(); fly(NYC, '2026-12-29 16:10:00'); front(); time.sleep(8)
    takeapp('C-west-cipro', NYC, '29 17:00 Cipro', BER); e = takeapp('C-west-zinc', NYC, '29 13:00 Zinc', BER); expect('C-west', e, NYC, WEST, [])
    hear('29 22:30 Doxy', NYC); front(); web(); time.sleep(6); takeapp('C-ny-evening', NYC, '29 22:30 Doxy')
    leave(); hear('30 08:00 Aspirin', NYC); front(); web(); time.sleep(6); e = takeapp('C-ny-morning', NYC, '30 08:00 Aspirin'); expect('C-ny', e, NYC, WEST, [])
    fly(BER, '2026-12-30 20:45:00')
    e = back('C1-berlin-front', BER); expect('C1', e, BER, EAST, ['Zinc'], FLOWN_E)
    e = takeapp('C2-berlin-marked', BER, '30 13:00 Zinc', NYC); expect('C2', e, BER, EAST, [])
    leave(); e = back('C3-berlin-front-again', BER); expect('C3', e, BER, EAST, [])
    hear('30 22:30 Doxy', BER); due_after_open('C4-evening-doxy', BER, '30 22:30 Doxy', EAST, ['Doxy'])
    e = takeapp('C5-evening-marked', BER, '30 22:30 Doxy'); expect('C5', e, BER, EAST, [])
    restart(); hear('30 23:00 Cipro', BER); due_after_open('C6-cipro-of-the-flight-day', BER, '30 23:00 Cipro', EAST, ['Cipro'])
    leave(); takeshade('30 23:00 Cipro', BER); front(); time.sleep(8); e = read('C7-cipro-taken-on-reminder', BER); expect('C7', e, BER, EAST, [])
    hear('31 08:00 Aspirin', BER); due_after_open('C8-morning-aspirin', BER, '31 08:00 Aspirin', EAST, ['Aspirin'])
    e = takeapp('C9-morning-marked', BER, '31 08:00 Aspirin'); expect('C9', e, BER, EAST, [])
    ledger('return', [*STARTED, *FLOWN_W, ('29 22:30 Doxy', NYC), ('30 08:00 Aspirin', NYC), *FLOWN_E, ('30 22:30 Doxy', BER), ('30 23:00 Cipro', BER), ('31 08:00 Aspirin', BER)])


def two_changes(last, clock_at, morning_in_ny, old_dose, coming, then=lambda: []):
    """Webb's two-changes-example.md, a week earlier (28 to 31 December for 4 to 7 January, the same weekdays): one medicine, 08:00 and 20:00,
    Wednesday's 08:00 missed in Berlin. The missed dose is open ONCE, at the moment it was asked for in Berlin."""
    def opens(e, hm):
        l = list(e['timeline'])
        for x in find(any='YESTERDAY.*')[:1]: tapat(x); time.sleep(1.2); l += tl(); shot(e['step'] + '-yesterday')
        got = sorted({m[1] for x in l for m in re.finditer(r'(\d\d:\d\d) ?Alpha[^|]*?Skip Take', x)}); check(got == [hm], f"{e['step']}: the missed dose is open once, at {hm}", (got, l))
    PLAN.clear(); PLAN['Alpha'] = '08:00'
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); setzone(BER); clock('2026-12-28 05:00:00'); install(OLD); check(version()[0] == os.environ['OLD_CODE'], 'setup: the build under test', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders(); addmed('Alpha', '5mg', '08:00', also='20:00'); check(find(any='.*08:00.*20:00.*'), 'setup: the medicine has 08:00 and 20:00', texts())
    for d, u in (('28 08:00', '28 07:05'), ('28 20:00', '28 19:05'), ('29 08:00', '29 07:05'), ('29 20:00', '29 19:05')):
        leave(); clock(f'2026-12-{u}:00'); front(); web(); time.sleep(6); takeapp('T-berlin-' + d.replace(' ', '-').replace(':', ''), BER, d + ' Alpha')
    leave(); clock('2026-12-30 07:05:00'); front(); web(); time.sleep(6); e = read('T1-berlin-missed', BER); expect('T1', e, BER, ['30 20:00 Alpha'], ['Alpha'], [('30 08:00 Alpha', BER)])
    fly(NYC, '2026-12-30 17:00:00'); restart(); e = read('T2-newyork', NYC); expect('T2', e, NYC, ['30 20:00 Alpha', '31 08:00 Alpha'], ['Alpha']); opens(e, '02:00')
    leave(); clock('2026-12-31 01:05:00'); front(); web(); time.sleep(6); takeapp('T3-newyork-evening', NYC, '30 20:00 Alpha')
    if morning_in_ny: leave(); clock('2026-12-31 13:05:00'); front(); web(); time.sleep(6); takeapp('T4-newyork-morning', NYC, '31 08:00 Alpha')
    fly(last, clock_at); restart(); e = read('T5-second-landing', last); expect('T5', e, last, coming, ['Alpha']); opens(e, old_dose); more = then()
    ledger('two changes', [*more, ('28 08:00 Alpha', BER), ('28 20:00 Alpha', BER), ('29 08:00 Alpha', BER), ('29 20:00 Alpha', BER), ('30 08:00 Alpha', BER), ('30 20:00 Alpha', NYC)] + ([('31 08:00 Alpha', NYC)] if morning_in_ny else []))


def answered():
    """Take on the missed dose; after that neither it nor its second line (13:00 London) may ring. Thursday's 08:00 does."""
    old = tag('30 08:00 Alpha', BER)
    if old in [a for a, _ in posted()]: leave(); takeshade('30 08:00 Alpha', BER)
    else:
        log('NOTE the reminder of the missed dose is not on the shade any more: Take in the app'); r = [x for x in find(any='.*07:00.*Alpha.*Take') if x['c'] != 'WebView']
        if not r: fail('the 07:00 dose has no Take')
        b = min(r, key=lambda x: (x['b'][2] - x['b'][0]) * (x['b'][3] - x['b'][1]))['b']; t = now(); sh(f'input tap {b[2] - 90} {(b[1] + b[3]) // 2}'); TAKES.append((utc('30 08:00 Alpha', BER), 'Alpha', t, 'app')); time.sleep(8)
    m = len(catlines()); front(); web(); time.sleep(6); e = read('T6-first-line-taken', LON); log('PENDING after Take on the first line', [x for x in e['timeline'] if 'Skip Take' in x])
    hear('31 08:00 Alpha', LON); silent('second-line-time', '31 13:00 Alpha', LON, [('31 08:00 Alpha', LON)])
    bad = [(lt(a, LON).strftime('%d %H:%M:%S'), g) for a, g in enq(m) if g in (old, tag('30 13:00 Alpha', LON))]
    check(not bad, 'after Take the missed dose does not ring again, under neither of its times', bad); front(); web(); time.sleep(6); return [('31 08:00 Alpha', LON)]


def row_missed(): two_changes(LON, '2026-12-31 06:30:00', False, '07:00', ['31 08:00 Alpha', '31 20:00 Alpha'], answered)  # example 2


def row_straight(): two_changes(BER, '2026-12-31 13:30:00', True, '08:00', ['31 20:00 Alpha', '32 08:00 Alpha'])  # example 1


def row_unopened(ended=False):
    """West, the app not opened after landing. Expected as today: Berlin's moments go on: Doxy 16:30, Aspirin 02:00, Zinc 07:00 New York. Opened the next morning at 08:01."""
    cure_begin()
    if ended: leave(); closeapp(); check(not pid(), 'setup: the app is ended', pid()); clock('2026-12-29 16:10:00'); time.sleep(5); setzone(NYC); time.sleep(30); log('landed, pid', pid())
    else: fly(NYC, '2026-12-29 16:10:00')
    rowsnow('landed, not opened')
    if follows(stored())[NYC]:  # better than expected: the plan moved by itself, so the local hours must ring
        log('UNOPENED: the plan is already in the new zone'); silent('unopened-1300', '29 13:00 Zinc', NYC, FLOWN_W[1:]); silent('unopened-old-doxy', '29 22:30 Doxy', BER)
        hear('29 22:30 Doxy', NYC); silent('unopened-old-aspirin', '30 08:00 Aspirin', BER); hear('30 08:00 Aspirin', NYC); asked = [*FLOWN_W, ('29 22:30 Doxy', NYC), ('30 08:00 Aspirin', NYC)]
        front(); web(); time.sleep(6); expect('U1', read('U1-first-opened', NYC), NYC, WEST, ['Zinc', 'Cipro', 'Doxy', 'Aspirin'], asked); hear('30 13:00 Zinc', NYC)
        due_after_open('U2-zinc', NYC, '30 13:00 Zinc', WEST, ['Zinc', 'Cipro', 'Doxy', 'Aspirin', 'Zinc']); return ledger('not opened', [*STARTED, *asked, ('30 13:00 Zinc', NYC)])
    silent('unopened-1300', '29 13:00 Zinc', NYC, FLOWN_W[1:]); hear('29 22:30 Doxy', BER); silent('unopened-2230', '29 22:30 Doxy', NYC)
    hear('30 08:00 Aspirin', BER); hear('30 13:00 Zinc', BER); rowsnow('still not opened'); silent('unopened-0800', '30 08:00 Aspirin', NYC, [('30 13:00 Zinc', BER)])
    front(); web(); time.sleep(6); e = read('U1-first-opened', NYC)
    # asked for so far, once each: Zinc, Cipro, Doxy of Tuesday, Aspirin and Zinc of Wednesday. So Wednesday's next is Cipro 17:00 New York
    asked = [*FLOWN_W, ('29 22:30 Doxy', BER), ('30 08:00 Aspirin', BER), ('30 13:00 Zinc', BER)]; next_ = [d for d in WEST if d != '30 13:00 Zinc']
    expect('U1', e, NYC, next_, ['Zinc', 'Cipro', 'Doxy', 'Aspirin', 'Zinc'], asked)
    silent('no-second-zinc', '30 13:00 Zinc', NYC, asked); hear('30 17:00 Cipro', NYC)
    due_after_open('U2-cipro', NYC, '30 17:00 Cipro', next_, ['Zinc', 'Cipro', 'Doxy', 'Aspirin', 'Zinc', 'Cipro'])
    ledger('not opened', [*STARTED, *asked, ('30 17:00 Cipro', NYC)])


def row_ended():
    """As unopened, but Android has ended the app before the landing, as on a long flight."""
    row_unopened(True)


def row_control():
    """No change of zone, the same clock jumps: nothing moves."""
    cure_begin(); leave(); clock('2026-12-29 16:10:00'); time.sleep(35)
    e = back('K1-berlin-front', BER); expect('K1', e, BER, BERLIN, ['Zinc', 'Cipro'], FLOWN_W)
    e = takeapp('K2-berlin-marked', BER, '29 17:00 Cipro'); expect('K2', e, BER, BERLIN, ['Zinc'], FLOWN_W[:1])
    restart(); e = read('K3-berlin-restarted', BER); expect('K3', e, BER, BERLIN, ['Zinc'], FLOWN_W[:1])
    hear('29 22:30 Doxy', BER); due_after_open('K4-evening-doxy', BER, '29 22:30 Doxy', BERLIN, ['Zinc', 'Doxy'])
    e = takeapp('K5-evening-marked', BER, '29 22:30 Doxy'); expect('K5', e, BER, BERLIN, ['Zinc'])
    hear('30 08:00 Aspirin', BER); leave(); takeshade('30 08:00 Aspirin', BER); front(); time.sleep(8); e = read('K6-morning', BER); expect('K6', e, BER, BERLIN + ['31 08:00 Aspirin'], ['Zinc'])
    ledger('control', [*STARTED, *FLOWN_W, ('29 22:30 Doxy', BER), ('30 08:00 Aspirin', BER)])


def drawn():
    """Wait until the page is really painted: right after coming to the front the picture is empty (a small PNG) though the texts are there."""
    end = time.time() + 30; size = 0
    while time.time() < end:
        size = len(adb('exec-out', 'screencap', '-p', raw=True))
        if size > 60000 and there(3, any='Meds( \\d+)?', c='Button'): break
        time.sleep(1)
    else: check(False, 'setup: the page is painted within 30 s', size)
    time.sleep(3)


def moved(step, zone, limit, t0):
    """Nothing is touched. Seconds until the plan stored in the phone is in `zone`, and is it the right plan? Zinc, Cipro and Doxy of Tuesday at the local hours, Aspirin (taken) not again."""
    took = None
    while time.time() - t0 < 30:
        rows = stored(); f = follows(rows)
        if f[zone] and not any(v for k, v in f.items() if k != zone): took = round(time.time() - t0, 1); break
        time.sleep(.4)
    check(took is not None and took <= limit, f'{step}: untouched, the stored reminders are in the new zone within {limit} s', f'took {took} s, follow {f}')
    t = now(); got = sorted((a, named(b)) for a, s, b in rows if s == a and t < a < t + 22 * 3600)
    want = [(utc(d, zone), d[9:]) for d in ('29 13:00 Zinc', '29 17:00 Cipro', '29 22:30 Doxy')]
    check(got == want, f'{step}: the next doses are Zinc 13:00, Cipro 17:00, Doxy 22:30 local, Aspirin is not asked again', [f'{lt(a, zone):%d %H:%M} {m}' for a, m in got])
    drawn(); l = tl(); shot(step); check(any('ACTIVE' in x for x in l) and 'PENDING' not in ' '.join(l), f'{step}: the list has nothing pending', l)


def cpu():
    """Processor ticks (1/100 s) used so far by the app and by the web page's own process."""
    o = {}
    for l in sh(f"ps -A -o PID,NAME | grep -E 'sandboxed_process|{PKG}'").splitlines():
        f = l.split()
        if len(f) != 2: continue
        st = sh(f'cat /proc/{f[0]}/stat').rsplit(')', 1)[-1].split()
        if len(st) > 12: o[f[1][-45:] + ' ' + f[0]] = int(st[11]) + int(st[12])
    return o


def quiet(what, secs):
    """What the app does on its own for `secs`: plans written, the file's time, alarms, processor time, freezing."""
    f = f'stat -c %y /data/user_de/0/{PKG}/shared_prefs/reminders.xml'; m = len(catlines()); a, c = sh(f), cpu(); time.sleep(secs); b, d = sh(f), cpu(); new = [l for l in catlines()[m:] if PKG in l or 'Notifications: ' in l]
    log('QUIET', what, secs, 's; reminders file written', a, '->', b, '; plans in the log', sum('schedule items' in l for l in new), '; ticks', {k: d[k] - c.get(k, 0) for k in d},
        '; state', sh(f"dumpsys activity processes {PKG} | grep -iE 'isFrozen|curProcState' | head -4"), '; log lines of ours', len(new), [l.strip()[:180] for l in new[:25]])
    check(a == b, f'{what}: the reminders are not written again while nothing happens', (a, b))


def row_late():
    """The phone's zone changes while the app lives; the person touches nothing. The plan is read from the phone's own state."""
    cure_begin()
    leave(); setzone(NYC); t = time.time(); front(); moved('L1-back-from-background', NYC, 10, t)
    leave(); t = time.time(); sh(f'cmd alarm set-timezone {BER}; am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n {PKG}/com.example.medtracker.MainActivity'); moved('L2-back-at-the-same-moment', BER, 10, t)
    time.sleep(20); t = time.time(); sh(f'cmd alarm set-timezone {NYC}'); moved('L3-lying-open-in-front', NYC, 8, t)
    time.sleep(10); quiet('open in front', 60)
    sh('input keyevent KEYCODE_HOME'); time.sleep(20); quiet('in the background', 240); front(); time.sleep(10)
    t = time.time(); sh(f'cmd alarm set-timezone {BER}'); moved('L4-open-again-after-minutes-in-the-background', BER, 8, t)
    sh('input keyevent KEYCODE_HOME'); time.sleep(180); sh(f'cmd alarm set-timezone {NYC}'); time.sleep(15); rowsnow('zone changed in the background, app not opened'); t = time.time(); front(); moved('L5-back-after-minutes', NYC, 10, t)
    e = read('L6-list', NYC); expect('L6', e, NYC, ['29 13:00 Zinc', '29 17:00 Cipro', *WEST], [])
    ledger('late', STARTED)


def row_added():
    """Medicines added in the evening after their time that day (Cipro 17:00, added about 21:00 on Monday), every dose taken. Zone changes 8 and 16 hours apart,
    the list read properly after each and again before the next. Monday's Cipro was never due: nothing is pending at any time, and it never rings."""
    cure_begin(); york = ['29 13:00 Zinc', '29 17:00 Cipro', *WEST]
    # Tuesday's Zinc: 13:00 New York had not come at the way back, 13:00 Berlin is past: asked for once, at 13:00 New York = 19:00 Berlin
    home = ['29 17:00 Cipro', '29 19:00 Zinc', '29 22:30 Doxy', *BERLIN[3:]]
    def look(step, z, coming): time.sleep(10); drawn(); e = read(step, z); expect(step, e, z, coming, []); log('PENDING', step, [x for x in e['timeline'] if 'Skip Take' in x])
    leave(); setzone(NYC); front(); look('N1-one-change', NYC, york)
    leave(); clock('2026-12-29 15:25:00'); front(); look('N2-one-change-8-h-later', NYC, york)
    leave(); setzone(BER); front(); look('N3-two-changes', BER, home)
    for d, u in (('29 17:00 Cipro', '29 16:01'), ('29 19:00 Zinc', '29 18:01'), ('29 22:30 Doxy', '29 21:31'), ('30 08:00 Aspirin', '30 07:01')):
        leave(); clock(f'2026-12-{u}:00'); front(); web(); time.sleep(6); takeapp('N4-' + d[9:], BER, d)
    look('N5-two-changes-next-morning', BER, BERLIN)
    leave(); setzone(NYC); front(); look('N6-three-changes', NYC, [d for d in WEST if d != '30 08:00 Aspirin'])
    ledger('added', [*STARTED, ('29 17:00 Cipro', BER), ('29 19:00 Zinc', BER), ('29 22:30 Doxy', BER), ('30 08:00 Aspirin', BER)])


def open_doses(l):
    """{(day of month, 'HH:MM')} of the rows that ask for a Take, by the day they stand under."""
    day, o = None, set()
    for x in l:
        h = re.match(r'(?:TODAY · |YESTERDAY · )?[A-Z]{3} (\d\d)\.(\d\d)', x)
        if h: day = datetime(2027 if h[2] == '01' else 2026, int(h[2]), int(h[1])); continue
        m = re.match(r'(\d\d:\d\d) ?Alpha.*Skip Take', x)
        if m and day:
            ago = 1 if 'Yesterday' in x else int((re.search(r'(\d+) days ago', x) or [0, 0])[1])
            o.add((datetime.fromtimestamp(day.timestamp() - ago * 86400).day, m[1]))
    return o


def row_changed():
    """Webb's changed medicine (topic med-m7ts, 25 Dec 18:25). Berlin, 20:00 daily, taken up to 5 January; 6 January 08:30 changed to 08:00 and 20:00; 13:00 New York the phone
    goes to New York, app in memory. Then Take on reminders only. Day 32 is 1 January. The two old doses at 02:00 are the known limit; anything beyond them is red."""
    PLAN.clear(); PLAN['Alpha'] = '20:00'; known = {(5, '02:00'), (6, '02:00')}; taken = [f'{d} 20:00 Alpha' for d in range(32, 37)]
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); setzone(BER); clock('2027-01-01 18:30:00'); install(OLD); check(version()[0] == os.environ['OLD_CODE'], 'setup: the build under test', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders(); addmed('Alpha', '5mg', '20:00')
    for d in taken: leave(); clock(f'2027-01-0{int(d[:2]) - 31} 19:05:00'); front(); web(); time.sleep(6); takeapp(f'C0-berlin-{int(d[:2]) - 31}-jan', BER, d)
    leave(); clock('2027-01-06 07:30:00'); front(); web(); time.sleep(6)
    nav('Meds'); tap(any='My meds', scroll=False); tap(any='Alpha.*', which=0, scroll=False); wait(15, any='(?i:edit medication)'); secondtime('08:00'); shot('changed-form'); tap(id='med-modal-save-btn', scroll=False, after=2.5)
    l = texts(); shot('changed-my-meds'); check(any(re.search('08:00.*20:00|20:00.*08:00', x) for x in l), 'setup: the medicine has 08:00 and 20:00 now', l)
    time.sleep(6); e = read('C1-berlin-changed', BER); expect('C1', e, BER, ['37 20:00 Alpha', '38 08:00 Alpha'], [])
    fly(NYC, '2027-01-06 18:00:00'); m = len(catlines()); coming = ['37 20:00 Alpha', '38 08:00 Alpha', '38 20:00 Alpha', '39 08:00 Alpha']

    def look(step, took=()):
        """Opened as from the icon, only read: exactly the two old doses ask for a Take."""
        front(); web(); time.sleep(8); drawn(); e = read(step, NYC); expect(step, e, NYC, coming, ['Alpha', 'Alpha']); got = open_doses(e['timeline'])
        for w in (r'\+\d+ more pending', 'YESTERDAY.*'):
            if got != known and (r := find(any=w)): tapat(r[0]); time.sleep(1.2); l = tl(); got |= open_doses(l); shot(step + '-unfolded'); log('UNFOLDED', l)
        check(got == known, f'{step}: asked for are the two doses of the known limit, 5 and 6 January 02:00, and nothing else', (sorted(got), e['timeline']))
        for x in took: check(any(re.search(rf'{x}.*Alpha.*Taken {x[:4]}', y) for y in e['timeline']), f'{step}: the dose of {x} is listed as taken', e['timeline'])

    def takes(dose):
        hear(dose, NYC); takeshade(dose, NYC); check(not [x for x in posted() if x[1] and re.search('(?i)not (logged|saved)', x[1])], f'{dose}: Take is not refused', posted())

    look('C2-newyork-1300')
    silent('C3-1400', '37 14:00 Alpha', NYC); look('C3-newyork-1400'); leave()
    takes('37 20:00 Alpha'); look('C4-newyork-2000', ['20:00'])
    silent('C5-0200', '38 02:00 Alpha', NYC); look('C5-newyork-0200'); leave()
    takes('38 08:00 Alpha'); look('C6-newyork-0800', ['08:00'])
    r = [(lt(a, NYC).strftime('%d %H:%M'), g) for a, g in enq(m)]
    check(r == [('06 20:00', tag('37 20:00 Alpha', NYC)), ('07 08:00', tag('38 08:00 Alpha', NYC))], 'since the landing only 20:00 and 08:00 rang, once each', r)
    ledger('changed', [*((d, BER) for d in taken), ('37 20:00 Alpha', NYC), ('38 08:00 Alpha', NYC)])


def row_border():
    """Limit 3: Madrid -> Lisbon -> Madrid within the hour, the 08:00 dose missed at home and open before the first change. Expected (Webb's test bench, 25 Dec 18:44):
    open once in Lisbon at 07:00; back in Madrid it waits until 09:00 Madrid (08:00 Lisbon), rings then once, Take is saved once, nothing else rings."""
    MAD, LIS = 'Europe/Madrid', 'Europe/Lisbon'; PLAN.clear(); PLAN['Alpha'] = '08:00'
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); setzone(MAD); clock('2026-12-29 05:00:00'); install(OLD); check(version()[0] == os.environ['OLD_CODE'], 'setup: the build under test', version()); CATAT[0] = len(catlines()) - 1
    front(); firstrun(); allow_reminders(); addmed('Alpha', '5mg', '08:00', also='20:00'); check(find(any='.*08:00.*20:00.*'), 'setup: the medicine has 08:00 and 20:00', texts())
    for d, u in (('29 08:00', '07:05'), ('29 20:00', '19:05')): leave(); clock(f'2026-12-29 {u}:00'); front(); web(); time.sleep(6); takeapp('B0-madrid-' + d[3:5], MAD, d + ' Alpha')
    old = ('30 08:00 Alpha', MAD); hear(*old); due_after_open('B1-madrid-missed', MAD, old[0], ['30 20:00 Alpha', '31 08:00 Alpha'], ['Alpha']); m = len(catlines())

    def look(step, z, coming, pending, late, opened, row):
        front(); web(); time.sleep(8); drawn(); e = read(step, z); log('SHADE', step, posted()); log('PENDING', step, [x for x in e['timeline'] if 'Take' in x])
        expect(step, e, z, coming, pending, late); got = open_doses(e['timeline']); check(got == opened, f'{step}: asked for now: {sorted(opened)}', (sorted(got), e['timeline']))
        check(len(re.findall(row, ' '.join(e['timeline']))) == 1, f'{step}: the missed dose is in the list, once ({row})', e['timeline'])

    fly(LIS, '2026-12-30 07:10:00'); look('B2-lisbon', LIS, ['30 20:00 Alpha', '31 08:00 Alpha'], ['Alpha'], [old], {(30, '07:00')}, r'07:00 ?Alpha 5mg(?! Taken)')
    fly(MAD, '2026-12-30 07:20:00'); look('B3-madrid-again', MAD, ['30 09:00 Alpha', '30 20:00 Alpha', '31 08:00 Alpha'], [], [], set(), r'0[89]:00 ?Alpha 5mg(?! Taken)')
    leave(); ringcheck('B4-0900', '2026-12-30 08:00:00'); r = [(a, g) for a, g in enq(m) if re.fullmatch(r's:\d+', g)]
    show = [(lt(a, MAD).strftime('%d %H:%M:%S'), lt(int(g[2:]), MAD).strftime('dose of %H:%M')) for a, g in r]
    check(len(r) == 1 and lt(r[0][0], MAD).strftime('%H:%M') == '09:00', 'from the first change on: one ring, at 09:00 Madrid', show)
    if not r: fail('the missed dose has not come back at 09:00')
    dose = f"30 {lt(int(r[-1][1][2:]), MAD):%H:%M} Alpha"; takeshade(dose, MAD); check(not [x for x in posted() if x[1] and re.search('(?i)not (logged|saved)', x[1])], f'{dose}: Take is not refused', posted())
    look('B5-taken', MAD, ['30 20:00 Alpha', '31 08:00 Alpha'], [], [], set(), r'\d\d:\d\d ?Alpha 5mg Taken 09:0')
    silent('B6-1000', '30 10:00 Alpha', MAD); hear('30 20:00 Alpha', MAD); front(); web(); time.sleep(6); read('B7-evening', MAD)
    ledger('border', [('29 08:00 Alpha', MAD), ('29 20:00 Alpha', MAD), old, (dose, MAD), ('30 20:00 Alpha', MAD)])
