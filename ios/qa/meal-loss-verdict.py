"""Throwaway (med-4g8q): the table of meals.jsonl; exit 1 when the version with the fix lost a meal or rounds are missing.

Usage: meal-loss-verdict.py <meals.jsonl> <build id without the fix> <build id with it>
"""
import json
import sys

path, *builds = sys.argv[1:]
rows = [json.loads(line) for line in open(path) if line.strip()]
want_build = dict(zip(("nofix", "fix"), builds))
bad = []
print("## Meals that left the list after Save\n\n| Version | Action | Saves | Gone after 5 s | Shown, then gone | Not stored once | Wrong after reload | Page left and back before Save |")
print("|---|---|---|---|---|---|---|---|")
lost = {}
for version in ("nofix", "fix"):
    for kind in ("nothing", "home", "lock"):
        mine = [r for r in rows if r["version"] == version and r["kind"] == kind]
        off = [r["notPossible"] for r in mine if "notPossible" in r]
        done = [r for r in mine if "notPossible" not in r]
        gone = [r for r in done if r["shown"]["kcal"] != r["want"] or r["shown"]["rows"] != r["wantRows"]]
        back = [r for r in done if r["back"] is not None]
        store = [r for r in done if len(r["stored"]) != 1 or len(r["reloaded"]["stored"]) != 1]
        again = [r for r in done if not r["reloadedOk"]]
        seen = [r for r in done if any(e[1] == "visible" and e[0] < 0 for e in r["events"])]
        lost[version, kind] = len(gone)
        print(f"| {version} | {kind} | {len(done)} | {len(gone)} | {len(back)} | {len(store)} | {len(again)} | {len(seen)} |" + (f" not possible: {off[0]}" if off else ""))
        if any(r["build"] != want_build[version] for r in done):
            bad.append(f"{version} {kind}: the page ran another build")
        if store:
            bad.append(f"{version} {kind}: a meal is not in the store exactly once")
        if version == "fix" and (gone or back or again):
            bad.append(f"fix {kind}: a meal left the list")
        if kind != "lock" and len(done) < 8:
            bad.append(f"{version} {kind}: only {len(done)} saves")
        if kind == "home" and len(seen) < len(done):
            bad.append(f"{version} home: the page did not go to the background each time")
print("\nwithout the fix: " + ", ".join(f"{k} {lost['nofix', k]} gone" for k in ("nothing", "home", "lock")))
print("result: " + ("; ".join(bad) or "every meal stays with the fix"))
sys.exit(1 if bad else 0)
