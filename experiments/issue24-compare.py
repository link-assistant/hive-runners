"""Run from repo root with the JS, Python and Go template checkouts as arguments."""

from collections import Counter
import gzip
import json
from pathlib import Path
import re
from subprocess import check_output
import sys

OUT = Path("dev/log/issues/24/pulls/25")
BASE = "68b32e40d9ff5956a891d9aacb6e1dedc988a0ab"
REVS = {
    "js": "72a3856ce59b7c71ffcc7a791da47fc5e707deaa",
    "python": "d22a817e26884b15314a2244057d44caa358c09f",
    "go": "2f3d80425b8dd850b84f365db2bf5c8fd629742d",
}


def tree(root, rev):
    raw = check_output(["git", "ls-tree", "-rz", rev], cwd=root)
    result = {}
    for record in raw.rstrip(b"\0").split(b"\0"):
        desc, name = record.split(b"\t", 1)
        mode, _, digest = desc.decode().split()
        result[name.decode()] = mode + ":" + digest
    return result


def classification(left, right):
    if left is None:
        return "template only" if right else "absent"
    if right is None:
        return "local only"
    return "identical" if left == right else "different"


def compare(roots):
    base = tree(".", BASE)
    current = tree(".", "HEAD")
    # Exclude only this report from its own input.
    current = {k: v for k, v in current.items() if not k.startswith(str(OUT) + "/")}
    other = {k: tree(root, REVS[k]) for k, root in zip(REVS, roots, strict=True)}
    all_paths = sorted(set().union(base, current, *other.values()))
    summary = {}
    for name, template in other.items():
        summary[name] = {"commit": REVS[name], "files": len(template)}
        for label, files in [("original", base), ("revised", current)]:
            summary[name][label] = {}
            for scope, prefixes in [("all", ("",)), ("pipeline", (".github/", "scripts/"))]:
                summary[name][label][scope] = Counter(
                    classification(files.get(k), template.get(k))
                    for k in set(files) | set(template) if k.startswith(prefixes)
                )
    with open(OUT / "comparison.json", "w") as output:
        json.dump(summary, output, sort_keys=True, indent=2)
        output.write("\n")
    with open(OUT / "trees.jsonl.gz", "wb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as output:
            for path in all_paths:
                row = {"path": path, "original": base.get(path), "revised": current.get(path)}
                for name, template in other.items():
                    row[name] = template.get(path)
                output.write((json.dumps(row, ensure_ascii=False) + "\n").encode())


def annotations():
    with open(OUT / "annotations.jsonl", "w") as output:
        for path in sorted(OUT.glob("*.log.gz")):
            with gzip.open(path, "rt", errors="replace") as stream:
                for number, line in enumerate(stream, 1):
                    match = re.search(r"Z ##\[(error|warning|notice)\](.*)", line)
                    if match:
                        record = dict(run=path.name.split(".")[0], line=number,
                                      level=match[1], message=match[2])
                        print(json.dumps(record, ensure_ascii=False), file=output)


if __name__ == "__main__":
    compare(sys.argv[1:])
    annotations()
