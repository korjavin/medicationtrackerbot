"""THROWAWAY: update test of two finished release APKs, driven through the UI only (uiautomator dump + input).
Root is used for the clock and for reading. Usage: up.py <old.apk> <new.apk> <out> <row,row,...>"""
import gzip, json, os, re, subprocess, sys, threading, time, traceback
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

OLD, NEW, OUT, ROWS = sys.argv[1:5]
PKG = os.environ['PKG']
os.makedirs(OUT, exist_ok=True)
LOG = open(f'{OUT}/run.log', 'a')
CATLOG = f'{OUT}/logcat-all.txt'
results, n = [], [0]
ROW = ['-']
OLD2040 = os.environ['OLD_CODE'] == '2040'  # 2040 stores a course's end as the START of its last day (known limit med-69lj); 1.0 the whole day
CAT = ['run']  # 'hold' while the phone restarts, 'fresh': read the log from its start


def log(*a):
    s = f"[{datetime.now().strftime('%H:%M:%S')} {ROW[0]}] " + ' '.join(str(x) for x in a)
    print(s, flush=True); LOG.write(s + '\n'); LOG.flush()


def adb(*a, timeout=120, check=False, raw=False):
    p = subprocess.run(['adb', *a], capture_output=True, timeout=timeout)
    if check and p.returncode: raise RuntimeError(f'adb {a}: {p.stdout.decode()} {p.stderr.decode()}')
    return p.stdout if raw else p.stdout.decode(errors='replace').strip()


def sh(c, **k): return adb('shell', c, **k)


class Red(Exception): pass


def check(ok, what, detail=''):
    results.append({'row': ROW[0], 'ok': bool(ok), 'what': what, 'detail': str(detail)[:1500]})
    log('PASS' if ok else 'RED ', what, detail)
    return ok


# ---------- screen
def nodes():
    for i in range(12):
        try:
            sh('rm -f /sdcard/ui.xml'); sh('uiautomator dump /sdcard/ui.xml', timeout=40)
            x = adb('exec-out', 'cat', '/sdcard/ui.xml', raw=True).decode(errors='replace')
            r = []
            for e in ET.fromstring(x).iter('node'):
                b = [int(v) for v in re.findall(r'-?\d+', e.get('bounds'))]
                r.append({'t': e.get('text', ''), 'd': e.get('content-desc', ''), 'id': e.get('resource-id', ''),
                          'c': e.get('class', '').split('.')[-1], 'b': b, 'on': e.get('checked') == 'true',
                          'click': e.get('clickable') == 'true', 'pkg': e.get('package'), 'en': e.get('enabled') == 'true', 'h': e.get('hint', '')})
            w = [x for x in r if x['id'] == 'android:id/aerr_wait']
            if w and i < 11:  # the emulator's own launcher hangs at times and its dialog covers us; a hang of OUR app stays red
                t = [x['t'] for x in r if x['id'] == 'android:id/alertTitle']; log('SYSTEM DIALOG', t)
                if any('Med Tracker' in y for y in t): check(False, 'our app hangs', t); raise Red('our app hangs')
                tapat(w[0]); time.sleep(3); continue
            return r
        except Exception as ex:
            if i == 11 or isinstance(ex, Red): raise
            time.sleep(1)


def vis(x): return x['b'][2] - x['b'][0] > 4 and x['b'][3] - x['b'][1] > 4


def match(x, t=None, d=None, id=None, c=None, any=None):
    f = lambda p, v: bool(re.fullmatch(p, v.strip(), re.S))
    return ((t is None or f(t, x['t'])) and (d is None or f(d, x['d'])) and (id is None or x['id'] == id or x['id'].endswith('/' + id))
            and (c is None or f(c, x['c'])) and (any is None or f(any, x['t']) or f(any, x['d'])))


# API 35's WebView gives no HTML ids: the same controls by their words. ('t', words) or ('f', label before the field, class).
BYTEXT = {
    'settings-local-lock-toggle': ('f', 'App lock', 'Switch|CheckBox|ToggleButton'), 'local-notify-enable': ('t', 'Allow notifications'),
    'med-name': ('f', 'NAME', 'EditText'), 'med-dosage': ('f', 'DOSE', 'EditText'), 'add-time-btn': ('t', 'Add time'), 'med-end-date-btn': ('t', 'END .*'),
    'med-track-inventory': ('f', 'Track stock', 'Switch|CheckBox|ToggleButton'), 'med-inventory-count': ('f', 'Decrease', 'EditText'), 'med-modal-save-btn': ('t', 'Save'),
    'add-bp-btn': ('t', 'Log blood pressure'), 'bp-systolic': ('f', 'SYSTOLIC', 'EditText'), 'bp-diastolic': ('f', 'DIASTOLIC', 'EditText'), 'bp-modal-save-btn': ('t', 'Log'),
    'add-weight-btn': ('t', 'Log weight'), 'weight-value': ('f', 'WEIGHT', 'EditText'), 'weight-modal-save-btn': ('t', 'Log'),
    'add-food-inline-btn': ('t', 'Add food'), 'food-add-manual-btn': ('t', 'Enter manually'), 'food-name': ('f', 'NAME', 'EditText'), 'food-weight': ('f', 'AMOUNT', 'EditText'),
    'food-carbs': ('f', 'CARBS', 'EditText'), 'food-calories': ('f', 'TOTAL CALORIES', 'EditText'), 'food-modal-save-btn': ('t', 'Save'),
    'workout-session-addstep-search': ('f', '.*(What’s next|EXERCISE).*', 'EditText'), 'workout-session-finish-btn': ('t', 'Finish'),
    'importexport-export-btn': ('t', 'Save a backup'), 'importexport-export-confirm': ('t', 'Export( without encryption)?'), 'importexport-ready-save': ('t', 'Save to device'),
    'importexport-import-btn': ('t', 'Replace my data with this backup')}


def find(ns=None, **s):
    ns = ns or nodes()
    r = [x for x in ns if vis(x) and match(x, **s)]
    alt = BYTEXT.get(s.get('id'))
    if r or not alt or any(x['id'] == 'app' for x in ns): return r
    if alt[0] == 't': return [x for x in ns if vis(x) and match(x, any='(?i:' + alt[1] + ')')][-1:]
    at = [i for i, x in enumerate(ns) if match(x, any='(?i:' + alt[1] + ')') and not re.fullmatch(alt[2], x['c'])]
    for i in reversed(at):
        for x in ns[i + 1:]:
            if re.fullmatch(alt[2], x['c']): return [x] if vis(x) else []
    return []


def shot(name):
    n[0] += 1
    with open(f'{OUT}/{ROW[0]}-{n[0]:03d}-{name}.png', 'wb') as f: f.write(adb('exec-out', 'screencap', '-p', raw=True))


def texts(ns=None): return [(x['t'] or x['d']) + (f"#{x['id']}" if x['id'] else '') for x in (ns or nodes()) if vis(x) and (x['t'] or x['d'] or x['id'])]


def fail(what):
    ns = nodes(); shot('FAIL'); log('SCREEN', json.dumps([f"{x['c']}:{x['t'] or x['d']}#{x['id']}~{x['h']}{x['b']}" for x in ns if vis(x)], ensure_ascii=False)); raise Red(what)


def wait(timeout=20, **s):
    end = time.time() + timeout
    while True:
        r = find(**s)
        if r: return r
        if time.time() > end: fail(f'not on screen after {timeout}s: {s}')
        time.sleep(.5)


def there(timeout=3, **s):
    end = time.time() + timeout
    while True:
        r = find(**s)
        if r: return r
        if time.time() > end: return []


def tapat(x): sh(f"input tap {(x['b'][0] + x['b'][2]) // 2} {(x['b'][1] + x['b'][3]) // 2}")


H = 2400


def free(r, ns):
    """Not under the bottom nav: WebView 124 reports the page's buttons there too, and a tap would hit the nav. A sheet comes after the nav."""
    at = [i for i, x in enumerate(ns) if match(x, any='Primary') and vis(x)]
    return [x for x in r if not at or (x['b'][1] + x['b'][3]) // 2 < ns[at[-1]]['b'][1] - 10 or any(x is y for y in ns[at[-1]:])]


def tap(which=-1, timeout=40, after=1.0, scroll=True, **s):
    """The last match = the one on top (sheets come last in the document)."""
    end = time.time() + timeout; k = 0
    while True:
        ns = nodes(); r = [x for x in free(find(ns, **s), ns) if x['b'][1] >= 60 and x['b'][3] <= H - 60 and x['b'][3] - x['b'][1] > 20]
        if r:
            # still at the same place: a closing keyboard moves the page under the tap
            again = [x for x in find(**s) if x['b'] == r[which]['b']]
            if again: tapat(r[which]); time.sleep(after); return r[which]
            continue
        if time.time() > end: fail(f'cannot tap {s}')
        k += 1
        if scroll and k > 2: sh(f"input swipe 540 {1700 if k % 16 < 8 else 900} 540 {900 if k % 16 < 8 else 1700} 400"); time.sleep(.7)
        else: time.sleep(.7)


def nudge(): sh('input swipe 540 1500 540 1300 300'); time.sleep(.7); sh('input swipe 540 1300 540 1500 300'); time.sleep(1.5)


def ime(): return 'mInputShown=true' in sh('dumpsys input_method')


def noime():
    if ime(): sh('input keyevent KEYCODE_BACK'); time.sleep(1)


def fill(value, **s):
    tap(scroll=False, timeout=25, **s)
    for _ in range(3):
        sh('input keyevent KEYCODE_MOVE_END; input keyevent ' + ' '.join(['KEYCODE_DEL'] * 12))
        sh(f"input text '{value.replace(' ', '%s')}'"); time.sleep(.8)
        r = find(**s)
        if r and re.fullmatch(re.escape(value) + r'(, .*)?', r[-1]['t']): break
        log('field shows', [x['t'] for x in r], 'wanted', value)
    else: fail(f'could not type {value} in {s}')
    noime()


# ---------- phone
def now(): return int(sh('date +%s'))


def clock(s):
    t = int(datetime.strptime(s, '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc).timestamp())
    sh('settings put global auto_time 0'); sh(f'date @{t}'); time.sleep(2)
    log('clock', sh('date'))


def until(s, extra=0):
    t = int(datetime.strptime(s, '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc).timestamp()) + extra
    while now() < t: time.sleep(3)


def pid(): return sh(f'pidof {PKG}')


def start():
    sh(f'am start -W -n {PKG}/com.example.medtracker.MainActivity', timeout=90)


def version(): return re.search(r'versionCode=(\d+).*?versionName=(\S+)', sh(f'dumpsys package {PKG}'), re.S).groups()


def install(apk, *f):
    r = adb('install', *f, apk, timeout=400); log('install', f, r, 'version', version(), 'at', sh('date'))
    if 'Success' not in r: raise Red(f'install failed: {r}')


def posted():
    """[(tag, text)] of our notifications in the shade."""
    out = []
    for rec in sh('dumpsys notification --noredact').split('NotificationRecord(')[1:]:
        if f'pkg={PKG}' not in rec.split('\n')[0]: continue
        tag = re.search(r'tag=(\S+)', rec); tx = re.search(r'android\.text=\w+ \((.*?)\)\n', rec, re.S)
        if tag and tag[1] == 'ranker_group': continue
        if (tag and tag[1], tx and tx[1]) not in out: out.append((tag and tag[1], tx and tx[1]))
    return out


def catlines(): return open(CATLOG, errors='replace').read().split('\n')


def enq(since_line=0):
    """Every post of ours, from the events log: [(epoch, tag)]."""
    r = []
    for l in catlines()[since_line:]:
        m = re.search(r'^\s*(\d+\.\d+).*notification_enqueue: \[(\d+),(\d+),([^,]+),([^,]+),([^,]*),', l)
        if m and m[4] == PKG and m[6] != 'ranker_group': r.append((float(m[1]), m[6]))
    return sorted(set(r))


def alarms(): return [datetime.fromtimestamp(int(x) / 1000, timezone.utc).strftime('%d %H:%M:%S') for x in re.findall(r'Alarm\{[^\n]*origWhen (\d+)[^\n]*' + re.escape(PKG) + r'\}', sh('dumpsys alarm'))]


def waitring(name, by, timeout=150):
    end = time.time() + timeout
    while time.time() < end:
        for tag, tx in posted():
            if tx and name in tx: log('RINGS', name, tag, tx, sh('date')); return tag
        time.sleep(2)
    check(False, f'reminder {name} due {by} rings', f'NOT RUNG. shade={posted()} alarms={alarms()} now={sh("date")}')
    raise Red(f'{name} did not ring')


def shadebtn(name, label, locked=False):
    """Press a button on the reminder that names `name`, in the shade."""
    if not locked: sh('cmd statusbar expand-notifications'); time.sleep(2)
    for i in range(8):
        ns = nodes()
        card = find(ns, t=f'.*{name}.*')
        btn = [b for b in find(ns, any=label) if card and b['b'][1] >= card[0]['b'][1]]
        btn.sort(key=lambda b: b['b'][1])
        if btn:
            shot(f'shade-{name}'); tapat(btn[0]); time.sleep(1.5); return
        exp = [e for e in find(ns, d='Expand.*') if not card or abs(e['b'][1] - card[0]['b'][1]) < 260]
        if exp: tapat(exp[0])
        elif card: sh(f"input swipe 400 {card[0]['b'][1]} 400 {card[0]['b'][3] + 500} 300")
        time.sleep(1.5)
    fail(f'no {label} button on {name}')


def collapse(): sh('cmd statusbar collapse'); time.sleep(1)


# ---------- app
def web(timeout=60):
    """The app's own page is up: bottom nav shown, no start/loss screen."""
    end = time.time() + timeout
    while time.time() < end:
        ns = nodes()
        if find(ns, any='Today( \\d+)?', c='Button') and find(ns, any='Meds( \\d+)?', c='Button'): return ns
        time.sleep(1)
    fail('app page did not come up')


def take(name):
    """The Take button of the dose's card on Today: the page reads the whole card as one button, so by place."""
    nav('Today'); r = there(20, any=f'{name}.*(take sheet).*')
    if not r: fail(f'{name} is not up on Today')
    b = r[0]['b']; sh(f'input tap {b[2] - 120} {(b[1] + b[3]) // 2}'); time.sleep(3)
    ns = nodes(); log('after Take', name, texts(ns)); shot(f'taken-{name}')
    if find(ns, any=f'{name}.*(take sheet).*'): fail(f'{name} still asks for a Take')


def nav(tab): tap(which=-1, t=None, any=tab + '( \\d+)?', c='Button', scroll=False); time.sleep(.7)


def firstrun():
    if not there(40, any='What do you want to track\\?') and not pid():
        log('OUR PROCESS IS GONE', [l[:260] for l in catlines() if re.search(r'am_(kill|proc_died|crash|anr).*' + re.escape(PKG), l)][-4:]); start()  # Android restarts Play services after boot and takes us along
    wait(90, any='What do you want to track\\?'); shot('first-run'); log('first run', texts())
    tap(any='Continue')
    for _ in range(20):
        ns = nodes()
        nn = find(ns, any='Not now')
        if nn: log('sheet', texts(ns)); shot('not-now'); tapat(nn[-1]); time.sleep(1.5); continue
        if not find(ns, any='Continue') and find(ns, any='Meds( \\d+)?'): return
        time.sleep(1)
    fail('first run did not end')


def settings():
    if not there(1, any='App lock|Reminders & notifications.*|Units & body.*'): nav('Today'); tap(any='Settings', scroll=False)
    wait(15, any='Reminders & notifications.*')


def home_settings():
    nav('Today')


def allow_reminders():
    settings(); tap(any='Reminders & notifications.*'); time.sleep(1); log('reminders page', texts())
    if find(id='local-notify-enable'): tap(id='local-notify-enable', after=2)
    for _ in range(10):
        ns = nodes()
        a = find(ns, id='permission_allow_button')
        sw = [x for x in find(ns, c='Switch') if x['pkg'] and 'settings' in x['pkg']]
        if a: tapat(a[0]); time.sleep(2); continue
        if sw or (find(ns, t='Alarms & reminders|Allow setting alarms and reminders') and ns[0]['pkg'] == 'com.android.settings'):
            log('alarm grant page', texts(ns)); shot('alarm-grant')
            if not (sw and sw[0]['on']): tapat((sw or find(ns, t='Allow setting alarms.*'))[0]); time.sleep(1.5)
            sh('input keyevent KEYCODE_BACK'); time.sleep(2); continue
        break
    log('after allow', texts()); shot('reminders-on')
    tap(any='Detailed.*'); time.sleep(1); shot('detailed')
    sh('input keyevent KEYCODE_BACK'); time.sleep(1.5)
    r = sh(f'dumpsys package {PKG} | grep "POST_NOTIFICATIONS: granted"') + ' ' + sh(f'cmd appops get {PKG} SCHEDULE_EXACT_ALARM')
    check('granted=true' in r and 'allow' in r, 'reminders allowed through the app and Android screens', r)


def picktime(hm):
    h, m = hm.split(':')
    wait(15, id='button1')
    t = there(2, any='.*text input mode.*')
    if t: tapat(t[0]); time.sleep(1)
    log('time picker', texts())
    fill(str(int(h)), id='input_hour'); fill(m, id='input_minute')
    shot('time'); tap(id='button1', scroll=False)


def pickdate(day):
    wait(15, id='button1'); d = datetime.strptime(day, '%Y-%m-%d'); log('date picker', texts()); shot('date')
    tap(any=f"{d.day:02d} {d:%B %Y}|{d.day} {d:%B %Y}|{d:%B} {d.day}, {d.year}", scroll=False); tap(id='button1', scroll=False)


def addmed(name, dose, hm, end=None, stock=None, also=None):
    nav('Meds'); tap(any='My meds', scroll=False); tap(any='Add medication', which=0)
    fill(name, id='med-name'); fill(dose, id='med-dosage')
    for _ in range(3):
        tap(any='Daily')
        if there(3, id='add-time-btn'): break
    dosetime(hm)
    if also: secondtime(also)
    if end: tap(id='med-end-date-btn'); pickdate(end)
    if stock:
        tap(id='med-track-inventory') if find(id='med-track-inventory') else tap(any='Track stock.*')
        if not there(3, id='med-inventory-count'): nudge(); log('stock row after a nudge', bool(find(id='med-inventory-count')))
        fill(stock, id='med-inventory-count')
    shot(f'med-{name}'); log('form', texts())
    tap(id='med-modal-save-btn', scroll=False, after=2.5)
    ns = nodes(); log('my meds', texts(ns)); shot('my-meds')
    if not find(ns, any=f'.*{name}.*') or find(ns, id='med-name'): tap(any='OK', timeout=2); fail(f'{name} not saved')


def secondtime(hm):
    """Add time, then the new row. WebView 124 leaves both out of its accessibility tree: by place under Daily."""
    low = lambda: wait(5, any='Daily')[0]['b'][3]
    if find(id='add-time-btn'): tap(id='add-time-btn', scroll=False)
    else: sh(f'input tap 200 {low() + 238}')
    time.sleep(1.5); rm = sorted(find(any='Remove time'), key=lambda x: x['b'][1]); shot('second-time')
    y = (rm[-1]['b'][1] + rm[-1]['b'][3]) // 2 if len(rm) > 1 else low() + 293
    sh(f'input tap 400 {y}'); time.sleep(1); picktime(hm)


def dosetime(hm):
    r = find(any="Dose time.*")
    if not r:  # the picker field: left of "Remove time"
        rm = find(any='Remove time')
        if rm: y = (rm[0]['b'][1] + rm[0]['b'][3]) // 2
        else:  # WebView 124 leaves the row out of its accessibility tree; it is on screen right under Daily
            nudge(); rm = find(any='Remove time'); log('time row after a nudge', bool(rm)); y = wait(5, any='Daily')[0]['b'][3] + 105
        sh(f'input tap 400 {y}'); time.sleep(1)
    else: tapat(r[-1]); time.sleep(1)
    picktime(hm)


def bp(s, d):
    nav('Health'); tap(any='BP', scroll=False); tap(id='add-bp-btn'); fill(s, id='bp-systolic'); fill(d, id='bp-diastolic')
    tap(id='bp-modal-save-btn', after=2); wait(10, any=f'.*{s}.*'); shot('bp')


def weight(v):
    nav('Health'); tap(any='Weight', scroll=False); tap(id='add-weight-btn'); fill(v, id='weight-value')
    tap(id='weight-modal-save-btn', after=2); shot('weight')


def food(name, g, carbs, kcal):
    nav('Food'); tap(id='add-food-inline-btn'); tap(id='food-add-manual-btn')
    fill(name, id='food-name'); fill(g, id='food-weight'); fill(carbs, id='food-carbs'); fill(kcal, id='food-calories')
    tap(id='food-modal-save-btn', after=2); wait(10, any=f'.*{name}.*'); shot('food')


def workout():
    nav('Train'); tap(any='Start empty workout'); fill('archer push', id='workout-session-addstep-search')
    tap(any='archer push up.*'); 
    for _ in range(5): tap(any='\\+1', scroll=False, after=.4)
    tap(any='Complete set'); shot('workout'); tap(id='workout-session-finish-btn'); tap(any='Finish', scroll=False, after=2.5)
    log('after workout', texts()); shot('workout-done')
    if there(1, any='Done|Close'): tap(any='Done|Close', scroll=False)


def pin():
    r = wait(25, c='EditText'); log('credential', r[0]['pkg'])
    if r[0]['pkg'] == PKG: fail('credential field is not the system one')
    sh('input text 1234'); sh('input keyevent KEYCODE_ENTER'); time.sleep(2.5)


SDK = ['']


def lock_on():
    log('pin', sh('locksettings set-pin 1234')); time.sleep(1)
    sh(f'am force-stop {PKG}'); start(); web(); settings()
    log('settings', texts()); tap(any='App lock.*', c='Switch|CheckBox|ToggleButton|View') if find(any='App lock', c='Switch|CheckBox|ToggleButton') else tap(id='settings-local-lock-toggle')
    pin(); r = wait(10, id='settings-local-lock-toggle'); shot('lock-on')
    if SDK[0] == '35': check(True, 'app lock switched on (WebView 124 tells no switch state here: see the screenshot and the PIN prompt later)', r[-1])
    else: check(r[-1]['on'], 'app lock is on', r[-1])


def opened(locked, must=False):
    """Start the app as a person; with the lock, answer it."""
    if not locked: sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard'); time.sleep(1)  # a long wait turns the screen off
    start()
    if locked:
        asked = there(8, c='EditText')
        if must: check(asked, 'the app lock still asks after the update')
        if asked: pin()
    return web()


BEFORE = []


def backup(tag, locked=False):
    """Settings → Backup → Save to device → read the saved file. (counts, vault)"""
    before = set(sh('ls /sdcard/Download').split('\n'))
    settings(); s = [x['t'] or x['d'] for x in find(any='.*\\d+ records.*')]; log('settings says', s)
    tap(any='Sync & backup.*'); tap(id='importexport-export-btn'); tap(id='importexport-export-confirm'); tap(any='Confirm', scroll=False)
    tap(id='importexport-ready-save', timeout=90, scroll=False, after=3)
    tap(t='SAVE|Save', timeout=30, scroll=False, after=4)
    if locked and there(3, c='EditText'): pin()
    new = [f for f in set(sh('ls /sdcard/Download').split('\n')) - before if f]
    if len(new) != 1: fail(f'backup file not saved: {new}')
    raw = adb('exec-out', 'cat', f"/sdcard/Download/{new[0]}", raw=True)
    open(f'{OUT}/{ROW[0]}-{tag}.json.gz', 'wb').write(raw)
    v = json.loads(gzip.decompress(raw)); shot('backup-' + tag)
    if tag == 'before': open('/tmp/old-backup.json.gz', 'wb').write(raw); BEFORE[:] = [new[0], v]
    for _ in range(4):
        if not there(1, id='importexport-export-btn') and there(1, any='Meds( \\d+)?', c='Button'): break  # WebView 113 lists the nav under the open page too
        sh('input keyevent KEYCODE_BACK'); time.sleep(1.2)
    log(tag, new[0], len(raw), 'counts', json.dumps(counts(v)))
    return v, s, new[0]


def counts(v):
    o = {}
    def w(p, x):
        if isinstance(x, list): o[p] = len(x)
        elif isinstance(x, dict):
            for k, y in x.items(): w(f'{p}.{k}' if p else k, y)
    w('', v['data']); return o


def flat(x, p=''):
    if isinstance(x, dict): return {k2: v2 for k, v in x.items() for k2, v2 in flat(v, f'{p}.{k}').items()}
    if isinstance(x, list): return {k2: v2 for i, v in enumerate(x) for k2, v2 in flat(v, f'{p}[{i}]').items()}
    return {p: x}


def diff(a, b):
    a, b = flat(a['data']), flat(b['data'])
    return [f'{k}: {a.get(k, "<none>")!r} -> {b.get(k, "<none>")!r}' for k in sorted(set(a) | set(b)) if a.get(k, '<none>') != b.get(k, '<none>')]


OKDIFF = [r"\.record_id: '<none>' -> ", r'^\.protection\.last_backup_at: ', r"^\.(app|build|generated|exported)"]


def compare(a, b, what, added=None, fields=()):
    """added: exactly how many entries came on purpose, per kind. fields: regexes of further value changes made on purpose.
    New rows of an `added` kind may show; everything else that differs is red."""
    added = added or {}; ca, cb = counts(a), counts(b)
    d = {k: (ca.get(k, 0), cb.get(k, 0)) for k in sorted(set(ca) | set(cb)) if cb.get(k, 0) != ca.get(k, 0) + added.get(k, 0)}
    check(not d, f'{what}: number of entries of every kind (on purpose added: {added})', f'differs: {d}; total {sum(ca.values())} -> {sum(cb.values())}; before {ca}')
    al = diff(a, b); new = [rf'^\.{re.escape(k)}\[{n}\]\.' for k, m in added.items() for n in range(ca.get(k, 0), ca.get(k, 0) + m)]
    bad = [x for x in al if not any(re.search(r, x) for r in [*OKDIFF, *new, *fields])]
    check(not bad, f'{what}: field by field, nothing else changed', f'unexpected {bad}; {len(al)} differences in all')
    log('ALL DIFFERENCES', what, json.dumps(al, ensure_ascii=False, indent=0))


def seed(lock):
    """The old build, used by hand over two days."""
    adb('uninstall', PKG); sh('locksettings clear --old 1234'); sh('rm -rf /sdcard/Download/*')
    clock('2026-12-20 09:00:00'); install(OLD); start(); firstrun(); shot('today')
    allow_reminders()
    addmed('Cipro', '500mg', '09:45', end='2026-12-22')
    take('Cipro')
    bp('128', '82')
    for f, a in ((weight, ('81.2',)), (food, ('Oatmeal', '200', '54', '300')), (workout, ())):
        try: f(*a)
        except Red as e:  # these kinds are then missing from this row's before/after; the rest still counts
            log('NOT ENTERED', f.__name__, e); check(False, f'by hand in the old build: {f.__name__} (left out of this row)', e); sh(f'am force-stop {PKG}'); start(); web()
    clock('2026-12-25 09:35:00'); sh(f'am force-stop {PKG}'); start(); web(); shot('day2')
    addmed('Aspirin', '100mg', '10:02', stock='30')
    addmed('Zinc', '5mg', '10:03'); addmed('Magnesium', '200mg', '10:30', stock='20'); addmed('Doxy', '100mg', '21:00', end='2026-12-25')
    bp('131', '85')
    if lock: lock_on()
    nav('Today'); log('today', texts()); shot('today-before')
    clock('2026-12-25 10:01:30'); opened(lock)
    ring = waitring('Zinc', '10:03')
    shadebtn('Zinc', 'Snooze 30 min'); collapse(); t = sh('date')
    time.sleep(2); check(not [x for x in posted() if x[1] and 'Zinc' in x[1]], 'snoozed dose left the shade', t)
    if [x for x in posted() if x[1] and 'Aspirin' in x[1]]: log('Aspirin rang too')
    ns = web() if not lock else nodes()
    nav('Today'); log('today', texts()); shot('today-2')
    nav('Meds'); tap(any='Timeline', scroll=False); log('timeline', texts()); shot('timeline')
    return ring


def takeaspirin(): take('Aspirin')


def noloss():
    ns = nodes(); tx = ' | '.join(texts(ns)); shot('opened')
    bad = re.search(r'(?i)(records? (are|is) (gone|lost|missing)|could not (open|read)|lost|start over|restore your|damaged|What do you want to track)', tx)
    check(not bad, 'no loss / first-run screen after the update', bad and bad[0]); log('screen', tx)


def appinfo():
    sh(f'am start -a android.settings.APPLICATION_DETAILS_SETTINGS -d package:{PKG}'); time.sleep(3); r = []
    for _ in range(6):
        r = find(any='[Vv]ersion.*')
        if r: break
        sh('input swipe 540 1800 540 600 300'); time.sleep(1)
    shot('app-info'); check(r and re.search(r'\b1\.1\b', r[0]['t']), 'app info shows 1.1',[x['t'] for x in r]); sh('input keyevent KEYCODE_HOME')


def intakes(v, name):
    m = [x for x in v['data']['medications']['items'] if x.get('name') == name]
    ids = {str(y) for x in m for k, y in x.items() if k in ('id', 'record_id', 'rid')}
    return m, [i for i in v['data']['medications'].get('intakes', []) if ids & {str(y) for y in i.values() if isinstance(y, (str, int))}]


def update_unopened(lock, idle=False, screenoff=False):
    seed(lock); takeaspirin()
    v1, s1, f1 = backup('before', lock)
    log('alarms old', alarms()); sh('input keyevent KEYCODE_HOME'); time.sleep(2)
    clock('2026-12-25 10:28:00')
    if screenoff or idle: sh('input keyevent KEYCODE_SLEEP'); time.sleep(2)
    mark = len(catlines()); install(NEW, '-r'); log('alarms right after the update', alarms())
    if idle:
        sh('dumpsys battery unplug'); log('idle', sh('dumpsys deviceidle force-idle'), sh('dumpsys deviceidle get deep'))
    log('wakefulness', sh('dumpsys power | grep mWakefulness='))
    waitring('Magnesium', '10:30 (updated, not opened)')
    check(True, 'reminder rings after the update without opening the app', sh('date') + (' idle=' + sh('dumpsys deviceidle get deep') if idle else ''))
    acts = [l for l in catlines()[mark:] if 'wm_create_activity' in l and PKG in l]
    check(not acts, 'the app was not opened between update and ring', acts[:2])
    if idle: sh('dumpsys deviceidle unforce'); sh('dumpsys battery reset')
    if idle or screenoff: sh('input keyevent KEYCODE_WAKEUP'); time.sleep(2); shot('lockscreen')
    if lock:
        shadebtn('Magnesium', 'Take', locked=True); shot('take-asks'); pin()
    else:
        if idle: sh('wm dismiss-keyguard'); time.sleep(1)
        shadebtn('Magnesium', 'Take')
    collapse(); time.sleep(2)
    check(not [x for x in posted() if x[1] and 'Magnesium' in x[1]], 'Take on the reminder clears it', posted())
    if idle or screenoff: sh('input keyevent KEYCODE_SLEEP')
    waitring('Zinc', 'snoozed, about 10:33', 420); check(True, 'the snoozed dose came back after the update, app not opened', sh('date'))
    shot('snooze-back'); es = enq(mark); per = {t: sum(1 for x in es if x[1] == t) for t in {x[1] for x in es}}
    check(all(c == 1 for c in per.values()) and len(per) == 2, 'each reminder rang exactly once', per)
    if idle or screenoff: sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard'); time.sleep(2)
    if lock and there(3, c='EditText'): pin()
    return v1, s1, f1, mark


def after_open(v1, lock, mark):
    opened(lock, must=lock); noloss(); time.sleep(3)
    nav('Today'); log('today', texts()); shot('today-after'); nav('Meds'); tap(any='Timeline', scroll=False); log('timeline', texts()); shot('timeline-after')
    tap(any='My meds', scroll=False); log('my meds', texts()); shot('mymeds-after')
    v2, s2, _ = backup('after', lock)
    compare(v1, v2, 'old build before vs new build after', added={'medications.intakes': 1}, fields=[r'^\.medications\.items\[\d+\]\.inventory_count: 20 -> 19$'])
    m, i = intakes(v2, 'Magnesium'); log('Magnesium', json.dumps(m), json.dumps(i))
    tk = [x for x in i if str(x.get('status', '')).upper() == 'TAKEN' or x.get('taken_at')]
    check(len(tk) == 1, 'Take on the reminder counts exactly once', json.dumps(i)); check('19' in json.dumps([m]) , 'stock 20 -> 19 once', json.dumps(m))
    m, i = intakes(v2, 'Aspirin'); log('Aspirin', json.dumps(m), json.dumps(i))
    return v2


def row_plain():
    v1, s1, f1, mark = update_unopened(False); after_open(v1, False, mark); appinfo()
    sh(f'am force-stop {PKG}'); opened(False); noloss()
    v3, _, _ = backup('again'); compare(v1, v3, 'after a force-stop and second start', added={'medications.intakes': 1}, fields=[r'^\.medications\.items\[\d+\]\.inventory_count: 20 -> 19$'])


def slot(hm): return 's:%d' % datetime.strptime('2026-12-25 ' + hm, '%Y-%m-%d %H:%M').replace(tzinfo=timezone.utc).timestamp()


def ringtext(name): return next((x for _, x in posted() if x and name in x), '')


def limit(quiet, what, detail):
    """Not green: med-69lj, a course saved by the old build ends at the START of its last day until it is saved again."""
    check(True, ('KNOWN LIMIT confirmed: ' if quiet else 'known limit does NOT show: ') + what, detail)


def row_evening(): row_lastday(False)


def row_lastday(morning=True):
    """Courses ending today. In the old build without any clock jump; then the same evening after the update."""
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); clock('2026-12-25 09:25:00' if morning else '2026-12-25 20:10:00'); install(OLD); start(); firstrun(); allow_reminders()
    if morning: addmed('Doxy', '1mg', '10:10', end='2026-12-25'); addmed('Keflex', '1mg', '10:12', end='2026-12-26'); addmed('Zithro', '1mg', '10:14')
    addmed('Amoxil', '1mg', '21:00', end='2026-12-25'); addmed('Bactrim', '1mg', '21:00')
    addmed('Cefdin', '1mg', '21:02', end='2026-12-26'); addmed('Penicil', '1mg', '21:10', end='2026-12-25')
    if morning: oldrings()
    clock('2026-12-25 20:48:00'); opened(False); v1, _, _ = backup('before'); sh('input keyevent KEYCODE_HOME')
    install(NEW, '-r'); opened(False); noloss(); v2, _, _ = backup('after'); compare(v1, v2, 'courses, old vs new build')
    e = lambda v: {m['name']: m.get('end_date') for m in v['data']['medications']['items']}
    log('END DATES before', e(v1), 'after', e(v2)); check(e(v1) == e(v2), 'end dates are the same bytes before and after the update', e(v2))
    nav('Meds'); tap(any='My meds', scroll=False); tap(any='Penicil'); time.sleep(1.5); log('edit form', texts()); shot('edit-form'); tap(id='med-modal-save-btn', scroll=False, after=3)
    log('after Save', texts()); shot('edit-saved'); v3, _, _ = backup('resaved'); log('END DATES after Save without a change', e(v3), json.dumps(diff(v2, v3)))
    check((e(v3)['Penicil'] != e(v2)['Penicil']) == OLD2040, 'open and Save: the whole last day is stored (new from 2040, unchanged from 1.0)', f"{e(v2)['Penicil']} -> {e(v3)['Penicil']}")
    sh('input keyevent KEYCODE_HOME')
    if now() > int(slot('20:59')[2:]) + 40: raise Red('too late for the 21:00 control')
    mark = len(catlines()); log('alarms new', alarms())
    waitring('Bactrim', '21:00, no end date, after the update', 900); check(True, 'after the update: no end date, 21:00 rings'); a = ringtext('Bactrim'); shot('ring-2100')
    if OLD2040: limit('Amoxil' not in a, 'after the update, course not saved again: ending today, 21:00, is not in the reminder', a)
    else: check('Amoxil' in a, 'after the update, a course of 1.0 ending today, not saved again, is in the 21:00 reminder', a)
    waitring('Cefdin', '21:02, ends tomorrow, after the update', 400); check(True, 'after the update: a course ending tomorrow rings today', ringtext('Cefdin'))
    waitring('Penicil', '21:10, ends today, saved again in 1.0', 900); time.sleep(20); es = [x[1] for x in enq(mark)]
    check(es.count(slot('21:10')) == 1, 'after open + Save the course ending today rings today, once', es); shot('ring-2110')
    check(all(es.count(slot(h)) == 1 for h in ('21:00', '21:02')), '21:00 and 21:02 rang once each', es)
    if OLD2040: check(not [x for _, x in posted() if x and 'Amoxil' in x], 'nothing late for the course not saved again', posted())


def oldrings():
    if now() > int(slot('10:09')[2:]): raise Red('entry took too long for the 10:10 control')
    sh('input keyevent KEYCODE_HOME'); mark = len(catlines()); log('alarms old', alarms())
    waitring('Keflex', '10:12, ends tomorrow, old build', 2400); waitring('Zithro', '10:14, no end, old build', 400); time.sleep(5)
    t = [x[1] for x in enq(mark)]; log('old build rang', t)
    check(all(t.count(slot(h)) == 1 for h in ('10:12', '10:14')), 'old build: 10:12 and 10:14 are in the log, once each', t)
    if not OLD2040: check(t.count(slot('10:10')) == 1, '1.0 without an update: a course ending today rings today (10:10), once', t)
    else: limit(slot('10:10') not in t, 'old build without an update, no clock jump: a course ending today does not ring today (10:10)', f'posted {t}; tomorrow-end 10:12 and no-end 10:14 rang')


def row_morning():
    adb('uninstall', PKG); clock('2026-12-25 09:48:00'); install(OLD); start(); firstrun(); allow_reminders()
    addmed('Doxy', '1mg', '10:10', end='2026-12-25'); addmed('Keflex', '1mg', '10:12', end='2026-12-26'); addmed('Zithro', '1mg', '10:14'); oldrings()


def row_seed(): seed(False); takeaspirin(); backup('before')


def row_fresh():
    adb('uninstall', PKG); clock('2026-12-25 09:00:00'); mark = len(catlines()); install(NEW); start(); firstrun(); shot('today'); allow_reminders()
    addmed('Iron', '14mg', '09:20'); bp('121', '79'); sh('input keyevent KEYCODE_HOME'); clock('2026-12-25 09:19:00')
    waitring('Iron', '09:20'); check(True, 'fresh install: reminder rings'); shadebtn('Iron', 'Take'); collapse()
    es = enq(mark); check(len(es) == 1, 'fresh install: rang once', es)
    sh(f'am force-stop {PKG}'); opened(False); noloss(); v, _, _ = backup('fresh')
    m, i = intakes(v, 'Iron'); check(len([x for x in i if x.get('taken_at')]) == 1, 'fresh install: Take counted once', json.dumps(i))
    check(counts(v).get('bp.readings') == 1, 'fresh install: entry kept after a restart', counts(v))


def row_oldfile():
    """The old build's backup file (of an earlier row, else made here) in a fresh install of the new build."""
    if not BEFORE: row_seed()
    f1, v1 = BEFORE; adb('uninstall', PKG); clock('2026-12-25 11:00:00'); install(NEW); start(); firstrun()
    adb('push', '/tmp/old-backup.json.gz', f'/sdcard/Download/{f1}')
    settings(); tap(any='Sync & backup.*'); tap(any='Choose', after=3); log('picker', texts()); shot('picker')
    if not there(3, any=re.escape(f1)): log('open Downloads'); tap(any='Show roots', scroll=False); tap(any='Downloads', scroll=False)
    tap(any=re.escape(f1), after=3); shot('chosen'); tap(id='importexport-import-btn', after=2); log('confirm', texts()); shot('replace')
    if there(4, c='EditText'): tap(c='EditText', scroll=False); sh('input text REPLACE'); noime(); tap(any='Replace', scroll=False, after=6)
    else: log('an empty phone is not asked to type REPLACE')
    web(); shot('restored'); time.sleep(3)
    if there(1, any='OK'): tap(any='OK', scroll=False)
    # docs/vault-format.md, record_id: an import keeps it on intakes and restocks only, these kinds get a new one
    v, _, _ = backup('restored'); compare(v1, v, 'backup file of the old build opened in the new build', fields=(r'^\.(bp\.readings|weight\.logs|food\.logs|workouts\.exercise_logs)\[\d+\]\.record_id: ',))


def row_lock(): v1, _, _, mark = update_unopened(True, screenoff=True); after_open(v1, True, mark)


def row_idle(): v1, _, _, mark = update_unopened(False, idle=True); after_open(v1, False, mark)


def ringtake(v1, extra):
    clock('2026-12-25 10:29:00'); mark = len(catlines()); waitring('Magnesium', '10:30'); shadebtn('Magnesium', 'Take'); collapse()
    waitring('Zinc', 'snoozed, about 10:33', 420); es = enq(mark); per = {t: sum(1 for x in es if x[1] == t) for t in {x[1] for x in es}}
    check(all(c == 1 for c in per.values()), 'each reminder rang exactly once', per); return mark


def row_forcestop():
    seed(False); takeaspirin(); v1, _, _ = backup('before'); sh('input keyevent KEYCODE_HOME'); clock('2026-12-25 10:20:00')
    install(NEW, '-r'); sh(f'am force-stop {PKG}'); log('stopped', pid()); opened(False); noloss()
    v0, _, _ = backup('first-start'); compare(v1, v0, 'after update + force-stop + start'); sh('input keyevent KEYCODE_HOME')
    mark = ringtake(v1, None); after_open(v1, False, mark)


def row_running():
    seed(False); takeaspirin(); v1, _, _ = backup('before'); clock('2026-12-25 10:20:00')
    nav('Health'); tap(any='BP', scroll=False); tap(id='add-bp-btn'); fill('117', id='bp-systolic'); fill('77', id='bp-diastolic'); tap(id='bp-modal-save-btn', after=.2)
    p = pid(); install(NEW, '-r'); log('pid before', p, 'after', pid()); shot('after-update'); opened(False); noloss()
    v0, _, _ = backup('first-start'); compare(v1, v0, 'update while running (one BP added in between)', added={'bp.readings': 1})
    check(counts(v0)['bp.readings'] == counts(v1)['bp.readings'] + 1, 'the entry saved right before the update is there once')
    sh('input keyevent KEYCODE_HOME'); ringtake(v1, None); opened(False); noloss()


def readlock(when, secs=(0,)):
    for w in secs:
        time.sleep(w); r = find(id='settings-local-lock-toggle'); log('SWITCH', when, f'+{w}s', r[-1]['on'] if r else 'not on screen', r[-1:]); shot('switch-' + re.sub(r'\W+', '-', when))


def row_switch():
    """What does accessibility say about the App lock switch: just after, later, page reopened, app restarted; old build, updated, 1.0."""
    adb('uninstall', PKG); install(OLD); start(); firstrun(); log('pin', sh('locksettings set-pin 1234')); sh(f'am force-stop {PKG}'); start(); web(); settings()
    readlock('old, before'); tap(id='settings-local-lock-toggle'); pin(); readlock('old, switched on', (0, 3, 8, 20))
    nav('Today'); settings(); readlock('old, settings reopened', (0, 5)); sh(f'am force-stop {PKG}'); opened(True); settings(); readlock('old, app restarted', (0, 5))
    install(NEW, '-r'); opened(True, True); settings(); readlock('1.0 after the update', (0, 5))
    tap(id='settings-local-lock-toggle'); there(5, c='EditText') and pin(); readlock('1.0, switched off', (0, 5))
    tap(id='settings-local-lock-toggle'); pin(); readlock('1.0, switched on', (0, 3, 8, 20))
    nav('Today'); settings(); readlock('1.0, settings reopened', (0, 5)); sh(f'am force-stop {PKG}'); opened(True); settings(); readlock('1.0, app restarted', (0, 5))


def row_boxes():
    """Is any checked box reported as checked? Raw accessibility lines, off and on."""
    def raw(when):
        sh('rm -f /sdcard/ui.xml'); sh('uiautomator dump /sdcard/ui.xml', timeout=40); x = adb('exec-out', 'cat', '/sdcard/ui.xml', raw=True).decode(errors='replace')
        open(f'{OUT}/boxes-{when}.xml', 'w').write(x); shot('boxes-' + when)
        for l in re.findall(r'<node [^>]*(?:CheckBox|ToggleButton|Switch|checkable="true")[^>]*>', x): log('BOX', when, l)
    adb('uninstall', PKG); install(NEW); start(); time.sleep(12); raw('firstrun-off'); tap(any='Medications.*'); time.sleep(2); raw('firstrun-on')
    sh(f'am force-stop {PKG}'); start(); firstrun(); nav('Meds'); tap(any='Add medication'); time.sleep(2)
    tap(id='med-track-inventory'); time.sleep(3); raw('stock-tapped'); tap(id='med-track-inventory'); time.sleep(3); raw('stock-tapped-again')


def closeapp():
    """As the system ends it (a force-stop would drop the alarms and the shade)."""
    sh('input keyevent KEYCODE_HOME'); time.sleep(3); sh(f'am kill {PKG}'); time.sleep(1); log('app closed, pid', pid())


def alerts(since, tag): return sum(1 for l in catlines()[since:] if 'notification_alert' in l and PKG in l and f'|{tag}|' in l)


def epoch(s): return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def med(v, name):
    """(times taken, stock) of the medicine in a backup."""
    m, i = intakes(v, name); log(name, json.dumps(m), json.dumps(i))
    return [epoch(x['taken_at']) for x in i if str(x.get('status', '')).upper() == 'TAKEN'], m[0].get('inventory_count') if m else None


def views(mark): return [l for l in catlines()[mark:] if 'wm_create_activity' in l and PKG in l]


def row_open():
    """Open reminders in the shade at the moment of the update; doses taken in the old build before it, in the app and on the reminder."""
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); clock('2026-12-25 09:30:00'); install(OLD); start(); firstrun(); allow_reminders()
    addmed('Biotin', '5mg', '10:02', stock='20'); addmed('Zinc', '5mg', '10:03', stock='20'); addmed('Aspirin', '100mg', '10:04'); addmed('Folate', '5mg', '10:05'); addmed('Doxy', '100mg', '10:40')
    sh('input keyevent KEYCODE_HOME'); clock('2026-12-25 10:01:30')
    # The app is opened before the open ones ring: 1.0 forgets a rung reminder at the next start (known limit of med-7o4h, shown by 51760070922).
    waitring('Biotin', '10:02'); opened(False); take('Biotin'); tb = now(); closeapp()
    for name, hm in (('Zinc', '10:03'), ('Aspirin', '10:04'), ('Folate', '10:05')): waitring(name, hm)
    shadebtn('Zinc', 'Take'); tz = now(); collapse(); time.sleep(3)
    had = sorted(t for t, _ in posted()); log('SHADE before', posted())
    sh('cmd statusbar expand-notifications'); time.sleep(2); shot('shade-before'); collapse()
    check(had == [slot('10:04'), slot('10:05')], 'before the update: the two open reminders are in the shade, not the two doses taken', had)
    mark = len(catlines()); install(NEW, '-r'); time.sleep(30)
    has = sorted(t for t, _ in posted()); log('SHADE after', posted())
    sh('cmd statusbar expand-notifications'); time.sleep(2); shot('shade-after'); collapse()
    if OLD2040: log('from 2040')
    check(has == had, 'after the update, app not opened: the same open reminders are back, no taken one', f'{had} -> {has}')
    check(not views(mark), 'the app was not opened', views(mark)[:2])
    es = [t for _, t in enq(mark)]; check(sorted(es) == had, 'each put back once', es)
    check(not [t for t in had if alerts(mark, t)], 'put back without a sound', {t: alerts(mark, t) for t in had})
    clock('2026-12-25 10:39:30'); waitring('Doxy', '10:40'); check(alerts(mark, slot('10:40')) == 1, 'a later dose rings after the update, once', alerts(mark, slot('10:40')))
    closeapp(); clock('2026-12-25 11:01:30'); until('2026-12-25 11:08:00'); es = [t for _, t in enq(mark)]; log('POSTS up to 11:08', es, 'alarms', alarms())
    check(not [t for t in es if t in (slot('10:02'), slot('10:03'))], 'the two doses taken in the old build never ring again (over their hourly repeat)', es)
    shot('after-an-hour'); opened(False); noloss(); time.sleep(4); nav('Today'); log('today', texts()); shot('today-after')
    v, _, _ = backup('after'); t, s = med(v, 'Biotin'); check(len(t) == 1 and abs(t[0] - tb) < 90 and s == 19, 'taken in the app before the update: one record, stock down by one', (t, tb, s))
    t, s = med(v, 'Zinc'); check(len(t) == 1 and abs(t[0] - tz) < 90 and s == 19, 'taken on the reminder before the update: one record at the time of the tap, stock down by one', (t, tz, s))
    check(not med(v, 'Aspirin')[0] and not med(v, 'Folate')[0], 'the open doses are still open')
    # A second update (1.1 over itself), the app opened since the reminders rang: from 1.1 on they must come back.
    closeapp(); had2 = sorted(t for t, _ in posted()); m2 = len(catlines()); install(NEW, '-r'); time.sleep(30); has2 = sorted(t for t, _ in posted()); sh('cmd statusbar expand-notifications'); time.sleep(2); shot('shade-second-update'); collapse()
    check(had2 == has2 == [slot('10:04'), slot('10:05'), slot('10:40')], 'second update, app opened before it without a Take: the three open reminders are back', f'{had2} -> {has2}')
    check(not [t for t in had2 if alerts(m2, t)], 'second update: without a sound')
    shadebtn('Aspirin', 'Take'); collapse(); time.sleep(3); check(slot('10:04') not in [t for t, _ in posted()], 'an open one taken in 1.1 leaves the shade', posted())
    check(not [t for _, t in enq(mark) if t in (slot('10:02'), slot('10:03'))], 'still nothing for the taken ones after the app was opened')


def home():
    collapse(); sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; input keyevent KEYCODE_HOME'); time.sleep(2.5)


def wd(name, want=None, timeout=30, gone=None):
    """All words on the widget on the launcher's own home screen, after up to `timeout` s for `want` to come or `gone` to go."""
    home(); end = time.time() + timeout
    while True:
        ns = [x for x in nodes() if vis(x) and ':id/wd_' in x['id']]
        s = ' | '.join(x['t'] + (f" [{x['d']}]" if x['d'] else '') for x in ns if x['t'] or x['d'])
        if s and (not want or re.search(want, s)) and not (gone and re.search(gone, s)) or time.time() > end: break
        time.sleep(1)
    shot('widget-' + name); log('WIDGET', name, sh('date +%d.%H:%M:%S'), s or 'NOT ON THE HOME SCREEN'); return s


def press(label): tapat(wait(10, d=label + '.*')[0]); t = now(); time.sleep(1.5); return t


def picker():
    """Long press on the home screen, Widgets, Med Tracker: the box of the Today preview, wholly on screen."""
    w = []
    for y in (1100, 800, 1400, 1100):
        home(); sh(f'input swipe 540 {y} 540 {y} 1800'); time.sleep(2); w = find(any='Widgets')
        if w: break
    if not w: fail('no Widgets in the launcher menu')
    shot('launcher-menu'); tapat(w[-1]); time.sleep(5)
    for _ in range(25):
        a = find(any='Med Tracker.*')
        if a: tapat(a[-1]); time.sleep(4); break
        sh('input swipe 540 1900 540 1100 500'); time.sleep(1.2)
    else: fail('Med Tracker is not in the widget picker')
    for _ in range(8):
        p = find(id='widget_preview_container')
        if p and p[-1]['b'][3] < H - 150: shot('picker-open'); log('preview', p[-1]['b']); return p[-1]
        sh('input swipe 540 1700 540 1300 600'); time.sleep(1.5)
    fail('no Today preview in the picker')


def addwidget():
    """As a person: from the picker with Add (new launchers) or by a long press and drag."""
    sh('settings put global heads_up_notifications_enabled 0')
    for how in ('drag', 'add', 'move'):
        p = [picker()]; b = p[0]['b']; x, y = (b[0] + b[2]) // 2, (b[1] + b[3]) // 2
        if how == 'add':
            tapat(p[-1]); time.sleep(2); a = find(any='Add|Add widget'); log('Add button', a)
            if a: tapat(a[-1]); time.sleep(4)
        elif how == 'drag': sh(f'input draganddrop {x} {y} 540 1000 4000', timeout=60); time.sleep(4)
        else:
            sh(f'input motionevent DOWN {x} {y}'); time.sleep(1.5)
            for k in range(1, 9): sh(f'input motionevent MOVE {x + (540 - x) * k // 8} {y + (1000 - y) * k // 8}')
            time.sleep(1.5); sh('input motionevent UP 540 1000'); time.sleep(3)
        shot('placed-' + how); home()
        if [x for x in nodes() if ':id/wd_' in x['id']]: log('PLACED by', how); break
        log('not placed by', how, texts())
    s = wd('new'); check(s, 'the Today widget is on the launcher\'s home screen', s)
    if not s: raise Red('widget not placed')


def reboot():
    CAT[0] = 'hold'; sh('sync'); adb('reboot'); time.sleep(25); adb('wait-for-device', timeout=300)
    for _ in range(150):
        if sh('getprop sys.boot_completed') == '1': break
        time.sleep(2)
    else: raise Red('the phone did not come back from the restart')
    adb('root'); time.sleep(5); adb('wait-for-device'); sh('logcat -G 16M'); CAT[0] = 'fresh'; time.sleep(40)
    sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard'); log('restarted', sh('date'), 'uptime', sh('cat /proc/uptime'), 'app pid', pid())


def row_widget():
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); clock('2026-12-25 09:20:00'); install(OLD); start(); firstrun(); allow_reminders()
    addmed('Aspirin', '100mg', '10:00', stock='30'); addmed('Biotin', '5mg', '11:00', stock='30'); addmed('Folate', '5mg', '12:00', stock='30')
    addmed('Keflex', '5mg', '12:30', stock='30'); addmed('Zinc', '5mg', '21:00', stock='30')
    install(NEW, '-r'); clock('2026-12-25 09:40:00'); addwidget()
    opened(False); time.sleep(6); s = wd('before-due', 'Aspirin'); check('Next 10:00' in s and 'Take' not in s, 'before its time: Next, no Take', s); closeapp()
    clock('2026-12-25 10:00:30'); s = wd('due', 'Take Aspirin'); check('[Take Aspirin' in s, 'due: Take is offered, app closed', s); mark = len(catlines())
    press('Take Aspirin'); s = wd('taken', 'Undo Aspirin'); check('[Undo Aspirin' in s and '1 of 5' in s, 'after Take: Undo, and it counts', s)
    press('Undo Aspirin'); s = wd('undone', 'Take Aspirin'); check('[Take Aspirin' in s and '0 of 5' in s, 'after Undo within the minute: open again', s)
    t1 = press('Take Aspirin'); s = wd('taken-again', 'Undo Aspirin'); time.sleep(60); s = wd('minute-over', timeout=150, gone='Aspirin')
    check('Aspirin' not in s and '1 of 5' in s, 'after its minute the dose is gone from the widget and counts', s); check(not views(mark), 'the app was not opened by any of it', views(mark)[:1])
    clock('2026-12-25 11:01:00'); opened(False); time.sleep(4); take('Biotin'); s = wd('biotin-taken-in-app', '2 of 5'); check('Biotin' not in s and '2 of 5' in s, 'a dose taken in the app is not offered any more', s)
    opened(False); v, _, _ = backup('taken'); t, k = med(v, 'Aspirin'); check(len(t) == 1 and abs(t[0] - t1) < 15 and k == 29, 'Take on the widget: one record at the time of the tap, stock 30 -> 29', (t, t1, k))
    t, k = med(v, 'Biotin'); check(len(t) == 1 and k == 29, 'the dose taken in the app: one record, stock 30 -> 29', (t, k))
    clock('2026-12-25 12:01:00'); s = wd('folate-due', 'Take Folate'); check('[Take Folate' in s, 'Folate 12:00 is offered', s)
    opened(False); nav('Meds'); tap(any='My meds', scroll=False); tap(any='Folate'); time.sleep(1.5); dosetime('15:00'); shot('folate-form'); log('form', texts())
    tap(id='med-modal-save-btn', scroll=False, after=4); log('after Save', texts()); shot('folate-saved')
    if there(2, any='OK|Got it|Close'): log('a sheet after Save', texts())
    s = wd('folate-moved', gone='Take Folate'); check('Take Folate' not in s and '12:00' not in s, 'moved to 15:00 in the app: the 12:00 dose is not offered any more', s)
    closeapp(); clock('2026-12-25 16:31:00'); s = wd('log', 'Log Keflex'); check('[Log Keflex' in s and 'Take Keflex' not in s, 'four hours late: Log instead of Take', s); check('[Take Folate' in s and '15:00' in s, 'the moved dose is offered at its new time', s)
    press('Log Keflex'); time.sleep(8); web(); ns = nodes(); log('after Log', texts(ns)); shot('log-opened'); check(ns and any(x['pkg'] == PKG for x in ns) and find(ns, any='.*Keflex.*'), 'Log opens the app on the dose', '')
    sh('input keyevent KEYCODE_BACK'); time.sleep(1.5); opened(False); v, _, _ = backup('logged'); check(not med(v, 'Keflex')[0], 'Log by itself records nothing')
    s0 = wd('before-restart'); closeapp(); reboot(); clock('2026-12-25 16:45:00')
    s = wd('after-restart', 'Folate', 120); check('[Take Folate' in s and '[Log Keflex' in s, 'after a restart of the phone, app not opened: the same doses on the widget', f'{s0} => {s}')
    t2 = press('Take Folate'); wd('after-restart-taken', 'Undo Folate'); time.sleep(60); s = wd('after-restart-minute-over', timeout=150, gone='Folate'); check('Folate' not in s, 'Take works after the restart', s)
    clock('2026-12-25 23:58:30'); s = wd('before-midnight', 'Zinc'); check('Keflex' in s and 'Zinc' in s, '23:58: today\'s open doses', s)
    until('2026-12-26 00:00:05'); s = wd('after-midnight', timeout=240, gone='Keflex'); check('Keflex' not in s, 'after midnight, app not opened: yesterday\'s 12:30 dose is gone', s)
    check('Zinc' not in s or 'Fri 21:00' in s, 'OBSERVED just after midnight: yesterday\'s 21:00 dose (design WD16: up to four hours after its time, with its weekday)', s)
    clock('2026-12-26 00:59:30'); until('2026-12-26 01:00:10'); s = wd('after-one', timeout=240, gone='Zinc'); check('Zinc' not in s, '01:00: nothing of yesterday is left', s)
    clock('2026-12-26 09:00:00'); s = wd('morning', 'Aspirin'); check('Next 10:00' in s and 'Fri' not in s and 'Missed' not in s and 'Take' not in s, 'next morning: today\'s dose as Next, nothing of yesterday', s)
    clock('2026-12-26 10:00:30'); s = wd('morning-due', 'Take Aspirin'); check('Due 10:00' in s and '0 of 5' in s, 'today\'s dose is offered for today', s); t3 = press('Take Aspirin'); time.sleep(62)
    opened(False); time.sleep(5); nav('Today'); log('today', texts()); shot('today-26'); v, _, _ = backup('day2'); t, k = med(v, 'Aspirin'); check(len(t) == 2 and abs(max(t) - t3) < 15 and k == 28, 'taken on the widget on the second day: a second record, today', (t, t3, k))
    t, k = med(v, 'Folate'); check(len(t) == 1 and abs(t[0] - t2) < 15 and k == 29, 'the Take after the restart: one record at the time of the tap', (t, t2, k))
    settings(); tap(any='Sync & backup.*'); tap(any='Erase data on this.*'); tap(c='EditText', scroll=False); sh('input text ERASE'); noime(); shot('erase'); tap(any='Erase', scroll=False, after=5)
    if there(5, any='Erase anyway'): log('asked again', texts()); shot('erase-anyway'); tap(any='Erase anyway', scroll=False, after=5)
    time.sleep(10); log('after the erase', texts()); shot('erased'); s = wd('erased', gone='doses')
    check(s and not re.search('Aspirin|Biotin|Folate|Keflex|Zinc', s), 'after the erase: no doses on the widget', s)
    f = sh(f'cat /data/data/{PKG}/shared_prefs/widget.xml'); check(not re.search('Aspirin|Biotin|Folate|Keflex|Zinc', f), 'after the erase: no medicine in the widget\'s file', f); check(not posted(), 'after the erase: no reminder in the shade', posted())


def row_erase():
    """The erase in Settings: the widget right after it and later, and what the phone still stores for it."""
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); clock('2026-12-25 09:30:00'); install(NEW); start(); firstrun(); allow_reminders()
    addmed('Aspirin', '100mg', '10:00', stock='30'); addmed('Biotin', '5mg', '10:20', stock='30'); addwidget(); opened(False); time.sleep(6)
    names = 'Aspirin|Biotin'; stored = lambda: sh(f'cat /data/data/{PKG}/shared_prefs/widget.xml')
    s = wd('erase-before', 'Aspirin'); check('Aspirin' in s and 'Aspirin' in stored(), 'before the erase: the doses are on the widget and in its file (so the next checks can fail)', s)
    opened(False); settings(); tap(any='Sync & backup.*'); tap(any='Erase data on this.*'); tap(c='EditText', scroll=False); sh('input text ERASE'); noime(); tap(any='Erase', scroll=False, after=0)
    home(); s = wd('erase-at-once', timeout=1); time.sleep(5); s = wd('erase-soon', timeout=1); opened(False); time.sleep(15); s = wd('erase-later'); f = stored()
    check(s and not re.search(names, s), 'after the erase and the app\'s new start: no doses on the widget', s); check(not re.search(names, f), 'after the erase: no medicine in the widget\'s file', f)
    hits = sh(f"grep -rlE '{names}' /data/data/{PKG}/shared_prefs /data/data/{PKG}/files /data/data/{PKG}/no_backup"); check(not hits, 'after the erase: no medicine name in the shell\'s own files', hits)


def row_widgetlock():
    """Only what happens today: the widget with the app lock on and the app locked."""
    adb('uninstall', PKG); sh('rm -rf /sdcard/Download/*'); clock('2026-12-25 09:30:00'); install(NEW); start(); firstrun(); allow_reminders()
    addmed('Aspirin', '100mg', '10:00', stock='30'); addmed('Biotin', '5mg', '10:20', stock='30'); addwidget(); opened(False); lock_on(); closeapp()
    clock('2026-12-25 10:01:00'); s = wd('locked-due', 'Aspirin'); log('ANSWER medicine names shown while the app is locked:', 'Aspirin' in s, s)
    def asks(): time.sleep(3); ns = nodes(); shot('after-tap'); log('IN FRONT', sorted({x['pkg'] for x in ns if x['pkg']}), texts(ns)); return bool(find(ns, c='EditText'))
    mark = len(catlines()); press('Take Aspirin'); log('ANSWER Take asks for the PIN:', asks()); s = wd('locked-taken', 'Undo'); log('ANSWER Take worked without unlocking:', 'Undo Aspirin' in s, 'app opened:', views(mark)[:1])
    press('Undo Aspirin'); log('ANSWER Undo asks for the PIN:', asks()); s = wd('locked-undone', 'Take Aspirin'); log('ANSWER Undo worked:', 'Take Aspirin' in s)
    t1 = press('Take Aspirin'); time.sleep(62); s = wd('locked-minute-over', timeout=150, gone='Aspirin'); clock('2026-12-25 14:21:00'); s = wd('locked-log', 'Log Biotin')
    press('Log Biotin'); log('ANSWER Log asks for the PIN:', asks()); sh('input keyevent KEYCODE_BACK'); time.sleep(3); shot('log-cancelled'); log('cancelled', texts())
    home(); log('ANSWER a tap beside the button, then:'); tapat(wait(10, id='wd_title')[0]); log('ANSWER it asks for the PIN:', asks()); pin(); web(); time.sleep(4); log('unlocked', texts()); shot('unlocked')
    v, _, _ = backup('locked', True); t, k = med(v, 'Aspirin'); check(len(t) == 1 and abs(t[0] - t1) < 15 and k == 29, 'the Take made while locked is recorded once, at the time of the tap, after the unlock', (t, t1, k)); s = wd('after-unlock')


def main():
    global H
    adb('root'); time.sleep(3); adb('wait-for-device'); sh('logcat -G 16M'); adb('logcat', '-c')
    open(CATLOG, 'w').close(); stop = threading.Event(); cat = [None]
    def capture():  # logcat can end by itself in a long run: go on from the last line
        while not stop.is_set():
            if CAT[0] == 'hold': time.sleep(1); continue
            fresh = CAT[0] == 'fresh'; CAT[0] = 'run'
            at = [] if fresh else [l.split()[0] for l in catlines()[-400:] if re.match(r'\s*\d{10}\.\d+ ', l)][-1:]
            if at: log('LOGCAT RESTARTED from', at[0])
            cat[0] = subprocess.Popen(['adb', 'logcat', '-b', 'all', '-v', 'epoch'] + (['-T', at[0]] if at else []), stdout=open(CATLOG, 'a'), stderr=subprocess.DEVNULL)
            cat[0].wait(); time.sleep(.5)
    threading.Thread(target=capture, daemon=True).start()
    for c in ('settings put global hide_error_dialogs 1', 'settings put system time_12_24 24', 'settings put system screen_off_timeout 1800000', 'svc power stayon false',
              'settings put global package_verifier_enable 0', 'setprop persist.sys.timezone UTC'): sh(c)
    time.sleep(45); H = int(re.findall(r'x(\d+)', sh('wm size'))[-1]); log('screen', H, 'sdk', sh('getprop ro.build.version.sdk'), re.findall(r'Current WebView.*', sh('dumpsys webviewupdate')))
    sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard'); SDK[0] = sh('getprop ro.build.version.sdk')
    for r in ROWS.split(','):
        ROW[0] = r
        try:
            sh('locksettings clear --old 1234; dumpsys deviceidle unforce; dumpsys battery reset; cmd statusbar collapse; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard')
            globals()['row_' + r]()
        except Exception as e:
            results.append({'row': ROW[0], 'ok': False, 'what': f'STOPPED: {e}', 'detail': traceback.format_exc()[-900:]}); log('STOPPED', traceback.format_exc())
            try: shot('stopped')
            except Exception: pass
    ROW[0] = 'end'; f = sh(f'ls -A /data/data/{PKG}/no_backup'); check('log' not in f.split(), 'LOCAL_LOG is off in this build: the app made no log folder', (version(), f))
    sh('log -t updtest END-OF-TEST'); time.sleep(4); stop.set(); cat[0].terminate()
    check(any('END-OF-TEST' in l for l in catlines()), 'the log runs to the end of the test')
    bad = [l for l in catlines() if re.search(r'ANR in ' + re.escape(PKG) + r'|Process: ' + re.escape(PKG) + r'|am_(crash|anr): .*' + re.escape(PKG) + r'|(Fatal signal|\*\*\* \*\*\*).*' + re.escape(PKG) + r'|Renderer process.*crash', l)]
    check(not bad, 'no crash or hang of our app in the log', bad[:5]); 
    json.dump(results, open(f'{OUT}/results.json', 'w'), indent=1, ensure_ascii=False)
    md = '\n'.join(f"| {r['row']} | {'pass' if r['ok'] else '**RED**'} | {r['what']} | {r['detail'][:200].replace('|', '/').replace(chr(10), ' ')} |" for r in results)
    open(os.environ.get('GITHUB_STEP_SUMMARY', '/dev/null'), 'a').write('| row | | what | detail |\n|---|---|---|---|\n' + md + '\n')
    sys.exit(any(not r['ok'] for r in results))


exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'zone_row.py')).read(), globals())
main()
