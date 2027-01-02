import json
import os
from pathlib import Path

# Two tasks whose verifier already passed but whose run was killed by the task timeout (the only
# convertible timeout pool), two slow-but-passing tasks where lower effort is the risk, and a fast
# control that must not move.
pilot = {
    "adaptive-rejection-sampler",
    "large-scale-text-editing",
    "batched-eval-parity",
    "embedding-drift-monitor",
    "log-summary-date-ranges",
}

# The highest single-turn reasoning passes that the pilot did not cover. A default change must not
# convert any of them.
regression = {
    "html-js-filter",
    "circuit-fibsqrt",
    "mvcc-lsm-compaction",
    "sam-cell-seg",
    # Next tier by longest single-turn reasoning among archived passes. The default change only
    # shortens very long turns, so these bound its blast radius without running the whole board.
    "chess-best-move",
    "sqlite-with-gcov",
    "code-from-image",
    "intrastat-meldung",
    "portfolio-optimization",
    "polyglot-c-py",
}

# Verifier already 1.0 but killed by the task timeout, with most of the budget in model time:
# lower effort is the only lever that can convert them.
convertible = {
    "dna-insert",
    "tune-mjcf",
}

allowed = pilot | regression | convertible
candidate_first = {"adaptive-rejection-sampler"}
scope = os.environ.get("FH_SCOPE", "pilot")
if scope not in ("pilot", "board"):
    raise SystemExit("FH_SCOPE must be pilot or board")
if scope == "board":
    cohort = Path(__file__).with_name("cohort60.txt").read_text().splitlines()
    allowed = {name.strip() for name in cohort if name.strip()}
second = os.environ.get("FH_SECOND", "short-effort-high")
first = os.environ.get("FH_FIRST", "short")
default_arms = first if second == "none" else f"{first},{second}"
allowed_arms = tuple(json.loads(Path(__file__).with_name("arms.json").read_text()))
arms = [arm.strip() for arm in os.environ.get("FH_ARMS", default_arms).split(",") if arm.strip()]
if not arms or any(arm not in allowed_arms for arm in arms):
    raise SystemExit(f"FH_ARMS must list any of {', '.join(allowed_arms)}")
selected = [entry.strip() for entry in os.environ.get("FH_TASKS", "").split(",") if entry.strip()]
if not selected:
    selected = sorted(allowed) if scope == "board" else sorted(pilot)
if len(selected) != len(set(selected)) or not set(selected) <= allowed:
    raise SystemExit("Select unique tasks from the allowed cohort")
variants = [{'variant': 'base', 'sha': 'b900bfce5b9e5bb8e3b1a4780993892871294301'}, {'variant': 'prompt', 'sha': 'ae9424637b32507ba4b2ad35c1315faf706bb453'}, {'variant': 'timing', 'sha': '6b7ff5bb383ebb12e4c13da4add0fc43dc3bf69e'}]
matrix = []
for repeat in range(3):
    for index, task in enumerate(selected):
        for j in range(3):
            variant = variants[(index + repeat + j) % 3]
            matrix.append(dict(**variant, task=task, trial=f"{variant['variant']}-{repeat + 1}"))
with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
    for key, rows in [("builds", variants), ("matrix", matrix)]:
        print(key + "=" + json.dumps({"include": rows}, separators=(",", ":")), file=output)
