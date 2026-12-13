"""Install and apply systemd slice settings. Existing services keep running."""
import fcntl
import json
import os
from pathlib import Path
import subprocess

CGROUP = Path("/sys/fs/cgroup")
SYSTEMD = Path("/etc/systemd/system")
STATE = Path("/run/hive-runners")
DEFAULTS = {
    "MemoryHigh": "infinity", "MemoryMax": "infinity",
    "MemorySwapMax": "infinity", "CPUQuota": "",
    "CPUWeight": "", "IOWeight": "",
}


def systemctl(*args):
    return subprocess.check_output(["systemctl", *args], text=True)


def write_if_changed(path, content):
    if path.exists() and path.read_text() == content:
        return False
    temporary = path.with_suffix(".new")
    temporary.write_text(content)
    temporary.replace(path)
    return True


def apply_slice(name, properties):
    if not name:
        return False
    marker = STATE / name
    unit = SYSTEMD / name
    header = "# Managed by hive-runners\n[Slice]\n"
    if unit.exists() and not unit.read_text().startswith(header):
        raise SystemExit(f"Refusing to overwrite an unmanaged slice {name}")
    content = header + "".join(f"{key}={value}\n" for key, value in properties.items())
    changed = write_if_changed(unit, content)
    if changed:
        systemctl("daemon-reload")
    if subprocess.run(["systemctl", "is-active", "--quiet", name], check=False).returncode:
        systemctl("start", name)
        changed = True
    if changed or not marker.exists() or marker.read_text() != content:
        before = json.loads(marker.with_suffix(".json").read_text()) if marker.with_suffix(".json").exists() else {}
        desired = {key: DEFAULTS[key] for key in before.keys() - properties.keys()}
        desired.update(properties)
        if desired:
            systemctl("set-property", "--runtime", name, *(f"{key}={value}" for key, value in desired.items()))
        write_if_changed(marker, content)
        write_if_changed(marker.with_suffix(".json"), json.dumps(properties))
        changed = True
    return changed


if __name__ == "__main__":
    if not (CGROUP / "cgroup.controllers").is_file():
        raise SystemExit("Host budgets require systemd and cgroup v2")
    STATE.mkdir(mode=0o755, exist_ok=True)
    spec = json.loads(os.environ["HIVE_BUDGET"])
    with (STATE / "budget.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        parent = apply_slice(spec["slice"], spec["properties"])
        child = apply_slice(spec["runnerSlice"], spec["runnerProperties"])
    if parent or child:
        print("changed")
