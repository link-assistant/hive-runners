"""Compare all four dependency graphs with the registry's latest dist-tags."""

import concurrent.futures
import csv
import json
import os
import pathlib
import subprocess
from collections import defaultdict

directory = pathlib.Path("dev/log/issues/35/pulls/36")
directory.mkdir(parents=True, exist_ok=True)
locks = [
    "package-lock.json",
    "deno.lock",
    "examples/universal-app/package-lock.json",
    ".github/actions/artifact-transport/package-lock.json",
]


def graph(lock, baseline):
    data = json.loads(
        subprocess.check_output(["git", "show", "511234d:" + lock])
        if baseline
        else pathlib.Path(lock).read_bytes()
    )
    packages = defaultdict(set)
    if lock == "deno.lock":
        for key in data["npm"]:
            separator = key.index("@", 1)
            name, version = key[:separator], key[separator + 1 :]
            packages[name].add(version.split("_", 1)[0])
    else:
        for path, entry in data["packages"].items():
            if "node_modules/" in path and not entry.get("link"):
                packages[entry.get("name", path.split("node_modules/")[-1])].add(
                    entry["version"]
                )
    return packages


def fetch(name):
    url = "https://registry.npmjs.org/" + name + "/latest"
    data = subprocess.check_output(["curl", "-fsSL", "--retry", "2", url])
    return name, json.loads(data)["version"]


graphs = [(lock, graph(lock, True), graph(lock, False)) for lock in locks]
names = set().union(*(old.keys() | new.keys() for _, old, new in graphs))
cache = (
    pathlib.Path(os.environ["REGISTRY_SNAPSHOT"])
    if "REGISTRY_SNAPSHOT" in os.environ
    else None
)
latest = json.loads(cache.read_text()) if cache and cache.exists() else {}
with concurrent.futures.ThreadPoolExecutor(4) as pool:
    latest.update(pool.map(fetch, sorted(names - latest.keys())))
if cache:
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(latest, indent=2, sort_keys=True))
constraints = defaultdict(set)
for lock in locks:
    if lock == "deno.lock":
        continue
    for path, entry in json.loads(pathlib.Path(lock).read_bytes())["packages"].items():
        consumer = path.split("node_modules/")[-1] or lock
        for field in ("dependencies", "optionalDependencies", "peerDependencies"):
            for name, spec in entry.get(field, {}).items():
                constraints[lock, name].add(f"{consumer} {spec.strip()}")

with (directory / "npm.csv").open("w", newline="") as output:
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(
        ["Lock", "Package", "Before", "Registry latest", "After", "Resolution"]
    )
    for lock, old, new in graphs:
        for name in sorted(old.keys() | new.keys()):
            status = "current"
            if not new[name]:
                status = "removed from graph"
            elif new[name] != {latest[name]}:
                status = "Consumer ranges: " + "; ".join(
                    sorted(
                        constraints[
                            "package-lock.json" if lock == "deno.lock" else lock, name
                        ]
                    )
                    or ["Deno resolver or scoped override"]
                )
            writer.writerow(
                [
                    lock,
                    name,
                    " ".join(sorted(old[name])),
                    latest[name],
                    " ".join(sorted(new[name])),
                    status,
                ]
            )
