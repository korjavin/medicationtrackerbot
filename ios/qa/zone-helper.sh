#!/bin/bash
# THROWAWAY (bd med-lqu0): changes the CI Mac's time zone while the app runs in
# the Simulator, on a request file from ios/UITests/ZoneProbeTests.swift:
#   /tmp/zone-probe/req = "<id> set|flip <zone>" | "<id> store -" | "<id> notify -"
# The answer is /tmp/zone-probe/ans-<id>. Usage: zone-helper.sh <udid> <out dir>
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
        # What a phone's own zone change posts, sent inside the Simulator.
        notify) xcrun simctl spawn "$udid" notifyutil -p com.apple.system.timezone 2>&1; echo "how=notifyutil" ;;
      esac
      echo "mac: $(date '+%Y-%m-%d %H:%M:%S %Z %z') $(readlink /etc/localtime)"
      if [ "$verb" != flip ]; then
        # The Simulator's own store of waiting notifications, without the app.
        mkdir -p "$out/store-$id"
        cp -R "$data/Library/UserNotifications" "$out/store-$id/" 2>&1
        ps -axo pid=,stat=,command= | awk '/MedTracker.app\/MedTracker|WebKit\.WebContent/ && !/awk/ {print "process:", $1, $2, substr($3, length($3) - 40)}'
      fi
    } > "$dir/ans.tmp" 2>&1
    { echo "== $id $verb $arg"; cat "$dir/ans.tmp"; } >> "$out/zone-helper.log"
    mv "$dir/ans.tmp" "$dir/ans-$id"
  fi
  sleep 0.2
done
