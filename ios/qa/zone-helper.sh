#!/bin/bash
# THROWAWAY (bd med-lqu0): changes the CI Mac's time zone while the app runs in
# the Simulator, on a request file from ios/UITests/ZoneProbeTests.swift:
#   /tmp/zone-probe/req = "<id> set|flip <zone>" | "<id> store -|<dose>" | "<id> notify -"
# The answer is /tmp/zone-probe/ans-<id>. Usage: zone-helper.sh <udid> <out dir>
# "<id> clock <epoch>" moves the Mac's clock (the part zone-clock only);
# "zone-helper.sh restore" puts the real time back. python's monotonic clock
# does not follow the wall clock and is one for all processes.
real=/tmp/zone-real
setclock() { sudo date -u "$(date -u -r "$1" +%m%d%H%M%Y.%S)" > /dev/null; }
if [ "$1" = restore ]; then
  [ -f "$real" ] || exit 0
  setclock "$(python3 -c 'import sys,time; print(round(float(open(sys.argv[1]).read()) + time.monotonic()))' "$real")"
  sudo systemsetup -setusingnetworktime on 2>&1
  sudo sntp -sS time.apple.com 2>&1 || true
  rm -f "$real"
  date -u
  exit 0
fi
udid="$1" out="$2" dir=/tmp/zone-probe
rm -rf "$dir"
mkdir -p "$dir"
data="$HOME/Library/Developer/CoreSimulator/Devices/$udid/data"

while :; do
  if [ -f "$dir/req" ]; then
    read -r id verb arg < "$dir/req"
    rm -f "$dir/req"
    {
      case "$verb" in
        set|flip) # flip: the zone only, for a short stay in the background
          sudo systemsetup -settimezone "$arg" 2>&1 | tr '\n' ' '
          case "$(readlink /etc/localtime)" in
            */"$arg") echo "how=systemsetup" ;;
            *) sudo ln -sfn "/var/db/timezone/zoneinfo/$arg" /etc/localtime
               sudo notifyutil -p com.apple.system.timezone
               echo "how=symlink" ;;
          esac
          ;;
        clock)
          if [ ! -f "$real" ]; then
            sudo systemsetup -setusingnetworktime off 2>&1 | tr '\n' ' '
            python3 -c 'import time; print(time.time() - time.monotonic())' > "$real"
          fi
          setclock "$arg"; echo "how=date asked=$arg got=$(date +%s)" ;;
        # What a phone's own zone change posts, sent inside the Simulator.
        notify) xcrun simctl spawn "$udid" notifyutil -p com.apple.system.timezone 2>&1; echo "how=notifyutil" ;;
      esac
      echo "mac: $(date '+%Y-%m-%d %H:%M:%S %Z %z') $(readlink /etc/localtime)"
      if [ "$verb" != flip ]; then
        # The Simulator's own store of waiting notifications, without the app.
        mkdir -p "$out/store-$id"
        cp -R "$data/Library/UserNotifications" "$out/store-$id/" 2>&1
        # How many reminders still wait for one dose (its moment, unix seconds).
        [ "$verb" = store ] && [ "$arg" != - ] && python3 - "$out/store-$id" "s:$arg" <<'PY'
import glob, plistlib, sys
n = 0
for p in glob.glob(sys.argv[1] + '/UserNotifications/*/PendingNotifications.plist'):
    o = plistlib.load(open(p, 'rb')).get('$objects') or []
    for d in o:
        if isinstance(d, dict) and 'NS.keys' in d:
            n += any(o[k.data] == 'tag' and o[v.data] == sys.argv[2] for k, v in zip(d['NS.keys'], d['NS.objects']))
print(f'waits={n}')
PY
        ps -axo pid=,stat=,command= | awk '/MedTracker.app\/MedTracker|WebKit\.WebContent/ && !/awk/ {print "process:", $1, $2, substr($3, length($3) - 40)}'
      fi
    } > "$dir/ans.tmp" 2>&1
    { echo "== $id $verb $arg"; cat "$dir/ans.tmp"; } >> "$out/zone-helper.log"
    mv "$dir/ans.tmp" "$dir/ans-$id"
  fi
  sleep 0.2
done
