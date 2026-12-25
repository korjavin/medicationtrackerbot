# ---------- zone test of 1.0 (tmp-zone-1.0): Berlin -> New York -> Berlin, no account, UI only
BER, NYC = 'Europe/Berlin', 'America/New_York'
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
    c = {BER: 0, NYC: 0, 'neither': 0}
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
