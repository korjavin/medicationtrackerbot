#!/usr/bin/env python3
"""Render runner and XCTest timing evidence for a qa-part summary."""
import json
import os
import re
import sys
from pathlib import Path


def read(path):
    try:
        return Path(path).read_text(errors="replace")
    except OSError:
        return ""


def seconds(value):
    if isinstance(value, (int, float)):
        return float(value)
    if re.fullmatch(r"\d+(?:\.\d+)?", str(value)):
        return float(value)
    match = re.fullmatch(r"\s*(?:(\d+(?:\.\d+)?)m\s*)?(?:(\d+(?:\.\d+)?)s)?\s*", str(value))
    if not match or not any(match.groups()):
        return None
    return float(match.group(1) or 0) * 60 + float(match.group(2) or 0)


def cases(node):
    if isinstance(node, dict):
        if node.get("nodeType") == "Test Case":
            yield node
        else:
            for value in node.values():
                yield from cases(value)
    elif isinstance(node, list):
        for value in node:
            yield from cases(value)


boot = read(sys.argv[1])
settle = re.search(r"settled in (\d+)s", boot)
health = re.search(r"healthd ready check (?:took (\d+)s|(skipped))", boot)
print(f"Runner: settle {settle.group(1) + ' s' if settle else 'n/a'}; "
      f"healthd {'skipped' if health and health.group(2) else health.group(1) + ' s' if health else 'n/a'}\n")
try:
    results = json.loads(read(sys.argv[2]))
except ValueError:
    results = {}
baselines = json.loads(os.environ.get("QA_GREEN_SECONDS", "{}"))
print("| test | result | duration | vs green | message |")
print("|---|---|---:|---:|---|")
factors = []
for test in cases(results):
    name = test.get("name") or test.get("nodeIdentifier", "unknown")
    method = name.rsplit("/", 1)[-1].removesuffix("()")
    duration = seconds(test.get("duration"))
    baseline = baselines.get(method)
    factor = duration / baseline if duration is not None and baseline else None
    if factor is not None:
        factors.append((factor, name))
    failures = "; ".join(child.get("name", "") for child in test.get("children", [])
                         if child.get("nodeType") == "Failure Message")
    clean = lambda text: str(text).replace("|", "/").replace("\n", " ")
    print(f"| {clean(name)} | {clean(test.get('result', 'n/a'))} | "
          f"{f'{duration:g} s' if duration is not None else 'n/a'} | "
          f"{f'{factor:.2f}x' if factor is not None else 'n/a'} | {clean(failures)} |")
if factors:
    factor, name = max(factors, key=lambda row: row[0])
    print(f"\nSlowest test: {name} {factor:.2f}x")
else:
    print("\nSlowest test: n/a (no comparable durations)")


def titles(node):
    if isinstance(node, dict):
        if isinstance(node.get("title"), str):
            yield node["title"]
        for value in node.values():
            yield from titles(value)
    elif isinstance(node, list):
        for value in node:
            yield from titles(value)


# QA.claimContinue's "claim wait N s" activities (bd med-wqj8.3): the claim
# page's wait was raised to 120 s, so one over 60 s stays a visible row.
# QA.tapRecorded's "tap <label> k/3, N s after load" (bd med-wqj8.4): a k over
# 1 is a retap; "tap <label> landed k/3" follows when the page then reacted.
claims = []
steps = []
read_any = False
for path in sorted(Path(sys.argv[3]).glob("*-activities.json")) if len(sys.argv) > 3 else []:
    try:
        data = json.loads(read(path))
    except ValueError:
        continue
    read_any = True
    test = path.name.removesuffix("-activities.json")
    step = None
    for title in titles(data):
        match = re.fullmatch(r"claim wait (\d+(?:\.\d+)?) s", title)
        if match:
            claims.append((test, float(match.group(1))))
        match = re.fullmatch(r"tap (.+) (\d)/3, ((?:n/a|-?\d+(?:\.\d+)?) s after load(?: \(link opened\))?)", title)
        if match:
            if match.group(2) == "1" or step is None:
                step = {"test": test, "label": match.group(1), "taps": [], "landed": False}
                steps.append(step)
            step["taps"].append(match.group(3))
        elif step and re.fullmatch(r"tap (.+) landed \d/3", title):
            step["landed"] = True
for test, waited in claims:
    print(f"\n{'slow claim' if waited > 60 else 'Claim'}: {waited:g} s ({test})")
print(f"\nRetaps: {sum(len(s['taps']) - 1 for s in steps) if read_any else 'n/a (no activities)'}")
for s in steps:
    if len(s["taps"]) > 1:
        print(f"\n{'passed with retap' if s['landed'] else 'no reaction'}: \"{s['label']}\" "
              f"{len(s['taps'])}/3 taps, {'; '.join(s['taps'])} ({s['test']})")
