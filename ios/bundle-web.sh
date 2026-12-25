#!/bin/sh
# Local mode (bd med-o7zq.4): copy the web app into ios/LocalApp/, which the
# app bundle carries as a folder and ios/App/LocalApp.swift serves on
# wgapp://local/. Run by .github/workflows/ios.yml before `xcodegen generate`,
# so web/static, web/cloud and web/domain come from the one checked-out revision.
#
# Layout mirrors cmd/cloud's account-host routing (internal/cloudserver/router.go
# ServeHTTP): "/" → index.html, /static/* → static/, /domain/* → domain/,
# anything else (/js/*, /css/*, /vendor/*) → cloud/.
#
# Usage: ios/bundle-web.sh <build-id>
#        QA=1 ios/bundle-web.sh <build-id>   # + the visual QA driver (bd med-y5xx.1)
# android.yml reuses it (bd med-nt9p.32.2) with two overrides, both unset on iOS:
#        WG_BUNDLE_OUT=<repo-relative dir>   # default ios/LocalApp
#        WG_BUNDLE_PREFIX=<build-id prefix>  # default ios → "ios-<build-id>"
set -eu
build="${WG_BUNDLE_PREFIX:-ios}-${1:?build id}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
rel="${WG_BUNDLE_OUT:-ios/LocalApp}"
case "$rel" in /*|*..*|'') echo "WG_BUNDLE_OUT must be a repo-relative dir" >&2; exit 1;; esac
out="$repo/$rel"

rm -rf "$out"
mkdir -p "$out"
cp -R "$repo/web/static" "$out/static"
cp -R "$repo/web/cloud" "$out/cloud"
cp -R "$repo/web/domain" "$out/domain"
# Test suites and Go embed glue are not part of the served app.
rm -rf "$out/static/js/tests" "$out/cloud/js/tests"
find "$out" -name '*.go' -delete

# The local document: web/static/index.html with the fingerprints filled in
# (as deploy.yml does for cloud) and, right after <head>, only what the local
# entry needs of injectCloudBoot (router.go): the build-id meta and the boot
# script. No food-DB URL, no trial flags (no operator in local mode), no
# update-check.js (there is no /api/version to ask). The entry is a classic
# script like cloud-boot.js: it must run before every web/static script.
#
# The public names in the app's copy (bd med-w6gx.43) are fixed here at build
# time: the same variables and tags as appNameTags (internal/cloudserver/
# privacy.go), unset = no tag = the fallback words of web/cloud/js/operator-name.js.
# A value that is not one line stops the build, without printing it.
name_tag() { # <meta name> <value>: HTML-escaped, then escaped for sed's s|||
    [ -n "$2" ] || return 0
    case "$2" in *[[:cntrl:]]*) echo "$1: the name must be one line" >&2; return 1;; esac
    printf '<meta name="%s" content="%s">' "$1" "$(printf '%s' "$2" |
        sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e 's/[\\&|]/\\&/g')"
}
operator_tag="$(name_tag medtracker-operator-name "${PRIVACY_OPERATOR:-}")"
ai_tag="$(name_tag medtracker-ai-provider-name "${TRIAL_AI_PROVIDER_NAME:-}")"
photo_tag="$(name_tag medtracker-ai-photo-provider-name "${TRIAL_AI_PHOTO_PROVIDER_NAME:-}")"
sed -e "s|TIMESTAMP_PLACEHOLDER|$build|g" \
    -e "s|VERSION_PLACEHOLDER|$build|g" \
    -e "s|<head>|<head><meta name=\"medtracker-build-id\" content=\"$build\">$operator_tag$ai_tag$photo_tag<script src=\"/js/local-boot.js\"></script>|" \
    "$repo/web/static/index.html" > "$out/index.html"
grep -q 'src="/js/local-boot.js"' "$out/index.html"
if grep -q PLACEHOLDER "$out/index.html"; then echo "unfilled placeholder in index.html" >&2; exit 1; fi

# QA=1 (the ios.yml visual job only, docs/design/ios-visual-testing.md): the
# scene driver, its scene list and the golden vault, served at /qa/* (which
# LocalOrigin.file(for:) maps to cloud/qa/) and loaded right after the local
# entry, before every web/static script: the driver pins the page clock at
# document start (bd med-y5xx.8), then waits for the app's boot itself.
# Without QA=1 none of it is in the bundle and /qa/* is a 404.
if [ "${QA:-}" = 1 ]; then
    mkdir -p "$out/cloud/qa"
    cp "$repo/tests/visual/driver.js" "$repo/tests/visual/driver.css" "$repo/tests/visual/scenes.json" "$repo/tests/visual/demo-vault.json" "$out/cloud/qa/"
    cat "$repo/ios/qa/local-state-probe.js" >> "$out/cloud/qa/driver.js" # its own ?qa=state-* only (bd med-4kmt.6)
    cat "$repo/ios/qa/release-checks-probe.js" >> "$out/cloud/qa/driver.js" # its own ?qa=release-* only (bd med-so2m)
    [ -z "${ZONE_CASE:-}" ] || printf "window.zoneCase = '%s';\n" "$ZONE_CASE" >> "$out/cloud/qa/driver.js" # THROWAWAY med-lqu0
    cat "$repo/ios/qa/zone-probe.js" >> "$out/cloud/qa/driver.js" # THROWAWAY med-lqu0
    cp "$repo/tests/fixtures/vault-v1.json" "$out/cloud/qa/vault-v1.json"
    # Android's debug-only soft authenticator, which the Debug shell injects
    # into account pages on -wgQASoftAuthn (Shell.swift, bd med-sz4k.6.1).
    cp "$repo/android/app/src/debug/assets/qa-softauthn.js" "$out/cloud/qa/softauthn.js"
    if [ "${QA_DEGRADED_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/degraded-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_UPDATE_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/update-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_EU_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/eu-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_MOVE_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/move-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_PULL_DELETE_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/pull-delete-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_HELD_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/held-refresh-probe.js" >> "$out/cloud/qa/softauthn.js"
    elif [ "${QA_REMINDER_PROBE:-}" = 1 ]; then
        cat "$repo/ios/qa/reminder-probe.js" >> "$out/cloud/qa/softauthn.js"
    fi
    sed -e 's|<script src="/js/local-boot.js"></script>|&<link rel="stylesheet" href="/qa/driver.css"><script src="/qa/driver.js"></script>|' \
        "$out/index.html" > "$out/index.qa.html"
    mv "$out/index.qa.html" "$out/index.html"
    grep -q 'src="/qa/driver.js"' "$out/index.html"
    echo "QA=1: bundled the visual QA driver"
elif [ -e "$out/cloud/qa" ] || grep -q '/qa/' "$out/index.html"; then
    echo "QA code in a non-QA bundle" >&2; exit 1
fi
echo "bundled web app into $rel ($build)"
