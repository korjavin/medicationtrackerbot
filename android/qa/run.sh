#!/usr/bin/env bash
# Runs inside android-emulator-runner's `script` (bd med-nt9p.23, .24): point the emulator at
# the runner's local cloud, install the QA APK, drive the scenario, then always collect logcat +
# the shell's diag log. Usage: run.sh <apk> <scenario|all> <outDir>
set -u
apk=$1 scenario=$2 out=$3
pkg=${QA_PKG:-com.example.medtracker}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"

# Right after its boot the emulator can drop out of adb for a moment ("device offline"): then nothing below would land.
for _ in $(seq 30); do adb shell true 2>/dev/null && sleep 2 && adb shell true 2>/dev/null && break; sleep 2; done

# Before the app first starts (bd med-nt9p.24): the runner CA into the user trust store (the
# debug-only network_security_config trusts it) and *.qa.test → the runner, for WebView only.
if [ -n "${QA_CA:-}" ]; then
  # `adb root` drops the connection; two runs went on without an app because it wasn't back yet.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    adb root; sleep 3; adb wait-for-device
    [ "$(adb shell id -u 2>/dev/null)" = 0 ] && sleep 2 && [ "$(adb shell id -u 2>/dev/null)" = 0 ] && break
  done
  hash=$(openssl x509 -subject_hash_old -in "$QA_CA" -noout)
  adb shell mkdir -p /data/misc/user/0/cacerts-added
  adb push "$QA_CA" "/data/misc/user/0/cacerts-added/$hash.0"
  adb shell "chown system:system /data/misc/user/0/cacerts-added/$hash.0 && chmod 644 /data/misc/user/0/cacerts-added/$hash.0 && restorecon -R /data/misc/user/0/cacerts-added"
  # A Chromium snapshot build turns on trials from its source tree, among them SQLite instead of LevelDB for a new IndexedDB: off, as in the release build.
  flags=''; [ -n "${QA_WEBVIEW_APK:-}" ] && flags='--disable-field-trial-config --enable-features=LevelDbDisableReuseLogs --disable-features=IdbSqliteOnDiskRollout,IdbSqliteBackingStore '
  adb shell "echo '_ $flags--host-resolver-rules=\"MAP *.${CLOUD_BASE_DOMAIN:-qa.test} 10.0.2.2\"' > /data/local/tmp/webview-command-line"
  adb shell cat /data/local/tmp/webview-command-line
fi

# Another WebView (a Chromium snapshot's com.android.webview; userdebug images take it unsigned by Google). No silent fallback to the stock one.
if [ -n "${QA_WEBVIEW_APK:-}" ]; then
  timeout 300 adb install -r "$QA_WEBVIEW_APK" && timeout 60 adb shell cmd webviewupdate set-webview-implementation com.android.webview || exit 1
  timeout 30 adb shell dumpsys webviewupdate | tee "$out/webview.txt"
  grep -q "Current WebView package.*(com.android.webview, $QA_WEBVIEW_VERSION)" "$out/webview.txt" || { echo "WebView is not $QA_WEBVIEW_VERSION"; exit 1; }
fi

adb install -r "$apk" || { sleep 10; adb wait-for-device; adb install -r "$apk"; } || { echo "the app could not be installed: no scenario ran"; exit 1; }
adb logcat -c
node "$here/run.mjs" "$scenario" "$out"
rc=$?

adb logcat -d > "$out/logcat.txt" 2>&1
adb shell run-as "$pkg" cat shared_prefs/diag.xml > "$out/diag.xml" 2>&1
# Acceptance (bd med-nt9p.24): the WebView reached *.qa.test with no DNS or certificate errors.
neterr=$(grep -cE 'ERR_NAME_NOT_RESOLVED|ERR_CERT_|net_error -(105|2[0-9][0-9])\b|handshake failed' "$out/logcat.txt")
echo "logcat network/TLS error lines: $neterr"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "logcat network/TLS error lines: **$neterr**" >> "$GITHUB_STEP_SUMMARY"
exit $rc
