#!/usr/bin/env bash
# The built test version (bd med-3p2h.11) can live next to the real app. Usage: check-test-app.sh <apk>
set -euo pipefail
apk=$1
aapt2=$(ls "$ANDROID_HOME"/build-tools/*/aapt2 | sort -V | tail -1)
fail() { echo "::error::test app: $*"; exit 1; }

badging=$("$aapt2" dump badging "$apk")
perms=$("$aapt2" dump permissions "$apk")
manifest=$("$aapt2" dump xmltree --file AndroidManifest.xml "$apk")
files=$(unzip -l "$apk")

pkg=$(sed -n "s/^package: name='\([^']*\)'.*/\1/p" <<<"$badging")
[[ $pkg = *.test ]] || fail "package is '$pkg', not *.test"
grep -q "^application-label:'TEST Med Tracker'" <<<"$badging" || fail "no TEST label"
! grep -q '^application-debuggable' <<<"$badging" || fail "debuggable"

# Android refuses a second app with a provider authority or a permission that another app declares.
auth=$(grep -oE 'authorities\(0x[0-9a-f]+\)="[^"]*"' <<<"$manifest" | cut -d'"' -f2)
grep -qxF "$pkg.files" <<<"$auth" || fail "FileProvider authority not found: $auth"
while read -r a; do [[ $a = "$pkg".* ]] || fail "provider authority '$a' is not its own"; done <<<"$auth"
while read -r p; do [[ -z $p || $p = "$pkg".* ]] || fail "declares permission '$p', not its own"; done < <(sed -n 's/^permission: //p' <<<"$perms")

! grep -q 'health\.WRITE_' <<<"$perms" || fail "may write to Health Connect"
! grep -qE 'InviteLinkActivity|"medtracker"' <<<"$manifest" || fail "takes the real app's links"

grep -q ' assets/web/index\.html$' <<<"$files" || fail "no local bundle"
! grep -qE ' assets/(web/cloud/qa/|web/.*/tests/|qa-softauthn|localspike/)' <<<"$files" || fail "QA files inside"
js=$(unzip -p "$apk" assets/web/cloud/js/reminders.js)
{ grep -q "title: 'TEST Med Tracker'" <<<"$js" && ! grep -q "title: 'Med Tracker'" <<<"$js"; } || fail "reminders are not titled TEST"
dex=$(unzip -p "$apk" 'classes*.dex' | grep -acE 'qaSoftAuthn|wgQAScene|QaPinScreen|QaWidgetHost|LocalSpikeActivity' || true)
[ "$dex" = 0 ] || fail "QA hooks inside"
echo "test app $pkg: own label, providers ($(wc -l <<<"$auth")) and permissions; no links, no Health Connect writes, no QA"
