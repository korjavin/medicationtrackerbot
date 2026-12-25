#!/bin/bash
# THROWAWAY. Repeat of the cured 1.0. Run from the root of a clean worktree on tmp-zone-1.0-final. Publishes nothing.
#   cure.sh build <one more patch>      commit it on $B, push, start the build
#   cure.sh fly <build run> <empty dir> [rows JSON] [APIs JSON]    check the package, start the flights
set -euo pipefail
B=${B:-tmp-zone-1.0-final-app}  # another patch file with everything: git branch <new> 907a37ee2, then B=<new> cure.sh build <file>
T=tmp-zone-1.0-final
case "$1" in
build)
  back=$(git branch --show-current); git switch -q $B
  git apply --check --index "$2" || { git switch -q "$back"; exit 1; }
  git apply --index "$2"; git commit -qm "Throwaway: $(basename "$2")"; git push -q origin $B; git log --oneline -1
  git switch -q "$back"; timeout 30 gh workflow run android.yml --ref $B; sleep 8
  timeout 30 gh run list --branch $B --limit 1 --json databaseId,number,status,headSha ;;
fly)
  code=$(gh run view "$2" --json number --jq .number); head=$(gh run view "$2" --json headSha --jq .headSha)
  timeout 100 gh run download "$2" -n medtracker-release-apk -D "$3"; sha=$(sha256sum "$3/app-release.apk" | cut -d' ' -f1)
  python3 -I - "$3/app-release.apk" "$head" <<'PY'
import subprocess, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
g = lambda *a: subprocess.run(['git', *a], capture_output=True, check=True).stdout
fs = [f for f in g('diff', '--name-only', '9b91186cd', sys.argv[2]).decode().split() if f.startswith('web/')]
for f in fs:
    if z.read('assets/' + f) != g('show', f'{sys.argv[2]}:{f}'): sys.exit('NOT in the package as committed: ' + f)
print('in the package, equal to the commit:', fs)
PY
  echo "versionCode $code sha256 $sha commit $head"
  rows=${4:-'["added","missed","straight","alive","restart","late","return","unopened","control","ended","changed","border"]'}
  timeout 30 gh workflow run android-qa.yml --ref $T -f scenario="$rows" -f api_level="${5:-[34,35]}" -f old="$code" -f run="$2" -f sha="$sha"; sleep 8
  timeout 30 gh run list --branch $T --limit 1 --json databaseId,status ;;
esac
